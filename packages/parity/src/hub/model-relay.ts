/**
 * The model API's relay (#967 e): the one way an agent in a container reaches the model, without the credential.
 *
 * The agent reads pages nobody vetted, and whatever it reads can drive its shell. So the shell must hold nothing
 * worth stealing. On the machine, Claude Code's env scrub hides the credential from that shell. In a container
 * the scrub cannot run: on Linux it needs bubblewrap and a user namespace, and the container's wall gives neither.
 * So the credential stays here, in the hub. The container gets `ANTHROPIC_BASE_URL`, which points here, and a random
 * token that works only for its own task. This relay checks the token, drops every credential the client sent,
 * and forwards to the model API host the hub chose, with the real key.
 *
 * What a stolen token is worth: model calls, from inside that one task's network, until its task ends.
 *
 * Claude Code sends two inference routes to a gateway (code.claude.com/docs/en/llm-gateway-protocol):
 * `POST /v1/messages` and `POST /v1/messages/count_tokens`, plus a `HEAD /api/hello` that only warms the
 * connection, which is answered here. Any other method or path is a 404 that never leaves this machine.
 *
 * Only an API key goes upstream. A subscription login works through a gateway only when the client holds the login
 * and the gateway passes its `Authorization` and its OAuth `anthropic-beta` value on: the login would then be in the
 * container. A relay that adds those headers itself would be posing as Claude Code's own login.
 *
 * It never logs, and nothing it answers names the key: an upstream error's body is read with the key taken out.
 */
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";

export const ANTHROPIC_API = "https://api.anthropic.com";
/** The longest a token lives, whatever its task asks for: one that leaked must still end. */
export const MAX_GRANT_MS = 12 * 3600_000;

/** Claude Code's inference routes. */
const ROUTES = new Set(["POST /v1/messages", "POST /v1/messages/count_tokens"]);
/**
 * What goes upstream of what the client sent. A list of what passes, not of what is dropped: a credential header
 * nobody thought of (`x-api-key`, `authorization`, `proxy-authorization`, a cookie) does not pass by default.
 * `anthropic-beta` is passed verbatim, as the gateway protocol asks: its set changes with each Claude Code release.
 */
const REQUEST_HEADERS =
  /^(content-type|accept|user-agent|anthropic-(version|beta)|x-claude-code-[\w-]+|x-stainless-[\w-]+|x-app)$/;
/** What comes back of what the API answered. Not `anthropic-organization-id`: that names the key's account. */
const RESPONSE_HEADERS =
  /^(content-type|request-id|retry-after|x-should-retry|anthropic-ratelimit-[\w-]+|cache-control)$/;
/** An upstream error is read whole to take the key out of it: an error is small, and one that is not is cut. */
const MAX_ERROR = 64 << 10;

export interface Relay {
  /** What a container sets `ANTHROPIC_BASE_URL` to. */
  url: string;
  /** A token for one task, valid until `revoke` or `ttlMs` (capped at `MAX_GRANT_MS`), whichever comes first. */
  issue(ttlMs: number): { token: string; revoke: () => void };
  close(): Promise<void>;
}

export interface RelayOptions {
  /** The one address it listens on: the gateway of the task's Docker network, never 0.0.0.0. */
  host: string;
  port?: number;
  /** Who may connect at all, by the remote address: the task's subnet. Anything else is cut before a byte is read. */
  allow: (address: string) => boolean;
  apiKey: string;
  /** The model API, fixed by the hub. A request never names its host. */
  upstream?: string;
}

const digest = (s: string) => createHash("sha256").update(s).digest();

export async function startRelay(o: RelayOptions): Promise<Relay> {
  // The host may be a gateway of its own, under a path: the route goes after it, not in its place.
  const upstream = (o.upstream ?? ANTHROPIC_API).replace(/\/+$/, "");
  new URL(upstream);
  const grants = new Set<{ hash: Buffer; until: number }>();
  const err = (res: ServerResponse, status: number, message: string) => {
    if (res.headersSent) return void res.destroy();
    res.writeHead(status, { "content-type": "application/json", connection: "close" });
    res.end(JSON.stringify({ type: "error", error: { type: "relay_error", message } }));
  };
  /** Every live grant is compared, each in constant time, and no early exit says which one nearly matched. */
  const granted = (req: IncomingMessage) => {
    const auth = req.headers.authorization;
    const given = /^Bearer (.+)$/.exec(String(auth ?? ""))?.[1] ?? req.headers["x-api-key"];
    if (typeof given !== "string" || !given) return false;
    const h = digest(given);
    const now = Date.now();
    let ok = false;
    for (const g of grants) ok = (timingSafeEqual(g.hash, h) && g.until > now) || ok;
    return ok;
  };
  const scrub = (text: string) => text.split(o.apiKey).join("[redacted]");

  async function forward(req: IncomingMessage, res: ServerResponse, path: string) {
    const headers = new Headers();
    for (const [k, v] of Object.entries(req.headers))
      if (REQUEST_HEADERS.test(k) && v != null) headers.set(k, Array.isArray(v) ? v.join(", ") : v);
    headers.set("x-api-key", o.apiKey);
    // The client's abort reaches the model: a stopped agent stops paying for its answer.
    const stop = new AbortController();
    res.once("close", () => res.writableFinished || stop.abort());
    let up: Response;
    try {
      up = await fetch(`${upstream}${path}`, {
        method: "POST",
        headers,
        body: Readable.toWeb(req) as ReadableStream,
        duplex: "half",
        redirect: "manual",
        signal: stop.signal,
      } as RequestInit);
    } catch {
      // Not the error's text: it is the hub's, and says nothing the agent can act on.
      return err(res, 502, "the model API could not be reached from the hub");
    }
    if (up.status >= 300 && up.status < 400) {
      await up.body?.cancel();
      return err(
        res,
        502,
        "the model API answered with a redirect, which the relay does not follow",
      );
    }
    const out: Record<string, string> = {};
    up.headers.forEach((v, k) => {
      if (RESPONSE_HEADERS.test(k)) out[k] = v;
    });
    if (!up.ok) {
      const bytes = Buffer.from(await up.arrayBuffer().catch(() => new ArrayBuffer(0)));
      res.writeHead(up.status, out);
      return void res.end(scrub(bytes.toString("utf8")).slice(0, MAX_ERROR));
    }
    res.writeHead(up.status, out);
    if (!up.body) return void res.end();
    // Streamed as it comes: an agent reads its answer while the model writes it.
    await pipeline(Readable.fromWeb(up.body as never), res).catch(() => {
      stop.abort();
      res.destroy();
    });
  }

  const server = createServer((req, res) => {
    // Appended, not resolved against a base: `//host/v1/messages` would otherwise read as a host and a path.
    const target = String(req.url ?? "");
    let url: URL | null = null;
    try {
      if (target.startsWith("/")) url = new URL(`http://relay${target}`);
    } catch {
      /* not a path: a 404 below */
    }
    const route = `${req.method} ${url?.pathname}`;
    if (!granted(req)) return err(res, 401, "this token is not valid for this relay");
    if (!url) return err(res, 404, "the relay passes on the model API only");
    if (route === "HEAD /api/hello") return void res.writeHead(200).end();
    if (!ROUTES.has(route)) return err(res, 404, "the relay passes on the model API only");
    void forward(req, res, `${url.pathname}${url.search}`).catch(() => err(res, 502, "relay"));
  });
  server.on("connection", (socket) => {
    const from = String(socket.remoteAddress ?? "").replace(/^::ffff:/, "");
    if (!o.allow(from)) socket.destroy();
  });
  await new Promise<void>((done, fail) => {
    server.once("error", fail);
    server.listen(o.port ?? 0, o.host, () => {
      server.off("error", fail);
      done();
    });
  });
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://${o.host}:${port}`,
    issue(ttlMs) {
      const token = randomBytes(32).toString("base64url");
      const g = { hash: digest(token), until: Date.now() + Math.min(ttlMs, MAX_GRANT_MS) };
      grants.add(g);
      return { token, revoke: () => void grants.delete(g) };
    },
    close: () =>
      new Promise<void>((done) => {
        grants.clear();
        server.close(() => done());
        server.closeAllConnections();
      }),
  };
}

const v4 = (ip: string) => {
  const p = ip.split(".").map(Number);
  return p.length === 4 && p.every((n) => Number.isInteger(n) && n >= 0 && n <= 255)
    ? p.reduce((a, n) => a * 256 + n, 0)
    : null;
};

/** Whether `ip` is in the IPv4 `cidr`. Anything that is not IPv4 is not. */
export function inSubnet(ip: string, cidr: string): boolean {
  const [base = "", bits = ""] = cidr.split("/");
  const a = v4(ip);
  const b = v4(base);
  const n = Number(bits);
  if (a == null || b == null || !/^\d+$/.test(bits) || n > 32) return false;
  const size = 2 ** (32 - n);
  return Math.floor(a / size) === Math.floor(b / size);
}

/** The `index`-th subnet of `size` bits inside `pool`, or null past its end. */
export function subnetAt(pool: string, size: number, index: number): string | null {
  const [base = "", bits = ""] = pool.split("/");
  const b = v4(base);
  const n = Number(bits);
  if (b == null || !/^\d+$/.test(bits) || size < n || size > 30) return null;
  if (index < 0 || index >= 2 ** (size - n)) return null;
  const at = Math.floor(b / 2 ** (32 - n)) * 2 ** (32 - n) + index * 2 ** (32 - size);
  return `${[24, 16, 8, 0].map((s) => Math.floor(at / 2 ** s) % 256).join(".")}/${size}`;
}
