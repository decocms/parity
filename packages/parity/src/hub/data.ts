import { randomBytes } from "node:crypto";
import { appendFileSync, existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { type MigrationEvent, emitEvent } from "../events.ts";
import { listRuns, loadRun } from "../storage/fs.ts";
import type { TaskContext } from "../task/inbox.ts";
import { pairRuns, parseEvents } from "../timeline/compute.ts";

/**
 * What the hub shows, read straight from `.parity/`.
 *
 * Nothing here is derived from anything but the files the loop already writes
 * (`migration.json`, `events.jsonl`, `rounds/`, `hunt/`, `qa/`,
 * `questions.jsonl`, `inbox.jsonl`). The hub never guesses a state the log does
 * not carry: a task nobody has acknowledged is `sent`, not `queued`.
 *
 * Writes are exactly two appends — the owner's inbox and an answer to a parked
 * question — in the formats the hook and `/parity:decide` already read.
 */

/** No event for this long while the run claims to be going is an alert in itself. */
const STALE_MINUTES = 30;

/**
 * Event types that say the run stopped on its own. After one of these the next
 * thing the loop does is a restart, so it is the last meaningful event that
 * decides — see `runState`.
 */
const STOP_TYPES = new Set(["loop-stop", "run-parked", "paused", "stale-background", "stalled"]);

/** Bookkeeping that follows a stop without meaning the run came back. */
const TAIL_TYPES = new Set(["agent-stop", "agent-backgrounded"]);

/** Hidden from the live feed by default: hundreds a round, none of them a decision. */
const NOISE_TYPES = new Set([
  "work",
  "measure",
  "build",
  "test",
  "check",
  "run",
  "parity",
  "setup",
  "agent-backgrounded",
]);

const readText = (p: string): string | null => {
  try {
    return readFileSync(p, "utf8");
  } catch {
    return null;
  }
};

function readJson<T = Record<string, unknown>>(p: string): T | null {
  const t = readText(p);
  if (t === null) return null;
  try {
    return JSON.parse(t) as T;
  } catch {
    return null;
  }
}

/** Valid JSONL lines only; a torn last line (a writer mid-append) is dropped, not fatal. */
function readJsonl<T = Record<string, unknown>>(p: string): T[] {
  const out: T[] = [];
  for (const line of (readText(p) ?? "").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as T);
    } catch {
      /* torn line */
    }
  }
  return out;
}

function readEvents(dir: string): MigrationEvent[] {
  return parseEvents(readText(join(dir, "events.jsonl")) ?? "").events;
}

/** The newest `limit` events, bookkeeping included — the live board folds its state from them. */
export function eventsBackfill(dir: string, limit = 3000) {
  return readEvents(dir).slice(-limit);
}

export function eventsTail(dir: string, opts: { limit?: number; all?: boolean } = {}) {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
  const all = readEvents(dir);
  const shown = opts.all ? all : all.filter((e) => !NOISE_TYPES.has(e.type));
  return { total: all.length, hidden: all.length - shown.length, events: shown.slice(-limit) };
}

export interface RunState {
  status: "running" | "stale" | "stopped" | "no-events";
  lastEventAt: string | null;
  ageMin: number | null;
  /** Why the alert is up — null while running. */
  reason: string | null;
}

export function runState(events: MigrationEvent[], now = Date.now()): RunState {
  const last = events[events.length - 1];
  if (!last)
    return {
      status: "no-events",
      lastEventAt: null,
      ageMin: null,
      reason: "events.jsonl is empty or missing",
    };
  const ageMin = Math.round((now - Date.parse(last.ts)) / 60000);
  const base = { lastEventAt: last.ts, ageMin };
  const meaningful = [...events].reverse().find((e) => !TAIL_TYPES.has(e.type));
  if (meaningful && STOP_TYPES.has(meaningful.type)) {
    const why = typeof meaningful.reason === "string" ? `: ${meaningful.reason}` : "";
    return { status: "stopped", ...base, reason: `${meaningful.type}${why} (${meaningful.ts})` };
  }
  if (ageMin > STALE_MINUTES) {
    return { status: "stale", ...base, reason: `no event for ${ageMin} min` };
  }
  return { status: "running", ...base, reason: null };
}

const OPEN_RUN_MAX_MIN = 6 * 60;

function runningAgents(events: MigrationEvent[], now = Date.now()) {
  return pairRuns(events)
    .runs.filter((r) => r.stopMs === undefined)
    .map((r) => ({
      agent: r.agent,
      task: r.task.slice(0, 160),
      page: r.page?.slice(0, 80),
      startedAt: new Date(r.startMs).toISOString(),
      ageMin: Math.round((now - r.startMs) / 60000),
      // An agent whose stop was never logged looks identical to one still
      // working; flag the implausible ones instead of showing them as live.
      suspect: (now - r.startMs) / 60000 > OPEN_RUN_MAX_MIN,
    }));
}

// --- questions ------------------------------------------------------------

export interface Question {
  id: string;
  status?: string;
  kind?: string;
  phase?: string;
  question?: string;
  options?: string[];
  applied?: string;
  blocks?: string;
  answer?: string;
  [k: string]: unknown;
}

/** Last line per id wins — the file is append-only and an answer is a later line. */
export function readQuestions(dir: string): Question[] {
  const byId = new Map<string, Question>();
  for (const q of readJsonl<Question>(join(dir, "questions.jsonl"))) {
    if (typeof q.id !== "string") continue;
    byId.set(q.id, { ...byId.get(q.id), ...q });
  }
  return [...byId.values()];
}

const openQuestions = (dir: string) => readQuestions(dir).filter((q) => q.status === "open");

export function answerQuestion(
  dir: string,
  id: string,
  answer: string,
): { ok: true } | { ok: false; error: string } {
  const text = answer.trim();
  if (!id || !text) return { ok: false, error: "id and answer are required" };
  if (text.length > 4000) return { ok: false, error: "answer is longer than 4000 characters" };
  const q = readQuestions(dir).find((x) => x.id === id);
  if (!q) return { ok: false, error: `no question ${id}` };
  if (q.status !== "open")
    return { ok: false, error: `question ${id} is already ${q.status ?? "closed"}` };
  // Same line `/parity:decide` appends; one JSON line is one write(), so a
  // concurrent writer cannot interleave inside it.
  const line = { id, ts: new Date().toISOString(), status: "answered", answer: text, by: "user" };
  appendFileSync(join(dir, "questions.jsonl"), `${JSON.stringify(line)}\n`);
  emitEvent(dir, "question-answered", { id });
  return { ok: true };
}

// --- owner tasks ------------------------------------------------------------

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

/** `t-<ulid>`: 48-bit ms timestamp + 80 random bits, Crockford base32, sortable. */
function newTaskId(now = Date.now()): string {
  let t = "";
  let n = now;
  for (let i = 0; i < 10; i++) {
    t = CROCKFORD[n % 32] + t;
    n = Math.floor(n / 32);
  }
  const rand = randomBytes(10);
  let bits = "";
  for (const b of rand) bits += b.toString(2).padStart(8, "0");
  let r = "";
  for (let i = 0; i < 16; i++) r += CROCKFORD[Number.parseInt(bits.slice(i * 5, i * 5 + 5), 2)];
  return `t-${t}${r}`;
}

export interface Task extends TaskContext {
  id: string;
  ts: string;
  text: string;
  via?: string;
  status: string;
  round?: number;
  reason?: string;
  pr?: number;
  agent?: string;
}

export function addTask(
  dir: string,
  text: string,
  via: "web" | "mcp" | "cli",
  context: TaskContext = {},
) {
  const t = text.trim();
  if (!t) return { ok: false as const, error: "text is required" };
  if (t.length > 8000) return { ok: false as const, error: "text is longer than 8000 characters" };
  // The hook hands this path to an agent that reads it: it must point at a hub shot, nowhere else.
  const shot = context.screenshot;
  if (shot && !/^hub-shots\/[\w.-]+\.png$/.test(shot)) {
    return { ok: false as const, error: "screenshot must be hub-shots/<name>.png" };
  }
  // Context is optional and additive; only non-empty strings are kept, as `appendTask` does.
  const given = Object.fromEntries(
    Object.entries(context).filter(([, v]) => typeof v === "string" && v),
  );
  const entry = { id: newTaskId(), ts: new Date().toISOString(), text: t, from: "owner", via, ...given };
  appendFileSync(join(dir, "inbox.jsonl"), `${JSON.stringify(entry)}\n`);
  return { ok: true as const, id: entry.id };
}

/** Status comes from `task-status` events only; before the first one a task is `sent`. */
export function listTasks(dir: string, events = readEvents(dir)): Task[] {
  const status = new Map<string, MigrationEvent>();
  for (const e of events) {
    if (e.type === "task-status" && typeof e.task === "string") status.set(e.task, e);
  }
  return readJsonl<{ id: string; ts: string; text: string; via?: string } & TaskContext>(join(dir, "inbox.jsonl"))
    .filter((t) => typeof t.id === "string" && typeof t.text === "string")
    .map((t) => {
      const s = status.get(t.id);
      return {
        id: t.id,
        ts: t.ts,
        text: t.text,
        via: t.via,
        status: typeof s?.status === "string" ? s.status : "sent",
        round: typeof s?.round === "number" ? s.round : undefined,
        reason: typeof s?.reason === "string" ? s.reason : undefined,
        pr: typeof s?.pr === "number" ? s.pr : undefined,
        agent: typeof s?.agent === "string" ? s.agent : undefined,
        component: t.component,
        page: t.page,
        selector: t.selector,
        side: t.side,
        viewport: t.viewport,
        screenshot: t.screenshot,
      };
    })
    .reverse();
}

// --- rounds, hunt, cards --------------------------------------------------

const SAFE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const byMtimeDesc = (dir: string, names: string[]) =>
  names
    .map((n) => ({ n, m: statSync(join(dir, n)).mtimeMs }))
    .sort((a, b) => b.m - a.m)
    .map((x) => x.n);

function listDir(p: string, ext: string): string[] {
  try {
    return readdirSync(p).filter((f) => f.endsWith(ext) && SAFE_NAME.test(f));
  } catch {
    return [];
  }
}

export function roundsList(dir: string) {
  const d = join(dir, "rounds");
  return byMtimeDesc(d, listDir(d, ".md")).map((name) => ({
    name,
    modified: new Date(statSync(join(d, name)).mtimeMs).toISOString(),
  }));
}

export function roundText(dir: string, name: string): string | null {
  if (!SAFE_NAME.test(name) || !name.endsWith(".md")) return null;
  return readText(join(dir, "rounds", basename(name)));
}

interface HuntFile {
  round?: number;
  mode?: string;
  findings?: Array<Record<string, unknown>>;
  notReached?: unknown;
  unmapped?: unknown;
  tested?: unknown;
}

export function huntSummary(dir: string, round?: string) {
  const d = join(dir, "hunt");
  const files = listDir(d, ".json").filter((f) => /^round-\d+\.json$/.test(f));
  const num = (f: string) => Number.parseInt(f.replace(/\D/g, ""), 10);
  files.sort((a, b) => num(b) - num(a));
  const rounds = files.map(num);
  const pick = round ? files.find((f) => num(f) === Number(round)) : files[0];
  const data = pick ? readJson<HuntFile>(join(d, pick)) : null;
  if (!pick || !data) return { rounds, round: null, findings: [] as unknown[] };
  const count = (v: unknown) =>
    Array.isArray(v) ? v.length : typeof v === "number" ? v : undefined;
  return {
    rounds,
    round: num(pick),
    mode: data.mode,
    tested: data.tested,
    notReached: count(data.notReached),
    unmapped: count(data.unmapped),
    findings: (data.findings ?? []).map((f) => ({
      id: f.id,
      severity: f.severity,
      title: f.title,
      class: f.class,
      disposition: f.disposition,
      filed: f.filed,
    })),
  };
}

export function cards(dir: string) {
  const state = readJson<{ queue?: Array<Record<string, unknown>> }>(join(dir, "migration.json"));
  const q = join(dir, "qa");
  const qa = byMtimeDesc(q, listDir(q, ".json"))
    .slice(0, 3)
    .map((file) => {
      const issues =
        readJson<{ issues?: Array<Record<string, unknown>> }>(join(q, file))?.issues ?? [];
      return {
        file,
        total: issues.length,
        issues: issues.slice(0, 40).map((i) => ({
          id: i.id,
          severity: i.severity,
          summary: i.summary ?? i.title,
          page: i.page,
        })),
      };
    });
  return { queue: state?.queue ?? [], qa };
}

// --- overview ------------------------------------------------------------

export function overview(dir: string, output = join(dir, "parity-output"), now = Date.now()) {
  // biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
  const state = readJson<Record<string, any>>(join(dir, "migration.json"));
  const events = readEvents(dir);
  const scores = events
    .filter((e) => e.type === "score")
    .slice(-6)
    .map((e) => ({ ts: e.ts, page: e.page, score: e.score, trend: e.trend, note: e.note }));
  let verdict: unknown = null;
  try {
    const id = listRuns(output)[0]?.id;
    if (id) {
      const r = loadRun(output, id);
      verdict = { runId: id, timestamp: r.timestamp, ...r.verdict };
    }
  } catch {
    /* a run dir without a readable report is "no verdict", not an error */
  }
  const tasks = listTasks(dir, events);
  const byStatus: Record<string, number> = {};
  for (const t of tasks) byStatus[t.status] = (byStatus[t.status] ?? 0) + 1;
  return {
    hasState: state !== null,
    state: state && {
      phase: state.phase,
      stage: state.stage,
      round: state.round,
      budget: state.budget,
      currentPage:
        typeof state.currentPage === "string" ? state.currentPage.slice(0, 200) : state.currentPage,
      target: state.target?.name,
      autonomy: state.autonomy?.mode,
      pagesClosed: Array.isArray(state.pagesClosed) ? state.pagesClosed.length : undefined,
    },
    runState: runState(events, now),
    scores,
    verdict,
    agents: runningAgents(events, now),
    counts: {
      queue: Array.isArray(state?.queue) ? state.queue.length : 0,
      openQuestions: openQuestions(dir).length,
      tasks: byStatus,
    },
    ui: "ui://parity/hub",
  };
}

export const dirExists = (dir: string) => existsSync(dir) && statSync(dir).isDirectory();
