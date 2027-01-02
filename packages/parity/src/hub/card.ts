import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { isStop } from "../halts.ts";
import { loadPlan } from "../migrate/plan.ts";
import { listBenchResults } from "../server/cockpit-api.ts";
import { listDir, listTasks, readEvents, readJson, readQuestions, runningAgents } from "./data.ts";
import type { ShotEvent } from "./component-shot.ts";
import { gateEntries } from "./loop.ts";
import { type PrInfo, peekPr, prCtx, warmPrs } from "./pr-state.ts";
import { type QueueCard, parseQueue, prNumbers } from "./queue.ts";
import { queueOf } from "./queue-overlay.ts";
import { SHOT_FILE } from "./shot-names.ts";

/**
 * Everything the board knows about ONE component, for its detail panel. A field with nothing behind
 * it is `null` or an empty list and the panel says "not measured yet": a card that looks complete
 * with nothing in it would be the one failure this screen must not have.
 *
 * Matching by name (hunter findings, QA issues, queue cards, questions) is a heuristic — those
 * artifacts do not carry a component id — so each such row says where it came from and the panel
 * labels the group "possibly related".
 */
export interface CardDetail {
  name: string;
  scope: string | null;
  status: string;
  liveType: string | null;
  selector: string | null;
  pages: string[];
  verification: { at: string; verdict: string; against: string; note?: string } | null;
  reference: { url?: string; selector?: string | null; design?: string | null; designNode?: { file: string; nodeId: string } | null } | null;
  /** Agents working on it now, with when each started. */
  activeAgents: Array<{ agent: string; since: string; ageMin: number }>;
  bench: Array<{
    file: string;
    viewport: string;
    clean: boolean;
    at: string | null;
    deltas: Array<{ key: string; prop: string; prod: string; cand: string; deltaPx: number | null }>;
    motion: Array<{ kind: string; detail: string }>;
  }>;
  related: Array<{ source: "hunter" | "qa" | "queue"; id?: string; severity?: string; title: string; detail?: string }>;
  /**
   * `text` is the raw line (what the MCP App shows, and the web app's "Detalhes técnicos"); the rest is what the web app
   * words it from: the event's type, and the few fields a sentence needs.
   */
  timeline: Array<{
    ts: string;
    kind: "status" | "agent" | "decision" | "commit" | "event";
    text: string;
    by?: string;
    ok?: boolean;
    type?: string;
    step?: string;
    outcome?: string;
    attempt?: number;
    reason?: string;
    count?: number;
    /** What an author handed over without measuring it, and why: a card that hides this reads as tested. */
    untested?: string;
    /** An agent row: it has ended. */
    ended?: boolean;
  }>;
  /** Every picture the hub took of it at the end of an agent's task, oldest first (`component-shot.ts`). */
  shots: CardShot[];
  /** A picture asked by hand ("Fotografar agora") is being taken. */
  shooting: boolean;
  questions: Array<{ id: string; question?: string; options?: string[]; blocks?: string; untrusted_client_note?: string }>;
  /** Comments on the card, oldest first, each with how it was delivered. */
  thread: Array<{
    ts: string;
    text: string;
    /** `owner` for a comment typed in the hub, else the agent that wrote it. */
    who: string;
    /** true = handed to a running agent; false = waits for the next agent on this card; absent = not an agent-bound comment. */
    relayed?: boolean;
    agent?: string;
    /** The owner task this comment became, with its status. */
    task?: { id: string; status: string };
  }>;
  hasShot: boolean;
  /** Only on a queue card (a kind of its own: the panel switches layout on it). */
  queue?: QueueDetail;
}

export type CardShot = Pick<
  ShotEvent,
  "id" | "agent" | "attempt" | "sha" | "page" | "viewport" | "side" | "target" | "from" | "file" | "why" | "detail"
> & { ts: string };

const SHOT_KEYS = ["id", "agent", "attempt", "sha", "page", "viewport", "side", "target", "from", "file", "why", "detail"] as const;
/** The pictures of the dispatches `ofMine` names (or of the component), and whether one asked by hand is still being taken. */
function shotsOf(events: ReturnType<typeof readEvents>, ofMine: (e: Record<string, unknown>) => boolean): Pick<CardDetail, "shots" | "shooting"> {
  const shots: CardShot[] = [];
  const asked = new Set<string>();
  for (const e of events) {
    const m = e as unknown as Record<string, unknown>;
    if (e.type === "component-shot-start" && ofMine(m) && typeof e.id === "string") asked.add(e.id);
    if (e.type !== "component-shot" || !ofMine(m)) continue;
    if (typeof e.id === "string") asked.delete(e.id);
    // Only a file the hub writes: an event naming anything else is shown without its picture.
    const file = typeof m.file === "string" && SHOT_FILE.test(m.file.replace(/^hub-shots\//, "")) ? m.file : undefined;
    shots.push({ ...(Object.fromEntries(SHOT_KEYS.filter((k) => m[k] !== undefined).map((k) => [k, m[k]])) as CardShot), file, ts: e.ts });
  }
  return { shots, shooting: asked.size > 0 };
}

export interface QueueDetail {
  id?: string;
  kind?: string;
  severity?: string;
  round?: number;
  from?: string;
  /** Has a page or component to look at: only then does "Prod × cand" mean anything. */
  visual: boolean;
  pr: (PrInfo & { gates: GateView[] }) | null;
  /** Every PR of the card (`pr` is the first); a card carried by several PRs lists them all. */
  prs: Array<PrInfo & { gates: GateView[] }>;
  problem: { body: string | null; source: string | null; files: string[] };
  done: {
    commits: Array<{ ts: string; message: string; sha?: string }>;
    /** The agent's own closing note (`signal` of its agent-stop). */
    notes: Array<{ ts: string; agent: string; note: string; ok?: boolean }>;
    deferred: string[];
  };
  route: {
    reason: string | null;
    steps: Array<{ step: string; agent?: string; reason?: string; ran: boolean }>;
    check: { ts: string; verdict: string; missing: string[] } | null;
  };
  runs: Array<{ agent: string; ts: string; durationMs?: number; ok?: boolean; lastRequestTokens?: number }>;
}

export interface GateView {
  reviewer?: string;
  qa?: string;
  security?: string;
  cycles?: number;
  steps?: Record<string, string>;
  mergeSha?: string;
}

/** `Redesign/RedesignHeader` -> `redesign-redesignheader`: the file a card's thread lives in. */
const cardSlug = (name: string) =>
  name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

const lc = (s: unknown) => (typeof s === "string" ? s.toLowerCase() : "");

/**
 * The thread: `.parity/cards/<slug>.jsonl` lines plus `card-comment` events, one row per
 * (ts, text), with the owner task a comment became looked up by its text.
 */
function readThread(dir: string, events: ReturnType<typeof readEvents>, name: string): CardDetail["thread"] {
  const tasks = listTasks(dir, events).filter((t) => t.component === name);
  const thread = new Map<string, CardDetail["thread"][number]>();
  const addRow = (r: Record<string, unknown>) => {
    if (typeof r.text !== "string" || typeof r.ts !== "string") return;
    const key = `${r.ts}|${r.text}`;
    const prev = thread.get(key);
    const task = tasks.find((t) => t.text === r.text);
    thread.set(key, {
      ts: r.ts,
      text: r.text,
      who: typeof r.agent === "string" && r.agent ? r.agent : typeof r.from === "string" ? r.from : "owner",
      relayed: typeof r.relayed === "boolean" ? r.relayed : prev?.relayed,
      agent: typeof r.agent === "string" ? r.agent : prev?.agent,
      task: task ? { id: task.id, status: task.status } : prev?.task,
    });
  };
  const file = join(dir, "cards", `${cardSlug(name)}.jsonl`);
  try {
    for (const l of readFileSync(file, "utf8").split("\n")) {
      if (!l.trim()) continue;
      try {
        addRow(JSON.parse(l) as Record<string, unknown>);
      } catch {
        /* torn line */
      }
    }
  } catch {
    /* no thread yet */
  }
  for (const e of events) if (e.type === "card-comment" && e.component === name) addRow(e as unknown as Record<string, unknown>);
  return [...thread.values()].sort((a, b) => a.ts.localeCompare(b.ts));
}

const str = (v: unknown, n: number) => (typeof v === "string" && v ? v.slice(0, n) : undefined);
/** What a history line is worded from: the type and the few fields a sentence needs, all bounded. */
function facts(e: Record<string, unknown>): Partial<CardDetail["timeline"][number]> {
  const n = typeof e.attempt === "number" ? e.attempt : undefined;
  const ids = Array.isArray(e.ids) ? e.ids.length : undefined;
  // A port carries its self check inside; a fix's is an event of its own.
  const check = (e.type === "self-check" ? e : e.selfCheck) as { on?: unknown; measured?: unknown; why?: unknown } | undefined;
  const untested = check?.on === true && check.measured === false;
  const out = {
    type: str(e.type, 60),
    step: str(e.step, 40),
    outcome: str(e.outcome, 40) ?? str(e.verdict, 40) ?? str(e.why, 40),
    attempt: n,
    reason: str(e.reason, 300),
    count: ids,
    untested: untested ? (str(check?.why, 300) ?? "not measured") : undefined,
  };
  return Object.fromEntries(Object.entries(out).filter(([, v]) => v !== undefined));
}

export function componentCard(dir: string, output: string, name: string, now = Date.now()): CardDetail | null {
  const plan = loadPlan(dir);
  const c = plan?.components.find((x) => x.name === name);
  if (!plan || !c) return queueCard(dir, name, now);
  const needle = name.toLowerCase();
  // Whole-name match, not substring: `banners` must not claim every sentence with "banners" inside a word.
  const word = new RegExp(`(^|[^a-z0-9])${needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`);
  const mentions = (...xs: unknown[]) => xs.some((x) => word.test(lc(typeof x === "string" ? x : JSON.stringify(x ?? ""))));
  const events = readEvents(dir);

  // Timeline: what the log says happened to this component, oldest first.
  const timeline: CardDetail["timeline"] = [];
  const stops = new Map<string, (typeof events)[number]>();
  for (const e of events) if (isStop(e) && typeof e.id === "string") stops.set(e.id, e);
  for (const e of events) {
    if (e.type === "status" && e.kind === "component" && e.name === name) {
      timeline.push({ ts: e.ts, kind: "status", text: `${e.from ?? "?"} → ${e.to}`, by: typeof e.by === "string" ? e.by : undefined });
    } else if (e.type === "agent-start" && e.component === name) {
      const stop = typeof e.id === "string" ? stops.get(e.id) : undefined;
      timeline.push({
        ts: e.ts,
        kind: "agent",
        text: `${e.agent ?? "agent"} ${stop ? "finished" : "started"}${typeof e.task === "string" ? `: ${e.task.slice(0, 120)}` : ""}`,
        by: typeof e.agent === "string" ? e.agent : undefined,
        ok: stop && typeof stop.ok === "boolean" ? stop.ok : undefined,
        ended: Boolean(stop),
        ...facts(e),
      });
    } else if (e.type === "decision" && mentions(e.text)) {
      timeline.push({ ts: e.ts, kind: "decision", text: String(e.text).slice(0, 240) });
    } else if (e.type === "commit" && (e.component === name || mentions(e.message, e.cmd))) {
      timeline.push({ ts: e.ts, kind: "commit", text: String(e.message ?? e.cmd ?? "commit").slice(0, 160) });
    } else if (e.component === name && !isStop(e) && !e.type.startsWith("component-shot") && e.type !== "component-live") {
      // Its pictures are the card's own section, not history lines; a live preview starting and stopping is nobody's
      // news, what a person said on it is (`component-live-said`, with who and what).
      const said = e.type === "component-live-said";
      timeline.push({
        ts: e.ts,
        kind: "event",
        text: said ? `${e.type} ${e.verdict}${e.width ? ` at ${e.width}px` : ""}${e.text ? `: ${String(e.text).slice(0, 240)}` : ""}` : e.type,
        ...facts(e),
        ...(said && typeof e.by === "string" ? { by: e.by } : {}),
      });
    }
  }
  if (c.verified) {
    timeline.push({
      ts: c.verified.at,
      kind: "event",
      text: `verification ${c.verified.verdict} against ${c.verified.against}${c.verified.note ? ` — ${c.verified.note}` : ""}`,
      type: "verification",
      outcome: c.verified.verdict,
    });
  }
  timeline.sort((a, b) => a.ts.localeCompare(b.ts));

  // Bench evidence for the component: the latest per viewport.
  const benchDir = join(output, "bench");
  const bench: CardDetail["bench"] = [];
  for (const b of listBenchResults(benchDir)) {
    if (b.component !== name) continue;
    const raw = readJson<{
      geometry?: { deltas?: CardDetail["bench"][number]["deltas"] };
      motion?: { findings?: Array<{ kind: string; detail: string }> } | null;
    }>(join(benchDir, b.file));
    let at: string | null = null;
    try {
      at = new Date(statSync(join(benchDir, b.file)).mtimeMs).toISOString();
    } catch {
      /* unreadable mtime: no date, still the result */
    }
    bench.push({
      file: b.file,
      viewport: b.viewport,
      clean: b.clean,
      at,
      deltas: raw?.geometry?.deltas ?? [],
      motion: raw?.motion?.findings ?? [],
    });
  }

  // Findings that name it (heuristic: see the file header).
  const related: CardDetail["related"] = [];
  const huntDir = join(dir, "hunt");
  const hunts = listDir(huntDir, ".json")
    .filter((f) => /^round-\d+\.json$/.test(f))
    .sort((a, b) => Number.parseInt(b.replace(/\D/g, ""), 10) - Number.parseInt(a.replace(/\D/g, ""), 10));
  const latestHunt = hunts[0] ? readJson<{ findings?: Array<Record<string, unknown>> }>(join(huntDir, hunts[0])) : null;
  for (const f of latestHunt?.findings ?? []) {
    if (mentions(f.title, f.fingerprint, f.evidence)) {
      related.push({ source: "hunter", id: String(f.id ?? ""), severity: String(f.severity ?? ""), title: String(f.title ?? ""), detail: String(f.disposition ?? "") });
    }
  }
  const qaDir = join(dir, "qa");
  for (const file of listDir(qaDir, ".json").slice(0, 6)) {
    for (const i of readJson<{ issues?: Array<Record<string, unknown>> }>(join(qaDir, file))?.issues ?? []) {
      if (mentions(i.summary, i.title)) related.push({ source: "qa", id: String(i.id ?? ""), severity: String(i.severity ?? ""), title: String(i.summary ?? i.title ?? ""), detail: file });
    }
  }
  const queue = parseQueue(queueOf(dir, readJson<{ queue?: unknown }>(join(dir, "migration.json"))));
  for (const q of queue) {
    if (mentions(q.title)) related.push({ source: "queue", id: q.id, severity: q.severity ?? "", title: q.title.slice(0, 200), detail: q.status });
  }

  const questions = readQuestions(dir)
    // A question blocks a card only when it says so: its free text mentioning a component is not that.
    .filter((q) => q.status === "open" && mentions(q.blocks))
    .map((q) => ({ id: q.id, question: q.question, options: q.options, blocks: q.blocks, untrusted_client_note: q.untrusted_client_note }));

  const active = runningAgents(events, now).running.filter((a) => a.component === name);
  const host = (() => {
    try {
      return new URL(plan.url).host;
    } catch {
      return "";
    }
  })();
  const thread = readThread(dir, events, name);

  return {
    name,
    scope: c.scope,
    status: c.status,
    liveType: c.liveType ?? null,
    selector: c.reference?.selector ?? c.selector ?? null,
    pages: plan.pages.filter((p) => p.components?.includes(name)).map((p) => p.path),
    verification: c.verified ? { at: c.verified.at, verdict: c.verified.verdict, against: c.verified.against, note: c.verified.note } : null,
    reference: c.reference
      ? {
          url: c.reference.url,
          selector: c.reference.selector,
          design: c.reference.design,
          // Added to ComponentReference by the Figma source; absent in older plans.
          designNode: (c.reference as { designNode?: { file: string; nodeId: string } }).designNode ?? null,
        }
      : null,
    activeAgents: active.map((a) => ({ agent: a.agent, since: a.startedAt, ageMin: a.ageMin })),
    bench,
    related,
    timeline,
    questions,
    thread,
    hasShot: Boolean(host) && existsSync(join(dir, host)),
    ...shotsOf(events, (e) => e.component === name),
  };
}

const FILE_RE = /[\w@./-]+\.(?:tsx?|jsx?|mjs|css|json|md|ya?ml)\b/g;

// biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
type Free = Record<string, any>;

/** `gates[<pr>]` for this card: a map keyed by PR number, or a flat entry that names the PR or the card. */
function gatesFor(dir: string, q: QueueCard): GateView[] {
  const state = readJson<Record<string, unknown>>(join(dir, "migration.json")) as Free | null;
  const verdict = (v: unknown) =>
    typeof v === "string" ? v : v && typeof v === "object" && typeof (v as { verdict?: unknown }).verdict === "string" ? (v as { verdict: string }).verdict : undefined;
  const out: GateView[] = [];
  // A gate entry may spell the PR "#58" or as a URL; match by number, not by string.
  const same = (x: unknown) => !!q.pr && (String(x) === q.pr || prNumbers(String(x ?? "")).includes(Number(q.pr)));
  const add = (g: Free) => {
    const steps = g.steps && typeof g.steps === "object" ? Object.fromEntries(Object.entries(g.steps).map(([k, v]) => [k, verdict(v) ?? JSON.stringify(v)])) : undefined;
    out.push({
      reviewer: verdict(g.review ?? g.reviewer),
      qa: verdict(g.qa),
      security: verdict(g.security),
      cycles: typeof (g.cycles ?? g.qaCycles) === "number" ? (g.cycles ?? g.qaCycles) : undefined,
      steps,
      mergeSha: typeof (g.mergeSha ?? g.sha) === "string" ? (g.mergeSha ?? g.sha) : undefined,
    });
  };
  for (const [k, v] of Object.entries(state ?? {})) {
    if (!/^gates/.test(k) || !v || typeof v !== "object") continue;
    if ("pr" in v || "card" in v || "branch" in v) {
      if (same((v as Free).pr) || (q.id && (v as Free).card === q.id)) add(v as Free);
    } else {
      for (const [pr, g] of Object.entries(v as Free))
        if (g && typeof g === "object" && (same(pr) || (q.id && g.card === q.id))) add(g);
    }
  }
  return out;
}

/** Fetch the card's PR once (bounded) so the sync `queueCard` can read it from the cache. */
export async function warmCardPr(dir: string, name: string): Promise<void> {
  const q = parseQueue(queueOf(dir, readJson<{ queue?: unknown }>(join(dir, "migration.json")))).find((x) => x.id === name || x.title === name);
  const ctx = prCtx(dir);
  await warmPrs(ctx, prNumbers(q?.pr, ctx.repo));
}

/**
 * Fetch every queue card's PR (in parallel, bounded by `warmPrs`) before the board reads the
 * queue: `peekPr` answers `unknown` on a cold cache and the board loads the queue once, so without
 * this every badge stayed grey until a card was opened.
 */
export async function warmQueuePrs(dir: string): Promise<void> {
  const ctx = prCtx(dir);
  const ns = parseQueue(queueOf(dir, readJson<{ queue?: unknown }>(join(dir, "migration.json"))))
    .flatMap((q) => prNumbers(q.pr, ctx.repo));
  await warmPrs(ctx, ns);
}

/**
 * A queue card that is not a plan component (framework-upgrade batches, hunter findings, drift
 * items): the board lists it, so opening it must not 404. Matched by `id` or exact `title`. Its
 * detail is the queue row, its PR (GitHub, cached), the gates and route the run recorded, and what
 * the log says the agents did: no bench or verification of its own, and the panel hides those.
 */
export function queueCard(dir: string, name: string, now = Date.now()): CardDetail | null {
  const queue = parseQueue(queueOf(dir, readJson<{ queue?: unknown }>(join(dir, "migration.json"))));
  const q = queue.find((x) => x.id === name || x.title === name);
  if (!q) return null;
  const events = readEvents(dir);
  const mine = (e: Record<string, unknown>) => (q.id !== undefined && e.card === q.id) || e.task === q.title;
  const stops = new Map<string, (typeof events)[number]>();
  for (const e of events) if (isStop(e) && typeof e.id === "string") stops.set(e.id, e);
  const timeline: CardDetail["timeline"] = [];
  const activeAgents: CardDetail["activeAgents"] = [];
  const runs: QueueDetail["runs"] = [];
  const notes: QueueDetail["done"]["notes"] = [];
  const commits: QueueDetail["done"]["commits"] = [];
  const deferred: string[] = q.status === "deferred" && q.reason ? [q.reason] : [];
  let routeEvent: QueueCard["route"];
  let check: QueueDetail["route"]["check"] = null;
  const pr = q.pr;
  const dispatches = new Set<string>();
  for (const e of events) {
    const m = e as unknown as Record<string, unknown>;
    if (e.type === "agent-start" && mine(m)) {
      const stop = typeof e.id === "string" ? stops.get(e.id) : undefined;
      const agent = typeof e.agent === "string" ? e.agent : "agent";
      timeline.push({ ts: e.ts, kind: "agent", text: `${agent} ${stop ? "finished" : "started"}`, by: agent, ok: stop && typeof stop.ok === "boolean" ? stop.ok : undefined, ended: Boolean(stop), ...facts(m) });
      if (typeof e.id === "string") dispatches.add(e.id);
      if (!stop) activeAgents.push({ agent, since: e.ts, ageMin: Math.round((now - Date.parse(e.ts)) / 60000) });
      runs.push({
        agent,
        ts: e.ts,
        durationMs: typeof stop?.durationMs === "number" ? stop.durationMs : undefined,
        ok: stop && typeof stop.ok === "boolean" ? stop.ok : undefined,
        lastRequestTokens: typeof stop?.lastRequestTokens === "number" ? stop.lastRequestTokens : undefined,
      });
      const note = stop && (typeof stop.signal === "string" ? stop.signal : typeof stop.note === "string" ? stop.note : undefined);
      if (stop && note) notes.push({ ts: stop.ts, agent, note, ok: typeof stop.ok === "boolean" ? stop.ok : undefined });
    } else if (e.type === "commit" && typeof e.message === "string") {
      // Named by the card id, or by the PR it carried (`(#58)` as GitHub squash titles do).
      if ((q.id && e.message.includes(q.id)) || (pr && (m.pr === Number(pr) || new RegExp(`#${pr}\\b`).test(e.message)))) {
        timeline.push({ ts: e.ts, kind: "commit", text: e.message.slice(0, 160) });
        commits.push({ ts: e.ts, message: e.message, sha: typeof m.sha === "string" ? m.sha : undefined });
      }
    } else if (e.type === "card-route" && mine(m) && Array.isArray(e.route)) {
      // Re-emitted when a step is added: the latest wins.
      const steps = (e.route as unknown[]).flatMap((s) => (s && typeof s === "object" && typeof (s as { step?: unknown }).step === "string" ? [s as { step: string; agent?: string; reason?: string }] : []));
      if (steps.length) routeEvent = steps;
    } else if (e.type === "route-check" && mine(m)) {
      check = { ts: e.ts, verdict: String(e.verdict ?? "?"), missing: Array.isArray(e.missing) ? e.missing.map(String) : [] };
    } else if (/defer/.test(e.type) && mine(m)) {
      deferred.push(String(e.reason ?? e.text ?? e.type));
    }
  }
  const planned = q.route?.length ? q.route : (routeEvent ?? []);
  const ranAgent = (a?: string) => !!a && runs.some((r) => r.agent === a || r.agent.endsWith(`:${a}`) || r.agent.endsWith(a));
  const ctx = prCtx(dir);
  // Every PR of the card, each with its own gates; `pr` stays the first for older readers.
  const ns = prNumbers(pr, ctx.repo);
  const prs = ns.map((n) => {
    const info = peekPr(ctx, n);
    // The parsed number, never the raw `pr` text ("#58", a URL, "58, 59") the gates are keyed against.
    const own = gatesFor(dir, { ...q, id: ns.length === 1 ? q.id : undefined, pr: String(n) });
    return { ...info, mergeSha: info.mergeSha ?? own.find((g) => g.mergeSha)?.mergeSha, gates: own };
  });
  const prBlock = prs[0] ?? null;
  const files = [...new Set(`${q.title}\n${q.reason ?? ""}`.match(FILE_RE) ?? [])].slice(0, 20);
  return {
    name: q.title,
    scope: "card",
    status: q.status,
    liveType: null,
    selector: null,
    pages: q.page ? [q.page] : [],
    verification: null,
    reference: null,
    activeAgents,
    bench: [],
    related: [],
    timeline: timeline.sort((a, b) => a.ts.localeCompare(b.ts)),
    questions: [],
    thread: readThread(dir, events, q.title),
    hasShot: false,
    // The pictures its fixers left, and a hand-asked one of its component.
    ...shotsOf(events, (e) => (typeof e.id === "string" && dispatches.has(e.id)) || (!!q.component && e.type === "component-shot-start" && e.component === q.component)),
    queue: {
      id: q.id,
      kind: q.kind,
      severity: q.severity,
      round: q.round,
      from: q.from,
      visual: Boolean(q.page || q.component),
      pr: prBlock,
      prs,
      problem: { body: q.reason ?? null, source: [q.from, q.id].filter(Boolean).join(" · ") || null, files },
      done: { commits, notes, deferred: [...new Set(deferred)] },
      route: { reason: q.routeReason ?? null, steps: planned.map((s) => ({ ...s, ran: ranAgent(s.agent) || ranAgent(s.step) })), check },
      runs,
    },
  };
}
