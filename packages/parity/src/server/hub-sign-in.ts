import { createHash, randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { writeSettingsFile } from "./hub-settings.ts";
import { HUB_COOKIE, cookieOf, isLoopback, readBody, sendJson } from "./hub-util.ts";

/**
 * Sign-in with deco Studio (OAuth 2.1 authorization code + PKCE), off unless `parity hub` names the
 * organizations it serves. A session is always in exactly one of them: the active one.
 *
 * Two credentials that never mix. The Studio tokens stay in this process: they answer "is this person
 * still in the org?" and nothing else, and they are never written to disk, sent to a browser or
 * accepted as a login here (Studio's tokens carry no audience, so one minted for any other client
 * would open the hub). The browser holds a random id of OUR session, stored here only as its hash.
 *
 * The organizations list is the only proof of membership: Studio sends no event when someone leaves,
 * and a 200 from any other route proves nothing about the org.
 */
export interface SignInOptions {
  /** Studio's stable organization id (never the slug, which can be renamed and reused). Several: comma-separated. */
  org: string;
  /** Default https://studio.decocms.com. Plain http only on loopback. */
  studioUrl?: string;
  /** The hub's operators: Studio user ids or verified emails. */
  admins?: string[];
  /** Where the client registration is kept (0600). Unset: registered again on every start. */
  stateFile?: string;
  /** Test seam. */
  now?: () => number;
}

type OrgRef = { id: string; slug: string; name: string };
export interface Person {
  id: string;
  name: string | null;
  email: string | null;
  /** The active organization: the only one whose migrations this session reaches. */
  org: OrgRef;
  /** The organizations this hub serves that the person is in, `org` included. */
  orgs: OrgRef[];
  admin: boolean;
  /** Named by whoever runs the hub: the only one who changes hub-wide settings, whatever Studio's role says. */
  operator: boolean;
}

/** Why a request has no person. `ended`: it had a session and lost it. */
export type Denied = "none" | "ended" | "not-member" | "unreachable";

const DEFAULT_STUDIO_URL = "https://studio.decocms.com";
const SCOPE = "openid profile email offline_access";
const MIN = 60_000;
/** A confirmation older than this lets nobody in, whether or not Studio answers. */
const MEMBERSHIP_MAX_AGE_MS = 5 * MIN;
/** Asked again a minute earlier, in the background, so a slow answer does not lock people out. */
const RECHECK_AGE_MS = 4 * MIN;
const RETRY_AFTER_FAILURE_MS = 5_000;
const LOGIN_TTL_MS = 10 * MIN;
const SESSION_TTL_MS = 7 * 24 * 60 * MIN;
const STREAM_CHECK_MS = 5_000;
const TIMEOUT_MS = 10_000;
/** Anyone can start a login, so the pending ones are bounded. */
const MAX_PENDING = 10_000;

export const DENIED_TEXT: Record<Denied, string> = {
  none: "entre com o Studio para usar este hub",
  ended: "sua sessão terminou: entre de novo",
  "not-member": "sua conta do Studio não faz parte de uma organização deste hub",
  unreachable: "não foi possível confirmar seu acesso: o Studio não respondeu",
};

/** For whoever runs the hub. The messages here are ours or fetch's own: a status, never a body, a code or a token. */
const log = (what: string, e: unknown) =>
  console.error(`sign-in: ${what}: ${(e as Error).message}`);

/** Studio refused the credential itself (as opposed to not answering). */
class Rejected extends Error {}

interface Metadata {
  authorization_endpoint: string;
  token_endpoint: string;
  registration_endpoint: string;
  userinfo_endpoint: string;
  revocation_endpoint?: string;
  authorization_response_iss_parameter_supported?: boolean;
}
interface Tokens {
  access: string;
  accessExp: number;
  refresh: string;
}
interface Identity {
  id: string;
  name: string | null;
  email: string | null;
  verified: boolean;
}
interface Org extends OrgRef {
  role?: string;
}
interface Session extends Tokens {
  /** Replaced when the person switches organization: what was handed out under the previous one is dead, also after they come back. */
  seat: symbol;
  identity: Identity;
  orgs: Org[];
  person: Person;
  startedAt: number;
  confirmedAt: number;
  failedAt: number;
  end?: "ended" | "not-member";
  /** The one check in flight. Every use of the tokens goes through it: two refreshes would burn the rotated token. */
  busy?: Promise<void>;
  /** Answers still being written, the event stream above all: they stop when the access does. */
  open: Set<ServerResponse>;
}

/** A session as the panes' origin may refer to it (hub-compare.ts): the hash it is stored under, never the id. */
export interface Held {
  key: string;
  seat: symbol;
}
export type SignIn = ReturnType<typeof createSignIn>;

const random = () => randomBytes(32).toString("base64url");
const hash = (s: string) => createHash("sha256").update(s).digest("base64url");
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);
const within = (age: number, max: number) => age >= 0 && age < max; // a clock set back must not extend anything

/** Studio returns no role today. When it does, only its own `owner` and `admin` count, alone or in a comma-joined list; a custom role is a member. */
export const isAdminRole = (role: string | undefined) =>
  (role ?? "").split(",").some((r) => ["owner", "admin"].includes(r.trim()));

/** `https`, or `http` to this machine: what Studio accepts as a redirect, and the only way a token may travel. */
export function secureOrigin(raw: string, what: string): string {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw new Error(`${what} is not a valid URL`);
  }
  if (
    u.protocol !== "https:" &&
    !(u.protocol === "http:" && isLoopback(u.hostname.replace(/^\[|\]$/g, "")))
  ) {
    throw new Error(`${what} must be https (plain http only for loopback)`);
  }
  return u.origin;
}

/** `base` is the hub's public origin, known only once it listens. `about`: what else the app is told with who is there. */
export function createSignIn(cfg: SignInOptions, base: () => string, about: Record<string, unknown> = {}) {
  const now = cfg.now ?? Date.now;
  const issuer = secureOrigin(cfg.studioUrl ?? DEFAULT_STUDIO_URL, "the Studio URL");
  const served = [...new Set(cfg.org.split(",").map((o) => o.trim()))].filter(Boolean);
  if (!served.length) throw new Error("sign-in with Studio needs at least one organization id");
  const admins = new Set((cfg.admins ?? []).map((a) => a.trim().toLowerCase()).filter(Boolean));
  // ponytail: sessions live in memory, so a restart asks people to sign in again (one click while
  // Studio remembers them). Persisting them means refresh tokens on disk: encrypt them first.
  const sessions = new Map<string, Session>();
  const pending = new Map<
    string,
    { verifier: string; ret: string; at: number; previous?: string }
  >();
  let meta: Metadata | null = null;

  const secure = () => base().startsWith("https:");
  // `__Host-`: a sibling subdomain cannot plant either cookie. It requires https.
  const cookieName = (kind: "session" | "login") =>
    `${secure() ? "__Host-" : ""}${HUB_COOKIE}_${kind}`;
  const cookie = (kind: "session" | "login", value: string, maxAge: number) =>
    // Login is Lax because Studio's redirect back is a cross-site navigation, which is the one thing
    // Strict would hide it from. The session is Strict: the app's shell is public and asks for its data itself.
    `${cookieName(kind)}=${value}; HttpOnly; SameSite=${kind === "login" ? "Lax" : "Strict"}; Path=/; Max-Age=${maxAge}${secure() ? "; Secure" : ""}`;
  const callbackUrl = () => `${base()}/auth/callback`;

  // ---- Studio ----------------------------------------------------------------------------------
  // No error from here carries a body: a token endpoint can echo what it was sent.
  async function ask(
    url: string,
    init: RequestInit = {},
  ): Promise<{ status: number; body: Record<string, unknown> | null }> {
    const r = await fetch(url, {
      ...init,
      redirect: "error",
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const body = await r.json().catch(() => null);
    return {
      status: r.status,
      body: body && typeof body === "object" ? (body as Record<string, unknown>) : null,
    };
  }
  const bearer = (token: string) => ({ headers: { authorization: `Bearer ${token}` } });

  async function discover(): Promise<Metadata> {
    const { status, body } = await ask(`${issuer}/.well-known/openid-configuration`);
    if (status !== 200 || !body) throw new Error(`discovery: HTTP ${status}`);
    if (str(body.issuer)?.replace(/\/$/, "") !== issuer)
      throw new Error("discovery: the issuer does not match");
    if (
      !Array.isArray(body.code_challenge_methods_supported) ||
      !body.code_challenge_methods_supported.includes("S256")
    )
      throw new Error("discovery: no PKCE S256");
    for (const k of [
      "authorization_endpoint",
      "token_endpoint",
      "registration_endpoint",
      "userinfo_endpoint",
    ] as const) {
      // Same origin as the issuer: the document can never send a code or a token somewhere else.
      if (!URL.canParse(str(body[k]) ?? "") || new URL(body[k] as string).origin !== issuer)
        throw new Error(`discovery: bad ${k}`);
    }
    const revoke = str(body.revocation_endpoint);
    if (revoke && (!URL.canParse(revoke) || new URL(revoke).origin !== issuer))
      body.revocation_endpoint = undefined;
    meta = body as unknown as Metadata;
    return meta;
  }

  let registering: Promise<string> | null = null;
  let registered: { redirectUri: string; clientId: string } | null = null;
  async function register(m: Metadata): Promise<string> {
    const redirectUri = callbackUrl();
    if (registered?.redirectUri === redirectUri) return registered.clientId;
    try {
      const f = JSON.parse(readFileSync(cfg.stateFile ?? "", "utf8"));
      if (f.issuer === issuer && f.redirectUri === redirectUri && str(f.clientId)) {
        registered = { redirectUri, clientId: f.clientId };
        return f.clientId;
      }
    } catch {
      /* first run, or a torn file: register again */
    }
    const { status, body } = await ask(m.registration_endpoint, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        client_name: "parity hub",
        redirect_uris: [redirectUri],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      }),
    });
    const clientId = str(body?.client_id);
    if (status >= 300 || !clientId) throw new Error(`client registration: HTTP ${status}`);
    registered = { redirectUri, clientId };
    try {
      if (cfg.stateFile) writeSettingsFile(cfg.stateFile, { issuer, redirectUri, clientId });
    } catch (e) {
      log("could not store the client registration", e); // sign-in still works; the next start registers again
    }
    return clientId;
  }
  /** Two people signing in at once must not register two clients. */
  function client(m: Metadata): Promise<string> {
    registering ??= register(m).finally(() => {
      registering = null;
    });
    return registering;
  }

  async function tokens(params: Record<string, string>, old?: string): Promise<Tokens> {
    const m = meta ?? (await discover());
    const at = now();
    const { status, body } = await ask(m.token_endpoint, {
      method: "POST",
      body: new URLSearchParams({ ...params, client_id: await client(m) }),
    });
    if (status === 400 || status === 401) throw new Rejected("token refused");
    const access = str(body?.access_token);
    if (status !== 200 || !access) throw new Error(`token: HTTP ${status}`);
    const ttl = Number(body?.expires_in);
    return {
      access,
      accessExp: at + (ttl > 0 && ttl < 86_400 ? ttl : 3600) * 1000,
      refresh: str(body?.refresh_token) ?? old ?? "",
    };
  }

  /** The person's organizations among the ones served here, in the order the hub was given them. */
  async function organizations(access: string): Promise<Org[]> {
    const { status, body } = await ask(`${issuer}/api/_me/organizations`, bearer(access));
    if (status === 401) throw new Rejected("access token refused");
    // Any other shape is "no answer", never "not a member": the two get different screens and different ends.
    if (status !== 200 || !Array.isArray(body?.organizations))
      throw new Error(`organizations: HTTP ${status}`);
    const theirs = body.organizations as Array<Record<string, unknown> | null>;
    return served.flatMap((id) => {
      const o = theirs.find((x) => x?.id === id);
      return o
        ? [
            {
              id,
              slug: str(o.slug) ?? "",
              name: str(o.name) ?? str(o.slug) ?? id,
              role: str(o.role) ?? undefined,
            },
          ]
        : [];
    });
  }

  /** null: `active` is not one of theirs. Never another org instead: what is on screen would silently change owner. */
  function personOf(i: Identity, orgs: Org[], active = orgs[0]?.id): Person | null {
    const org = orgs.find((o) => o.id === active);
    if (!org) return null;
    const ref = (o: Org): OrgRef => ({ id: o.id, slug: o.slug, name: o.name });
    const operator =
      admins.has(i.id.toLowerCase()) ||
      (i.verified && i.email !== null && admins.has(i.email.toLowerCase()));
    return {
      id: i.id,
      name: i.name,
      email: i.email,
      org: ref(org),
      orgs: orgs.map(ref),
      admin: operator || isAdminRole(org.role),
      operator,
    };
  }

  /** Best effort: the session here is already gone, whatever Studio answers. */
  function revoke(t: Pick<Tokens, "refresh">) {
    const url = meta?.revocation_endpoint;
    if (!url || !t.refresh || !registered) return;
    void ask(url, {
      method: "POST",
      body: new URLSearchParams({
        token: t.refresh,
        token_type_hint: "refresh_token",
        client_id: registered.clientId,
      }),
    }).catch(() => {});
  }

  // ---- sessions --------------------------------------------------------------------------------
  function finish(s: Session, why: "ended" | "not-member") {
    s.end = why;
    s.access = "";
    s.refresh = "";
    for (const r of s.open) r.destroy();
  }

  async function recheck(s: Session): Promise<void> {
    const at = now();
    const renew = async () => {
      if (!s.refresh) throw new Rejected("no refresh token");
      Object.assign(
        s,
        await tokens({ grant_type: "refresh_token", refresh_token: s.refresh }, s.refresh),
      );
    };
    try {
      if (at >= s.accessExp - MIN) await renew();
      const orgs = await organizations(s.access).catch(async (e) => {
        if (!(e instanceof Rejected)) throw e;
        await renew();
        return organizations(s.access);
      });
      // Read after the wait: the person may have switched meanwhile.
      const person = personOf(s.identity, orgs, s.person.org.id);
      if (!person) return finish(s, "not-member");
      s.orgs = orgs;
      s.person = person;
      s.confirmedAt = at;
    } catch (e) {
      if (e instanceof Rejected) finish(s, "ended");
      else s.failedAt = now();
    }
  }

  const fresh = (s: Session) => within(now() - s.confirmedAt, MEMBERSHIP_MAX_AGE_MS);
  async function confirm(s: Session): Promise<Denied | null> {
    if (!s.end && !within(now() - s.startedAt, SESSION_TTL_MS)) finish(s, "ended");
    if (!s.end && !within(now() - s.confirmedAt, RECHECK_AGE_MS)) {
      if (!s.busy && !within(now() - s.failedAt, RETRY_AFTER_FAILURE_MS)) {
        s.busy = recheck(s).finally(() => {
          s.busy = undefined;
        });
      }
      if (!fresh(s)) await s.busy;
    }
    return s.end ?? (fresh(s) ? null : "unreachable");
  }

  const keyOf = (req: IncomingMessage) => {
    const c = cookieOf(req, cookieName("session"));
    return c ? hash(c) : undefined;
  };
  const check = (req: IncomingMessage) => look(keyOf(req));
  async function look(
    key: string | undefined,
  ): Promise<{ person: Person; session: Session } | { why: Denied }> {
    const session = key && sessions.get(key);
    if (!session) return { why: key ? "ended" : "none" };
    const why = await confirm(session);
    return why ? { why } : { person: session.person, session };
  }

  function drop(key: string | undefined) {
    const s = key && sessions.get(key);
    if (!s) return;
    sessions.delete(key);
    // A refresh in flight would hand a new token to a session nobody holds: revoke after it settles.
    void Promise.resolve(s.busy).then(() => {
      revoke(s);
      finish(s, "ended");
    });
    for (const r of s.open) r.destroy();
  }

  // An event stream is authorized when it opens and then lasts for hours: it must end with the access.
  const watch = setInterval(() => {
    for (const [key, s] of sessions) {
      if (!within(now() - s.startedAt, SESSION_TTL_MS)) drop(key);
      else if (s.open.size) {
        if (!fresh(s)) for (const r of s.open) r.destroy();
        else void confirm(s);
      }
    }
    for (const [state, p] of pending)
      if (!within(now() - p.at, LOGIN_TTL_MS)) pending.delete(state);
  }, STREAM_CHECK_MS);
  watch.unref();

  // ---- routes ----------------------------------------------------------------------------------
  /** Where to land after signing in: this origin only, always absolute (`/.//evil.example` resolves to a `//` path). */
  function landing(raw: string | null): string {
    const home = `${base()}/`;
    if (!raw?.startsWith("/") || !URL.canParse(raw, home)) return home;
    const u = new URL(raw, home);
    return u.origin === new URL(home).origin && !u.pathname.startsWith("/auth/") ? u.href : home;
  }
  function redirect(res: ServerResponse, location: string, cookies: string[] = []) {
    res
      .writeHead(302, {
        location,
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        ...(cookies.length ? { "set-cookie": cookies } : {}),
      })
      .end();
  }
  const failed = (res: ServerResponse, why: Denied | "failed", cookies?: string[]) =>
    redirect(res, `${base()}/?auth=${why}`, cookies);

  async function login(req: IncomingMessage, res: ServerResponse, q: URLSearchParams) {
    let m: Metadata;
    let clientId: string;
    try {
      m = await discover();
      clientId = await client(m);
    } catch (e) {
      log("could not start", e);
      return failed(res, "unreachable");
    }
    const state = random();
    const verifier = random();
    if (pending.size >= MAX_PENDING) pending.delete(pending.keys().next().value as string);
    // The session being replaced is noted now: the callback is cross-site, so its Strict cookie will not be there.
    pending.set(state, {
      verifier,
      ret: landing(q.get("return")),
      at: now(),
      previous: keyOf(req),
    });
    const to = new URL(m.authorization_endpoint);
    for (const [k, v] of Object.entries({
      response_type: "code",
      client_id: clientId,
      redirect_uri: callbackUrl(),
      scope: SCOPE,
      state,
      code_challenge: hash(verifier),
      code_challenge_method: "S256",
      // "Another account": without it Studio signs the same person straight back in.
      ...(q.has("switch") ? { prompt: "login" } : {}),
    }))
      to.searchParams.set(k, v);
    return redirect(res, to.href, [cookie("login", state, LOGIN_TTL_MS / 1000)]);
  }

  async function callback(req: IncomingMessage, res: ServerResponse, q: URLSearchParams) {
    const state = q.get("state");
    // The cookie ties the answer to the browser that asked: without it, anyone could sign a victim in as themselves.
    const p =
      state && cookieOf(req, cookieName("login")) === state ? pending.get(state) : undefined;
    if (!state || !p) return failed(res, "failed");
    pending.delete(state); // once, whatever happens next
    const clear = cookie("login", "", 0);
    const code = q.get("code");
    const iss = q.get("iss");
    if (
      !within(now() - p.at, LOGIN_TTL_MS) ||
      !code ||
      (iss ? iss !== issuer : meta?.authorization_response_iss_parameter_supported)
    )
      return failed(res, "failed", [clear]);
    try {
      const t = await tokens({
        grant_type: "authorization_code",
        code,
        redirect_uri: callbackUrl(),
        code_verifier: p.verifier,
      });
      const at = now();
      const who = await ask((meta as unknown as Metadata).userinfo_endpoint, bearer(t.access));
      const id = who.status === 200 ? str(who.body?.sub) : null;
      if (!id) throw new Error(`userinfo: HTTP ${who.status}`);
      const identity: Identity = {
        id,
        name: str(who.body?.name),
        email: str(who.body?.email),
        verified: who.body?.email_verified === true,
      };
      const orgs = await organizations(t.access);
      const person = personOf(identity, orgs);
      drop(p.previous);
      if (!person) {
        revoke(t);
        return failed(res, "not-member", [clear, cookie("session", "", 0)]);
      }
      const sid = random(); // always a new id: one the browser arrived with is never adopted
      sessions.set(hash(sid), {
        ...t,
        seat: Symbol(),
        identity,
        orgs,
        person,
        startedAt: now(),
        confirmedAt: at,
        failedAt: Number.NEGATIVE_INFINITY,
        open: new Set(),
      });
      return redirect(res, p.ret, [clear, cookie("session", sid, SESSION_TTL_MS / 1000)]);
    } catch (e) {
      log("could not finish", e);
      return failed(res, e instanceof Rejected ? "failed" : "unreachable", [clear]);
    }
  }

  /** The active org, among the person's own. The answers open under the previous one are cut, event stream included. */
  async function switchOrg(req: IncomingMessage, res: ServerResponse) {
    let org: unknown;
    try {
      org = JSON.parse(await readBody(req))?.org;
    } catch {
      return sendJson(res, 400, { error: "the body must be JSON: {org: id}" });
    }
    const c = await check(req);
    if ("why" in c) return sendJson(res, 401, { error: DENIED_TEXT[c.why], code: c.why });
    const s = c.session;
    const person = typeof org === "string" ? personOf(s.identity, s.orgs, org) : null;
    // One this hub serves and one that does not exist are the same answer.
    if (!person) return sendJson(res, 404, { error: "not found" });
    if (person.org.id !== s.person.org.id) {
      s.seat = Symbol();
      for (const r of s.open) r.destroy();
    }
    s.person = person;
    return sendJson(res, 200, { signIn: true, person });
  }

  return {
    check,
    /** The session behind `req`, for something that must end when it does. */
    hold(req: IncomingMessage): Held | null {
      const key = keyOf(req);
      const s = key && sessions.get(key);
      return s ? { key, seat: s.seat } : null;
    },
    /** Who that is now, with the same membership check as any request. null: over, or in another organization since. */
    async held(h: Held) {
      const c = await look(h.key);
      return "why" in c || c.session.seat !== h.seat ? null : c;
    },
    /** The organizations this hub serves. */
    orgs: served,
    /** A write must come from the hub's own page: the cookie alone does not say who asked. Browsers send Origin on every one. */
    sameOrigin: (req: IncomingMessage) => req.headers.origin === base(),
    /** Ties an answer to the session: when the access ends, or the session moves to another org, it is cut. */
    follow(session: Session, person: Person, res: ServerResponse) {
      // Between the check and here the session may have ended or moved: this answer missed that cut.
      if (session.end || session.person.org.id !== person.org.id) return void res.destroy();
      session.open.add(res);
      res.once("close", () => session.open.delete(res));
    },
    /** `/auth/*`: the doors in and out, and the only routes that work without a session. */
    async route(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
      const at = `${req.method} ${url.pathname}`;
      if (at === "GET /auth/login") return login(req, res, url.searchParams);
      if (at === "GET /auth/callback") return callback(req, res, url.searchParams);
      if (at === "GET /auth/session") {
        const c = await check(req);
        return sendJson(
          res,
          200,
          "why" in c ? { signIn: true, why: c.why } : { signIn: true, person: c.person, ...about },
        );
      }
      if (req.method === "POST" && req.headers.origin !== base())
        return sendJson(res, 403, { error: "cross-origin request refused" });
      if (at === "POST /auth/org") return switchOrg(req, res);
      if (at === "POST /auth/logout") {
        drop(keyOf(req));
        return sendJson(res, 200, { ok: true }, { "set-cookie": cookie("session", "", 0) });
      }
      return sendJson(res, 404, { error: "not found" });
    },
    close: () => clearInterval(watch),
  };
}
