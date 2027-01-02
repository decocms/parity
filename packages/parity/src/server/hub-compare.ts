import { createHash, createHmac, randomBytes } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Migration } from "./hub-migration.ts";
import type { Held, Person, SignIn } from "./hub-sign-in.ts";
import { cookieOf, isLoopback, send } from "./hub-util.ts";

/**
 * The compared sites, on an origin of their own (`--compare-url`), when people sign in.
 *
 * Their scripts are other people's code. On the hub's origin they could use the hub as the person who is
 * signed in; here there is nothing to use: this origin never receives the session cookie (another HOST,
 * because cookies ignore the port) and answers only the proxied pages.
 *
 * The way in: the hub's origin, through its normal gate, hands the browser a grant (`GET …/api/pane`), good
 * for one use within a minute; `/c/<key>/enter` trades it for a cookie and drops it from the URL. The cookie
 * is HttpOnly on purpose: a token in the path would be in `location.href`, which every analytics script on
 * the page sends out. Both are random ids kept here, not signed claims, so they can be used once and die
 * with the session they came from.
 *
 * Under a `*` each compared SITE has a host of its own and is served at its root, so the page's `location` is the
 * site's: a site that decides by its path (a header that is transparent on `/` only) is drawn as on its own address,
 * and no script can fake `location`. With one fixed host the sites share an origin and are told apart by a path
 * prefix, which such a page does see. Another hub's migration keeps the prefix too: that hub writes it in the pages.
 */
export interface CompareAddress {
  /** The origin of the panes with this key: its own host under a `*`, the one origin otherwise. */
  origin(key: string): string;
  /** Whether a `Host` header names this address (any label, under a `*`). */
  names(host: string): boolean;
  /** For the app's `frame-src`. */
  source: string;
  wild: boolean;
}

const FLAG = "--compare-url";

/** Refuses, before the hub starts, an address where the browser would share the hub's cookies. */
export function compareAddress(raw: string, hubOrigin: string): CompareAddress {
  const wild = /^https?:\/\/\*\./i.test(raw);
  const at = (wild ? raw.replace("*", "x") : raw).replace(/\/$/, "");
  if (at.includes("*") || !URL.canParse(at) || new URL(at).href !== `${new URL(at).origin}/`)
    throw new Error(`${FLAG} must be an origin, like https://compare.example.net or https://*.compare.example.net`);
  const u = new URL(at);
  const hub = new URL(hubOrigin);
  const bare = (x: URL) => x.hostname.replace(/\.$/, "").replace(/^\[|\]$/g, "");
  const [own, theirs] = [bare(u), bare(hub)];
  if (u.protocol !== hub.protocol) throw new Error(`${FLAG} must use ${hub.protocol.slice(0, -1)}, like the hub`);
  if (u.protocol !== "https:" && !isLoopback(own) && !own.endsWith(".localhost"))
    throw new Error(`${FLAG} must be https (plain http only for loopback)`);
  if (own === theirs) throw new Error(`${FLAG} needs a hostname other than the hub's (${theirs}): cookies ignore the port, so another port shares the session`);
  // On https `__Host-` keeps a parent or a sibling from planting the session cookie. Plain http has no such prefix.
  if (u.protocol === "http:" && (own.endsWith(`.${theirs}`) || theirs.endsWith(`.${own}`)))
    throw new Error(`${FLAG}: over plain http ${own} could set cookies for ${theirs}; run the hub at 127.0.0.1`);
  const suffix = u.host.slice(1);
  return {
    wild,
    source: wild ? `${u.protocol}//*${suffix}` : u.origin,
    origin: (key) => (wild ? `${u.protocol}//${key}${suffix}` : u.origin),
    names: (host) => (wild ? host.endsWith(suffix) && /^[^.]+$/.test(host.slice(0, -suffix.length)) : host === u.host),
  };
}

const GRANT_TTL_MS = 60_000;
/** ponytail: the oldest goes first past this many; a pane whose cookie was dropped only needs a reload. */
const MAX_HELD = 10_000;
const random = () => randomBytes(32).toString("base64url");
const hash = (s: string) => createHash("sha256").update(s).digest("base64url");

/** What an identity proxy in front of the hub adds: about the person, so not the compared site's to read. */
export const IDENTITY_HEADERS = /^(?:cf-|x-forwarded-|x-auth-request-|x-goog-|x-amzn-|x-ms-|x-real-ip$|remote-|tailscale-|forwarded$|via$|true-client-ip$|proxy-)/;
const IDENTITY_COOKIES = /^(?:CF_|_oauth2_proxy)/;

const GONE = "Este painel não tem mais permissão: a sessão do hub terminou, mudou de organização, ou o navegador bloqueou o cookie dele. Volte ao hub e recarregue.";

interface Pane {
  key: string;
  mig: string;
  held: Held;
  /** The origin of the site that has this pane's host to itself; unset, the sites are under `/p/<scheme>/<host>/`. */
  site?: string;
  /** ponytail: the device of the last opening, for the whole site in this browser; a host per device would split its login. */
  mobile?: boolean;
  /** One page walks to the component: the first time it is asked for. */
  walk?: { to: string; selector: string };
}

export function createCompare(address: CompareAddress, signIn: Pick<SignIn, "hold" | "held" | "follow">, hubOrigin: () => string, now: () => number = Date.now) {
  const grants = new Map<string, Pane & { to: string; at: number }>();
  const panes = new Map<string, Pane>();
  const put = <T>(map: Map<string, T>, value: T): string => {
    const id = random();
    if (map.size >= MAX_HELD) map.delete(map.keys().next().value as string);
    map.set(hash(id), value);
    return id;
  };
  // Neither the id nor the organization is readable from the URL the compared site sees, and a page cannot
  // work out another migration's.
  const secret = randomBytes(32);
  const keyOf = (m: Migration, site = "") => createHmac("sha256", secret).update(`${m.orgId}\n${m.id}${site && `\n${site}`}`).digest("hex").slice(0, 32);
  const secure = address.source.startsWith("https:");
  const cookieName = (key: string) => `${secure ? "__Host-" : ""}parity_hub_pane_${key}`;

  /** The address that opens `url` in a pane, once, for whoever holds `held`. */
  const grant = (held: Held, m: Migration, url: string, mobile: boolean, selector?: string): string => {
    const u = address.wild && m.kind === "local" && URL.canParse(url) ? new URL(url) : null;
    if (u && /^https?:$/.test(u.protocol)) {
      // As the proxy does: one preview, one origin, in whichever spelling it was asked for.
      if (u.hostname === "localhost") u.hostname = "127.0.0.1";
      const key = keyOf(m, u.origin);
      const to = u.pathname + u.search;
      return `${address.origin(key)}/c/${key}/enter?grant=${put(grants, { key, mig: m.id, held, site: u.origin, mobile, ...(selector ? { walk: { to, selector } } : {}), to: to + u.hash, at: now() })}`;
    }
    const key = keyOf(m);
    const to = `/c/${key}/proxy?${new URLSearchParams({ url, ...(mobile ? { viewport: "mobile" } : {}), ...(selector ? { scrollTo: selector } : {}) })}`;
    return `${address.origin(key)}/c/${key}/enter?grant=${put(grants, { key, mig: m.id, held, to, at: now() })}`;
  };

  return {
    names: (req: IncomingMessage) => {
      const host = (req.headers.host ?? "").toLowerCase();
      return host !== new URL(hubOrigin()).host && address.names(host);
    },
    source: address.source,
    /** Where messages from the panes come from: under a `*`, the pattern, because each site has its own host. */
    origin: (m: Migration) => (address.wild ? address.source : address.origin(keyOf(m))),
    /** The address that opens `url` in a pane, once, for whoever sent `req`. */
    /** `scrollTo`: a selector the page walks down to and outlines once loaded (proxy-server.ts's `scrollToShim`). */
    enter(req: IncomingMessage, m: Migration, url: string, viewport: string | null, scrollTo?: string | null): string | null {
      const held = signIn.hold(req);
      return held ? grant(held, m, url, viewport === "mobile", scrollTo?.slice(0, 500)) : null;
    },
    /** Everything this origin answers. `find`: the migration, as that person sees it. */
    async serve(req: IncomingMessage, res: ServerResponse, find: (who: Person, id: string) => Migration | null): Promise<void> {
      const no = (status: number, text: string) => send(res, status, text, "text/plain");
      // Joined, not resolved: `//x` is a path of the site.
      const url = new URL(`http://compare${req.url?.startsWith("/") ? req.url : "/"}`);
      // Beats the X-Frame-Options of our own refusals. 'self': a site may frame its own pages.
      res.setHeader("content-security-policy", `frame-ancestors 'self' ${hubOrigin()}`);
      const ours = /^\/c\/([0-9a-f]{32})(\/enter|\/proxy|\/p\/.+)$/.exec(url.pathname);
      // A host that one site has to itself: every path is the site's, but the two under its own key.
      const label = address.wild ? (/^[0-9a-f]{32}(?=\.)/.exec(req.headers.host ?? "")?.[0] ?? "") : "";
      const held = label ? panes.get(hash(cookieOf(req, cookieName(label)) ?? "")) : undefined;
      const alone = held?.key === label ? held : undefined;
      const site = ours?.[1] !== label ? alone?.site : undefined;
      // What the walk to a component reports, for `parity ios`; never the site's to receive.
      if (site && url.pathname === "/__parity/scrolled") return void res.writeHead(204).end();
      const m = site ? ["", label, `/p/${site.replace("://", "/")}${url.pathname}`] : ours;
      if (!m) {
        // A root-relative URL built at run time: see the same redirect in hub.ts.
        const ref = URL.canParse(req.headers.referer ?? "") ? new URL(req.headers.referer as string).pathname : "";
        const via = /^\/c\/[0-9a-f]{32}\/p\/https?\/[\w.:-]+(?=\/|$)/.exec(ref)?.[0];
        if (!via || url.pathname === "/" || url.pathname.startsWith("/c/")) return label && !alone ? no(403, GONE) : no(404, "not found");
        return void res.writeHead(307, { location: `${via}${url.pathname}${url.search}`, "cache-control": "no-store" }).end();
      }
      const [, key, rest] = m as unknown as [string, string, string];
      const origin = address.origin(key);
      // Under a `*` each migration has its own host, which is what separates their storage: a key works on no other.
      if ((req.headers.host ?? "").toLowerCase() !== new URL(origin).host) return no(404, "not found");
      // A service worker would outlive the page and see the navigations of every pane here, grants included.
      if (req.headers["service-worker"] !== undefined || req.headers["sec-fetch-dest"] === "serviceworker") return no(404, "not found");
      const reads = req.method === "GET" || req.method === "HEAD";

      const brought = panes.get(hash(cookieOf(req, cookieName(key)) ?? ""));
      if (rest === "/enter") {
        const id = hash(url.searchParams.get("grant") ?? "");
        const g = req.method === "GET" ? grants.get(id) : undefined;
        grants.delete(id); // once, whatever happens next
        const age = g ? now() - g.at : -1;
        if (!g || g.key !== key || age < 0 || age >= GRANT_TTL_MS || !(await signIn.held(g.held))) return no(403, GONE);
        // Both panes open at once: replacing a cookie that works would fail the first one's requests in flight.
        const same = brought && brought.key === key && brought.held.key === g.held.key && brought.held.seat === g.held.seat;
        if (same) Object.assign(brought, { mobile: g.mobile, walk: g.walk });
        return void res
          .writeHead(302, {
            location: origin + g.to, // whole: a path of the site may begin with `//`
            "cache-control": "no-store",
            "referrer-policy": "no-referrer",
            // None: under loopback names, or an unrelated domain, the pane is a cross-site frame. Partitioned: it
            // then works where third-party cookies are blocked, and only under this hub.
            ...(same ? {} : { "set-cookie": `${cookieName(key)}=${put(panes, { key, mig: g.mig, held: g.held, site: g.site, mobile: g.mobile, walk: g.walk })}; HttpOnly; Secure; SameSite=None; Partitioned; Path=/` }),
          })
          .end();
      }

      const who = brought?.key === key ? await signIn.held(brought.held) : null;
      if (!brought || !who) return no(403, GONE);
      if (!reads && req.headers.origin !== origin) return no(403, "cross-origin request refused");
      const mig = find(who.person, brought.mig);
      if (!mig) return no(404, "not found");
      if (brought.site && !site) {
        // A link from this site to another: that one opens on its own host. Which sites may be read is the route's to say.
        const to = rest === "/proxy" ? url.searchParams.get("url") : null;
        if (!to || !reads) return no(404, "not found");
        return void res.writeHead(302, { location: grant(brought.held, mig, to, brought.mobile === true), "cache-control": "no-store", "referrer-policy": "no-referrer" }).end();
      }
      const walk = site && brought.walk?.to === url.pathname + url.search ? brought.walk.selector : undefined;
      if (walk) brought.walk = undefined;
      for (const h of Object.keys(req.headers)) if (IDENTITY_HEADERS.test(h)) delete req.headers[h];
      const cookies = (req.headers.cookie ?? "").split(";").map((c) => c.trim()).filter((c) => c && !IDENTITY_COOKIES.test(c));
      req.headers.cookie = cookies.join("; ");
      signIn.follow(who.session, who.person, res);
      if (res.destroyed) return;
      return mig.route(req, res, rest, url, `/c/${key}`, false, undefined, hubOrigin(), undefined, site ? { mobile: brought.mobile === true, scrollTo: walk } : undefined);
    },
  };
}
