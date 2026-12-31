/**
 * The run's one perf optimization before go-live (#965 g), as a step the run loop calls. It replaces "Source:
 * perf optimization" of `skills/migration-orchestrator/phases/parity.md`, where the LLM dispatched
 * `perf-optimizer` per card and judged its own result.
 *
 * What holds:
 *   - Once per run (`perf-opt-end`): `phases/parity.md` allows one optimization round, a second belongs to a
 *     new run. Killed at any point, it goes on from its `perf-opt-step` records: the evidence is not measured
 *     twice, and the dispatch resumes its session through the worker as the page loop's does.
 *   - The dispatch is the page loop's: the same worker, a writer on its own branch cut from the migration
 *     branch, and the PR to that branch, which the hub opens and never merges.
 *   - Code measures the result: the candidate before (the migration branch's deploy) and after (the PR's
 *     deploy) in ONE `parity vitals` run, as the benchmark notes that two runs do not compare. Only a score
 *     that moved up on the whole and fell on no page is `improved`; flat, worse or unmeasured is never kept.
 *     None of them holds the go-live: the gate only needs the round ended, and the PR says it is no improvement.
 *   - A try that could not end it (no report, GitHub silent, no deploy yet) is a `perf-opt-end` with
 *     `inconclusive`: the run counts those, and two in a row are a person's, where nothing on record would
 *     have it decide the same try for ever.
 *
 * Not here: the render-location leg (`skills/knowledge/perf/render-location.md`), whose signals no Lighthouse
 * audit carries. The record says so on every run.
 *
 * In an optimize run (kind `optimize`, `optimize.ts`) this is the run's work, with four seams and nothing else
 * changed: the pages and the opportunities are the baseline's (measured already, so not measured again); the side
 * "before" is the candidate when one is recorded, else production itself, which is the code before any change;
 * phone and desktop are judged each on its own; and a change that passed on the score is kept only when a parity run
 * of the PR's deploy against that "before" finds no critical or high difference, on screen or in the content
 * (`visualChange`). A faster page that looks or reads otherwise is `changed`, never `improved`.
 *
 * And it runs once per ROUND (`state.round`), not once per run: the run router opens the next round after one ended
 * (`run-router.ts`, `optimization`). Each round's records carry `round`, so a round never reads another's steps.
 *   - One cause per round: the costliest opportunity no earlier round of the run tried. A cause tried before, kept or
 *     not, is never dispatched again; its attempt and measured result go into the agent's data as `tried`.
 *   - "Before" is where the last kept round left the page (its PR's deploy, merged before the next round starts),
 *     measured again for the causes that are left; with nothing kept yet the baseline's measurement still stands.
 *   - The visual check compares with the page before the RUN, never the round's "before": a round compared with the
 *     round before it would let small changes add up, each under the bar, to one nobody saw.
 *   - Memory is a cause and a guard (#1069, `engine/memory.ts`). A page whose memory grew after leaving and coming
 *     back is the cause `memory-leak`, ranked with the others by its bytes. A memory round is kept only when memory
 *     fell beyond the noise, rose nowhere, and the score did not fall; a score round that raised memory beyond the
 *     noise is `worse`. A side with no memory reading judges nothing: a memory round is then `unmeasured`, and a score
 *     round is judged on its score alone, as before memory was read, and says so.
 */
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { compareMemory, likelyLeak } from "../engine/memory.ts";
import { emitEvent } from "../events.ts";
import { skillPart } from "../llm/skill.ts";
import { UNTRUSTED_DATA_RULE, wrapUntrusted } from "../llm/untrusted.ts";
import { normPath } from "../migrate/coverage.ts";
import { loadPlan } from "../migrate/plan.ts";
import { discoverRuns } from "../storage/fs.ts";
import type { MemoryReading } from "../types/schema.ts";
import { defaultOutput, readEvents, readJson } from "./data.ts";
import { devServer } from "./go-live-sources.ts";
import type { BaselineRecord } from "./optimize.ts";
import type { Json } from "./page-loop-record.ts";
import { AGENT_LIMITS, candidateOf } from "./page-loop-steps.ts";
import { type GitHub, PREVIEW_POLLS, type PageLoopDeps } from "./page-loop.ts";
import { admitDispatch, releaseDispatch } from "./run-ceiling.ts";
import { MIGRATION_BRANCH, type Run } from "./target-repo.ts";
import { type Worker, runProcess } from "./worker.ts";

export const PERF_BRANCH = "parity/perf-optimization";
/** `phases/parity.md`, step 3: below this an opportunity is noise, and no work is invented to fill the round. */
const FLOOR = { ms: 200, bytes: 50_000 };
/**
 * PROVISIONAL: Lighthouse performance points a page has to move to count. One run of TBT swings by seconds
 * (`agents/perf-optimizer.md`); `--runs 3` takes the median, and this is the margin left above it.
 */
const NOISE = 5;
export const RUNS = "3";
const LEG2 = "the render-location leg is not run by code (render-location.md)";

export type PerfOptStatus =
  | "improved"
  | "flat"
  | "worse"
  | "unmeasured"
  | "nothing"
  | "failed"
  /** The plugin ran it: its round is on record as closed, or its cards are in the queue (`pluginOptimized`). */
  | "plugin"
  /** An optimize run: faster, but the PR's deploy differs from the page before it, on screen or in its content. */
  | "changed"
  /** Not ended: tried again on the next call, from its records. */
  | "inconclusive";

export interface PerfOptRecord {
  status: PerfOptStatus;
  reason: string;
  /** Only `improved` is kept as an improvement; every other PR is said not to be one. */
  kept: boolean;
  branch: string;
  pr?: number;
  before?: { runId: string; opportunities: number };
  /**
   * By page: Lighthouse performance on the candidate before and after, from one run. In an optimize run each key is
   * `<page> (<viewport>)`, and `url` is the PR's deploy the final measurement times.
   */
  after?: {
    runId: string;
    pages: Record<string, { before: number | null; after: number | null }>;
    url?: string;
    /** An optimize run: browser memory on each side by `<page> (<viewport>)`, from the same run; absent before #1069. */
    memory?: MemoryPairs;
  };
  /** An optimize run: the parity run of the PR's deploy against the page before it (`visualChange`). */
  visual?: { runId: string; critical: number; high: number };
  /** An optimize run: its round (`state.round`); every other run has one optimization and no round. */
  round?: number;
  /** An optimize run: the one opportunity this round dispatched; absent = none was left to try. */
  cause?: Opportunity;
  /** An optimize run: the deploy the round started from, when it is not the page before the run (a kept round's). */
  from?: string;
  /** What the dispatch cost, as the worker priced it; null = it did not say (the router counts the agent's ceiling). */
  costUsd?: number | null;
}

/** One Lighthouse opportunity, as `parity vitals` aggregates it (`diff/lighthouse.ts`). */
export interface Opportunity {
  id: string;
  title?: string;
  savingsMs: number;
  savingsBytes: number;
}

export interface PerfOptOptions {
  dir: string;
  output?: string;
  signal?: AbortSignal;
}
export interface PerfOptDeps {
  parity: PageLoopDeps["parity"];
  worker: Worker;
  github: Pick<GitHub, "find" | "head" | "preview">;
  /** The environment of the `gh` call that opens the PR: the organization's credential, from the caller. */
  env: NodeJS.ProcessEnv;
  run?: Run;
  /** Between two reads of the PR's deploy, which takes minutes; the page loop's default. */
  pollMs?: number;
}

type Ev = { type: string; [k: string]: unknown };
type MemoryPairs = Record<string, { before: MemoryReading | null; after: MemoryReading | null }>;
type Step = "evidence" | "dispatch" | "pr" | "after" | "visual";

/**
 * The round of the plugin's one optimization, once there is proof it went through. The plugin sets
 * `state.perf.optimizeRound` to the round after the verification that starts it (`phases/parity.md`), and what it
 * found is only cards after that round's triage, which the hub does not run. So the number alone, taken over in
 * between, says nothing was optimized. Proof is one of its cards, or a summary from before the hub conducted (the
 * hub's own rounds take the same numbers): that round's, or the one before it with nothing found to optimize, which
 * adds no round. Not knowing which is the safe side: the hub optimizing again costs an agent, a skipped one loses the
 * run's perf PR.
 */
function pluginOptimized(events: Ev[], state?: Json | null): number | null {
  const round = state?.perf?.optimizeRound;
  if (typeof round !== "number") return null;
  const queue: Array<{ id?: unknown }> = Array.isArray(state?.queue) ? state.queue : [];
  if (queue.some((c) => String(c?.id ?? "").split(":")[1] === "perf-optimization")) return round;
  const hub = events.findIndex((e) => e.type === "run-loop-start");
  const before = hub < 0 ? events : events.slice(0, hub);
  // `performance` is the id of perf regression too, which runs every round: one entry at 0 can be only its count, and
  // the optimization's findings then wait for a triage the hub never runs. Proof is both reports at 0, and no
  // per-source event of that round that found something.
  const found = before.some(
    (e) =>
      e.type === "source-run" &&
      e.source === "performance" &&
      Number(e.round) === round - 1 &&
      e.found !== 0,
  );
  const nothing = (e: Ev) => {
    if (found || Number(e.round) !== round - 1 || !Array.isArray(e.sources)) return false;
    const perf = e.sources.filter((s) => s?.id === "performance");
    return perf.length >= 2 && perf.every((s) => s.ran === true && s.found === 0);
  };
  return before.some((e) => e.type === "round-summary" && (Number(e.round) >= round || nothing(e)))
    ? round
    : null;
}

/** The last end, or the plugin's (`pluginOptimized`): a second one would open a second PR in a run that allows one. */
export function lastPerfOptimization(events: Ev[], state?: Json | null): PerfOptRecord | null {
  const e = events.filter((x) => x.type === "perf-opt-end").at(-1);
  const round = e ? null : pluginOptimized(events, state);
  if (round !== null)
    return {
      ...{ status: "plugin", kept: false, branch: PERF_BRANCH },
      reason: `the plugin ran the run's one perf optimization for round ${round} (state.perf.optimizeRound)`,
    };
  if (!e) return null;
  const { ts: _t, type: _y, seq: _s, ...rec } = e;
  return rec as unknown as PerfOptRecord;
}

/** Every `perf-opt-end`, oldest first, stripped to its record. */
export function perfOptEnds(events: Ev[]): PerfOptRecord[] {
  return events
    .filter((x) => x.type === "perf-opt-end")
    .map(({ ts: _t, type: _y, seq: _s, ...rec }) => rec as unknown as PerfOptRecord);
}
/** The round of an optimize run's record. The first slice wrote none, in the run's only round: the run's first, 0. */
export const roundOf = (e: object) => Number((e as { round?: unknown }).round ?? 0) || 0;
/** Each round's branch: the first keeps the one the first slice opened its PR from, so a run in flight finds it. */
const branchOf = (round: number) => (round ? `${PERF_BRANCH}-r${round}` : PERF_BRANCH);

export async function runPerfOptimization(
  o: PerfOptOptions,
  deps: PerfOptDeps,
): Promise<PerfOptRecord> {
  const dir = resolve(o.dir);
  const output = o.output ?? defaultOutput(dir);
  const signal = o.signal ?? new AbortController().signal;
  const events = readEvents(dir) as Ev[];
  const state = readJson<Json>(join(dir, "migration.json")) ?? {};
  const optimize = state.kind === "optimize";
  // An optimize run's round; every other run has one optimization, with no round.
  const round = optimize ? Number(state.round) || 0 : null;
  const mine = (e: Ev) => round === null || roundOf(e) === round;
  const ended =
    round === null
      ? lastPerfOptimization(events, state)
      : (perfOptEnds(events.filter(mine)).at(-1) ?? null);
  if (ended && ended.status !== "inconclusive") return ended;
  const branch = branchOf(round ?? 0);
  const rec: PerfOptRecord = {
    status: "inconclusive",
    reason: "",
    kept: false,
    branch,
    ...(round === null ? {} : { round }),
  };
  const end = (status: PerfOptStatus, reason: string): PerfOptRecord => {
    Object.assign(rec, { status, reason, kept: status === "improved" });
    emitEvent(dir, "perf-opt-end", { ...rec });
    return rec;
  };
  /** Not ended: the next call goes on from the steps on record. */
  const held = (reason: string) => end("inconclusive", reason);
  const done = new Map<Step, Json>();
  for (const e of events)
    if (e.type === "perf-opt-step" && e.outcome === "ok" && mine(e))
      done.set(e.step as Step, e.data as Json);
  const step = async (name: Step, f: () => Promise<{ ok: boolean; data: Json }>) => {
    const had = done.get(name);
    if (had) return had;
    const r = await f();
    emitEvent(dir, "perf-opt-step", {
      step: name,
      outcome: r.ok ? "ok" : "inconclusive",
      data: r.data,
      ...(round === null ? {} : { round }),
    });
    return r.data;
  };

  const plan = loadPlan(dir);
  const prod: string | undefined = state.source?.prodUrl ?? plan?.url;
  const baseline = optimize ? baselineOf(events) : null;
  // An optimize run changes production's own code: with no candidate recorded, production is the page before.
  const cand = candidateOf(state) ?? (optimize ? prod : undefined);
  // The rounds of this run that ended before this one: what they tried, and where the last kept one left the page.
  const prior =
    round === null
      ? []
      : perfOptEnds(events).filter((e) => roundOf(e) < round && e.status !== "inconclusive");
  const kept = prior.filter((e) => e.kept && e.after?.url).at(-1);
  const before = kept?.after?.url ?? cand;
  if (before && before !== cand) rec.from = before;
  const tried = prior.flatMap((e) =>
    e.cause
      ? [
          {
            ...{ round: e.round, cause: e.cause.id, status: e.status, reason: e.reason },
            ...(e.pr ? { pr: e.pr } : {}),
          },
        ]
      : [],
  );
  if (!plan || !prod || !cand || !before)
    return end("unmeasured", "no plan, production or candidate URL is recorded");
  // Nothing measured on a dev server would verify a transform (`phases/parity.md`).
  if (devServer(cand))
    return end(
      "unmeasured",
      `the candidate ${cand} is a dev server: nothing would measure the result`,
    );
  // A page the baseline could not measure on any viewport has no "before" to beat: it is left out, and said there.
  const pages = optimize
    ? (baseline?.pages ?? []).filter((p) =>
        Object.values(baseline?.readings?.[p] ?? {}).some((r) => r !== null),
      )
    : pagesOf(plan);
  if (!pages.length)
    return end("unmeasured", optimize ? "no baseline measured a page" : "no plan page is done");
  const base = typeof state.target?.branch === "string" ? state.target.branch : MIGRATION_BRANCH;
  const vitals = async (before: string, after: string) => {
    const since = Date.now();
    const r = await deps.parity(
      [
        ...["vitals", "--prod", before, "--cand", after, "--urls", pages.join(",")],
        ...(optimize ? ["--viewports", "mobile,desktop", "--memory"] : []),
        ...["--runs", RUNS, "--output", output],
      ],
      signal,
    );
    const run = discoverRuns(dir, output)
      .filter((x) => Date.parse(x.timestamp) >= since - 1000)
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp))[0];
    const report = run && readJson<Json>(run.reportPath);
    return run && report
      ? { run, report }
      : { reason: `parity vitals left no report (exit ${r.exit})` };
  };

  // ---- 1. the evidence: what Lighthouse says the candidate could save --------------------------------
  const evidence = await step("evidence", async () => {
    // The baseline measured production already, with the opportunities: an optimize run does not time it twice,
    // until a kept round changed the page, which is then measured again for the causes left.
    if (baseline?.vitalsDir && baseline.runId && before === cand) {
      const read = readJson<Json>(join(baseline.vitalsDir, "vitals.json"));
      if (!read)
        return {
          ok: false,
          data: { reason: `the baseline's vitals.json is gone (${baseline.runId})` },
        };
      const all: Json[] = read.opportunities ?? [];
      const worth = all.filter((x) => x.savingsMs >= FLOOR.ms || x.savingsBytes >= FLOOR.bytes);
      const fromBase = Object.fromEntries(
        Object.entries(baseline.readings ?? {}).flatMap(([p, byVp]) =>
          Object.entries(byVp).map(([vp, r]) => [`${p} (${vp})`, r?.memory ?? null]),
        ),
      );
      return {
        ok: true,
        data: {
          ...{ runId: baseline.runId, dir: baseline.vitalsDir },
          opportunities: [...worth, ...leakCause(fromBase)],
        },
      };
    }
    const v = await vitals(prod, before);
    if ("reason" in v) return { ok: false, data: { reason: v.reason } };
    const file = join(dirname(v.run.reportPath), "vitals.json");
    const all: Json[] = readJson<Json>(file)?.opportunities ?? [];
    const worth = all.filter((x) => x.savingsMs >= FLOOR.ms || x.savingsBytes >= FLOOR.bytes);
    // `before` is the side `cand` of this run.
    const leak = optimize ? leakCause(memoryOf(v.report, "cand", pages)) : [];
    return {
      ok: true,
      data: { runId: v.run.id, dir: dirname(file), opportunities: [...worth, ...leak] },
    };
  });
  if (evidence.reason) return held(String(evidence.reason));
  const measured = evidence.opportunities as Json[];
  rec.before = { runId: evidence.runId, opportunities: measured.length };
  if (!measured.length)
    return end(
      "nothing",
      `no opportunity over ${FLOOR.ms} ms or ${FLOOR.bytes / 1000} KB; ${LEG2}`,
    );
  // An optimize run: the costliest cause no earlier round tried, alone. `nothing` with no `cause` is the fact the
  // router stops on: no cause is left that this mode may touch.
  const spent = new Set(tried.map((t) => t.cause));
  const cause =
    round === null ? undefined : nextCause(measured as Opportunity[], spent);
  if (round !== null && !cause)
    return end(
      "nothing",
      `no cause left: the ${measured.length} opportunities over ${FLOOR.ms} ms or ${FLOOR.bytes / 1000} KB were all tried in earlier rounds (${[...spent].join(", ")})`,
    );
  if (cause) rec.cause = cause;
  const opportunities: Json[] = cause ? [cause] : measured;

  // ---- 2. perf-optimizer, once, on its own branch: the page loop's worker ------------------------------
  const dispatched = await step("dispatch", async () => {
    const id = `perf-opt-${Date.now()}`;
    const limits = AGENT_LIMITS["perf-optimizer"] as { maxTurns: number; maxBudgetUsd: number };
    // The run's dollar ceiling, as at every door: this worker may be a remote one, whose `dispatch()` cannot read it.
    const over = admitDispatch(dir, { id, maxBudgetUsd: limits.maxBudgetUsd });
    if (over) return { ok: false, data: { reason: over.reason } };
    const out = await deps.worker.run(
      {
        ...{
          id,
          isolation: "perf-optimization",
          branch,
          write: true,
        },
        job: {
          agent: "perf-optimizer",
          prompt: prompt({
            state,
            dir,
            prod,
            cand: before,
            pages,
            base,
            evidence,
            opportunities,
            optimize,
            tried,
          }),
          ...limits,
          task: { phase: "go-live" },
        },
      },
      { signal, beat: () => {} },
    ).finally(() => releaseDispatch(dir, id));
    // A limit, a stop or a lost worker is tried again; the worker resumes the session where it ran.
    const costUsd = typeof out.costUsd === "number" ? out.costUsd : null;
    if (out.status === "failed")
      return { ok: true, data: { failed: out.reason ?? "no reason given", costUsd } };
    return out.status === "done"
      ? { ok: true, data: { costUsd } }
      : { ok: false, data: { reason: `perf-optimizer ${out.status}: ${out.reason ?? ""}` } };
  });
  if (dispatched.reason) return held(String(dispatched.reason));
  if (optimize) rec.costUsd = typeof dispatched.costUsd === "number" ? dispatched.costUsd : null;
  if (dispatched.failed) return end("failed", `perf-optimizer failed: ${dispatched.failed}`);

  // ---- 3. the PR to the migration branch, opened by the hub and never merged ---------------------------
  const opened = await step("pr", async () => {
    const had = await deps.github.find(branch);
    if (had) return { ok: true, data: { pr: had } };
    const r = await (deps.run ?? runProcess)(
      [
        ...["gh", "pr", "create", ...repo(state), "--base", base, "--head", branch],
        ...[
          "--title",
          cause
            ? `perf: ${cause.title ?? cause.id} (optimize round ${round})`
            : optimize
              ? "perf: the costliest causes the baseline measured"
              : "perf: the optimization round before go-live",
        ],
        ...[
          "--body",
          `Transforms from perf-optimizer on ${opportunities.length} Lighthouse opportunities (run ${evidence.runId}). The hub measures this PR's deploy against ${optimize ? "the page before it, on phone and desktop, and checks that nothing on screen or in the content changed," : `${base}'s`} before it counts as an improvement. Do not merge before that.`,
        ],
      ],
      { cwd: join(dir, ".."), env: deps.env, signal },
    );
    if (/no commits between/i.test(`${r.out}${r.err}`)) return { ok: true, data: { empty: true } };
    const pr = Number(/\/pull\/(\d+)/.exec(r.out)?.[1]);
    return r.exit === 0 && pr
      ? { ok: true, data: { pr } }
      : {
          ok: false,
          data: { reason: `the PR could not be opened: ${(r.err || r.out).trim().slice(-300)}` },
        };
  });
  if (opened.reason) return held(String(opened.reason));
  if (opened.empty) return end("nothing", `perf-optimizer committed nothing; ${LEG2}`);
  rec.pr = opened.pr as number;

  // ---- 4. before and after, in one run ----------------------------------------------------------------
  let head: { sha: string };
  let preview: Awaited<ReturnType<GitHub["preview"]>>;
  try {
    head = await deps.github.head(rec.pr);
    preview = null;
    // As the page loop waits for it: a deploy of a commit pushed a moment ago is still being made.
    for (let i = 0; !preview && i < PREVIEW_POLLS && !signal.aborted; i++) {
      if (i) await delay(deps.pollMs ?? 15_000, undefined, { signal }).catch(() => {});
      preview = await deps.github.preview(head.sha);
    }
  } catch (e) {
    // GitHub did not answer: that is not "no deploy", it is asked again on the next call.
    return held(`GitHub did not say where PR ${rec.pr} is deployed: ${(e as Error).message}`);
  }
  if (signal.aborted) return rec;
  if (!preview) return held(`the deploy of ${head.sha.slice(0, 8)} is not ready yet`);
  if ("failed" in preview) return end("unmeasured", preview.failed);
  const url = (preview as { url: string }).url;
  const after = await step("after", async () => {
    const v = await vitals(before, url);
    if ("reason" in v) return { ok: false, data: { reason: v.reason } };
    const memory = optimize ? memoryPairs(v.report, pages) : null;
    return {
      ok: true,
      data: {
        ...{ runId: v.run.id, pages: scores(v.report, pages, optimize) },
        ...(memory ? { memory } : {}),
      },
    };
  });
  if (after.reason) return held(String(after.reason));
  rec.after = {
    ...{ runId: after.runId, pages: after.pages },
    ...(optimize ? { url } : {}),
    ...(after.memory ? { memory: after.memory as MemoryPairs } : {}),
  };
  const judged = optimize
    ? judgeWithMemory(rec.after.pages, rec.after.memory, cause?.id === MEMORY_CAUSE)
    : judge(rec.after.pages);
  if (!optimize || judged[0] !== "improved") return end(...judged);

  // ---- 5. an optimize run: the page did not change, on screen or in its content ---------------------------
  // Against the page before the RUN (`cand`), not this round's `before`: see the header.
  const visual = await step("visual", async () => {
    const had = new Set(discoverRuns(dir, output).map((x) => x.id));
    const r = await deps.parity(
      [
        ...["run", "--prod", cand, "--cand", url, "--pages", pages.join(",")],
        ...["--flows", "none", "--vitals-pages", "0", "--llm", "none", "--output", output],
      ],
      signal,
    );
    const run = discoverRuns(dir, output)
      .filter((x) => !had.has(x.id))
      .sort((a, b) => b.timestamp.localeCompare(a.timestamp))[0];
    const report = run && readJson<Json>(run.reportPath);
    if (!run || !report)
      return { ok: false, data: { reason: `parity run left no report (exit ${r.exit})` } };
    return { ok: true, data: { runId: run.id, verdict: report.verdict ?? null } };
  });
  if (visual.reason) return held(String(visual.reason));
  const seen = visualChange(visual.verdict);
  if (seen.counts) rec.visual = { runId: String(visual.runId), ...seen.counts };
  if (seen.changed === null)
    return end("unmeasured", `${judged[1]}; but run ${visual.runId} ${seen.reason}`);
  if (seen.changed) return end("changed", `${judged[1]}; but run ${visual.runId} ${seen.reason}`);
  return end("improved", `${judged[1]}; run ${visual.runId} ${seen.reason}`);
}

/**
 * Whether a parity run of the PR's deploy against the page before it saw a change: a critical or high finding is
 * one, a lower one is the noise two live loads of one page show. `null`: it could not judge, which is never "no
 * change". Pure.
 */
export function visualChange(verdict: Json | null | undefined): {
  changed: boolean | null;
  reason: string;
  counts?: { critical: number; high: number };
} {
  if (!verdict || verdict.status === "inconclusive" || typeof verdict.critical !== "number")
    return { changed: null, reason: "could not compare the PR's deploy with the page before it" };
  const counts = { critical: verdict.critical, high: Number(verdict.high) || 0 };
  const n = counts.critical + counts.high;
  return n
    ? {
        changed: true,
        counts,
        reason: `found ${counts.critical} critical and ${counts.high} high differences against the page before it`,
      }
    : {
        changed: false,
        counts,
        reason: "found no critical or high difference against the page before it",
      };
}

/** The last baseline that measured something (`optimize.ts`, `lastBaseline`; read here so neither file imports the other's code). */
function baselineOf(events: Ev[]): BaselineRecord | null {
  const e = events.filter((x) => x.type === "baseline-end" && x.status === "measured").at(-1);
  return e ? (e as unknown as BaselineRecord) : null;
}

/**
 * The costliest opportunity not in `spent`: the most milliseconds, then the most bytes, as `parity vitals` orders
 * them. Undefined = none is left. Pure.
 */
export function nextCause(opportunities: Opportunity[], spent: ReadonlySet<string>) {
  const left = opportunities
    .filter((o) => typeof o?.id === "string" && !spent.has(o.id))
    .sort((a, b) => b.savingsMs - a.savingsMs || b.savingsBytes - a.savingsBytes)[0];
  return left
    ? {
        id: left.id,
        ...(typeof left.title === "string" ? { title: left.title } : {}),
        ...{ savingsMs: left.savingsMs, savingsBytes: left.savingsBytes },
      }
    : undefined;
}

/** improved / flat / worse / unmeasured, from the same run's before and after. Pure. */
export function judge(
  pages: Record<string, { before: number | null; after: number | null }>,
): [PerfOptStatus, string] {
  const rows = Object.entries(pages);
  const missing = rows.filter(([, s]) => s.before === null || s.after === null).map(([p]) => p);
  if (!rows.length || missing.length)
    return [
      "unmeasured",
      `no Lighthouse score on both sides for ${missing.join(", ") || "any page"}`,
    ];
  const deltas = rows.map(([p, s]) => [p, (s.after as number) - (s.before as number)] as const);
  const fell = deltas.filter(([, d]) => d < -NOISE).map(([p, d]) => `${p} ${d}`);
  if (fell.length) return ["worse", `the score fell on ${fell.join(", ")}`];
  const mean = deltas.reduce((n, [, d]) => n + d, 0) / deltas.length;
  if (mean < NOISE)
    return ["flat", `the score moved ${mean.toFixed(1)} on average, inside the noise (${NOISE})`];
  return ["improved", `the score rose ${mean.toFixed(1)} on average, and fell on no page`];
}

export const MEMORY_CAUSE = "memory-leak";

/**
 * The cause `memory-leak`, when a page-viewport grew beyond the noise after leaving and coming back: the one that grew
 * the most heap, its bytes as the savings so it ranks with the others by what it holds. Pure.
 */
export function leakCause(byKey: Record<string, MemoryReading | null>): Opportunity[] {
  const leaks = Object.entries(byKey)
    .map(([at, r]) => ({ at, what: likelyLeak(r), heap: r?.growth?.heap.median ?? 0 }))
    .filter((x) => x.what.length)
    .sort((a, b) => b.heap - a.heap);
  const top = leaks[0];
  if (!top) return [];
  const more = leaks.length > 1 ? ` (and ${leaks.length - 1} more page-viewports)` : "";
  return [
    {
      id: MEMORY_CAUSE,
      title: `memory grows each time a visitor leaves ${top.at} and comes back: ${top.what.join(", ")}${more}`,
      savingsMs: 0,
      savingsBytes: Math.max(0, top.heap),
    },
  ];
}

/**
 * The optimize run's gate, score and memory (see the header): `judge` on the score, then memory by page-viewport. A
 * memory round needs memory to fall and the score not to fall; a score round must not raise memory. Pure.
 */
export function judgeWithMemory(
  pages: Record<string, { before: number | null; after: number | null }>,
  memory: MemoryPairs | undefined,
  memoryRound: boolean,
): [PerfOptStatus, string] {
  const lh = judge(pages);
  const rows = Object.entries(memory ?? {}).map(([at, m]) => ({
    at,
    ...compareMemory(m.before, m.after),
  }));
  const rose = rows.filter((r) => r.verdict === "worse").map((r) => `${r.at} ${r.rose.join(", ")}`);
  const fell = rows
    .filter((r) => r.verdict === "better")
    .map((r) => `${r.at} ${r.fell.join(", ")}`);
  const unread = rows.filter((r) => r.verdict === "inconclusive").map((r) => r.at);
  if (!memoryRound) {
    if (lh[0] !== "improved") return lh;
    if (rose.length)
      return ["worse", `${lh[1]}; but memory rose beyond the noise on ${rose.join("; ")}`];
    if (!rows.length || unread.length === rows.length)
      return [lh[0], `${lh[1]}; memory was not read on both sides, so it was not judged`];
    return lh;
  }
  if (lh[0] === "worse" || lh[0] === "unmeasured") return lh;
  if (!rows.length || unread.length)
    return ["unmeasured", `no memory reading on both sides for ${unread.join(", ") || "any page"}`];
  if (rose.length) return ["worse", `memory rose beyond the noise on ${rose.join("; ")}`];
  if (!fell.length) return ["flat", "memory moved inside the noise on every page"];
  return ["improved", `memory fell beyond the noise on ${fell.join("; ")}, and ${lh[1]}`];
}

/** Browser memory of one side by `<page> (<viewport>)`; null = not read. */
function memoryOf(
  report: Json,
  side: string,
  pages: string[],
): Record<string, MemoryReading | null> {
  const out: Record<string, MemoryReading | null> = {};
  for (const p of pages)
    for (const vp of ["mobile", "desktop"]) {
      let m: MemoryReading | null = null;
      for (const f of report.flowCaptures ?? [])
        if (f.side === side && f.viewport === vp)
          for (const c of f.pages ?? [])
            if (
              URL.canParse(c.url) &&
              normPath(new URL(c.url).pathname) === normPath(p) &&
              c.memory
            )
              m = c.memory as MemoryReading;
      out[`${p} (${vp})`] = m;
    }
  return out;
}

/** Before (`prod`) and after (`cand`) memory from one run, by `<page> (<viewport>)`. */
function memoryPairs(report: Json, pages: string[]): MemoryPairs {
  const b = memoryOf(report, "prod", pages);
  const a = memoryOf(report, "cand", pages);
  return Object.fromEntries(Object.keys(b).map((k) => [k, { before: b[k] ?? null, after: a[k] ?? null }]));
}

/**
 * Lighthouse performance by page on each side: `prod` is the candidate before, `cand` after. `byViewport`: one key
 * per page and viewport (`<page> (<viewport>)`), so a phone that got slower is not hidden by a faster desktop.
 */
function scores(report: Json, pages: string[], byViewport = false) {
  const of = (side: string, page: string, vp?: string): number | null => {
    for (const f of report.flowCaptures ?? [])
      if (f.side === side && (!vp || f.viewport === vp))
        for (const p of f.pages ?? [])
          if (normPath(new URL(p.url).pathname) === normPath(page))
            return typeof p.lhScores?.performance === "number" ? p.lhScores.performance : null;
    return null;
  };
  if (byViewport)
    return Object.fromEntries(
      pages.flatMap((p) =>
        ["mobile", "desktop"].map((vp) => [
          `${p} (${vp})`,
          { before: of("prod", p, vp), after: of("cand", p, vp) },
        ]),
      ),
    );
  return Object.fromEntries(pages.map((p) => [p, { before: of("prod", p), after: of("cand", p) }]));
}

/** The pages that time a store: its home, a listing and a product, else the first done ones. Three at most. */
function pagesOf(plan: NonNullable<ReturnType<typeof loadPlan>>): string[] {
  const done = plan.pages.filter((p) => p.status === "done");
  const kinds = ["home", "plp", "pdp"].flatMap((k) => done.find((p) => p.kind === k)?.path ?? []);
  return (kinds.length ? kinds : done.map((p) => p.path)).slice(0, 3);
}

function prompt(x: {
  state: Json;
  dir: string;
  prod: string;
  cand: string;
  pages: string[];
  base: string;
  evidence: Json;
  opportunities: Json[];
  optimize: boolean;
  tried: Json[];
}): string {
  const slots = {
    ...{ targetDir: "the current directory", prodUrl: x.prod, candUrl: x.cand },
    ...{ pages: x.pages.join(", "), vitalsDir: String(x.evidence.dir), baseBranch: x.base },
    conventions: JSON.stringify(x.state.conventions?.rules ?? []),
    gates: JSON.stringify(x.state.conventions?.gates ?? []),
  };
  return [
    "target: perf-optimization",
    "",
    // An optimize run has its own part: no migration, and production is what the page must still look like.
    x.optimize
      ? skillPart("dispatch", "perf-optimization-site", slots)
      : skillPart("dispatch", "perf-optimization", slots),
    "",
    UNTRUSTED_DATA_RULE,
    wrapUntrusted("opportunities", JSON.stringify(x.opportunities.slice(0, 20))),
    // Earlier rounds' causes and what the hub measured of each: data for the agent, as the opportunities are.
    ...(x.tried.length ? [wrapUntrusted("tried", JSON.stringify(x.tried))] : []),
  ].join("\n");
}

const repo = (state: Json) =>
  typeof state.target?.repo === "string" ? ["--repo", state.target.repo] : [];
