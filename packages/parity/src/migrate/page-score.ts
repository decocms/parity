import { readFileSync } from "node:fs";
import { namesComponent } from "../diff/decision-match.ts";
import { FAIL_SCORE_CAP, capTriggers, computeScore } from "../engine/verdict.ts";
import { discoverRuns } from "../storage/fs.ts";
import type { ExpectedDivergence, Issue, Run } from "../types/schema.ts";
import { compared, hostOf, measuredThisProd, normPath } from "./coverage.ts";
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
  /**
   * Sections decided out of the score NOW (an app left out, #1067), read as the run would: a finding that
   * names one is not counted, a critical one still is. Applied at read time, so a run measured before the
   * decision does not keep holding the page down over a section nobody will build.
   */
  accept: ExpectedDivergence[] = [],
): Map<string, PageReading> {
  const out = new Map<string, PageReading>();
  for (const { id, r, seen } of eligibleRuns(dir, output, keep)) {
    if (out.size === paths.length) break;
    for (const path of paths) {
      if (out.has(path) || seen.get(normPath(path))?.state !== "covered") continue;
      out.set(path, { score: scoreIn(r, path, accept), runId: id });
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

/** Newest first: the paired runs against this store's prod that could have measured a page. */
function* eligibleRuns(dir: string, output: string, keep?: (r: RawRun) => boolean) {
  const plan = loadPlan(dir);
  const onProd = measuredThisProd(dir, hostOf(plan?.url) ?? hostOf(loadSiteIndex(dir)?.prod));
  for (const { id, reportPath } of discoverRuns(dir, output)) {
    let r: RawRun;
    try {
      r = JSON.parse(readFileSync(reportPath, "utf8"));
    } catch {
      continue;
    }
    if (r.partial || !(r.verdict || r.candUrl) || !onProd(r)) continue;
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

/**
 * The ids of a page's findings its run set aside as production's own variation (#908, `applyProdVariance`): kept in
 * the report as `inconclusive`, outside the score. A reader that lists what is left to do leaves these out and says
 * how many; it never re-decides which they are.
 */
export const setAsideOn = (r: RawRun, path: string): string[] =>
  (Array.isArray(r.prodVaries?.pages) ? r.prodVaries.pages : [])
    .filter(
      (p: RawRun) =>
        typeof p?.page === "string" &&
        normPath(p.page.replace(/::[^:]*$/, "")) === normPath(path) &&
        Array.isArray(p.setAside),
    )
    .flatMap((p: RawRun) => p.setAside.filter((id: unknown) => typeof id === "string"));

/** The run's `products` entry for a page (its sides show different products), or undefined. */
export const productsOn = (
  r: RawRun,
  path: string,
): NonNullable<Run["products"]>[number] | undefined =>
  (Array.isArray(r.products) ? r.products : []).find(
    (p: RawRun) => typeof p?.page === "string" && normPath(p.page) === normPath(path),
  );

/** One page's score in one run that compared it; `null` when that run has no usable verdict. */
function scoreIn(r: RawRun, path: string, accept: ExpectedDivergence[] = []): number | null {
  const v = r.verdict;
  if (!v || v.status === "inconclusive" || typeof v.score !== "number") return null;
  // Two different products and nothing comparable left (#1067): every finding was the product's values, so a 100
  // here would be a pass nobody measured.
  if (productsOn(r, path)?.comparable === false) return null;
  const mine = issuesOn(r, path).filter(
    (i) => i.severity === "critical" || !accept.some((rule) => namesComponent(rule, i)),
  );
  const { score } = computeScore(mine, { pagesAnalyzed: Math.max(1, r.viewports?.length ?? 1) });
  return capTriggers([], mine).length ? Math.min(score, FAIL_SCORE_CAP) : score;
}
