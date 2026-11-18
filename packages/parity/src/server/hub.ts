import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { closeSync, existsSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { dirExists, eventsBackfill, hubOverview, roundText } from "../hub/data.ts";
import { SHOT_VIEWPORTS, type ShotViewport, shootPair } from "../hub/shot.ts";
import { HUB_UI_MIME, HUB_UI_URI, hubTools } from "../hub/tools.ts";
import { HUB_HTML } from "../hub/ui.ts";
import { type JsonRpcResponse, dispatch, parseLine } from "../mcp/rpc.ts";
import { getPackageVersion } from "../util/version.ts";
import { componentDetail, componentShot, migrationOverview } from "./cockpit-actions.ts";
import { type CockpitContext, cockpitApi } from "./cockpit-api.ts";
import { type ServerHandle, proxyRequest } from "./proxy-server.ts";

/**
 * `parity hub`: the migration on a phone, and the same thing as an MCP server.
 *
 * Why a new server and not the `packages/cockpit` daemon. That daemon is a Bun
 * script behind a private, un-published React app, so a user who installed the
 * CLI does not have it; and it is deliberately unauthenticated and loopback
 * only. `parity cockpit` (src/server/) is the one that ships — but it proxies
 * arbitrary URLs and can run jobs, which is exactly what must not sit behind a
 * LAN port. The hub reuses what is worth reusing (the events tail idea, the
 * MCP tool set, `pairRuns`) and has no route that starts a run, opens a PR or
 * edits the plan.
 *
 * The page is the `packages/cockpit` React app, built into `dist/cockpit` next
 * to `cli.js` by the parity build. It was written against the local cockpit and
 * its daemon, so the hub answers the READ routes it calls (reusing
 * `cockpit-api.ts`, the same projections `parity cockpit` serves) and nothing
 * else: no jobs, no headless-claude tasks, no plan edits, no PRs. Those routes
 * 404 and the app already degrades on that. The vanilla page stays at `/lite`.
 * `/proxy` (the compare panes) is the one place the cockpit's behaviour had to
 * be narrowed: it fetches only the prod and candidate hosts.
 *
 * Auth. Loopback with no token is open (same trust as the cockpit). Any other
 * host REQUIRES a token and refuses to start without one. Browsers present it
 * once as `?token=`, which becomes an HttpOnly SameSite=Strict cookie holding a
 * hash of it; MCP clients send `Authorization: Bearer`. Comparisons hash both
 * sides first so they are constant-time and length-blind. No CORS headers are
 * ever sent: the page is same-origin, and a wildcard here would let any site
 * the owner visits read their migration from the LAN.
 */

const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const COOKIE = "parity_hub";
const MAX_BODY = 256 * 1024;

export interface HubOptions {
  /** `<target>/.parity` */
  dir: string;
  output?: string;
  host?: string;
  port?: number;
  token?: string;
  /** Production URL for the side-by-side panes (default: migration.json `source.prodUrl`). */
  prodUrl?: string;
  /** Candidate URL for the side-by-side panes. */
  candUrl?: string;
  /** Directory holding the built cockpit app (default: next to the bundle; "" = none, serve /lite at /). */
  uiDir?: string;
}

/** Where `scripts/postbuild.ts` puts the cockpit: beside `cli.js`; from `src/` it is `../../dist`. */
function defaultUiDir(): string | null {
  const here = dirname(fileURLToPath(import.meta.url));
  return (
    [join(here, "cockpit"), join(here, "..", "..", "dist", "cockpit")].find((d) =>
      existsSync(join(d, "index.html")),
    ) ?? null
  );
}

const STATIC_MIME: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ico": "image/x-icon",
  ".map": "application/json",
};

/** `host[:port]` of a URL, or null when it is not one. */
function hostOf(u?: string | null): string | null {
  try {
    return u ? new URL(u).host : null;
  } catch {
    return null;
  }
}

export const isLoopback = (host: string) =>
  host === "127.0.0.1" || host === "localhost" || host === "::1" || host.startsWith("127.");

const sha = (s: string) => createHash("sha256").update(s).digest();
const safeEq = (a: string, b: string) => timingSafeEqual(sha(a), sha(b));

function cookieOf(req: IncomingMessage, name: string): string | null {
  for (const part of (req.headers.cookie ?? "").split(";")) {
    const i = part.indexOf("=");
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

function send(
  res: ServerResponse,
  status: number,
  body: string,
  type = "application/json",
  extra: Record<string, string> = {},
) {
  res.writeHead(status, {
    "content-type": `${type}; charset=utf-8`,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "x-frame-options": "DENY",
    ...extra,
  });
  res.end(body);
}
const sendJson = (
  res: ServerResponse,
  status: number,
  value: unknown,
  extra?: Record<string, string>,
) => send(res, status, JSON.stringify(value), "application/json", extra);

async function readBody(req: IncomingMessage): Promise<string> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const PAGE_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
// The React app: bundled script/style files of its own, fonts, and the compare panes' iframes.
const APP_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'none'";

export async function startHub(opts: HubOptions): Promise<ServerHandle & { token?: string }> {
  const host = opts.host ?? "127.0.0.1";
  const token = opts.token?.trim() || undefined;
  if (!isLoopback(host) && !token) {
    throw new Error(
      `refusing to bind ${host} without a token — it serves the migration and takes tasks. Pass --token <t> or set PARITY_HUB_TOKEN (e.g. openssl rand -hex 16).`,
    );
  }
  if (!dirExists(opts.dir)) throw new Error(`no such directory: ${opts.dir}`);

  const readState = (): { source?: { prodUrl?: string } } | null => {
    try {
      return JSON.parse(readFileSync(join(opts.dir, "migration.json"), "utf8"));
    } catch {
      return null;
    }
  };
  const output = opts.output ?? join(opts.dir, "parity-output");
  const ctx = { planDir: opts.dir, output };
  const prodUrl = opts.prodUrl ?? readState()?.source?.prodUrl;
  const cockpitCtx: CockpitContext = {
    planDir: opts.dir,
    output,
    benchDir: join(output, "bench"),
    prodUrl,
    candUrl: opts.candUrl,
  };
  // The ONLY hosts /proxy will fetch. Assets on other hosts load straight from the
  // browser (the proxy injects `<base href>` and only reroutes the page's own origin).
  const proxyHosts = new Set([hostOf(prodUrl), hostOf(opts.candUrl)].filter((h): h is string => !!h));
  const uiDir = opts.uiDir ?? defaultUiDir();

  const serveApp = (res: ServerResponse, path: string): boolean => {
    if (!uiDir) return false;
    const rel = path === "/" || path === "/index.html" ? "index.html" : normalize(path).replace(/^[/\\]+/, "");
    const file = resolve(uiDir, rel);
    if (!file.startsWith(resolve(uiDir) + sep)) return false;
    if (!existsSync(file) || !statSync(file).isFile()) return false;
    const type = STATIC_MIME[extname(file).toLowerCase()];
    if (!type) return false;
    res.writeHead(200, {
      "content-type": type.startsWith("text/") ? `${type}; charset=utf-8` : type,
      // Hashed bundles never change; the shell and everything else must not go stale.
      "cache-control": rel.startsWith("assets/") ? "private, max-age=31536000, immutable" : "no-store",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      ...(rel === "index.html" ? { "content-security-policy": APP_CSP } : {}),
    });
    res.end(readFileSync(file));
    return true;
  };
  const version = getPackageVersion();
  const rpcOpts = (via: "web" | "mcp") => ({
    tools: hubTools(ctx, via),
    serverInfo: { name: "parity-hub", version },
    allowWrites: false,
    protocolVersions: SUPPORTED_PROTOCOLS,
    resources: [
      {
        uri: HUB_UI_URI,
        name: "Parity hub",
        description: "The run on one page: state, agents, events, questions, owner tasks.",
        mimeType: HUB_UI_MIME,
        text: () => HUB_HTML,
        // No csp: the view needs no network, the host's default (everything off) is right.
        _meta: { ui: { prefersBorder: false } },
      },
    ],
  });

  const hostOk = (req: IncomingMessage) => {
    // Without a token the only defence against DNS rebinding is the Host header.
    if (token) return true;
    const h = (req.headers.host ?? "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
    return isLoopback(h);
  };
  const originOk = (req: IncomingMessage) => {
    const o = req.headers.origin;
    if (!o) return true;
    try {
      return new URL(o).host === req.headers.host;
    } catch {
      return false;
    }
  };
  const authed = (req: IncomingMessage) => {
    if (!token) return true;
    const m = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "");
    if (m?.[1] && safeEq(m[1].trim(), token)) return true;
    const c = cookieOf(req, COOKIE);
    return c !== null && safeEq(c, sha(token).toString("hex"));
  };

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://hub");
    const path = url.pathname;
    if (!hostOk(req)) return sendJson(res, 403, { error: "bad Host header" });
    if (!originOk(req)) return sendJson(res, 403, { error: "cross-origin request refused" });

    if (path === "/manifest.webmanifest") {
      return send(
        res,
        200,
        JSON.stringify({
          name: "parity hub",
          short_name: "parity",
          start_url: "/",
          display: "standalone",
          background_color: "#0d1117",
          theme_color: "#0d1117",
        }),
        "application/manifest+json",
      );
    }

    // `?token=` once: trade it for the cookie and drop it from the URL.
    const q = url.searchParams.get("token");
    if (
      token &&
      q !== null &&
      req.method === "GET" &&
      (path === "/" || path === "/index.html" || path === "/lite")
    ) {
      if (!safeEq(q, token)) return send(res, 401, "bad token", "text/plain");
      return void res
        .writeHead(302, {
          location: path === "/lite" ? "/lite" : "/",
          "set-cookie": `${COOKIE}=${sha(token).toString("hex")}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`,
          "cache-control": "no-store",
        })
        .end();
    }

    if (!authed(req)) {
      return send(
        res,
        401,
        path === "/mcp" || path.startsWith("/api/")
          ? JSON.stringify({ error: "unauthorized" })
          : "unauthorized — open the URL with ?token=<token> once",
        path === "/mcp" || path.startsWith("/api/") ? "application/json" : "text/plain",
        path === "/mcp" ? { "www-authenticate": 'Bearer realm="parity-hub"' } : {},
      );
    }

    if (path === "/lite" || ((path === "/" || path === "/index.html") && !uiDir)) {
      if (req.method !== "GET") return sendJson(res, 405, { error: "GET only" }, { allow: "GET" });
      return send(res, 200, HUB_HTML, "text/html", { "content-security-policy": PAGE_CSP });
    }

    if (path === "/mcp") return mcp(req, res);

    if (req.method === "GET" || req.method === "HEAD") {
      if (serveApp(res, path)) return;
      const r = readRoute(path, url.searchParams);
      if (r) return sendJson(res, r.status, r.body);
      if (path === "/api/plan/component/shot") {
        const buf = componentShot(opts.dir, url.searchParams.get("name") ?? "");
        if (!buf) return sendJson(res, 404, { error: "no captured screenshot" });
        return void res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" }).end(buf);
      }
    }

    // A saved shot, by the name `/api/shot` returned. Nothing else under hub-shots is reachable.
    const shotName = /^\/hub-shots\/(s-[\w-]+\.png)$/.exec(path)?.[1];
    if (shotName && (req.method === "GET" || req.method === "HEAD")) {
      const f = join(opts.dir, "hub-shots", shotName);
      if (!existsSync(f)) return sendJson(res, 404, { error: "no such shot" });
      return void res
        .writeHead(200, { "content-type": "image/png", "cache-control": "no-store" })
        .end(readFileSync(f));
    }

    if (path === "/api/shot" && req.method === "POST") return shot(req, res);

    // The compare panes. Fetches the prod and candidate hosts and nothing else, and never
    // forwards the hub's own credentials (cookie, bearer) to them.
    if (path === "/proxy") {
      const target = url.searchParams.get("url");
      if (!target) return send(res, 400, "missing ?url=", "text/plain");
      req.headers.cookie = undefined;
      req.headers.authorization = undefined;
      return proxyRequest(req, res, target, {
        forceMobile: url.searchParams.get("viewport") === "mobile",
        allowHost: (h) => proxyHosts.has(h),
      });
    }

    if (path.startsWith("/api/tool/") && req.method === "POST") {
      // A non-simple content type forces a CORS preflight, which nothing here answers.
      if (!/^application\/json/i.test(req.headers["content-type"] ?? "")) {
        return sendJson(res, 415, { error: "content-type must be application/json" });
      }
      let args: unknown = {};
      try {
        args = JSON.parse((await readBody(req)) || "{}");
      } catch {
        return sendJson(res, 400, { error: "invalid JSON" });
      }
      const r = await dispatch(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: decodeURIComponent(path.slice(10)),
            arguments: args as Record<string, unknown>,
          },
        },
        rpcOpts("web"),
      );
      if (r?.error) return sendJson(res, 404, { error: r.error.message });
      return sendJson(res, 200, r?.result);
    }

    if (path.startsWith("/api/rounds/") && req.method === "GET") {
      const t = roundText(opts.dir, decodeURIComponent(path.slice(12)));
      return t === null
        ? sendJson(res, 404, { error: "no such round file" })
        : send(res, 200, t, "text/markdown");
    }

    // `/events` is the path the cockpit app subscribes to; `/api/stream` the lite page.
    if ((path === "/api/stream" || path === "/events") && req.method === "GET") {
      return stream(req, res);
    }

    sendJson(res, 404, { error: "not found" });
  };

  /** The cockpit app's read routes. Null = not a hub route (it 404s, writes included). */
  function readRoute(path: string, params: URLSearchParams) {
    switch (path) {
      case "/api/context":
        // Not cockpitApi's: that one tells the client the server's filesystem paths.
        return {
          status: 200,
          body: {
            prodUrl: prodUrl ?? null,
            candUrl: opts.candUrl ?? null,
            hasPlan: existsSync(join(opts.dir, "migration-plan.json")),
          },
        };
      case "/api/overview": {
        const o = migrationOverview(opts.dir);
        return o
          ? { status: 200, body: o }
          : { status: 404, body: { error: "no migration.json or plan in this dir" } };
      }
      case "/api/hub":
        return { status: 200, body: hubOverview(opts.dir, output) };
      case "/api/events":
        return { status: 200, body: eventsBackfill(opts.dir) };
      case "/api/embeddable":
        // Always the proxy: the panes must come through the allow-listed route.
        return { status: 200, body: { embed: false } };
      case "/api/plan/component": {
        const c = componentDetail(opts.dir, params.get("name") ?? "");
        return c
          ? { status: 200, body: c }
          : { status: 404, body: { error: `no component "${params.get("name")}"` } };
      }
      case "/api/state":
      case "/api/plan":
      case "/api/board":
      case "/api/page":
      case "/api/components":
      case "/api/runs":
      case "/api/run":
      case "/api/bench":
      case "/api/bench/result":
        return cockpitApi(path, params, cockpitCtx);
      default:
        return null;
    }
  }

  /**
   * The one write that is not an append to a file the loop reads: a screenshot of the spot, so an
   * owner task can point at it. It drives a headless browser, so it takes only URLs on the proxy's
   * allow-list, a bounded selector and a known viewport, and writes only `hub-shots/s-*.png`.
   */
  async function shot(req: IncomingMessage, res: ServerResponse) {
    if (!/^application\/json/i.test(req.headers["content-type"] ?? "")) {
      return sendJson(res, 415, { error: "content-type must be application/json" });
    }
    let body: Record<string, Record<string, unknown> | string | undefined>;
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch {
      return sendJson(res, 400, { error: "invalid JSON" });
    }
    const side = (k: "prod" | "cand") => {
      const v = body[k];
      if (!v || typeof v !== "object" || typeof v.url !== "string") return null;
      if (!proxyHosts.has(hostOf(v.url) ?? "")) return null;
      const sel = typeof v.selector === "string" ? v.selector.slice(0, 500) : undefined;
      return { url: v.url, selector: sel || undefined };
    };
    const prod = side("prod");
    const cand = side("cand");
    const viewport = SHOT_VIEWPORTS.find((v) => v === body.viewport) as ShotViewport | undefined;
    if (!prod || !cand || !viewport) {
      return sendJson(res, 400, { error: "need prod and cand urls on the configured hosts and a viewport" });
    }
    try {
      const id = `s-${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
      const screenshot = await shootPair(opts.dir, id, { prod, cand }, viewport);
      return sendJson(res, 200, { screenshot });
    } catch (e) {
      return sendJson(res, 502, { error: `could not take the screenshot: ${(e as Error).message}` });
    }
  }

  async function mcp(req: IncomingMessage, res: ServerResponse) {
    // Stateless Streamable HTTP: JSON responses, no session id, no server-
    // initiated stream — the spec lets a server answer GET with 405 for that.
    if (req.method !== "POST") return sendJson(res, 405, { error: "POST only" }, { allow: "POST" });
    const pv = req.headers["mcp-protocol-version"];
    if (typeof pv === "string" && !SUPPORTED_PROTOCOLS.includes(pv)) {
      return sendJson(res, 400, { error: `unsupported MCP-Protocol-Version ${pv}` });
    }
    let body: string;
    try {
      body = await readBody(req);
    } catch (e) {
      return sendJson(res, 413, { error: (e as Error).message });
    }
    const parsed = parseLine(body);
    if (!parsed) return sendJson(res, 400, { error: "empty body" });
    if ("res" in parsed) return sendJson(res, 400, parsed.res);
    const out: JsonRpcResponse | null = await dispatch(parsed.req, rpcOpts("mcp"));
    if (!out) return void res.writeHead(202, { "cache-control": "no-store" }).end();
    sendJson(res, 200, out);
  }

  function stream(req: IncomingMessage, res: ServerResponse) {
    const file = join(opts.dir, "events.jsonl");
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
    res.write(": hello\n\n");
    const size = () => {
      try {
        return statSync(file).size;
      } catch {
        return 0;
      }
    };
    let offset = size();
    let carry = "";
    const poll = setInterval(() => {
      const now = size();
      if (now < offset) {
        offset = 0; // truncated or rotated
        carry = "";
      }
      if (now === offset) return;
      const fd = openSync(file, "r");
      try {
        const buf = Buffer.alloc(Math.min(now - offset, 1 << 20));
        const n = readSync(fd, buf, 0, buf.length, offset);
        offset += n;
        const lines = (carry + buf.subarray(0, n).toString("utf8")).split("\n");
        carry = lines.pop() ?? "";
        for (const l of lines) if (l.trim()) res.write(`data: ${l}\n\n`);
      } finally {
        closeSync(fd);
      }
    }, 1000);
    const beat = setInterval(() => res.write(": ping\n\n"), 15000);
    req.on("close", () => {
      clearInterval(poll);
      clearInterval(beat);
    });
  }

  const server = createServer((req, res) => {
    handle(req, res).catch((err) => {
      try {
        sendJson(res, 500, { error: (err as Error).message });
      } catch {
        /* response already started */
      }
    });
  });
  await new Promise<void>((ready, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 4400, host, () => ready());
  });
  const addr = server.address() as AddressInfo;
  return {
    port: addr.port,
    url: `http://${host.includes(":") ? `[${host}]` : host}:${addr.port}`,
    token,
    close: () =>
      new Promise<void>((done) => {
        server.closeAllConnections();
        server.close(() => done());
      }),
  };
}
