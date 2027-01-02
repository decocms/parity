import { readFileSync } from "node:fs";
import { join } from "node:path";
import { FLOW_DEPENDENT_CHECKS } from "../checks/index.ts";
import { CHECK_GROUP, groupOfFinding } from "../checks/modules.ts";
import { namesComponent } from "../diff/decision-match.ts";
import { FAIL_SCORE_CAP, capTriggers, computeScore } from "../engine/verdict.ts";
import { discoverRuns } from "../storage/fs.ts";
import { goldenReplacedAtMs } from "./golden.ts";
import type { ExpectedDivergence, Issue, Run } from "../types/schema.ts";
import { compared, hostOf, measuredThisProd, normPath } from "./coverage.ts";
import {
  type GroupScores,
  PAGE_GROUPS,
  type PageGroup,
  type PageReading,
  type Together,
  averageOf,
  belowTarget,
} from "./milestones.ts";
import type { Inventory } from "./inventory.ts";
import { type MigrationPlan, type PlanPage, loadPlan } from "./plan.ts";
import { loadSiteIndex } from "./site-index.ts";

// biome-ignore lint/suspicious/noExplicitAny: report.json is read raw so an older CLI's report never throws here
type RawRun = Record<string, any>;

/**
 * The latest measured score of each path for milestone targets: the newest paired run against this
 * store's prod that compared the page on both sides on every viewport it measured. One score per group
 * (`PAGE_GROUPS`), each by the run's own ruler: `computeScore` over the page's findings of that group, held at the
 * cap by a live critical among them. Computed here, at read time, from each finding's check, so a report of any age
 * has them. Findings of the `goLive` group are in no page's score.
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
  /** Pages no link may wait for: a closing verification's own. `"all"` = nothing waits. */
  built: Built = [],
): Map<string, PageReading> {
  const out = new Map<string, PageReading>();
  const replaced = goldenReplacedAtMs(readState(dir));
  for (const { id, at, r, seen, plan } of eligibleRuns(dir, output, keep)) {
    if (out.size === paths.length) break;
    // A run with no readable time cannot be placed after the new recording, so it is read as before it.
    const before = replaced !== null && !(Date.parse(at) >= replaced);
    for (const path of paths) {
      if (out.has(path) || seen.get(normPath(path))?.state !== "covered") continue;
      const waiting = [...new Set(waitingOn(r, path, plan, built).map((i) => i.waitsFor as string))];
      const groups = scoresIn(r, path, plan, accept, built);
      const left = leftOut(r);
      out.set(path, {
        score: averageOf(groups),
        groups,
        runId: id,
        ...(left.length ? { left } : {}),
        ...(waiting.length ? { waiting } : {}),
        ...(before ? { beforeRecording: true as const } : {}),
      });
    }
  }
  return out;
}

function readState(dir: string): { golden?: { replacedAt?: unknown } } | null {
  try {
    return JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"));
  } catch {
    return null;
  }
}

/**
 * "All together" (the owner's rule: the pages reach the target TOGETHER): the newest eligible run
 * that compared EVERY path, and how many of them are at target (`belowTarget`) in THAT run. Per-page records can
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
  const replaced = goldenReplacedAtMs(readState(dir));
  for (const { id, at, r, seen, plan } of eligibleRuns(dir, output, keep)) {
    // Newest first: past the new recording, every run was measured against the old one, and none judges the pages.
    if (replaced !== null && !(Date.parse(at) >= replaced)) break;
    if (!paths.every((p) => seen.get(normPath(p))?.state === "covered")) continue;
    const atTarget = paths.filter((p) => !belowTarget({ groups: scoresIn(r, p, plan) }, target).length).length;
    return { runId: id, atTarget, total };
  }
  return { runId: null, atTarget: 0, total };
}

/** Newest first: the paired runs against this store's prod that could have measured a page. */
function* eligibleRuns(dir: string, output: string, keep?: (r: RawRun) => boolean) {
  const plan = loadPlan(dir);
  const onProd = measuredThisProd(dir, hostOf(plan?.url) ?? hostOf(loadSiteIndex(dir)?.prod));
  for (const { id, timestamp, reportPath } of discoverRuns(dir, output)) {
    let r: RawRun;
    try {
      r = JSON.parse(readFileSync(reportPath, "utf8"));
    } catch {
      continue;
    }
    if (r.partial || !(r.verdict || r.candUrl) || !onProd(r)) continue;
    if (keep && !keep(r)) continue;
    yield { id, at: timestamp, r, seen: compared([{ id, ...r }]), plan };
  }
}

const keyIs = (key: unknown, path: string) =>
  typeof key === "string" && normPath(key.replace(/::[^:]*$/, "")) === normPath(path);

/**
 * The findings that are a page's: filed on it, or on a page one of its links leads to (`linkedFrom`). Its score is
 * made of these less `waitingOn`.
 */
export const issuesOn = (r: RawRun, path: string): Issue[] =>
  (Array.isArray(r.issues) ? r.issues : []).filter(
    (i: RawRun) => keyIs(i?.page, path) || keyIs(i?.linkedFrom, path),
  );

type Built = "all" | string[];

/**
 * The plan's row for where a link leads: that path, with or without its query, or a page the crawl listed as another
 * of the same template (`samples`). A path that only looks like a template is not looked up: it would excuse any 404.
 */
export function planRowOf(plan: MigrationPlan | null, to: string): PlanPage | undefined {
  const at = [normPath(to), normPath(to.split("?")[0] ?? to)];
  const pages = Array.isArray(plan?.pages) ? plan.pages : [];
  return (
    pages.find((p) => at.includes(normPath(p.path))) ??
    pages.find((p) => p.samples?.some((s) => at.includes(normPath(s))))
  );
}

/**
 * THE rule of a link to a page nobody migrated yet (the owner's): it fails because of a page we know is missing, so
 * it is not a defect of the page that has the link. Only the plan says so, and only with the word `pending`: no
 * plan, no row, no status or one not known here excuses nothing. The plan is read as it is NOW, never as it was when
 * the run measured, so the link counts as soon as the page is built, with nobody acting.
 */
const waits = (i: Issue, plan: MigrationPlan | null, built: Built = []): boolean => {
  if (typeof i.waitsFor !== "string" || i.inconclusive || i.accepted || built === "all")
    return false;
  const row = planRowOf(plan, i.waitsFor);
  return row?.status === "pending" && !built.some((p) => normPath(p) === normPath(row.path));
};

/**
 * The same rule for production's sitemap: each address whose page the plan has as `pending`, and that page. Besides
 * the plan's own paths (`planRowOf`), what the inventory says of a route: a page it read as a template, when every
 * plan page of that template is pending. Most products and listings of a store were never read, so those count as
 * their kind's template when the store has only one of it (`inventoryProgress` covers a template the same way).
 * A route the inventory asked for and could not read, and any other kind, belong to no page and wait for nothing.
 */
export function waitingPaths(
  plan: MigrationPlan | null,
  inv: Inventory | null,
): Record<string, string> {
  const pages = Array.isArray(plan?.pages) ? plan.pages : [];
  const out: Record<string, string> = {};
  const own = pages.flatMap((p) => [p.path, ...(p.samples ?? [])]);
  for (const path of own) {
    const row = planRowOf(plan, path);
    if (row?.status === "pending") out[normPath(path)] = row.path;
  }
  const templates = inv?.templates ?? [];
  const pageOf = new Map<string, string>();
  for (const t of templates) {
    const members = new Set(t.members.map(normPath));
    const only = templates.filter((x) => x.kind === t.kind).length === 1;
    const rows = pages.filter(
      (p) => p.status !== "skipped" && (members.has(normPath(p.path)) || (only && p.kind === t.kind)),
    );
    if (!rows[0] || rows.some((p) => p.status !== "pending")) continue;
    pageOf.set(t.id, rows[0].path);
    if (only && (t.kind === "pdp" || t.kind === "plp")) pageOf.set(`unread ${t.kind}`, rows[0].path);
  }
  const known = new Set(own.map(normPath));
  for (const r of inv?.routes ?? []) {
    const path = normPath(r.path);
    const page = pageOf.get(r.template ?? (r.status === undefined ? `unread ${r.kind}` : ""));
    if (page && !known.has(path)) out[path] = page;
  }
  return out;
}

/** A page's findings that wait for another page (`waits`). A finding about the page itself never waits for itself. */
export const waitingOn = (
  r: RawRun,
  path: string,
  plan: MigrationPlan | null,
  built: Built = [],
): Issue[] =>
  issuesOn(r, path).filter(
    (i) => keyIs(i.linkedFrom ?? i.page, path) && !keyIs(i.waitsFor, path) && waits(i, plan, built),
  );

/** What waits in a run that just ended, for its report (`Run.waitingLinks`). */
export const waitingLinksOf = (
  issues: Issue[],
  plan: MigrationPlan | null,
): NonNullable<Run["waitingLinks"]> =>
  issues.flatMap((i) => {
    const page = i.linkedFrom ?? i.page;
    return page && waits(i, plan) ? [{ id: i.id, page, waitsFor: i.waitsFor as string }] : [];
  });

/**
 * The ids of a page's findings its run set aside as production's own (#908, `applyProdVariance`: inside a region that
 * varies; #1264, `applyProdFindings`: a finding production has against itself): kept in
 * the report as `inconclusive`, outside the score. A reader that lists what is left to do leaves these out and says
 * how many; it never re-decides which they are.
 */
export const setAsideOn = (r: RawRun, path: string): string[] => [
  ...(Array.isArray(r.prodVaries?.pages) ? r.prodVaries.pages : [])
    .filter(
      (p: RawRun) =>
        typeof p?.page === "string" &&
        normPath(p.page.replace(/::[^:]*$/, "")) === normPath(path) &&
        Array.isArray(p.setAside),
    )
    .flatMap((p: RawRun) => p.setAside.filter((id: unknown) => typeof id === "string")),
  ...(Array.isArray(r.prodVaries?.findings?.setAside) ? r.prodVaries.findings.setAside : [])
    .filter((f: RawRun) => typeof f?.id === "string" && keyIs(f.page, path))
    .map((f: RawRun) => f.id),
];

/** The run's `products` entry for a page (its sides show different products), or undefined. */
export const productsOn = (
  r: RawRun,
  path: string,
): NonNullable<Run["products"]>[number] | undefined =>
  (Array.isArray(r.products) ? r.products : []).find(
    (p: RawRun) => typeof p?.page === "string" && normPath(p.page) === normPath(path),
  );

const NOT_MEASURED: GroupScores = { visual: null, behaviour: null, seo: null };

/** The ids the capture guards (`checks/lib/`) give a page they withheld from a check. */
const WITHHELD = /:(not-captured|left-scope|variant-mismatch|cand-degraded):/;
/** The page's HTML was not read: what every check of a group stands on, whatever a status code alone could say. */
const UNREAD = /:snapshot-missing:/;

/**
 * Did this run judge `group` on this page? From its own record: a check of the group judged it when it filed a live
 * finding on it, or ran (not skipped, not excluded, not thrown) with something compared and did not say it could not
 * judge this page. One is enough.
 *
 * A check's counts are the run's, not the page's, so over several pages a check that ran counts for each page it did
 * not file as withheld. The page loop measures one page a run, where the two are the same; and every group has a
 * check that reads every page (a test holds that), so the choice decides nothing about a page on its own.
 */
function judged(r: RawRun, path: string, group: PageGroup): boolean {
  const on = issuesOn(r, path).filter((i) => groupOfFinding(i) === group);
  if (on.some((i) => UNREAD.test(i.id))) return false;
  if (on.some((i) => !i.inconclusive)) return true;
  return (Array.isArray(r.checks) ? r.checks : []).some((c: RawRun) => {
    if (CHECK_GROUP[c?.name] !== group || c.status === "skipped" || c.compared === 0) return false;
    if (c.excluded && !c.excluded.part) return false;
    // It failed and found nothing: it threw (`capTriggers`).
    if (c.status === "fail" && !c.issues?.length) return false;
    // A check that counts says with an inconclusive finding that it could not judge that unit (`lib/counts.ts`).
    return !on.some(
      (i) => i.check === c.name && (typeof c.compared === "number" || WITHHELD.test(i.id)),
    );
  });
}

/** See `PageReading.left`. Only of a run that walked no flow: one that did says itself which it skipped, and why. */
const leftOut = (r: RawRun): string[] =>
  Array.isArray(r.flows) && !r.flows.length && Array.isArray(r.checks)
    ? r.checks
        .filter(
          (c: RawRun) =>
            FLOW_DEPENDENT_CHECKS.has(c?.name) &&
            c.status === "skipped" &&
            !c.excluded &&
            CHECK_GROUP[c.name] !== "goLive",
        )
        .map((c: RawRun) => c.name as string)
    : [];

/** One page's scores in one run that compared it; all `null` when that run has no usable verdict. */
function scoresIn(
  r: RawRun,
  path: string,
  plan: MigrationPlan | null,
  accept: ExpectedDivergence[] = [],
  built: Built = [],
): GroupScores {
  const v = r.verdict;
  if (!v || v.status === "inconclusive" || typeof v.score !== "number") return NOT_MEASURED;
  // Two different products and nothing comparable left (#1067): every finding was the product's values, so a 100
  // here would be a pass nobody measured.
  if (productsOn(r, path)?.comparable === false) return NOT_MEASURED;
  const waiting = new Set(waitingOn(r, path, plan, built));
  const mine = issuesOn(r, path).filter(
    (i) =>
      !waiting.has(i) &&
      (i.severity === "critical" || !accept.some((rule) => namesComponent(rule, i))),
  );
  const pagesAnalyzed = Math.max(1, r.viewports?.length ?? 1);
  const of = (group: PageGroup): number | null => {
    if (!judged(r, path, group)) return null;
    const issues = mine.filter((i) => groupOfFinding(i) === group);
    const { score } = computeScore(issues, { pagesAnalyzed });
    return capTriggers([], issues).length ? Math.min(score, FAIL_SCORE_CAP) : score;
  };
  return Object.fromEntries(PAGE_GROUPS.map((g) => [g, of(g)])) as GroupScores;
}
