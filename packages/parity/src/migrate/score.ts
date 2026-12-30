import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readEvents } from "../halts.ts";
import { discoverRuns } from "../storage/fs.ts";
import { hostOf, normPath } from "./coverage.ts";
import { type MigrationPlan, loadPlan } from "./plan.ts";
import { loadSiteIndex } from "./site-index.ts";

/**
 * "The score" of a migration (#816): one answer, read by every surface (readiness, the hub
 * overview, the coverage tile, the cockpit). Before this, each surface picked its own "newest"
 * run, and every diagnostic `parity run` an agent started (a grid check, an A/B reference against
 * the old site, a single-card re-measure) silently became the number the go-live gate read.
 *
 * - `declared`: the run the orchestrator named as the round's closing measurement — the newest
 *   `source-run` event with `source: "measure"` or `round-summary` event that carries a `runId`
 *   (one the CLI stamped, `runIdInferred`, is a guess and does not count) (phases/parity.md). Taken as is, even when scoped: the closing run is the loop form with
 *   `--pages`, and the orchestrator chose it.
 * - fallback, only when nothing usable is declared: the newest FULL paired run against this
 *   store's prod, flagged with a caveat so no surface shows it as a closing measurement.
 * - never: a run whose prod host is not the plan's prod (a reference comparison against the old
 *   site measures something else entirely), a partial report, a `--pages` subset of the plan.
 *
 * `score` is null when the chosen run has no verdict (killed mid-write) or an inconclusive one
 * (its 0 means nothing): that run IS the latest measurement, and an older run's number must not
 * stand in for it.
 */
export type ScoreOfRecord =
  | {
      measured: true;
      score: number | null;
      /** The verdict status, absent when the report has no verdict. */
      status?: string;
      runId: string;
      path: string;
      declared: boolean;
      caveat?: string;
      reported?: ReportedScore;
      /** The run's own `scoreBand` (diff/score-band.ts), when it published one: how far to trust `score`. */
      band?: ScoreBandReading;
    }
  | { measured: false; reason: string; reported?: ReportedScore };

/** The part of a report's `scoreBand` a reader needs: its range and the checks that flip across runs. */
export interface ScoreBandReading {
  scores: number[];
  spread: number;
  priorRuns: number;
  flipping: Array<{ name: string; statuses: string[] }>;
}

/** The band as the report wrote it, or undefined when absent or not the shape `parity run` writes. */
function bandOf(r: RawRun): ScoreBandReading | undefined {
  const b = r.scoreBand;
  if (!b || typeof b.spread !== "number" || !Number.isFinite(b.spread) || !Array.isArray(b.scores)) return undefined;
  return {
    scores: b.scores.filter((n: unknown): n is number => typeof n === "number"),
    spread: b.spread,
    priorRuns: typeof b.priorRuns === "number" ? b.priorRuns : 0,
    flipping: (Array.isArray(b.flipping) ? b.flipping : [])
      .filter((f: RawRun) => f && typeof f.name === "string")
      .map((f: RawRun) => ({ name: f.name, statuses: Array.isArray(f.statuses) ? f.statuses.map(String) : [] })),
  };
}

/**
 * What a `round-summary` said about its own round when it carried no `runId`: the orchestrator's
 * words, not a measurement the hub can verify. Shown beside the measured score, never in place of it.
 */
export interface ReportedScore {
  round?: number;
  score: number;
  adjusted?: number;
}

// biome-ignore lint/suspicious/noExplicitAny: report.json is read raw so an older CLI's report never throws here
type RawRun = Record<string, any>;

const UNDECLARED = "not a declared closing measurement";

/**
 * The run id of the newest closing-measurement declaration, or null. `reported` is set when a
 * round closed AFTER it with a score but no run id (older plugins, and a live pilot, emitted
 * round-summary that way): the declared run is then a past round's, and must not stand as "the
 * score" while the log says a later round closed.
 */
function declaration(dir: string): { id: string | null; reported?: ReportedScore } {
  const events = readEvents(dir);
  let reported: ReportedScore | undefined;
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i];
    if (!e) continue;
    const isSummary = e.type === "round-summary";
    if (!isSummary && !(e.type === "source-run" && e.source === "measure")) continue;
    // A stamped (`runIdInferred`) id is the CLI's guess at the newest full run, not a closing
    // measurement the orchestrator named: it counts like a summary with no run id, or the guess
    // would read as a declaration.
    const named = typeof e.runId === "string" && e.runId && e.runIdInferred !== true;
    if (named) return { id: e.runId as string, reported };
    if (isSummary && !reported && typeof e.score === "number") {
      reported = {
        score: e.score,
        ...(typeof e.round === "number" ? { round: e.round } : {}),
        ...(typeof e.adjusted === "number" ? { adjusted: e.adjusted } : {}),
      };
    }
  }
  return { id: null, reported };
}

/**
 * A `--pages` run that compared fewer pages than the plan holds is a spot check, however recent.
 * ponytail: `--only` module subsets are not detected — report.json does not record the requested
 * selection; add it to the report if diagnostic `--only` runs start winning the fallback.
 */
function scoped(r: RawRun, plan: MigrationPlan | null, standalone?: StandaloneScore): boolean {
  // Standalone QA has no plan: qa.json's pages are the inventory, and a run must have visited every
  // one of them (a count would let a run of three OTHER pages stand for three listed ones).
  if (standalone) return !standalone.covers(r);
  if (!Array.isArray(r.pagePairs) || r.pagePairs.length === 0) return false;
  const paths = new Set(r.pagePairs.map((p: RawRun) => normPath(String(p?.requested?.prod ?? ""))));
  return !plan || paths.size < plan.pages.length;
}

/**
 * Standalone QA (`qa/readiness.ts`): no migration plan to read the prod host and the page inventory
 * from, so `qa.json` supplies both, as predicates (`qa/runs.ts`) so this file, which the cockpit
 * bundle imports, does not import the QA module.
 */
export interface StandaloneScore {
  /** The run is of this QA's site: its prod host and, when qa.json names one, its candidate. */
  belongs: (r: RawRun) => boolean;
  /** The run visited every page qa.json lists. */
  covers: (r: RawRun) => boolean;
  /** Only for the "nothing measured" reason. */
  prodHost?: string;
}

export function scoreOfRecord(
  dir: string,
  output = join(dir, "parity-output"),
  /** `ignoreDeclared`: the newest full paired run, whatever the log declared (stamping a new summary with it). */
  opts: { ignoreDeclared?: boolean; standalone?: StandaloneScore } = {},
): ScoreOfRecord {
  const plan = opts.standalone ? null : loadPlan(dir);
  const sa = opts.standalone;
  const prodHost = sa ? sa.prodHost : (hostOf(plan?.url) ?? hostOf(loadSiteIndex(dir)?.prod));
  // No known prod (no plan url, no site index): nothing to tell a reference run from a real one,
  // so every paired run is eligible, as coverage does. Standalone always knows its site, and a
  // single-site report of its candidate belongs to it but measured no pair: it is no score.
  const onProd = sa
    ? (r: RawRun) => typeof r.prodUrl === "string" && r.prodUrl !== "" && sa.belongs(r)
    : (r: RawRun) => !prodHost || hostOf(r.prodUrl) === prodHost;
  const read = (p: string): RawRun | null => {
    try {
      return JSON.parse(readFileSync(p, "utf8"));
    } catch {
      return null;
    }
  };
  const reading = (id: string, path: string, r: RawRun, declared: boolean, caveat?: string): ScoreOfRecord => {
    const v = r.verdict;
    const score = v && v.status !== "inconclusive" && typeof v.score === "number" ? v.score : null;
    const band = score === null ? undefined : bandOf(r);
    return { measured: true, score, status: v?.status, runId: id, path, declared, ...(caveat ? { caveat } : {}), ...(band ? { band } : {}) };
  };

  const runs = discoverRuns(dir, output);
  let caveat = UNDECLARED;
  const { id, reported }: { id: string | null; reported?: ReportedScore } = opts.ignoreDeclared ? { id: null } : declaration(dir);
  const withReported = <T extends ScoreOfRecord>(r: T): T => (reported ? { ...r, reported } : r);
  if (reported) caveat = `${UNDECLARED}: round ${reported.round ?? "?"} closed without a run id`;
  // A later round closed with no run id: the declared run is an earlier round's, so it is a candidate
  // only after the newest full run has been looked at (it wins when it is the same run).
  if (id && !reported) {
    const found = runs.find((r) => r.id === id);
    const r = found && read(found.reportPath);
    if (found && r && onProd(r)) return withReported(reading(id, found.reportPath, r, true));
    caveat = !r
      ? `${UNDECLARED}: the declared closing run ${id} has no readable report`
      : `${UNDECLARED}: the declared closing run ${id} measured ${hostOf(r.prodUrl) ?? "no prod"}, not ${prodHost}`;
  }
  for (const { id: rid, reportPath } of runs) {
    const r = read(reportPath);
    // Paired = it has a verdict or a candidate: a sweep / e2e report measured one site, no score.
    if (!r || r.partial || !(r.verdict || r.candUrl) || !onProd(r) || scoped(r, plan, opts.standalone)) continue;
    return withReported(reading(rid, reportPath, r, rid === id, rid === id ? undefined : caveat));
  }
  return withReported({
    measured: false,
    reason: `no declared closing measurement and no full paired run${prodHost ? ` against ${prodHost}` : ""}`,
  });
}
