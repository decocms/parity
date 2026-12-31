import { readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { FAIL_SCORE_CAP, capTriggers, computeScore } from "../engine/verdict.ts";
import { discoverRuns } from "../storage/fs.ts";
import type { Issue } from "../types/schema.ts";
import { compared, hostOf, normPath } from "./coverage.ts";
import type { PageReading, Together } from "./milestones.ts";
import { loadPlan } from "./plan.ts";
import { loadSiteIndex } from "./site-index.ts";

// biome-ignore lint/suspicious/noExplicitAny: report.json is read raw so an older CLI's report never throws here
type RawRun = Record<string, any>;

/**
 * The latest measured score of each path for milestone targets: the newest paired run against this
 * store's prod that compared the page on both sides on every viewport it measured. Same ruler as the
 * run's headline score — `computeScore` over the page's own findings, held at the cap by a live
 * critical on it — so a page's number and the run's can be read side by side.
 *
 * Differences from `scoreOfRecord` (`./score.ts`, which the cockpit bundle imports: this lives apart so it does not drag the whole check registry in with `engine/verdict.ts`), on purpose: a `--pages` run counts (the fix loop re-measures
 * one page at a time, and that IS the page's latest record), and the "declared closing run" does not
 * apply (it names one run for the whole site; a page has its own latest one).
 * - A page no run compared has no entry: no findings on a page nobody captured is not a 100.
 * - The newest run that compared it IS the record: if that run's verdict is missing or inconclusive
 *   the page is `score: null` and an older run's number does not stand in for it.
 * - Findings with no page (sitemap, robots...) belong to no page and are left out.
 * ponytail: `--only` module subsets are not detected (as in `scoped`): a page measured by a run that
 * skipped modules reads as the modules that ran. Record the selection in report.json to close it.
 */
export function pageScoresOfRecord(
  dir: string,
  output: string,
  paths: string[],
  /** Standalone QA: only this QA's runs (it has no plan to take the prod host from). */
  keep?: (r: RawRun) => boolean,
): Map<string, PageReading> {
  const out = new Map<string, PageReading>();
  for (const { id, r, seen } of eligibleRuns(dir, output, keep)) {
    if (out.size === paths.length) break;
    for (const path of paths) {
      if (out.has(path) || seen.get(normPath(path))?.state !== "covered") continue;
      out.set(path, { score: scoreIn(r, path), runId: id });
    }
  }
  return out;
}

/**
 * "All together" (the owner's rule: the pages reach the target TOGETHER): the newest eligible run
 * that compared EVERY path, and how many of them are at `target` in THAT run. Per-page records can
 * come from different rounds, and a fix to a shared component (header, footer, card) can regress a
 * page nobody re-measured: a page that read 97 three rounds ago still reads 97 there. Only one run
 * that saw them all judges them side by side. No such run: `runId: null`, nothing at target. The
 * newest such run IS the record even when it is inconclusive (its pages read `null`): an older
 * complete run does not stand in for it.
 */
export function togetherOfRecord(
  dir: string,
  output: string,
  paths: string[],
  target: number,
  keep?: (r: RawRun) => boolean,
): Together {
  const total = paths.length;
  if (total === 0) return { runId: null, atTarget: 0, total };
  for (const { id, r, seen } of eligibleRuns(dir, output, keep)) {
    if (!paths.every((p) => seen.get(normPath(p))?.state === "covered")) continue;
    const atTarget = paths.filter((p) => (scoreIn(r, p) ?? -1) >= target).length;
    return { runId: id, atTarget, total };
  }
  return { runId: null, atTarget: 0, total };
}

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

/**
 * A `--golden` run's prod is the recording's (`report.prodUrl` is the recording's `meta.prodUrl`, `report.golden.dir`
 * where it was read from), and that host can differ from the plan's. It is this store's production when it is the
 * recording this migration installed as its reference (`state.golden`, `installGolden`): its directory, and the
 * host that pointer recorded. Any other recording is judged by the plan's host like every run.
 */
function ownGolden(dir: string): ((r: RawRun) => boolean) | null {
  let g: RawRun | undefined;
  try {
    g = JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"))?.golden;
  } catch {
    return null;
  }
  const host = hostOf(g?.prodUrl);
  if (!host || typeof g?.path !== "string") return null;
  const at = real(resolve(dir, g.path));
  return (r) =>
    typeof r.golden?.dir === "string" && real(r.golden.dir) === at && hostOf(r.prodUrl) === host;
}

/** Newest first: the paired runs against this store's prod that could have measured a page. */
function* eligibleRuns(dir: string, output: string, keep?: (r: RawRun) => boolean) {
  const plan = loadPlan(dir);
  const prodHost = hostOf(plan?.url) ?? hostOf(loadSiteIndex(dir)?.prod);
  const golden = ownGolden(dir);
  for (const { id, reportPath } of discoverRuns(dir, output)) {
    let r: RawRun;
    try {
      r = JSON.parse(readFileSync(reportPath, "utf8"));
    } catch {
      continue;
    }
    if (
      r.partial ||
      !(r.verdict || r.candUrl) ||
      (prodHost && hostOf(r.prodUrl) !== prodHost && !golden?.(r))
    )
      continue;
    if (keep && !keep(r)) continue;
    yield { id, r, seen: compared([{ id, ...r }]) };
  }
}

/** The findings a page's score is made of. */
export const issuesOn = (r: RawRun, path: string): Issue[] =>
  (Array.isArray(r.issues) ? r.issues : []).filter(
    (i: RawRun) =>
      typeof i?.page === "string" && normPath(i.page.replace(/::[^:]*$/, "")) === normPath(path),
  );

/** One page's score in one run that compared it; `null` when that run has no usable verdict. */
function scoreIn(r: RawRun, path: string): number | null {
  const v = r.verdict;
  if (!v || v.status === "inconclusive" || typeof v.score !== "number") return null;
  const mine = issuesOn(r, path);
  const { score } = computeScore(mine, { pagesAnalyzed: Math.max(1, r.viewports?.length ?? 1) });
  return capTriggers([], mine).length ? Math.min(score, FAIL_SCORE_CAP) : score;
}
