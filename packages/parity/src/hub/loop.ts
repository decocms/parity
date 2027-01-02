import { join } from "node:path";
import type { MigrationEvent } from "../events.ts";
import { listDir, readJson } from "./data.ts";
import type { QueueCard, RouteStep } from "./queue.ts";

/**
 * The run as rounds: for each fix round, which verification sources ran, what they found, which
 * cards the round carried and the route each card took. Everything is folded from files the loop
 * already writes; a field the logs do not carry is `null`/absent, which the UI renders as
 * "não registrado". An absent event is never read as "did not run" for a round whose window we
 * cannot place in time: `ran[source]` is `null` there, not `false`.
 */

export const SOURCE_IDS = [
  "measure",
  "hunt",
  "performance",
  "benchmark",
  "qa-sweep",
  "drift",
] as const;
export type SourceId = (typeof SOURCE_IDS)[number];

/** Phases of the fix loop proper: setup is everything before the first of these. */
const LOOP_PHASES = new Set([
  "triage",
  "fix",
  "stack-review",
  "parity",
  "performance",
  "benchmark",
  "qa-sweep",
  "source-drift",
  "go-live",
  "done",
]);
const VERIFY_PHASES = new Set(["parity", "performance", "benchmark", "qa-sweep", "source-drift"]);

/** Which verification source a phase / a subagent stands for. */
const PHASE_SOURCE: Record<string, SourceId> = {
  parity: "measure",
  performance: "performance",
  benchmark: "benchmark",
  "qa-sweep": "qa-sweep",
  "source-drift": "drift",
};
const AGENT_SOURCE: Array<[RegExp, SourceId]> = [
  [/hunter/i, "hunt"],
  [/perf-optimizer/i, "performance"],
  [/sweeper/i, "qa-sweep"],
  [/reconciler/i, "drift"],
  [/parity-specialist/i, "measure"],
];

export interface LoopCard {
  id: string;
  title: string;
  component?: string;
  where?: string;
  /** The source that raised it, when the queue or the id says so; else the raw `from`. */
  from?: SourceId | string;
  status: "todo" | "in_progress" | "in_review" | "done" | "deferred" | "unknown";
  /** The triager's plan; null = no `card-route` event and no queue route, never a guess. */
  route: Array<{ step: string; agent?: string }> | null;
  /** Index of the step in progress; route.length once merged; -1 when not started / unknown. */
  at: number;
  pr?: string;
  backs: Array<{ gate: string; n: number; doer: string }>;
}

export interface LoopRound {
  round: number;
  state: "done" | "current" | "upcoming";
  score?: number;
  golden?: string;
  prs?: number;
  closed?: number;
  opened?: number;
  minutes: { triage?: number; fix?: number; verify?: number };
  /** true = an event or file says it ran; false = the round's window has none; null = window unknown. */
  ran: Record<SourceId, boolean | null>;
  found: Partial<Record<SourceId, number>>;
  cards: LoopCard[];
}

export interface LoopView {
  setup: { done: boolean; phases: Array<{ id: string; label: string; state: string }> };
  stage?: string;
  budget: number | null;
  finished: boolean;
  /** step: 0 triagem, 1 correção, 2 verificação; null when not in the loop. */
  current: { round: number; step: 0 | 1 | 2 | null; source: SourceId | null } | null;
  rounds: LoopRound[];
}

export interface LoopInput {
  dir: string;
  events: MigrationEvent[];
  // biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
  state: Record<string, any> | null;
  queue: QueueCard[];
  agents: Array<{ agent: string; component?: string }>;
  summaries: Array<{
    round: number;
    score?: number;
    golden?: string;
    prs?: unknown[];
    cardsClosed?: number;
    cardsOpened?: number;
    hunt?: { found?: number };
    sources?: Array<{ id: string; ran: boolean; found?: number }>;
  }>;
  setupSteps: Array<{ id: string; label: string; state: string }>;
}

const SETUP_COUNT = 8; // discovery … nav-strategy, in data.ts PHASE_STEPS order
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const ms = (ts: string) => Date.parse(ts);

/** `82` or `"82/100"`; 0 is a first-run placeholder in real logs, not a score. */
function scoreOf(v: unknown): number | undefined {
  const n = typeof v === "string" ? Number.parseFloat(v) : num(v);
  return n !== undefined && Number.isFinite(n) && n > 0 ? n : undefined;
}

/** `triage:visual:/s:…` → measure, `hunt:…` → hunt: the card id prefix is the only origin the queue keeps. */
export function sourceOfCard(c: { id?: string; from?: string }): SourceId | string | undefined {
  const id = c.id ?? "";
  if (/^hunt/i.test(id)) return "hunt";
  if (/^sweep|^qa[-:]/i.test(id)) return "qa-sweep";
  if (/^drift|^reconcile/i.test(id)) return "drift";
  if (/perf/i.test(id.split(":")[1] ?? "") || /^perf/i.test(id)) return "performance";
  if (/^triage:(visual|dom|seo|network|cache|vitals)/i.test(id)) return "measure";
  return c.from;
}

/** Gates are keyed `gates`, `gates20`, `gates26b`…: every object that names a PR or a card. */
// biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
export function gateEntries(state: Record<string, any> | null): Array<Record<string, any>> {
  const out: Array<Record<string, any>> = [];
  for (const [k, v] of Object.entries(state ?? {})) {
    if (!/^gates/.test(k) || !v || typeof v !== "object") continue;
    if ("pr" in v || "card" in v || "branch" in v) out.push(v);
    else
      for (const g of Object.values(v))
        if (g && typeof g === "object") out.push(g as Record<string, any>);
  }
  return out;
}

function windows(events: MigrationEvent[]) {
  const start = new Map<number, number>();
  for (const e of events) {
    const r = e.type === "phase-change" ? num(e.round) : undefined;
    if (r === undefined) continue;
    const t = ms(e.ts);
    if (!start.has(r) || t < (start.get(r) as number)) start.set(r, t);
  }
  return start;
}

export function foldLoop(i: LoopInput): LoopView {
  const { state, events } = i;
  const phase: string | undefined = typeof state?.phase === "string" ? state.phase : undefined;
  const cur = num(state?.round);
  const budget = num(state?.budget?.fixRounds) ?? null;
  const entered = events.some((e) => e.type === "phase-change" && num(e.round) !== undefined);
  const setupDone = (phase ? LOOP_PHASES.has(phase) : false) || entered;
  const finished = phase === "done";
  const start = windows(events);
  const starts = [...start.entries()].sort((a, b) => a[0] - b[0]);
  const windowOf = (r: number): [number, number] | null => {
    const s = start.get(r);
    if (s === undefined) return null;
    const next = starts.find(([n]) => n > r)?.[1];
    return [s, next ?? Number.POSITIVE_INFINITY];
  };

  const last = Math.max(cur ?? 0, ...starts.map(([n]) => n), ...i.summaries.map((s) => s.round));
  const total = Math.max(budget ?? 0, last);
  const gates = gateEntries(state);

  const rounds: LoopRound[] = [];
  // Each time parsed once, not once per round: rounds × events parses were most of the overview (#872).
  const times = events.map((e) => ms(e.ts));
  for (let r = 1; r <= total; r++) {
    const w = windowOf(r);
    const inWin = w ? events.filter((_, k) => (times[k] as number) >= w[0] && (times[k] as number) < w[1]) : [];
    const sum = i.summaries.find((s) => s.round === r);
    const huntFile = readJson<{ findings?: unknown[] }>(join(i.dir, "hunt", `round-${r}.json`));
    const sweepFile = readJson<{ issues?: unknown[] }>(join(i.dir, "qa", `sweep-r${r}.json`));

    const ran = Object.fromEntries(
      SOURCE_IDS.map((s) => [s, w ? false : null]),
    ) as LoopRound["ran"];
    const mark = (s: SourceId) => {
      ran[s] = true;
    };
    for (const e of inWin) {
      if (e.type === "phase-change" && typeof e.phase === "string" && PHASE_SOURCE[e.phase])
        mark(PHASE_SOURCE[e.phase] as SourceId);
      if (e.type === "phase-change" && typeof e.to === "string" && PHASE_SOURCE[e.to])
        mark(PHASE_SOURCE[e.to] as SourceId);
      if (e.type === "score") mark("measure");
      if (e.type === "measure" && e.command === "benchmark") mark("benchmark");
      if (e.type === "agent-start" && typeof e.agent === "string") {
        const hit = AGENT_SOURCE.find(([re]) => re.test(e.agent as string));
        if (hit) mark(hit[1]);
      }
    }
    if (sum?.score !== undefined) mark("measure");
    // The unified loop's own record: `source-run` events, and the round-summary's `sources`. Both
    // say what ran and what it found; a source the summary lists with `ran: false` is a known no.
    const isSource = (id: unknown): id is SourceId => SOURCE_IDS.includes(id as SourceId);
    for (const e of inWin) {
      if (e.type === "source-run" && isSource(e.source)) mark(e.source);
    }
    for (const x of sum?.sources ?? []) if (isSource(x.id) && x.ran) mark(x.id);
    if (huntFile) mark("hunt");
    if (sweepFile) mark("qa-sweep");

    const found: LoopRound["found"] = {};
    if (huntFile)
      found.hunt = Array.isArray(huntFile.findings) ? huntFile.findings.length : undefined;
    else if (sum?.hunt?.found !== undefined) found.hunt = sum.hunt.found;
    if (sweepFile && Array.isArray(sweepFile.issues)) found["qa-sweep"] = sweepFile.issues.length;
    // Explicit counts win over what the files imply: the orchestrator said it, the file only hints.
    for (const x of sum?.sources ?? [])
      if (isSource(x.id) && x.found !== undefined) found[x.id] = x.found;
    for (const e of inWin)
      if (e.type === "source-run" && isSource(e.source) && num(e.found) !== undefined)
        found[e.source] = num(e.found);

    // The round's score: the summary, else the last score event inside its window.
    const winScore = [...inWin]
      .reverse()
      .find((e) => e.type === "score" && scoreOf(e.score) !== undefined);
    const score = sum?.score ?? scoreOf(winScore?.score);

    // How long each step took, from the phase-changes that open it. Only when both ends are logged.
    const at = (set: (p: string) => boolean) => {
      const e = inWin.find(
        (x) =>
          x.type === "phase-change" &&
          typeof (x.phase ?? x.to) === "string" &&
          set((x.phase ?? x.to) as string),
      );
      return e ? ms(e.ts) : undefined;
    };
    const tTriage = w?.[0];
    const tFix = at((p) => p === "fix" || p === "stack-review");
    const tVerify = at((p) => VERIFY_PHASES.has(p));
    const tEnd = w && Number.isFinite(w[1]) ? w[1] : undefined;
    const min = (a?: number, b?: number) =>
      a !== undefined && b !== undefined && b > a ? Math.round((b - a) / 60000) : undefined;

    rounds.push({
      round: r,
      state:
        finished || (cur !== undefined && r < cur) ? "done" : r === cur ? "current" : "upcoming",
      score,
      golden: sum?.golden,
      prs: sum?.prs?.length,
      closed: sum?.cardsClosed,
      opened: sum?.cardsOpened,
      minutes: { triage: min(tTriage, tFix), fix: min(tFix, tVerify), verify: min(tVerify, tEnd) },
      ran,
      found,
      cards: cardsOf(r, i, gates),
    });
  }

  let step: 0 | 1 | 2 | null = null;
  if (phase === "triage") step = 0;
  else if (phase === "fix" || phase === "stack-review") step = 1;
  else if (phase && VERIFY_PHASES.has(phase)) step = 2;
  let source: SourceId | null = null;
  if (step === 2) {
    const live = i.agents
      .map((a) => AGENT_SOURCE.find(([re]) => re.test(a.agent))?.[1])
      .find((s) => s && s !== "measure");
    source = live ?? (phase ? (PHASE_SOURCE[phase] ?? null) : null);
  }
  return {
    setup: {
      done: setupDone,
      phases: i.setupSteps
        .slice(0, SETUP_COUNT)
        .map((s) => ({ ...s, state: setupDone ? "done" : s.state })),
    },
    stage: typeof state?.stage === "string" ? state.stage : undefined,
    budget,
    finished,
    current: cur !== undefined && !finished ? { round: cur, step, source } : null,
    rounds,
  };
}

function cardsOf(
  r: number,
  i: LoopInput,
  // biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
  gates: Array<Record<string, any>>,
): LoopCard[] {
  const routeEvents = new Map<string, RouteStep[]>();
  for (const e of i.events) {
    if (e.type !== "card-route" || typeof e.card !== "string" || !Array.isArray(e.route)) continue;
    const steps = (e.route as unknown[])
      .map((s) => (s && typeof s === "object" ? (s as RouteStep) : null))
      .filter((s): s is RouteStep => !!s && typeof s.step === "string");
    if (steps.length) routeEvents.set(e.card, steps); // the latest wins: the route is re-emitted when a step is added
  }
  const own = i.queue.filter((c) => c.round === r);
  const drafts = own.length ? [] : triageDrafts(i.dir, r);
  const src = own.length ? own : drafts;
  return src.map((c) => {
    const route =
      (c.route?.length ? c.route : (routeEvents.get(c.id ?? "") ?? routeEvents.get(c.title))) ??
      null;
    const status = c.status ?? "unknown";
    const mine = gates.filter((g) => (c.pr && String(g.pr) === c.pr) || (c.id && g.card === c.id));
    const doer = route?.[0]?.agent ?? route?.[0]?.step ?? "fixer";
    const backs: LoopCard["backs"] = [];
    for (const g of mine) {
      const cycles = num(g.cycles) ?? num(g.qaCycles);
      if (cycles && cycles > 1)
        backs.push({ gate: g.qaCycles ? "QA" : "gate", n: cycles - 1, doer });
    }
    let at = -1;
    if (route) {
      const run = i.agents.find((a) => a.component && a.component === c.component);
      const live = run ? route.findIndex((s) => s.agent && run.agent.endsWith(s.agent)) : -1;
      if (status === "done") at = route.length;
      else if (live >= 0) at = live;
      else if (status === "in_review")
        at = Math.max(
          0,
          route.findIndex((s) => /review/i.test(s.step)),
        );
      else if (status === "in_progress") at = 0;
    }
    return {
      id: c.id ?? c.title.slice(0, 24),
      title: c.title,
      component: c.component,
      where: c.page,
      from: sourceOfCard(c),
      status: status as LoopCard["status"],
      route: route?.map((s) => ({ step: s.step, agent: s.agent })) ?? null,
      at,
      pr: c.pr,
      backs,
    };
  });
}

/** `qa/triage-round-N.json`: the triager's drafts, the only record of a round's cards before they reach the queue. */
function triageDrafts(dir: string, r: number): QueueCard[] {
  const f = join(dir, "qa");
  if (!listDir(f, ".json").includes(`triage-round-${r}.json`)) return [];
  const issues =
    readJson<{ issues?: Array<Record<string, unknown>> }>(join(f, `triage-round-${r}.json`))
      ?.issues ?? [];
  return issues.map((x) => ({
    id: typeof x.id === "string" ? x.id : undefined,
    title: String(x.summary ?? x.title ?? x.id ?? "").slice(0, 160),
    // A draft says nothing about how its card ended: unknown, not todo.
    status: "unknown" as unknown as QueueCard["status"],
    page: typeof x.page === "string" ? x.page : undefined,
    severity: typeof x.severity === "string" ? x.severity : undefined,
  }));
}
