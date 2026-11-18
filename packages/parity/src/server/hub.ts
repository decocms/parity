import { createHash, timingSafeEqual } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { dirExists } from "../hub/data.ts";
import { HUB_UI_MIME, HUB_UI_URI, hubTools } from "../hub/tools.ts";
import { HUB_HTML } from "../hub/ui.ts";
import { type JsonRpcResponse, type ToolDef, dispatch, fail, json, parseLine } from "../mcp/rpc.ts";
import { getPackageVersion } from "../util/version.ts";
import {
  type LocalSource,
  type Migration,
  type RemoteSource,
  isRemote,
  localMigration,
  remoteMigration,
} from "./hub-migration.ts";
import { readBody, send, sendJson } from "./hub-util.ts";
import type { ServerHandle } from "./proxy-server.ts";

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
 *
 * Several migrations. The hub serves one or many: each is a `Migration` (local `.parity/`, or
 * another hub reached over its own authenticated API) and every route that belongs to one lives
 * under `/m/<id>/…`. A single migration is also served unscoped, at `/`, so a one-migration hub
 * is exactly what it was. A remote's token never leaves this process: the browser authenticates
 * to THIS hub, and this hub authenticates to the remote.
 */

const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const COOKIE = "parity_hub";
const ID = /^[a-z0-9][a-z0-9-]{0,40}$/;

export interface HubOptions {
  /** `<target>/.parity` — one migration, served unscoped. Ignored when `migrations` is given. */
  dir?: string;
  /** Several: local directories and/or remote hubs. */
  migrations?: Array<LocalSource | RemoteSource>;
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

const PAGE_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
// The React app: bundled script/style files of its own, fonts, and the compare panes' iframes.
const APP_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'none'";

/** Home order: what needs a person first (stopped, waiting on the owner), what is fine last. */
function urgency(c: {
  reachable: boolean;
  runState: { status?: string } | null;
  counts: { openQuestions?: number } | null;
}): number {
  const s = c.runState?.status;
  if (s === "stopped") return 0;
  if ((c.counts?.openQuestions ?? 0) > 0) return 1;
  if (!c.reachable) return 2;
  if (s === "paused") return 3;
  if (s === "waiting") return 4;
  if (s === "running") return 5;
  return 6;
}

function toMigration(s: LocalSource | RemoteSource, version: string): Migration {
  if (!ID.test(s.id)) throw new Error(`migration id "${s.id}" must be lowercase letters, digits and dashes`);
  if (isRemote(s)) {
    if (!/^https?:\/\//.test(s.url)) throw new Error(`remote "${s.id}" needs an http(s) url`);
    return remoteMigration(s);
  }
  if (!dirExists(s.dir)) throw new Error(`no such directory for "${s.id}": ${s.dir}`);
  return localMigration(s, version);
}

export async function startHub(opts: HubOptions): Promise<ServerHandle & { token?: string }> {
  const host = opts.host ?? "127.0.0.1";
  const token = opts.token?.trim() || undefined;
  if (!isLoopback(host) && !token) {
    throw new Error(
      `refusing to bind ${host} without a token — it serves the migration and takes tasks. Pass --token <t> or set PARITY_HUB_TOKEN (e.g. openssl rand -hex 16).`,
    );
  }
  const version = getPackageVersion();
  const sources: Array<LocalSource | RemoteSource> =
    opts.migrations ??
    (opts.dir
      ? [{ id: "default", dir: opts.dir, output: opts.output, prodUrl: opts.prodUrl, candUrl: opts.candUrl }]
      : []);
  if (!sources.length) throw new Error("no migration to serve: pass a directory or --config");
  if (new Set(sources.map((s) => s.id)).size !== sources.length) throw new Error("migration ids must be unique");
  const list = sources.map((s) => toMigration(s, version));
  const byId = new Map(list.map((m) => [m.id, m]));
  const only = list.length === 1 ? (list[0] as Migration) : null;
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

  /** One card per migration, urgent first. Unreachable remotes are cards too, not holes. */
  async function cards() {
    const out = await Promise.all(
      list.map(async (m) => {
        const s = await m.summary();
        const st = (s?.state ?? null) as { phase?: string; round?: number; budget?: unknown } | null;
        return {
          id: m.id,
          name: m.name,
          kind: m.kind,
          reachable: s !== null,
          site: (s?.site as string | null) ?? null,
          state: st,
          runState: (s?.runState ?? null) as { status?: string; reason?: string; lastEventAt?: string } | null,
          scores: ((s?.scores as unknown[]) ?? []).slice(-6),
          phases: s?.phases ?? [],
          counts: (s?.counts ?? null) as { openQuestions?: number; tasks?: Record<string, number> } | null,
          agents: Array.isArray(s?.agents) ? s.agents.length : 0,
        };
      }),
    );
    return out.sort((a, b) => urgency(a) - urgency(b) || a.name.localeCompare(b.name));
  }

  // ---- MCP: the per-migration tools, once, each taking `migration` --------------------------------
  // Schemas come from a throwaway local set (the shapes are the same for every migration);
  // the handlers route to the chosen migration, local or remote.
  const pick = (a: Record<string, unknown>): Migration => {
    if (typeof a.migration === "string" && a.migration) {
      const m = byId.get(a.migration);
      if (!m) throw new Error(`no migration "${a.migration}"; one of: ${[...byId.keys()].join(", ")}`);
      return m;
    }
    if (only) return only;
    throw new Error(`several migrations: pass \`migration\`, one of: ${[...byId.keys()].join(", ")}`);
  };
  const withMigration = (schema: Record<string, unknown>) => ({
    ...schema,
    properties: {
      ...((schema.properties as Record<string, unknown>) ?? {}),
      migration: { type: "string", description: "Migration id (see MIGRATIONS_LIST). Optional when the hub serves one." },
    },
  });
  const mcpTools: ToolDef[] = [
    {
      name: "MIGRATIONS_LIST",
      description:
        "Every migration this hub serves, urgent first: site, phase, round, score, run state (running / waiting / paused / stopped), last event, open questions, owner tasks. Pass an id as `migration` to any other tool.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      handler: async () => json(await cards()),
    },
    ...hubTools({ planDir: "", output: "" }, "mcp").map(
      (t): ToolDef => ({
        ...t,
        inputSchema: withMigration(t.inputSchema),
        handler: async (a) => {
          // The App's first call has no migration: with several, answer with the list to choose from.
          if (t.name === "RUN_OVERVIEW" && !only && typeof a.migration !== "string") {
            return json({ migrations: await cards() });
          }
          try {
            const { migration: _m, ...rest } = a;
            return await pick(a).callTool(t.name, rest);
          } catch (e) {
            return fail((e as Error).message);
          }
        },
      }),
    ),
  ];
  const mcpOpts = {
    tools: mcpTools,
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
        _meta: { ui: { prefersBorder: false } },
      },
    ],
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

    if (path === "/mcp") return mcp(req, res);

    // The list is the hub's own route, never scoped: the app asks for it from `/` and from `/m/<id>/`.
    if (path === "/api/migrations" && req.method === "GET") return sendJson(res, 200, await cards());

    // Scope: `/m/<id>/rest`, or — when there is exactly one migration — the bare path.
    let mig: Migration | null = only;
    let rest = path;
    let scope = "";
    const m = /^\/m\/([^/]+)(\/.*)?$/.exec(path);
    if (m) {
      mig = byId.get(m[1] as string) ?? null;
      if (!mig) return sendJson(res, 404, { error: `no migration "${m[1]}"` });
      if (!m[2]) return void res.writeHead(302, { location: `${path}/`, "cache-control": "no-store" }).end();
      rest = m[2];
      scope = `/m/${m[1]}`;
    }

    const isRoot = rest === "/" || rest === "/index.html";
    if (rest === "/lite" || (isRoot && !uiDir)) {
      if (req.method !== "GET") return sendJson(res, 405, { error: "GET only" }, { allow: "GET" });
      return send(res, 200, HUB_HTML, "text/html", { "content-security-policy": PAGE_CSP });
    }
    if ((req.method === "GET" || req.method === "HEAD") && serveApp(res, rest)) return;
    if (!mig) return sendJson(res, 404, { error: "not found" });
    return mig.route(req, res, rest, url, scope);
  };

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
    const out: JsonRpcResponse | null = await dispatch(parsed.req, mcpOpts);
    if (!out) return void res.writeHead(202, { "cache-control": "no-store" }).end();
    sendJson(res, 200, out);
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
