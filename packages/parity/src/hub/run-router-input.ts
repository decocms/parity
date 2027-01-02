/**
 * The run router's input, read from a `.parity/` directory. Apart from `run-router.ts` so the decision
 * stays a pure function that a replay can feed by hand.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type CapacityReport, capacityExitCode } from "../commands/capacity.ts";
import { loadMilestones } from "../commands/milestones.ts";
import { openHalts } from "../halts.ts";
import { normPath } from "../migrate/coverage.ts";
import { pageScoresOfRecord } from "../migrate/page-score.ts";
import { loadPlan } from "../migrate/plan.ts";
import { getTarget } from "../migrate/targets/index.ts";
import { isApproval, readQuestions } from "../questions.ts";
import { resolveRoutesScope } from "../scope/routes.ts";
import { discoverRuns } from "../storage/fs.ts";
import { prodUrlsOf } from "./candidate-url.ts";
import { defaultOutput, readEvents, readJson } from "./data.ts";
import { alive } from "./dir-lock.ts";
import { lastPerfOptimization, perfOptEnds } from "./go-live-perf.ts";
import { driftNowOf } from "./drift-now.ts";
import { goldenAgainOf } from "./golden-again.ts";
import { ownerTasksOf } from "./owner-tasks.ts";
import { type GoLiveSourcesRecord, nextAfterGoLiveSources } from "./go-live-sources.ts";
import { joinBoard, needsOfAgent } from "./joined-workers.ts";
import type { Json } from "./page-loop-record.ts";
import { agentsOnHub, hubLimits } from "./machines.ts";
import { machineCapacity } from "./milestones.ts";
import { OPTIMIZE_VIEWPORTS, lastBaseline, optimizeBudget } from "./optimize.ts";
import { AGENT_LIMITS, candidateOf } from "./page-loop-steps.ts";
import { lastHunt } from "./round-hunt.ts";
import { type VerifyRecord, nextAfterVerification, verifyKey, withBudget } from "./round-verify.ts";
import { targetOf } from "./router-input.ts";
import { readCeiling } from "./run-ceiling.ts";
import {
  type PageLoopRun,
  type RunState,
  STEP_ENDS,
  type StepId,
  type StepRun,
} from "./run-router.ts";
import { slicesOf } from "./slices.ts";

/** The run's lease: one run loop per migration, held while its process lives (`run-loop.ts`). */
export const runLease = (dir: string) => join(dir, "run-loop.lock");

/** Who holds the run's lease, when it is a live process other than `self`. */
export function leaseHolder(dir: string, self?: string): string | null {
  try {
    const l = JSON.parse(readFileSync(runLease(dir), "utf8"));
    if (l.token === self || !(Number(l.pid) > 0) || !alive(Number(l.pid), l.pst)) return null;
    return typeof l.by === "string" ? l.by : `pid ${l.pid}`;
  } catch {
    return null;
  }
}

const ENDS = new Set(["stop", "waiting", "paused", "stuck", "failed"]);

/** Throws when migration.json cannot be read: an unreadable state is not an empty one. */
export function loadRunInput(
  dirIn: string,
  o: {
    now: number;
    self?: string;
    running?: RunState["running"];
    inHand?: string[];
    /** The machine's capacity now; tests hand one in. */
    capacity?: () => CapacityReport;
    /** How many more porters the joined computers take now; tests hand one in. */
    joined?: () => number;
  },
): RunState {
  const dir = resolve(dirIn);
  // biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
  const state = readJson<Record<string, any>>(join(dir, "migration.json"));
  if (!state) throw new Error(`cannot read ${join(dir, "migration.json")}`);
  const plan = loadPlan(dir);
  const events = readEvents(dir);
  // A limit hit outside a page loop's own dispatch (a hook, another session) is only in its halt.
  const haltReset = openHalts(events)
    .filter((h) => h.reason === "usage-limit" && h.resetAt)
    .map((h) => Date.parse(h.resetAt as string))
    .filter(Number.isFinite)
    .at(-1);
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  /** A loop's run from its start and end events: the page loop's, and porting's, which ends the same way. */
  const runsOf = (start: string, endType: string) =>
    events.flatMap((s) => {
      if (s.type !== start) return [];
      const e = events.find((x) => x.type === endType && x.id === s.id);
      return [
        {
          id: String(s.id),
          page: str(s.page),
          startMs: Date.parse(s.ts),
          ...(e
            ? {
                stopMs: Date.parse(e.ts),
                end: ENDS.has(String(e.end)) ? (e.end as PageLoopRun["end"]) : "failed",
                why: str(e.why),
                reason: str(e.reason),
                ...(e.why === "usage-limit"
                  ? { resetMs: Date.parse(str(e.resetAt) ?? "") || haltReset }
                  : {}),
                ...(Array.isArray(e.questions) ? { questions: e.questions.map(String) } : {}),
              }
            : {}),
        },
      ];
    });
  const loops = runsOf("page-loop-start", "page-loop-end").flatMap(
    ({ page, ...r }) => (page ? [{ ...r, page }] : []),
  );
  const porting = runsOf("porting-start", "porting-end").map(({ page: _, ...r }) => r);
  const steps = Object.fromEntries(
    Object.entries(STEP_ENDS).map(([step, end]) => [
      step,
      events.flatMap((e): StepRun[] => {
        // The type first: parsing every event's time once per step was most of a run decision (#872).
        if (e.type !== end.event) return [];
        const atMs = Date.parse(e.ts);
        if (!Number.isFinite(atMs)) return [];
        // An end it cannot read is a failure with its reason, never a step that went through.
        const said = String(e.status);
        const status = (end.done as readonly string[]).includes(said)
          ? "done"
          : said === "waiting" || said === "limited"
            ? said
            : "failed";
        const question = e.question ?? e.questionId;
        const resetMs = Date.parse(str(e.resetAt) ?? "") || haltReset;
        return [
          {
            atMs,
            status,
            said,
            ...(typeof e.reason === "string" ? { reason: e.reason } : {}),
            ...(typeof question === "string" ? { question } : {}),
            ...(status === "limited" && resetMs ? { resetMs } : {}),
          },
        ];
      }),
    ]),
  ) as Record<StepId, StepRun[]>;
  // `parity state set phase` logs a `state-set`; the orchestrator, a `phase-change`.
  const phaseAt = events
    .filter((e) => e.type === "phase-change" || (e.type === "state-set" && e.key === "phase"))
    .at(-1);
  // Only a plan's milestones decide order; without a plan the router asks for one first.
  const output = defaultOutput(dir);
  const milestones = plan ? loadMilestones(dir, output).milestones : [];
  // Each page's newest measurement, by the same ruler the page loop stops on, and its target.
  const paths = plan?.pages.map((p) => p.path) ?? [];
  const read = paths.length ? pageScoresOfRecord(dir, output, paths) : new Map();
  const runs = read.size ? discoverRuns(dir, output) : [];
  const measured = Object.fromEntries(
    paths.map((path) => {
      const r = read.get(path);
      const atMs = Date.parse(runs.find((x) => x.id === r?.runId)?.timestamp ?? "");
      // A run with no readable time cannot be placed before or after a close, so it proves nothing.
      const reading = r?.runId && Number.isFinite(atMs) ? { ...r, atMs } : null;
      return [normPath(path), { target: targetOf(milestones, state, path), reading }];
    }),
  );
  const round = Number(state.round) || 0;
  const activeMilestone = typeof state.activeMilestone === "string" ? state.activeMilestone : null;
  const room = () => ({
    ...roomOf((o.capacity ?? (() => machineCapacity(dir, state.budget?.maxParallel)))()),
    // In memory, in the hub's process: a loop run from the CLI has no joined computer, and reads 0.
    joined: (o.joined ?? (() => joinBoard.free(dir, needsOfAgent("porter")).total))(),
  });
  return {
    now: o.now,
    phase: typeof state.phase === "string" && state.phase ? state.phase : null,
    phaseAtMs: phaseAt ? Date.parse(phaseAt.ts) : null,
    confirmed: state.autonomy?.mode === "autonomous" && !!state.autonomy.confirmedAt,
    supervised: !!state.autonomy?.confirmedAt && state.autonomy.mode !== "autonomous",
    plan,
    candidate: candidateOf(state) ?? null,
    prodUrls: prodUrlsOf(dir, state),
    milestones: milestones.map((m) => ({ id: m.id, resolved: m.resolved })),
    activeMilestone,
    routes: resolveRoutesScope(dir),
    questions: readQuestions(dir),
    loops,
    steps,
    slices: slicesOf(events),
    running: o.running ?? [],
    paused: events.reduce<Partial<Record<string, number[]>>>((m, e) => {
      const at = Date.parse(e.ts);
      if (e.type === "run-step-paused" && typeof e.step === "string" && Number.isFinite(at))
        m[e.step] = [...(m[e.step] ?? []), at];
      return m;
    }, {}),
    stepStarts: Object.fromEntries(
      events
        .filter((e) => e.type === "run-step-start" && typeof e.step === "string")
        .map((e) => [e.step, Date.parse(e.ts)] as const)
        .filter(([, at]) => Number.isFinite(at)),
    ),
    // Read only while the recording runs: it is asked before a heavy step starts beside it, and the reading counts
    // the recording's browsers already, as memory in use.
    ...(o.running?.includes("golden") ? { room: room() } : {}),
    ...(o.inHand?.length
      ? { inHand: o.inHand, seats: seatsOf(dir, state.budget?.maxParallel, o.inHand.length, room) }
      : {}),
    porting,
    kind: typeof state.kind === "string" && state.kind ? state.kind : null,
    round,
    stackPrs: state.budget?.stackPrs === true,
    verification: verificationOf(events, round, activeMilestone, Number(state.budget?.fixRounds) || 0),
    driftNow: driftNowOf(events),
    goldenAgain: goldenAgainOf(events),
    ownerTasks: ownerTasksOf(dir, events),
    budgetRaisedAtMs:
      Date.parse(events.filter((e) => e.type === "budget-request").at(-1)?.ts ?? "") || 0,
    roundStart: (() => {
      const e = events.filter((x) => x.type === "round-start").at(-1);
      const atMs = Date.parse(e?.ts ?? "");
      return e && Number.isFinite(atMs)
        ? {
            round: Number(e.round) || 0,
            atMs,
            pages: (Array.isArray(e.pages) ? e.pages : []).map(String),
          }
        : null;
    })(),
    pair: {
      source: typeof state.source?.kind === "string" ? state.source.kind : null,
      // As the transpiler step reads it.
      target:
        [state.target?.platform, state.target?.name].find((v) => typeof v === "string") ?? null,
      frameworkMajor:
        getTarget(
          [state.target?.platform, state.target?.name].find((v) => typeof v === "string") ?? "",
        )?.frameworkMajor ?? null,
    },
    measured,
    leaseHeldBy: leaseHolder(dir, o.self),
    ...ceilingOfRun(dir),
    inherited: inheritedOf(events, readQuestions(dir)),
    goLive: goLiveOf(events, round, state),
    ...(state.kind === "optimize" ? { optimize: optimizeOf(events, state) } : {}),
  };
}

/** Room for one more heavy process: an input that could not be read is never room (`capacityExitCode` 2). */
function roomOf(c: CapacityReport): NonNullable<RunState["room"]> {
  const code = capacityExitCode(c);
  return {
    ok: code === 0,
    why:
      code === 2
        ? `the machine's ${c.unknown.join(", ")} could not be read`
        : `${c.slots} slot(s), limited by ${c.limitedBy}`,
  };
}

/**
 * Agents the run could still start, for one more page beside the `pages` in hand: none when each place is a page's
 * already, when the agents running take them all, or when no computer has room.
 */
function seatsOf(
  dir: string,
  stated: number | undefined,
  pages: number,
  room: () => NonNullable<RunState["room"]>,
): number {
  const joined = joinBoard.load(dir);
  const max = hubLimits(dir, stated).max + (joined?.ceiling ?? 0);
  const free = Math.min(max - pages, max - agentsOnHub(dir) - (joined?.placed.joined ?? 0));
  if (free < 1) return 0;
  // Asked last: the answer costs a few processes.
  const r = room();
  return r.ok || r.joined ? free : 0;
}

/**
 * An optimize run's rounds from their `perf-opt-end` records, its budget, what they cost and where the page stands
 * now (#1069). The router stops on these numbers and writes them on the stop.
 */
function optimizeOf(events: Ev[], state: Json): NonNullable<RunState["optimize"]> {
  const base = lastBaseline(events as Array<{ type: string }>);
  const ends = perfOptEnds(events).filter((e) => e.status !== "inconclusive");
  const ceiling = AGENT_LIMITS["perf-optimizer"]?.maxBudgetUsd ?? 0;
  const atMs = events
    .filter((e) => e.type === "perf-opt-end" && e.status !== "inconclusive")
    .map((e) => Date.parse(e.ts));
  const rounds = ends.map((e, i) => {
    const rows = Object.values(e.after?.pages ?? {});
    const both = rows.filter((r) => r.before !== null && r.after !== null);
    return {
      ...{ round: Number(e.round ?? 0) || 0, atMs: atMs[i] ?? 0, status: e.status, kept: !!e.kept },
      ...{ cause: e.cause?.id ?? null, pr: e.pr ?? null },
      gain: both.length
        ? both.reduce((n, r) => n + (r.after as number) - (r.before as number), 0) / both.length
        : null,
    };
  });
  // A round that dispatched has `costUsd` (null = the worker did not price it: counted at the agent's ceiling, as
  // porting counts one); one that stopped before the agent cost nothing.
  const paid = ends.filter((e) => "costUsd" in e);
  const unpriced = paid.filter((e) => typeof e.costUsd !== "number").length;
  const spentUsd = paid.reduce((n, e) => n + (typeof e.costUsd === "number" ? e.costUsd : ceiling), 0);
  // Where the page stands: the last kept round's after, else the baseline. A page-viewport with no score is left
  // out and counted, never read as reaching the target. Counted over the baseline's pages, not the round's: a round
  // leaves out every page the baseline could not measure, and a page missing from it is one nobody measured.
  const kept = ends.filter((e) => e.kept && e.after).at(-1);
  const first = (p: string, vp: string) => base?.readings?.[p]?.[vp]?.performance ?? null;
  const never = (base?.pages ?? [])
    .filter((p) => OPTIMIZE_VIEWPORTS.every((vp) => first(p, vp) === null))
    .flatMap((p) => OPTIMIZE_VIEWPORTS.map((vp) => `${p} (${vp})`));
  const scores = (base?.pages ?? []).flatMap((p) =>
    OPTIMIZE_VIEWPORTS.map((vp): [string, number | null] => {
      const at = `${p} (${vp})`;
      return [at, kept ? (kept.after?.pages?.[at]?.after ?? null) : first(p, vp)];
    }),
  );
  const known = scores.filter((x): x is [string, number] => typeof x[1] === "number");
  const low = known.sort((a, b) => a[1] - b[1])[0];
  return {
    budget: optimizeBudget(state),
    pages: base?.pages ?? [],
    rounds,
    spentUsd,
    unpriced,
    lowest: low
      ? {
          ...{ score: low[1], at: low[0], measured: known.length },
          notMeasured: scores.length - known.length,
          neverMeasured: never,
          from: kept ? `round ${kept.round ?? 0}` : "baseline",
        }
      : null,
  };
}

/**
 * The go-live's three steps from their records. The sources: `golive-sources-start` (the run loop's),
 * `golive-sources-end` and `golive-sources-error`, read as tries in log order, as a verification's are.
 */
function goLiveOf(events: Ev[], round: number, state: Json): RunState["goLive"] {
  const key = `g${round}`;
  const strip = ({ ts: _t, type: _y, seq: _s, ...rec }: Ev) => rec;
  type Try = {
    atMs: number;
    end: "inconclusive" | "killed" | "judged";
    reason: string;
    rec?: GoLiveSourcesRecord;
  };
  const runs: Try[] = [];
  let open: Try | null = null;
  for (const e of events) {
    if (e.key !== key) continue;
    const atMs = Date.parse(e.ts);
    if (e.type === "golive-sources-start") {
      open = { atMs, end: "killed", reason: "it ended with no record of its own" };
      runs.push(open);
    } else if (e.type === "golive-sources-end" || e.type === "golive-sources-error") {
      const t: Try = open ?? { atMs, end: "killed", reason: "" };
      if (!open) runs.push(t);
      open = null;
      t.atMs = atMs;
      if (e.type === "golive-sources-error") t.reason = String(e.reason);
      else {
        const rec = strip(e) as unknown as GoLiveSourcesRecord;
        const next = nextAfterGoLiveSources(rec);
        Object.assign(
          t,
          rec.status === "inconclusive"
            ? { end: "inconclusive", reason: next.reason }
            : { end: "judged", rec },
        );
      }
    }
  }
  let i = runs.length;
  while (i > 0 && runs[i - 1]?.end !== "judged") i--;
  const judged = runs[i - 1]?.rec;
  const ms = (e: Ev) => Date.parse(e.ts);
  const all = <T>(type: string, f: (e: Ev) => T) =>
    events.filter((e) => e.type === type && Number.isFinite(ms(e))).map(f);
  /** The last line the test holds for, by position: two lines can share a millisecond. */
  const lastAt = (is: (e: Ev) => boolean) => {
    for (let j = events.length - 1; j >= 0; j--) if (is(events[j] as Ev)) return j;
    return -1;
  };
  return {
    sources: {
      next: judged ? nextAfterGoLiveSources(judged) : null,
      atMs: judged ? (runs[i - 1]?.atMs ?? null) : null,
      cards: judged?.sources.flatMap((x) => x.cards) ?? [],
      tries: runs
        .slice(i)
        .map((t) => ({ atMs: t.atMs, end: t.end as "inconclusive" | "killed", reason: t.reason })),
    },
    perf: (() => {
      const ends = all("perf-opt-end", (e) => ({
        atMs: ms(e),
        status: String(e.status),
        reason: String(e.reason ?? ""),
        // An optimize run's round; the first slice wrote none, in round 0.
        ...(state.kind === "optimize" ? { round: Number(e.round ?? 0) || 0 } : {}),
      }));
      // The plugin's run of it has no end event and no time: only its round, read as the step reads it.
      const plugin = ends.length ? null : lastPerfOptimization(events, state);
      return plugin ? [{ atMs: 0, status: plugin.status, reason: plugin.reason }] : ends;
    })(),
    ends: all("golive-end", (e) => ({
      atMs: ms(e),
      status: String(e.status),
      reason: String(e.reason ?? ""),
      questions: Array.isArray(e.questions) ? e.questions : [],
    })),
    roundSincePhase:
      lastAt((e) => e.type === "round-start") >
      lastAt((e) => e.type === "phase-change" || (e.type === "state-set" && e.key === "phase")),
  };
}

type Ev = ReturnType<typeof readEvents>[number];

/**
 * Open questions older than the first run loop's start, but the hub's own kinds (an approval, a step a person
 * carries out for a page loop started by hand): what the plugin parked while it conducted.
 */
function inheritedOf(events: Ev[], questions: ReturnType<typeof readQuestions>): string[] {
  const first = Date.parse(events.find((e) => e.type === "run-loop-start")?.ts ?? "");
  return questions
    .filter((q) => q.status === "open" && !isApproval(q.id) && !q.step)
    .filter((q) => !(Date.parse(String(q.ts ?? "")) >= first))
    .map((q) => q.id);
}
/**
 * The verification of this round and milestone, from `verify-round-start` (the run loop's), `verify-end`,
 * `hunt-end` and `round-summary`. Ended means all of them: a verification whose hunt or summary is missing was
 * killed halfway, and is run again (its finished steps are reused) rather than read as done.
 */
function verificationOf(
  events: Ev[],
  round: number,
  milestone: string | null,
  fixRounds: number,
): RunState["verification"] {
  const key = verifyKey(round, milestone);
  const ends = events.filter((e) => e.type === "verify-end" && e.key === key);
  const starts = events.filter((e) => e.type === "verify-round-start" && e.key === key);
  if (!ends.length && !starts.length) return null;
  const strip = ({ ts: _t, type: _y, seq: _s, ...rec }: Ev) => rec as unknown as VerifyRecord;
  const final = ends.filter((e) => e.status === "passed" || e.status === "failed").at(-1);
  const summed = events.some((e) => e.type === "round-summary" && e.round === round);
  const v = final && withBudget(events, strip(final), fixRounds);
  const hunt = v && lastHunt(events, `r${round}`);
  const next = v && hunt && summed ? nextAfterVerification(v, hunt) : null;
  // A try is what the log holds from its start to the next one: by order, since two lines share a millisecond.
  const at = (e: Ev) => events.indexOf(e);
  const tries = starts.map((s, i) => {
    const next = starts[i + 1];
    const within = (e: Ev) => at(e) > at(s) && (!next || at(e) < at(next));
    const empty = ends.find((e) => e.status === "inconclusive" && within(e));
    // A hunt whose findings could not be filed (`round-hunt.ts`) ends the try with its reason: the person asked
    // after two of them answers "retry", and the next try files them again.
    const error = events.find(
      (e) =>
        ((e.type === "verify-round-end" && e.key === key) ||
          (e.type === "hunt-unfiled" && e.key === `r${round}`)) &&
        within(e),
    );
    const said =
      empty &&
      strip(empty)
        .unmeasured?.map((u) => `${u.what} (${u.reason})`)
        .join("; ");
    return {
      atMs: Date.parse((empty ?? error ?? s).ts),
      end: empty ? ("inconclusive" as const) : ("killed" as const),
      reason: said || (error ? String(error.reason) : "it ended with no record of its own"),
    };
  });
  return {
    tries,
    next,
    ...(v?.runId ? { runId: v.runId } : {}),
    fell: v?.fell ?? [],
    cards: [...(v?.cards ?? []), ...(hunt?.cards ?? [])],
  };
}

/** Reached or not, after an owner's answer that names a new ceiling is written (`readCeiling` writes it). */
function ceilingOfRun(dir: string): Pick<RunState, "ceiling"> {
  const c = readCeiling(dir, { settle: true });
  return c?.reached ? { ceiling: { question: c.question, why: c.why } } : {};
}
