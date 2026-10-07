/**
 * VTEX ID login without the toolbelt. This is the toolbelt's own OAuth loopback flow — the same
 * endpoints, the same parameters — so installing ~1000 packages of `vtex` to borrow one command is
 * no longer the price of a session:
 *
 * 1. Listen on 127.0.0.1 and `POST /api/vtexid/toolbelt/start` with the loopback URL and the
 *    sha256 of a fresh secret. The answer is the login `state`.
 * 2. Send the human to the Admin login with `returnUrl=/api/vtexid/toolbelt/callback?state=…`.
 *    VTEX ID redirects the browser to the loopback with a one-time token (`ott`).
 * 3. `POST /api/vtexid/toolbelt/validate` with state + secret + ott → `{token, refresh_token}`.
 *
 * The refresh token is the part the old `vtex login` wrapper threw away, and it is the part that
 * matters most here: the session token lasts about a day, and with the refresh token a command can
 * renew it on its own (`/api/vtexid/refreshtoken/admin`) instead of stopping for a human and a
 * browser every morning.
 */

import { createHash, randomBytes } from "node:crypto";
import { type Server, createServer } from "node:http";

type Fetch = typeof fetch;

/** The toolbelt's alphabet for the secret: unreserved URL characters. */
const SECRET_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-._~";
const CALLBACK_PATH = "/login_callback";
/** How long to wait for the human to finish SSO in the browser. */
const LOGIN_TIMEOUT_MS = 5 * 60_000;

const SUCCESS_PAGE = `<!doctype html><html><head><meta charset="utf-8"><title>vtex-cms</title></head>
<body><p>Logged in. You may close this window. · Você já pode fechar essa janela.</p></body></html>`;

export interface Tokens {
  token: string;
  refreshToken: string | null;
  /** The token's `sub` — the user's email, which is also what commits are authored as. */
  login: string | null;
}

function randomSecret(length = 128): string {
  const bytes = randomBytes(length);
  let cursor = 0;
  let out = "";
  for (let i = 0; i < length; i++) {
    cursor += bytes[i]!;
    out += SECRET_ALPHABET[cursor % SECRET_ALPHABET.length];
  }
  return out;
}

/** A JWT's `sub`, unverified — it names the user, it does not authorize anything. */
export function subjectOf(token: string): string | null {
  try {
    const payload = JSON.parse(
      Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"),
    );
    return typeof payload.sub === "string" ? payload.sub : null;
  } catch {
    return null;
  }
}

function form(fields: Record<string, string>): { body: string; headers: Record<string, string> } {
  return {
    body: new URLSearchParams(fields).toString(),
    headers: { "content-type": "application/x-www-form-urlencoded" },
  };
}

/** The toolbelt reads `state` as whatever the endpoint answered; it comes back JSON-encoded. */
function parseState(text: string): string {
  try {
    const parsed = JSON.parse(text);
    if (typeof parsed === "string") return parsed;
  } catch {
    // not JSON — the raw body is the state
  }
  return text;
}

/**
 * Where the human logs in. Accounts with `vtex.admin-login` installed use it; the rest fall back to
 * the auth-server page — the toolbelt makes the same check the same way.
 */
async function loginPage(account: string, state: string, fetchImpl: Fetch): Promise<string> {
  const base = `https://${account}.myvtex.com`;
  let adminLogin = true;
  try {
    const res = await fetchImpl(`${base}/_v/segment/admin-login/v1/login`);
    adminLogin = res.status !== 404 && (await res.text()).includes("vtex.admin-login");
  } catch {
    adminLogin = false;
  }
  const path = adminLogin ? "/_v/segment/admin-login/v1/login" : "/_v/private/auth-server/v1/login";
  const returnUrl = `/api/vtexid/toolbelt/callback?state=${encodeURIComponent(state)}`;
  return `${base}${path}?returnUrl=${encodeURIComponent(returnUrl)}`;
}

function listen(server: Server): Promise<number> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      resolve(typeof addr === "object" && addr ? addr.port : 0);
    });
  });
}

async function readBody(req: import("node:http").IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

/** The `ott` from a callback, whichever way VTEX ID delivered it (query, form or JSON body). */
function ottFrom(method: string, url: URL, body: string): string | null {
  if (method === "GET") return url.searchParams.get("ott");
  try {
    const json = JSON.parse(body) as { ott?: unknown };
    if (typeof json.ott === "string") return json.ott;
  } catch {
    // not JSON
  }
  return new URLSearchParams(body).get("ott");
}

export async function oauthLogin(
  account: string,
  deps: {
    open: (url: string) => void;
    fetch?: Fetch;
    timeoutMs?: number;
    onUrl?: (url: string) => void;
  },
): Promise<Tokens> {
  const fetchImpl = deps.fetch ?? fetch;
  const base = `https://${account}.myvtex.com/api/vtexid/toolbelt`;
  const secret = randomSecret();
  const secretHash = createHash("sha256").update(secret).digest("base64");

  let state = "";
  let settle!: { resolve: (t: Tokens) => void; reject: (e: Error) => void };
  const done = new Promise<Tokens>((resolve, reject) => {
    settle = { resolve, reject };
  });

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    res.setHeader("connection", "close");
    if (url.pathname !== CALLBACK_PATH) {
      res.writeHead(404).end("Not found");
      return;
    }
    const method = (req.method ?? "GET").toUpperCase();
    if (method === "OPTIONS") {
      res.writeHead(200, { "access-control-allow-origin": "*" }).end();
      return;
    }
    const ott = ottFrom(method, url, method === "GET" ? "" : await readBody(req));
    if (!ott) {
      res.writeHead(400).end("Missing ott");
      settle.reject(new Error("VTEX ID called back without a one-time token."));
      return;
    }
    try {
      const v = await fetchImpl(`${base}/validate`, {
        method: "POST",
        ...form({ state, secret, ott }),
      });
      const text = await v.text();
      if (!v.ok) throw new Error(`validate: HTTP ${v.status} ${text.slice(0, 200)}`);
      const body = JSON.parse(text) as { token?: string; refresh_token?: string };
      if (!body.token) throw new Error("validate: no token in the response");
      res.writeHead(200, { "content-type": "text/html" }).end(SUCCESS_PAGE);
      settle.resolve({
        token: body.token,
        refreshToken: body.refresh_token ?? null,
        login: subjectOf(body.token),
      });
    } catch (err) {
      res.writeHead(500).end("Login failed — see the terminal.");
      settle.reject(err instanceof Error ? err : new Error(String(err)));
    }
  });

  const timer = setTimeout(
    () => settle.reject(new Error("Timed out waiting for the browser login to finish.")),
    deps.timeoutMs ?? LOGIN_TIMEOUT_MS,
  );
  try {
    const port = await listen(server);
    const started = await fetchImpl(`${base}/start`, {
      method: "POST",
      ...form({ secretHash, loopbackUrl: `http://127.0.0.1:${port}${CALLBACK_PATH}` }),
    });
    const text = await started.text();
    if (!started.ok) throw new Error(`start: HTTP ${started.status} ${text.slice(0, 200)}`);
    state = parseState(text);
    const url = await loginPage(account, state, fetchImpl);
    deps.onUrl?.(url);
    deps.open(url);
    return await done;
  } finally {
    clearTimeout(timer);
    server.close();
  }
}

/**
 * A new session from a refresh token, no browser. VTEX ID answers in cookies — the new session
 * token and a rotated refresh token — and the old refresh token stops working, so the caller must
 * store both.
 */
export async function refreshTokens(
  account: string,
  refreshToken: string,
  fetchImpl: Fetch = fetch,
): Promise<Tokens> {
  const res = await fetchImpl(`https://${account}.myvtex.com/api/vtexid/refreshtoken/admin`, {
    method: "POST",
    headers: { cookie: `vid_rt=${refreshToken}` },
  });
  const body = (await res.json().catch(() => ({}))) as { status?: string };
  if (!res.ok || body.status !== "Success") {
    throw new Error(`refresh failed: HTTP ${res.status}${body.status ? ` ${body.status}` : ""}`);
  }
  const cookies = new Map<string, string>();
  for (const line of res.headers.getSetCookie()) {
    const [pair] = line.split(";");
    const at = pair?.indexOf("=") ?? -1;
    if (pair && at > 0) cookies.set(pair.slice(0, at).trim(), pair.slice(at + 1).trim());
  }
  const token = cookies.get("VtexIdclientAutCookie");
  const next = cookies.get("vid_rt");
  if (!token || !next)
    throw new Error("refresh failed: the response set no session and refresh cookies");
  return { token, refreshToken: next, login: subjectOf(token) };
}
