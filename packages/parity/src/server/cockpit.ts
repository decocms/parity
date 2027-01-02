import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join, resolve } from "node:path";
import {
  lastJob,
  setComponent,
  setComponentSelector,
  setPage,
  startReindex,
} from "./cockpit-actions.ts";
import { decideApp } from "../migrate/app-decisions.ts";
import { waiveCoverage } from "../migrate/coverage.ts";
import { EVIDENCE_MAX_BYTES, ITEM_STATUSES, type ItemStatus, recordItem } from "../qa/checklist.ts";
import type { CockpitContext } from "./cockpit-api.ts";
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

/**
 * The cockpit's write routes. They have no server of their own: the hub
 * (`hub-migration.ts`) mounts them when it is started as `parity cockpit` —
 * loopback, one migration — and `parity hub` never does. The hub may sit behind
 * a LAN port or a tunnel, and these start headless agents in the client's repo,
 * edit the plan and open PRs.
 *
 * Only the writes and the reads that exist for them (the task list and its
 * shots, settings, job state) live here; every read the React app shares with
 * the hub is the hub's, so the two commands cannot drift apart on what a board
 * or a card says. Returns false when the path is not one of these.
 */
export async function cockpitWriteRoute(
  req: IncomingMessage,
  res: ServerResponse,
  path: string,
  ctx: CockpitContext,
): Promise<boolean> {
  if (path.startsWith("/api/tasks")) {
    await tasks(req, res, path, ctx);
    return true;
  }
  if (path === "/api/qa/checklist/record" && req.method === "POST") {
    await manualRecord(req, res, ctx);
    return true;
  }
  const planWrite =
    req.method === "POST" &&
    (path === "/api/plan/component" ||
      path === "/api/plan/component/selector" ||
      path === "/api/plan/page" ||
      path === "/api/coverage/waive" ||
      path === "/api/inventory/app" ||
      path === "/api/reindex");
  if (planWrite || path === "/api/settings" || path.startsWith("/api/jobs/")) {
    await actions(req, res, path, ctx);
    return true;
  }
  return false;
}

/**
 * Done tasks without a PR get one (the reviewer's standing instruction). It
 * opens and merges PRs, so it runs only where the write routes are mounted.
 */
export function startPrSweep(planDir: string): () => void {
  const sweep = () => {
    try {
      autoOpenPrs(planDir);
      autoMergePrs(planDir);
    } catch {
      /* a broken task dir must not stop the server */
    }
  };
  const tick = setInterval(sweep, 30_000);
  tick.unref();
  const first = setTimeout(sweep, 5_000);
  first.unref();
  return () => {
    clearInterval(tick);
    clearTimeout(first);
  };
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

/** Settings, the re-index job, and the plan decisions a person makes in the UI. */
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
  if (path === "/api/jobs/reindex" && req.method === "GET")
    return json(res, 200, lastJob(ctx.planDir, "reindex"));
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
    // The loopback cockpit is the owner at their own machine: never `delegated`.
    if (path === "/api/coverage/waive") {
      return json(
        res,
        200,
        waiveCoverage(ctx.planDir, String(body.path ?? ""), {
          why: String(body.reason ?? ""),
          delegated: false,
          by: "cockpit",
        }),
      );
    }
    // An app's decision (#1067), the owner's like a waiver: never `delegated` from here.
    if (path === "/api/inventory/app") {
      return json(
        res,
        200,
        decideApp(ctx.planDir, String(body.app ?? ""), String(body.decision ?? ""), {
          why: typeof body.reason === "string" ? body.reason : undefined,
          how: typeof body.how === "string" ? body.how : undefined,
          delegated: false,
          by: "cockpit",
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

/**
 * `POST /api/qa/checklist/record` `{ id, status, note?, by?, evidence?: [{ name, data (base64), side? }] }` —
 * a person's verdict on a QA checklist item, photos included. Its own body reader: the plan
 * writes cap JSON at 64 KB and a phone photo is megabytes. Same origin and content-type rules.
 */
async function manualRecord(req: IncomingMessage, res: ServerResponse, ctx: CockpitContext): Promise<void> {
  const origin = req.headers.origin;
  if (origin && !/^https?:\/\/(127\.0\.0\.1|localhost)(:\d+)?$/.test(origin)) return json(res, 403, { error: "cross-origin" });
  if (!String(req.headers["content-type"] ?? "").includes("application/json")) return json(res, 415, { error: "application/json only" });
  // base64 is 4/3 of the bytes; three files at the per-file cap, plus the JSON around them.
  const cap = Math.ceil((EVIDENCE_MAX_BYTES * 3 * 4) / 3) + 64_000;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > cap) return json(res, 413, { error: "too large: at most 3 files of 20 MB" });
    chunks.push(c as Buffer);
  }
  let body: Record<string, unknown>;
  try {
    body = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    return json(res, 400, { error: "invalid JSON" });
  }
  const id = typeof body.id === "string" ? body.id : "";
  const status = body.status as ItemStatus;
  if (!id || !ITEM_STATUSES.includes(status)) return json(res, 400, { error: `id and status (${ITEM_STATUSES.join(", ")}) are required` });
  const files = Array.isArray(body.evidence) ? (body.evidence as Array<Record<string, unknown>>) : [];
  if (files.length > 3) return json(res, 400, { error: "at most 3 files per record" });
  try {
    const c = recordItem(ctx.planDir, id, {
      status,
      note: typeof body.note === "string" ? body.note : undefined,
      by: typeof body.by === "string" ? body.by : "cockpit",
      evidence: files.map((f) => ({
        name: String(f.name ?? ""),
        bytes: Buffer.from(String(f.data ?? ""), "base64"),
        ...(f.side === "prod" || f.side === "cand" || f.side === "device" ? { side: f.side } : {}),
      })),
    });
    return json(res, 200, c);
  } catch (err) {
    return json(res, 400, { error: (err as Error).message });
  }
}
