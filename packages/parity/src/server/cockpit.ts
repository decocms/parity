import { readFileSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { dirname, join, resolve } from "node:path";
import {
  componentDetail,
  componentShot,
  lastJob,
  migrationOverview,
  setComponent,
  setComponentSelector,
  setPage,
  startReindex,
} from "./cockpit-actions.ts";
import { type CockpitContext, cockpitApi } from "./cockpit-api.ts";
import { COCKPIT_HTML } from "./cockpit-html.ts";
import { detectSettings, getSettings, saveSettings } from "./cockpit-settings.ts";
import {
  type TaskNote,
  autoMergePrs,
  autoOpenPrs,
  createTask,
  listTasks,
  openPr,
  prPlan,
  readTask,
  retryTask,
  stopTask,
  taskShot,
  validTaskId,
} from "./cockpit-tasks.ts";
import { type ServerHandle, proxyRequest } from "./proxy-server.ts";

/**
 * The cockpit server: three views over artifacts already on disk.
 *
 * Bound to 127.0.0.1 and unauthenticated, because it reads a client's repo and
 * proxies arbitrary URLs with `X-Frame-Options` stripped. That combination is
 * fine on a loopback socket for the person running the migration and is not
 * something to expose; `--host` exists but says so.
 */
export async function startCockpit(
  ctx: CockpitContext,
  opts: { port?: number; host?: string } = {},
): Promise<ServerHandle> {
  const server = createServer((req, res) => {
    handle(req, res, ctx).catch((err) => {
      try {
        res.statusCode = 500;
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ error: (err as Error).message }));
      } catch {
        /* response already sent */
      }
    });
  });

  // Done tasks without a PR get one (the reviewer's standing instruction).
  const sweep = () => {
    try {
      autoOpenPrs(ctx.planDir);
      autoMergePrs(ctx.planDir);
    } catch {
      /* a broken task dir must not stop the server */
    }
  };
  const tick = setInterval(sweep, 30_000);
  tick.unref();
  setTimeout(sweep, 5_000).unref();

  await new Promise<void>((ready, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 0, opts.host ?? "127.0.0.1", () => ready());
  });

  const addr = server.address() as AddressInfo | string | null;
  const port = typeof addr === "object" && addr ? addr.port : 0;
  const host = opts.host ?? "127.0.0.1";
  return {
    port,
    url: `http://${host}:${port}/`,
    close: () =>
      new Promise<void>((done) => {
        try {
          server.closeAllConnections?.();
          server.closeIdleConnections?.();
        } catch {
          /* older node */
        }
        clearInterval(tick);
        server.close(() => done());
        setTimeout(() => done(), 1_000);
      }),
  };
}

async function handle(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: CockpitContext,
): Promise<void> {
  const url = new URL(req.url ?? "/", "http://placeholder");
  const path = decodeURIComponent(url.pathname);

  if (path.startsWith("/api/tasks")) return tasks(req, res, path, ctx);
  if (
    path === "/api/overview" ||
    path === "/api/settings" ||
    path.startsWith("/api/plan/") ||
    path === "/api/reindex" ||
    path.startsWith("/api/jobs/")
  ) {
    return actions(req, res, path, ctx);
  }

  const api = cockpitApi(path, url.searchParams, ctx);
  if (api) {
    res.statusCode = api.status;
    res.setHeader("content-type", "application/json; charset=utf-8");
    // The views re-fetch on every tab switch and read live files; a cached
    // board is worse than a slow one.
    res.setHeader("cache-control", "no-store");
    res.end(JSON.stringify(api.body));
    return;
  }

  // Same proxy the report's side-by-side tab uses — one implementation of
  // "strip X-Frame-Options and CSP", not two.
  if (path === "/proxy") {
    const target = url.searchParams.get("url");
    if (!target) {
      res.statusCode = 400;
      res.end("missing ?url=");
      return;
    }
    return proxyRequest(req, res, target, {
      forceMobile: url.searchParams.get("viewport") === "mobile",
    });
  }

  if (path === "/" || path === "/index.html") {
    res.statusCode = 200;
    res.setHeader("content-type", "text/html; charset=utf-8");
    res.setHeader("cache-control", "no-store");
    res.end(COCKPIT_HTML);
    return;
  }

  res.statusCode = 404;
  res.setHeader("content-type", "application/json");
  res.end(JSON.stringify({ error: `no route ${path}` }));
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
}

/**
 * The one write path: a POST here starts a headless agent run in the client's
 * repo. So it takes JSON only — a cross-site form cannot send that without a
 * preflight nobody answers — and only from this server's own origin.
 */
async function tasks(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  ctx: CockpitContext,
): Promise<void> {
  const retry = path.match(/^\/api\/tasks\/([\w-]+)\/retry$/);
  const stop = path.match(/^\/api\/tasks\/([\w-]+)\/stop$/);
  const pr = path.match(/^\/api\/tasks\/([\w-]+)\/pr$/);
  if (pr) {
    if (!validTaskId(pr[1] as string)) return json(res, 400, { error: "bad task id" });
    if (req.method === "GET") {
      try {
        return json(res, 200, prPlan(ctx.planDir, pr[1] as string));
      } catch (err) {
        return json(res, 409, { error: (err as Error).message });
      }
    }
    const body = await jsonBody(req, res);
    if (!body) return;
    // The one outward action: it must say it means it.
    if (body.confirm !== true) return json(res, 400, { error: "confirm: true is required" });
    try {
      const base = typeof body.base === "string" && body.base ? body.base : undefined;
      return json(res, 201, openPr(ctx.planDir, pr[1] as string, base));
    } catch (err) {
      return json(res, 409, { error: (err as Error).message });
    }
  }
  if (stop && req.method === "POST") {
    const body = await jsonBody(req, res);
    if (!body) return;
    if (!validTaskId(stop[1] as string)) return json(res, 400, { error: "bad task id" });
    try {
      return json(res, 200, stopTask(ctx.planDir, stop[1] as string));
    } catch (err) {
      return json(res, 404, { error: (err as Error).message });
    }
  }
  if ((path === "/api/tasks" || retry) && req.method === "POST") {
    const origin = req.headers.origin;
    if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) {
      return json(res, 403, { error: "cross-origin" });
    }
    if (!String(req.headers["content-type"] ?? "").includes("application/json")) {
      return json(res, 415, { error: "application/json only" });
    }
    let raw = "";
    for await (const c of req) {
      raw += c;
      if (raw.length > 64_000) return json(res, 413, { error: "too large" });
    }
    if (retry) {
      if (!validTaskId(retry[1] as string)) return json(res, 400, { error: "bad task id" });
      let body: { note?: unknown } = {};
      try {
        body = raw ? JSON.parse(raw) : {};
      } catch {
        return json(res, 400, { error: "bad json" });
      }
      try {
        const note =
          typeof body.note === "string" && body.note.trim() ? body.note.trim() : undefined;
        return json(res, 202, retryTask(ctx.planDir, retry[1] as string, note));
      } catch (err) {
        return json(res, 409, { error: (err as Error).message });
      }
    }
    let note: TaskNote;
    try {
      note = JSON.parse(raw);
    } catch {
      return json(res, 400, { error: "bad json" });
    }
    if (!note?.text?.trim() || !note.selector || !note.page || !note.prodUrl || !note.candUrl) {
      return json(res, 400, { error: "text, selector, page, prodUrl and candUrl are required" });
    }
    return json(res, 201, await createTask(ctx.planDir, note));
  }
  if (path === "/api/tasks") return json(res, 200, listTasks(ctx.planDir));

  const shot = path.match(/^\/api\/tasks\/([\w-]+)\/(prod|cand)\.png$/);
  if (shot) {
    const buf = taskShot(ctx.planDir, shot[1] as string, shot[2] as string);
    if (!buf) return json(res, 404, { error: "no screenshot" });
    res.statusCode = 200;
    res.setHeader("content-type", "image/png");
    res.setHeader("cache-control", "no-store");
    res.end(buf);
    return;
  }
  const one = path.match(/^\/api\/tasks\/([\w-]+)$/);
  if (one && validTaskId(one[1] as string)) {
    const t = readTask(ctx.planDir, one[1] as string);
    return t ? json(res, 200, t) : json(res, 404, { error: "no such task" });
  }
  return json(res, 404, { error: `no route ${path}` });
}

/**
 * Every write takes JSON only — a cross-site form cannot send that without a
 * preflight nobody answers — and only from this server's own origin.
 * Returns the parsed body, or null after answering the error itself.
 */
async function jsonBody(
  req: IncomingMessage,
  res: ServerResponse,
): Promise<Record<string, unknown> | null> {
  const origin = req.headers.origin;
  if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) {
    json(res, 403, { error: "cross-origin" });
    return null;
  }
  if (!String(req.headers["content-type"] ?? "").includes("application/json")) {
    json(res, 415, { error: "application/json only" });
    return null;
  }
  let raw = "";
  for await (const c of req) {
    raw += c;
    if (raw.length > 64_000) {
      json(res, 413, { error: "too large" });
      return null;
    }
  }
  try {
    const v = raw ? JSON.parse(raw) : {};
    return v && typeof v === "object" ? v : {};
  } catch {
    json(res, 400, { error: "bad json" });
    return null;
  }
}

/** The overview's reads and the plan decisions a person makes in the UI. */
async function actions(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  ctx: CockpitContext,
): Promise<void> {
  if (path === "/api/settings") {
    const repoDir = targetDirOf(ctx.planDir);
    if (req.method === "GET") {
      return json(res, 200, {
        current: getSettings(ctx.planDir),
        detected: detectSettings(repoDir),
      });
    }
    const body = await jsonBody(req, res);
    if (!body) return;
    const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
    try {
      return json(
        res,
        200,
        saveSettings(ctx.planDir, {
          githubUser: str(body.githubUser),
          prBase: str(body.prBase),
          cutFrom: str(body.cutFrom),
        }),
      );
    } catch (err) {
      return json(res, 400, { error: (err as Error).message });
    }
  }
  if (path === "/api/overview" && req.method === "GET") {
    const o = migrationOverview(ctx.planDir);
    return o
      ? json(res, 200, o)
      : json(res, 404, { error: "no migration.json or plan in this dir" });
  }
  if (path === "/api/jobs/reindex" && req.method === "GET")
    return json(res, 200, lastJob(ctx.planDir, "reindex"));
  const q = new URL(req.url ?? "/", "http://x").searchParams;
  if (path === "/api/plan/component" && req.method === "GET") {
    const c = componentDetail(ctx.planDir, q.get("name") ?? "");
    return c ? json(res, 200, c) : json(res, 404, { error: `no component "${q.get("name")}"` });
  }
  if (path === "/api/plan/component/shot" && req.method === "GET") {
    const buf = componentShot(ctx.planDir, q.get("name") ?? "");
    if (!buf) return json(res, 404, { error: "no captured screenshot" });
    res.statusCode = 200;
    res.setHeader("content-type", "image/png");
    res.setHeader("cache-control", "no-store");
    res.end(buf);
    return;
  }
  if (req.method !== "POST") return json(res, 405, { error: "POST only" });
  const body = await jsonBody(req, res);
  if (!body) return;
  try {
    if (path === "/api/plan/component") {
      return json(
        res,
        200,
        setComponent(ctx.planDir, String(body.name ?? ""), String(body.status ?? ""), {
          note: typeof body.note === "string" ? body.note : undefined,
          url: typeof body.url === "string" ? body.url : undefined,
          design: typeof body.design === "string" ? body.design : undefined,
        }),
      );
    }
    if (path === "/api/plan/component/selector") {
      return json(
        res,
        200,
        setComponentSelector(ctx.planDir, String(body.name ?? ""), String(body.selector ?? "")),
      );
    }
    if (path === "/api/plan/page") {
      return json(
        res,
        200,
        setPage(ctx.planDir, String(body.path ?? ""), String(body.status ?? "")),
      );
    }
    if (path === "/api/reindex") return json(res, 202, startReindex(ctx.planDir));
  } catch (err) {
    return json(res, 409, { error: (err as Error).message });
  }
  return json(res, 404, { error: `no route ${path}` });
}

/** The target repo a plan dir belongs to: migration.json's target.dir, else its parent. */
function targetDirOf(planDir: string): string {
  try {
    const st = JSON.parse(readFileSync(join(planDir, "migration.json"), "utf8"));
    if (typeof st?.target?.dir === "string") return st.target.dir;
  } catch {
    /* fall through */
  }
  return dirname(resolve(planDir));
}
