/**
 * The two measurements of an optimize run (#1069, kind `optimize`): the baseline before anything changes, and the
 * final one once the run's perf optimization ended. Nothing is migrated: the site's own repository is the source and
 * the target, production is the reference, and the work between the two measurements is the go-live's perf
 * optimization (`go-live-perf.ts`), which the run router runs in the phase `optimization`.
 *
 * What holds:
 *   - One page per template of the inventory, the templates with the most pages first, between `OPTIMIZE_PAGES.floor`
 *     and `.ceiling`: a site with fewer templates than the floor is filled up with more examples of its biggest ones,
 *     so one odd page does not decide alone. The contract says these numbers (`contract.ts`, `optimize-pages`).
 *   - Phone and desktop, in ONE `parity vitals` run with Lighthouse, at the perf optimization's number of runs, with
 *     production on both sides: the gap between the two sides is the noise of that page, recorded next to it.
 *   - A page or a viewport with no Lighthouse score is "not measured", listed by name: never a zero, never a pass.
 *     A baseline that measured nothing is `failed`, and the router tries again, then asks a person.
 *   - The final measurement compares production with the deploy of the PR the optimization kept, in one run as the
 *     benchmark notes two runs do not compare. Nothing kept is `unchanged`, said with the optimization's own reason:
 *     the site is as the baseline measured it, and nothing is timed again for nothing.
 *
 *   - Between the two, rounds (`run-router.ts`, `optimization`): one cause each, until a stop that is a fact. The
 *     final measurement times the deploy of the LAST kept round, which holds every kept round before it (each was
 *     merged before the next one was cut), and carries the stop the router recorded.
 *
 *   - Browser memory rides in the same run (`parity vitals --memory`, `engine/memory.ts`): each reading carries the
 *     page's own median and spread over its loads, so it needs no second side to know its noise. A reading from
 *     before this field has no `memory`, and everything here reads it as "not recorded", as before.
 *
 * Not here (#1069, next): memory in the worker (nothing local measures it), a scheduled run over the starter
 * templates, and PageSpeed's remote API (`parity vitals --psi`) as the ruler.
 */
import { dirname, join, resolve } from "node:path";
import { emitEvent } from "../events.ts";
import { normPath } from "../migrate/coverage.ts";
import { type Inventory, loadInventory } from "../migrate/inventory.ts";
import { discoverRuns } from "../storage/fs.ts";
import type { MemoryReading } from "../types/schema.ts";
import { contractGate } from "./contract.ts";
import { defaultOutput, readEvents, readJson } from "./data.ts";
import { RUNS, perfOptEnds } from "./go-live-perf.ts";
import { inventoryProd } from "./inventory-step.ts";
import type { Json } from "./page-loop-record.ts";
import type { PageLoopDeps } from "./page-loop.ts";

/** Pages the baseline measures: at least `floor` when the site has them, never more than `ceiling`. */
export const OPTIMIZE_PAGES = { floor: 3, ceiling: 8 } as const;
export const OPTIMIZE_VIEWPORTS = ["mobile", "desktop"] as const;
export const OPTIMIZE_BRANCH = "parity/optimize";
/**
 * PROVISIONAL (#1069): where an optimize run's rounds end. `target`: Lighthouse performance every page and viewport
 * has a score for and reaches (90 is where Lighthouse draws the score green); `rounds`, `minutes` (from the start of the phase
 * `optimization`) and `usd` (what the rounds' agents cost; one the worker did not price counts at its ceiling) are
 * the run's limits. The contract shows them (`optimize-budget`); `budget.optimize` in the state overrides each.
 */
export const OPTIMIZE_BUDGET = { target: 90, rounds: 5, minutes: 240, usd: 20 } as const;
export type OptimizeBudget = { -readonly [K in keyof typeof OPTIMIZE_BUDGET]: number };
// biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
export function optimizeBudget(state: Record<string, any> | null | undefined): OptimizeBudget {
  const own = state?.budget?.optimize ?? {};
  const pick = (k: keyof OptimizeBudget) =>
    typeof own[k] === "number" && own[k] >= 0 ? own[k] : OPTIMIZE_BUDGET[k];
  return { target: pick("target"), rounds: pick("rounds"), minutes: pick("minutes"), usd: pick("usd") };
}

/**
 * Why an optimize run's rounds ended, with the numbers it was decided on; the run router writes it on the phase
 * change to `final-measure`. `inconclusive` is none of the facts: a round measured nothing, and the run says so.
 */
export interface OptimizeStop {
  kind: "target" | "no-gain" | "rounds" | "time" | "money" | "exhausted" | "inconclusive" | "owner";
  reason: string;
  numbers: Record<string, number | string | null>;
}

/** One page on one viewport. Every field null = that number was not in the capture, never 0. */
export interface Reading {
  /** Lighthouse performance, 0..100: the score the optimization is judged on. */
  performance: number;
  lcp: number | null;
  cls: number | null;
  /** Total blocking time: the long tasks' cost on the main thread, as Lighthouse sums it. */
  tbt: number | null;
  transferBytes: number | null;
  jsBytes: number | null;
  /** Browser memory (`MemoryReading`); absent on a run recorded before it, null fields when too few loads read. */
  memory?: MemoryReading;
}
/** By page, by viewport; null = not measured. */
export type Readings = Record<string, Record<string, Reading | null>>;

export interface BaselineRecord {
  status: "measured" | "failed";
  reason: string;
  pages?: string[];
  viewports?: string[];
  runs?: number;
  runId?: string;
  /** Where its `vitals.json` is: the optimization reads its opportunities from it, instead of measuring again. */
  vitalsDir?: string;
  readings?: Readings;
  /** Lighthouse performance points between the two sides (both production), by page and viewport. */
  spread?: Record<string, Record<string, number | null>>;
  /** `<page> (<viewport>)` of every reading that is missing. */
  notMeasured?: string[];
}

export interface FinalRecord {
  status: "measured" | "unchanged" | "failed";
  reason: string;
  pr?: number;
  url?: string;
  runId?: string;
  /** Production and the kept PR's deploy, from the same run. */
  before?: Readings;
  after?: Readings;
  notMeasured?: string[];
  /** Why the rounds ended (`OptimizeStop`), from the phase change that started this measurement. */
  stop?: OptimizeStop;
  /** The rounds that ended, and how many were kept. */
  rounds?: { ended: number; kept: number };
}

export interface MeasureDeps {
  parity: PageLoopDeps["parity"];
}

type Ev = { type: string; [k: string]: unknown };
const strip = ({ ts: _t, type: _y, seq: _s, ...rest }: Ev) => rest;

/** The last baseline that measured something, for the optimization and the final measurement. */
export function lastBaseline(events: Ev[]): BaselineRecord | null {
  const e = events.filter((x) => x.type === "baseline-end" && x.status === "measured").at(-1);
  return e ? (strip(e) as unknown as BaselineRecord) : null;
}

/** One example per template, the most read templates first, between the floor and the ceiling. Pure. */
export function baselinePages(inv: Pick<Inventory, "templates">): string[] {
  const templates = [...inv.templates]
    .filter((t) => t.examples.length)
    .sort((a, b) => b.count - a.count || a.id.localeCompare(b.id));
  const out: string[] = [];
  const add = (p: string) => {
    const path = normPath(URL.canParse(p) ? new URL(p).pathname : p);
    if (!out.includes(path)) out.push(path);
  };
  for (const t of templates) {
    if (out.length >= OPTIMIZE_PAGES.ceiling) break;
    add(t.examples[0] as string);
  }
  // Fewer templates than the floor: more pages of the biggest ones, round by round.
  for (let i = 1; out.length < OPTIMIZE_PAGES.floor; i++) {
    const more = templates.filter((t) => t.examples[i] !== undefined);
    if (!more.length) break;
    for (const t of more) if (out.length < OPTIMIZE_PAGES.floor) add(t.examples[i] as string);
  }
  return out;
}

/** The readings of one side of a `parity vitals` report. A page with no Lighthouse score is null. Pure. */
export function readingsOf(report: Json, side: string, pages: string[]): Readings {
  const out: Readings = Object.fromEntries(
    pages.map((p) => [p, Object.fromEntries(OPTIMIZE_VIEWPORTS.map((v) => [v, null]))]),
  );
  for (const f of report.flowCaptures ?? []) {
    if (f.side !== side) continue;
    for (const c of f.pages ?? []) {
      const at = typeof c.url === "string" && URL.canParse(c.url) ? new URL(c.url).pathname : null;
      const page = at === null ? undefined : pages.find((p) => normPath(at) === normPath(p));
      const perf = c.lhScores?.performance;
      if (!page || typeof perf !== "number") continue;
      const net: Json[] = Array.isArray(c.network) ? c.network : [];
      const sum = (xs: Json[]) => {
        const known = xs.filter((n) => typeof n.bytes === "number");
        return known.length ? known.reduce((s, n) => s + n.bytes, 0) : null;
      };
      const num = (x: unknown) => (typeof x === "number" ? x : null);
      (out[page] as Record<string, Reading | null>)[f.viewport] = {
        performance: perf,
        ...{ lcp: num(c.vitals?.lcp), cls: num(c.vitals?.cls), tbt: num(c.vitals?.tbt) },
        transferBytes: sum(net),
        jsBytes: sum(net.filter((n) => n.resourceType === "script")),
        ...(c.memory && typeof c.memory === "object" ? { memory: c.memory as MemoryReading } : {}),
      };
    }
  }
  return out;
}

const missingIn = (r: Readings) =>
  Object.entries(r).flatMap(([p, byVp]) =>
    Object.entries(byVp).flatMap(([vp, x]) => (x ? [] : [`${p} (${vp})`])),
  );
const total = (pages: string[]) => pages.length * OPTIMIZE_VIEWPORTS.length;

/** `parity vitals` over `pages` on both viewports, and the report it left; a reason when it left none. */
async function vitals(
  dir: string,
  output: string,
  deps: MeasureDeps,
  o: { prod: string; cand: string; pages: string[]; signal: AbortSignal },
): Promise<{ run: { id: string; reportPath: string }; report: Json } | { reason: string }> {
  // By id, not by time: a run that ended just before this one is not its report.
  const had = new Set(discoverRuns(dir, output).map((x) => x.id));
  const r = await deps.parity(
    [
      ...["vitals", "--prod", o.prod, "--cand", o.cand, "--urls", o.pages.join(",")],
      ...["--viewports", OPTIMIZE_VIEWPORTS.join(","), "--runs", RUNS],
      ...["--memory", "--output", output],
    ],
    o.signal,
  );
  const run = discoverRuns(dir, output)
    .filter((x) => !had.has(x.id))
    .sort((a, b) => b.timestamp.localeCompare(a.timestamp))[0];
  const report = run && readJson<Json>(run.reportPath);
  return run && report
    ? { run, report }
    : { reason: `parity vitals left no report (exit ${r.exit})` };
}

export async function runBaseline(
  o: { dir: string; output?: string; signal?: AbortSignal },
  deps: MeasureDeps,
): Promise<BaselineRecord> {
  const dir = resolve(o.dir);
  const output = o.output ?? defaultOutput(dir);
  const signal = o.signal ?? new AbortController().signal;
  const end = (rec: BaselineRecord) => {
    emitEvent(dir, "baseline-end", { ...rec });
    return rec;
  };
  const gate = contractGate(dir);
  if (gate) return end({ status: "failed", reason: `the baseline did not start: ${gate}` });
  const prod = inventoryProd(dir);
  if ("none" in prod) return end({ status: "failed", reason: "no production URL is recorded" });
  const inv = loadInventory(dir);
  const pages = inv ? baselinePages(inv) : [];
  if (!pages.length)
    return end({
      status: "failed",
      reason: inv ? "the inventory has no template with a page" : "there is no inventory",
    });
  const v = await vitals(dir, output, deps, { prod: prod.url, cand: prod.url, pages, signal });
  if ("reason" in v) return end({ status: "failed", reason: v.reason, pages });
  const readings = readingsOf(v.report, "prod", pages);
  const other = readingsOf(v.report, "cand", pages);
  const spread = Object.fromEntries(
    pages.map((p) => [
      p,
      Object.fromEntries(
        OPTIMIZE_VIEWPORTS.map((vp) => {
          const a = readings[p]?.[vp]?.performance;
          const b = other[p]?.[vp]?.performance;
          return [vp, a !== undefined && b !== undefined ? Math.abs(a - b) : null];
        }),
      ),
    ]),
  );
  const notMeasured = missingIn(readings);
  const rec = {
    ...{ pages, viewports: [...OPTIMIZE_VIEWPORTS], runs: Number(RUNS), runId: v.run.id },
    ...{ vitalsDir: dirname(v.run.reportPath), readings, spread, notMeasured },
  };
  if (notMeasured.length === total(pages))
    return end({
      status: "failed",
      reason: `run ${v.run.id} has no Lighthouse score for any of ${pages.length} pages`,
      ...rec,
    });
  return end({
    status: "measured",
    reason: `${total(pages) - notMeasured.length} of ${total(pages)} page-viewports measured in ${v.run.id}${notMeasured.length ? `; not measured: ${notMeasured.join(", ")}` : ""}`,
    ...rec,
  });
}

export async function runFinalMeasure(
  o: { dir: string; output?: string; signal?: AbortSignal },
  deps: MeasureDeps,
): Promise<FinalRecord> {
  const dir = resolve(o.dir);
  const output = o.output ?? defaultOutput(dir);
  const signal = o.signal ?? new AbortController().signal;
  const end = (rec: FinalRecord) => {
    emitEvent(dir, "final-measure-end", { ...rec });
    return rec;
  };
  const gate = contractGate(dir);
  if (gate)
    return end({ status: "failed", reason: `the final measurement did not start: ${gate}` });
  const events = readEvents(dir) as Ev[];
  const stop = events.filter((e) => e.type === "phase-change" && e.phase === "final-measure").at(-1)
    ?.stop as OptimizeStop | undefined;
  const ended = perfOptEnds(events).filter((e) => e.status !== "inconclusive");
  const last = ended.at(-1);
  // The last KEPT round: its deploy holds every kept round before it. A round after it that kept nothing changed
  // nothing on the branch.
  const perf = ended.filter((e) => e.kept).at(-1);
  const about = {
    ...(stop ? { stop } : {}),
    rounds: { ended: ended.length, kept: ended.filter((e) => e.kept).length },
  };
  // No round at all is an answer only when the router stopped before one (a baseline at the target).
  if (!last && !stop)
    return end({ status: "failed", reason: "the perf optimization has not ended" });
  if (!perf)
    return end({
      status: "unchanged",
      reason: last
        ? `nothing was kept (${last.status}: ${last.reason}): the site is as the baseline measured it`
        : `no round ran (${stop?.reason}): the site is as the baseline measured it`,
      ...(last?.pr ? { pr: last.pr } : {}),
      ...about,
    });
  const base = lastBaseline(events);
  const prod = inventoryProd(dir);
  const url = perf.after?.url;
  if (!base?.pages?.length || "none" in prod || !url)
    return end({
      status: "failed",
      reason: !url
        ? `PR ${perf.pr} was kept, and no deploy of it is recorded`
        : "no baseline or production URL is recorded",
    });
  const v = await vitals(dir, output, deps, {
    prod: prod.url,
    cand: url,
    pages: base.pages,
    signal,
  });
  if ("reason" in v) return end({ status: "failed", reason: v.reason, pr: perf.pr, url, ...about });
  const before = readingsOf(v.report, "prod", base.pages);
  const after = readingsOf(v.report, "cand", base.pages);
  const notMeasured = [...new Set([...missingIn(before), ...missingIn(after)])];
  const rec = { pr: perf.pr, url, runId: v.run.id, before, after, notMeasured, ...about };
  if (notMeasured.length === total(base.pages))
    return end({
      status: "failed",
      reason: `run ${v.run.id} measured no page on both sides`,
      ...rec,
    });
  return end({
    status: "measured",
    reason: `production and PR ${perf.pr}'s deploy, in ${v.run.id}${notMeasured.length ? `; not measured: ${notMeasured.join(", ")}` : ""}`,
    ...rec,
  });
}
