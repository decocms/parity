import { type UnitRow, sumByUnit } from "../checks/lib/counts.ts";
import { type ModuleName, moduleOfCheck } from "../checks/modules.ts";
import type {
  CheckResult,
  Issue,
  ModuleVerdict as StoredModuleVerdict,
  Verdict,
} from "../types/schema.ts";

/**
 * Shared verdict/score computation — single source of truth for
 * `parity run`, `parity vitals` and `parity cache` (previously three
 * drifting copies).
 *
 * Score v2 formula (see PR for the empirical motivation):
 *
 *   totalPenalty = Σ weight(severity) over non-inconclusive issues
 *   normalized   = totalPenalty / max(1, pagesAnalyzed)
 *   score        = round(100 · e^(-normalized / DECAY_K))
 *   if `capTriggers` finds anything → score = min(score, FAIL_SCORE_CAP)
 *
 * Why not the old linear `100 - Σweights`: checks emit one issue per
 * occurrence — per (page × viewport) pair, per robots.txt user-agent,
 * per broken link — so real mid-migration runs carry 40-120 issues and
 * the linear score saturated at 0. In 15 real runs of one migration the
 * issues fell 122 → 39 and the score never left 0. Dividing the total
 * penalty by the number of analyzed page-pairs makes the score reflect
 * average page health (sampling more pages doesn't punish thoroughness),
 * and the exponential never clamps, so every fixed issue moves the number.
 *
 * ALL issues are divided by page count, including pageless (site-level)
 * ones: real runs showed one robots.txt divergence emitting 10 pageless
 * issues (one per user-agent), which would crush the score if counted
 * undivided. The trade-off — a single genuinely-global issue is diluted
 * on large runs — is covered by `status`/`--fail-on`, which stay
 * severity-based; the score is a progress meter, not a CI gate.
 *
 * `inconclusive` issues contribute nothing (schema declares them
 * informational).
 */
const SEVERITY_WEIGHTS: Record<Issue["severity"], number> = {
  critical: 20,
  high: 8,
  medium: 3,
  low: 1,
};

/**
 * e-folding constant, calibrated on real migration runs whose penalty
 * density ranged 37-92 per page: density 9 ≈ 77, 40 ≈ 32, 90 ≈ 8.
 */
const DECAY_K = 35;

/**
 * The ceiling a score sits under while something the formula can't weigh is wrong — see
 * `capTriggers` for what that is. Applied where the checks are known (`computeVerdict`,
 * `computeModuleVerdicts`, `computeCompositeVerdict`).
 */
export const FAIL_SCORE_CAP = 79;

/**
 * Bumped when the formula changes — fences cross-version score deltas.
 * v3: the cap binds on `capTriggers`, no longer on every FAIL status.
 * v4: a module that measured nothing (`moduleMeasuredNothing`) is out of the average; it used to
 *     enter it as a 100. `scenarios` is that module on every run without `--scenario`.
 */
export const SCORE_VERSION = 4;

/**
 * What holds a score at `FAIL_SCORE_CAP`. Empty → the score is the formula, whatever the status.
 *
 * v2 capped on ANY fail status, and most checks set `fail` on a single high finding
 * (console-errors, web-vitals, html-structural, visual…). A real run carries a high somewhere
 * almost always, so the headline froze at 79 for the whole migration: one run whose modules
 * averaged 91 printed 79, and fixing everything but those highs would still have printed 79. A
 * progress meter that doesn't move is not one. The highs already weigh 8 each in the formula and
 * the status still says FAIL; the cap only has to cover what the formula cannot see:
 *
 * - a live critical finding (not inconclusive, not accepted): a page that 500s, a journey that
 *   can't reach checkout, a noindex in prod. One critical diluted over 40 pages costs ~1 point,
 *   and "FAIL · 98" over a broken page is the lie the cap exists to prevent.
 * - a check that FAILED with no finding at all — one that threw (`checks/index.ts` records it as
 *   `fail` with zero issues). Zero issues is zero penalty, so the formula reads it as perfect:
 *   the empty read rendered as a pass.
 *
 * A check failing on findings it did produce is left to the formula, which already weighs them.
 */
export function capTriggers(checks: CheckResult[], issues: Issue[]): string[] {
  const critical = issues.filter(
    (i) => i.severity === "critical" && !i.inconclusive && !i.accepted,
  ).length;
  return [
    ...checks.filter((c) => c.status === "fail" && c.issues.length === 0).map((c) => c.name),
    ...(critical > 0 ? [`${critical} critical issue${critical === 1 ? "" : "s"}`] : []),
  ];
}

export interface ScoreBreakdown {
  score: number;
  totalPenalty: number;
  normalizedPenalty: number;
  pagesAnalyzed: number;
}

/**
 * Pure penalty-density formula — no fail cap here, since "fail" depends
 * on check statuses that this function doesn't see. Callers that know
 * the verdict status apply `FAIL_SCORE_CAP` (see `computeVerdict`).
 */
export function computeScore(issues: Issue[], opts: { pagesAnalyzed: number }): ScoreBreakdown {
  const pagesAnalyzed = Math.max(1, opts.pagesAnalyzed);
  let totalPenalty = 0;
  for (const issue of issues) {
    if (issue.inconclusive) continue;
    totalPenalty += SEVERITY_WEIGHTS[issue.severity];
  }
  const normalizedPenalty = totalPenalty / pagesAnalyzed;
  const score = Math.round(100 * Math.exp(-normalizedPenalty / DECAY_K));
  return { score, totalPenalty, normalizedPenalty, pagesAnalyzed };
}

/**
 * Best-effort page count when the caller can't provide one (partial runs,
 * older callers): the pair-iterating checks record `data.pairs`, and
 * failing that the distinct `issue.page` values bound it from below.
 */
export function derivePagesAnalyzed(checks: CheckResult[], issues: Issue[]): number {
  let fromChecks = 0;
  for (const check of checks) {
    const pairs = check.data?.pairs;
    if (typeof pairs === "number" && pairs > fromChecks) fromChecks = pairs;
  }
  if (fromChecks > 0) return fromChecks;
  const distinctPages = new Set(issues.filter((i) => i.page).map((i) => i.page));
  return Math.max(1, distinctPages.size);
}

/**
 * Zero checks is not zero problems — it is no evidence.
 *
 * The score formula reads only issues, so an empty run computes `totalPenalty = 0` → `100`, and the
 * status ternary finds nothing critical and nothing failed → `pass`. A run that died in the launch
 * phase therefore used to report a perfect, passing result having measured nothing (#350, seen in
 * the wild). `checksRun: 0` was already in the payload; nothing read it.
 *
 * This is the one place that distinction is made, so `run`, `vitals` and `cache` — which all share
 * `computeVerdict` — inherit it together.
 */
function measuredNothing(checks: CheckResult[]): boolean {
  return checks.length === 0;
}

/**
 * How many checks must have actually judged something (pass/warn/fail) before a run may read
 * `pass`. A real `--flows plp` run reported "pass 100" with 2 of 15 checks judged: the other 13
 * were `skipped` and a skip never touched status or score, so the score said "nothing found"
 * about a run that had looked at almost nothing. Capped at the number of checks that ran
 * (`coverage`), so a deliberately narrow run (`--only vitals`, one check) is held to what it asked
 * for, not to a floor it could never reach.
 */
export const MIN_JUDGED = 3;

/**
 * What a run actually judged, from the checks alone.
 *
 * A `skipped` check is two different things and only one is a hole. Out of scope (the flow or
 * module was not requested: `--flows none` skips every flow check with "não estava no escopo do
 * run") carries no counts at all. In scope but unjudgeable (plp-sorting reading a client-rendered
 * listing) went through `unitCounts` with units it WITHHELD: `compared: 0, inconclusive > 0`. A
 * check handed no units at all (no mobile pair under `--vitals-pages 0`, no listing in `--pages`,
 * no fixed element) has `compared: 0, inconclusive: 0` — absent by request or by content, neutral
 * here (it is not "judged" either; `runCheckTimed` files it as `skipped`, never `pass`). That
 * structured signal, not the summary text, is what separates them.
 */
export function coverage(checks: CheckResult[]): { judged: number; notJudgedInScope: string[] } {
  const notJudgedInScope = checks
    .filter((c) => c.compared === 0 && (c.inconclusive ?? 0) > 0 && c.status !== "fail")
    .map((c) => c.name);
  const judged = checks.filter(
    (c) => c.status !== "skipped" && c.compared !== 0 && !notJudgedInScope.includes(c.name),
  ).length;
  return { judged, notJudgedInScope };
}

/**
 * `measuredNothing` one level down, on the same `coverage` the run's own verdict uses: no check of
 * the module judged anything. A check that failed (it may have thrown, which carries no units) or a
 * finding that weighs is evidence whatever the counts say, so those modules keep their score.
 */
function moduleMeasuredNothing(checks: CheckResult[], totalPenalty: number): boolean {
  return (
    coverage(checks).judged === 0 && totalPenalty === 0 && !checks.some((c) => c.status === "fail")
  );
}

function lacksCoverage(checks: CheckResult[], cov: ReturnType<typeof coverage>): boolean {
  return (
    cov.notJudgedInScope.length > 0 || cov.judged < Math.min(MIN_JUDGED, Math.max(1, checks.length))
  );
}

export function computeVerdict(
  checks: CheckResult[],
  issues: Issue[],
  opts?: { pagesAnalyzed?: number },
): Verdict {
  const counts = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const i of issues) counts[i.severity]++;

  const checksPassed = checks.filter((c) => c.status === "pass").length;
  const checksFailed = checks.filter((c) => c.status === "fail").length;
  const checksSkipped = checks.filter((c) => c.status === "skipped").length;
  const checksWarn = checks.filter((c) => c.status === "warn").length;

  const pagesAnalyzed = opts?.pagesAnalyzed ?? derivePagesAnalyzed(checks, issues);
  let { score } = computeScore(issues, { pagesAnalyzed });

  const cov = coverage(checks);
  const status: Verdict["status"] = measuredNothing(checks)
    ? "inconclusive"
    : counts.critical > 0 || checksFailed > 0
      ? "fail"
      : counts.high > 0 || checksWarn > 0
        ? "warn"
        : lacksCoverage(checks, cov)
          ? "inconclusive"
          : "pass";
  if (capTriggers(checks, issues).length > 0) score = Math.min(score, FAIL_SCORE_CAP);
  if (status === "inconclusive") score = 0;

  return {
    status,
    score,
    scoreVersion: SCORE_VERSION,
    pagesAnalyzed,
    critical: counts.critical,
    high: counts.high,
    medium: counts.medium,
    low: counts.low,
    checksRun: checks.length,
    checksPassed,
    checksFailed,
    checksSkipped,
    checksJudged: cov.judged,
    notJudgedInScope: cov.notJudgedInScope,
  };
}

/**
 * Per-module verdict (M3 phase B — see docs/ROADMAP-1.0.md). Scopes the
 * SAME `computeScore`/`derivePagesAnalyzed`/status-derivation logic used
 * by `computeVerdict` to just the checks (and their issues) that belong to
 * one module, so a run that only selected a subset of modules (`--only`)
 * produces a score that reflects only what actually ran.
 */
export interface ModuleVerdict {
  module: ModuleName;
  score: number;
  status: "pass" | "warn" | "fail";
  critical: number;
  high: number;
  medium: number;
  low: number;
  checksRun: number;
  pagesAnalyzed: number;
  /** `score` before `FAIL_SCORE_CAP`, so the report can say when the cap is what holds it down. */
  uncappedScore: number;
  /**
   * Audit counts summed over this module's checks that report them, one row per unit (page pairs
   * and flow steps are different things and are not added together). Reporting only — nothing
   * here feeds `score`. Omitted when no check in the module counts.
   */
  counts?: UnitRow[];
  /** How many of `checksRun` contribute to `counts`; the rest are not covered by it. */
  checksCounting?: number;
}

/**
 * Groups `checks`/`issues` by owning module and computes a `ModuleVerdict`
 * for each module that has at least one check present in `checks` — a
 * module with zero checks present is simply ABSENT from the result (not a
 * zero-score entry), which is what makes the composite "reflect only what
 * ran". A module whose checks ran but measured nothing is left out the same way
 * (its 100 would be the empty read rendered as a pass) and is named in
 * `verdict.modulesNotMeasured` instead. Issues are attributed via `issue.check` (every check consistently
 * sets this to its own name — verified across all check modules), falling
 * back to `moduleOfCheck` on the owning `CheckResult.name` for checks with
 * no issues at all (so an all-pass module still shows up).
 */
export function computeModuleVerdicts(checks: CheckResult[], issues: Issue[]): ModuleVerdict[] {
  const checksByModule = new Map<ModuleName, CheckResult[]>();
  for (const check of checks) {
    const mod = moduleOfCheck(check.name);
    if (!mod) continue; // unregistered/legacy check name — not scoreable per-module
    if (!checksByModule.has(mod)) checksByModule.set(mod, []);
    checksByModule.get(mod)!.push(check);
  }

  const issuesByModule = new Map<ModuleName, Issue[]>();
  for (const issue of issues) {
    const mod = moduleOfCheck(issue.check);
    if (!mod) continue;
    if (!issuesByModule.has(mod)) issuesByModule.set(mod, []);
    issuesByModule.get(mod)!.push(issue);
  }

  const result: ModuleVerdict[] = [];
  for (const [mod, modChecks] of checksByModule) {
    const modIssues = issuesByModule.get(mod) ?? [];
    const counts = { critical: 0, high: 0, medium: 0, low: 0 };
    for (const i of modIssues) counts[i.severity]++;

    const checksFailed = modChecks.filter((c) => c.status === "fail").length;
    const checksWarn = modChecks.filter((c) => c.status === "warn").length;

    const counted = sumByUnit(modChecks);
    const pagesAnalyzed = derivePagesAnalyzed(modChecks, modIssues);
    const { score: uncappedScore, totalPenalty } = computeScore(modIssues, { pagesAnalyzed });
    if (moduleMeasuredNothing(modChecks, totalPenalty)) continue;
    let score = uncappedScore;

    const status: ModuleVerdict["status"] =
      counts.critical > 0 || checksFailed > 0
        ? "fail"
        : counts.high > 0 || checksWarn > 0
          ? "warn"
          : "pass";
    if (capTriggers(modChecks, modIssues).length > 0) score = Math.min(score, FAIL_SCORE_CAP);

    result.push({
      module: mod,
      score,
      status,
      critical: counts.critical,
      high: counts.high,
      medium: counts.medium,
      low: counts.low,
      checksRun: modChecks.length,
      pagesAnalyzed,
      uncappedScore,
      ...(counted.counting > 0 ? { counts: counted.rows, checksCounting: counted.counting } : {}),
    });
  }

  // Deterministic order for rendering/tests.
  result.sort((a, b) => a.module.localeCompare(b.module));
  return result;
}

/** Floored at 1 so a module with 0 analyzed pages still counts instead of dividing by zero. */
function moduleWeight(mv: { pagesAnalyzed: number }): number {
  return Math.max(1, mv.pagesAnalyzed);
}

/**
 * Composite verdict built from per-module verdicts — a weighted average
 * (weight = each module's `pagesAnalyzed`, floored at 1 so a module with 0
 * analyzed pages still counts instead of dividing by zero / being
 * silently dropped) rather than a flat mean, so modules that covered more
 * ground contribute proportionally more to the headline score.
 *
 * The returned `Verdict` keeps the EXACT same shape `computeVerdict`
 * returns (drop-in replacement) — `checksRun`/`checksPassed`/`checksFailed`/
 * `checksSkipped` stay GLOBAL counts across ALL checks passed in (not just
 * the ones that mapped to a module), for backward-compat clarity: a
 * consumer reading `verdict.checksRun` should still see "how many checks
 * ran in this run", not "how many were scoreable".
 */
export function computeCompositeVerdict(
  moduleVerdicts: ModuleVerdict[],
  checks: CheckResult[],
  issues: Issue[],
): Verdict {
  const counts = { critical: 0, high: 0, medium: 0, low: 0 };
  for (const i of issues) counts[i.severity]++;

  const checksPassed = checks.filter((c) => c.status === "pass").length;
  const checksFailed = checks.filter((c) => c.status === "fail").length;
  const checksSkipped = checks.filter((c) => c.status === "skipped").length;
  const checksWarn = checks.filter((c) => c.status === "warn").length;

  let weightedScoreSum = 0;
  let weightSum = 0;
  let totalPagesAnalyzed = 0;
  for (const mv of moduleVerdicts) {
    const weight = moduleWeight(mv);
    weightedScoreSum += mv.score * weight;
    weightSum += weight;
    totalPagesAnalyzed = Math.max(totalPagesAnalyzed, mv.pagesAnalyzed);
  }
  // `weightSum === 0` means no module contributed a weight, i.e. nothing was measured — the same
  // no-evidence case `measuredNothing` covers for the flat verdict. It used to score 100 here too.
  const nothingMeasured = weightSum === 0 || measuredNothing(checks);
  let score = nothingMeasured ? 0 : Math.round(weightedScoreSum / weightSum);

  const scored = new Set<string>(moduleVerdicts.map((mv) => mv.module));
  const modulesNotMeasured = [...new Set(checks.map((c) => moduleOfCheck(c.name)))]
    .filter((mod): mod is ModuleName => mod !== undefined && !scored.has(mod))
    .sort();

  const cov = coverage(checks);
  const status: Verdict["status"] = nothingMeasured
    ? "inconclusive"
    : counts.critical > 0 || checksFailed > 0 || moduleVerdicts.some((mv) => mv.status === "fail")
      ? "fail"
      : counts.high > 0 || checksWarn > 0 || moduleVerdicts.some((mv) => mv.status === "warn")
        ? "warn"
        : lacksCoverage(checks, cov)
          ? "inconclusive"
          : "pass";
  // Same convention as `measuredNothing`: an inconclusive verdict carries no score.
  if (status === "inconclusive") score = 0;
  if (!nothingMeasured && capTriggers(checks, issues).length > 0) {
    score = Math.min(score, FAIL_SCORE_CAP);
  }

  return {
    status,
    score,
    scoreVersion: SCORE_VERSION,
    pagesAnalyzed: totalPagesAnalyzed || derivePagesAnalyzed(checks, issues),
    critical: counts.critical,
    high: counts.high,
    medium: counts.medium,
    low: counts.low,
    checksRun: checks.length,
    checksPassed,
    checksFailed,
    checksSkipped,
    checksJudged: cov.judged,
    notJudgedInScope: cov.notJudgedInScope,
    modulesRun: moduleVerdicts.map((mv) => mv.module).sort(),
    ...(modulesNotMeasured.length > 0 ? { modulesNotMeasured } : {}),
  };
}

interface ModuleContribution {
  module: string;
  score: number;
  status: StoredModuleVerdict["status"];
  /** Pages analyzed, floored at 1 — the module's weight in the composite. */
  weight: number;
  /** Share of the composite this module carries, 0..1. */
  weightShare: number;
  /** Points this module takes off 100: (100 − score) × weightShare. Unrounded. */
  pointsLost: number;
  /** What holds this module at `FAIL_SCORE_CAP`; empty when the cap did not bind. */
  cappedBy: string[];
}

interface CompositeExplanation {
  /** Sorted by `pointsLost`, biggest first. */
  modules: ModuleContribution[];
  /** The weighted average before the composite fail cap; ≈ 100 − Σ pointsLost. */
  uncappedScore: number;
  score: number;
  /** True when the composite `FAIL_SCORE_CAP` is what sets the headline. */
  capped: boolean;
  /** What holds the headline at the cap (`capTriggers`, or every FAIL on a v2 report); empty unless `capped`. */
  capBy: string[];
  /** Why the verdict is FAIL (failed checks, critical issues). Since v3 not the same as `capBy`. */
  failedBy: string[];
}

/**
 * Explain a composite headline as per-module deductions, with the SAME weights
 * `computeCompositeVerdict` used — it re-derives the number rather than
 * describing it. A 68 reads as "broken" until you see it is one heavy module
 * (SEO on 23 pages) and a few light ones; the average alone can't say which.
 *
 * Returns null when the re-derivation does not reproduce `verdict.score` (an
 * inconclusive run, a legacy flat verdict, a page-pair override): a breakdown
 * that doesn't add up to the headline is worse than none.
 */
export function explainCompositeScore(
  moduleVerdicts: StoredModuleVerdict[],
  verdict: Verdict,
  checks: CheckResult[],
): CompositeExplanation | null {
  if (moduleVerdicts.length === 0 || verdict.status === "inconclusive") return null;
  const weightSum = moduleVerdicts.reduce((s, mv) => s + moduleWeight(mv), 0);
  const failedChecks = (mod?: string) =>
    checks
      .filter((c) => c.status === "fail" && (mod === undefined || moduleOfCheck(c.name) === mod))
      .map((c) => c.name);
  const criticalNote = (n: number) => (n > 0 ? [`${n} critical issue${n === 1 ? "" : "s"}`] : []);
  // The cap rule is versioned with the score: a v2 report was capped by any FAIL, and the
  // breakdown has to reproduce the headline it was written with, not today's rule.
  const capRuleV3 = (verdict.scoreVersion ?? 0) >= 3;
  const triggers = (mod?: string) => {
    const inMod = (name: string) => mod === undefined || moduleOfCheck(name) === mod;
    const modChecks = checks.filter((c) => inMod(c.name));
    return capTriggers(
      modChecks,
      checks.flatMap((c) => c.issues).filter((i) => inMod(i.check)),
    );
  };

  const modules = moduleVerdicts
    .map((mv): ModuleContribution => {
      const weightShare = moduleWeight(mv) / weightSum;
      // Reports written before `uncappedScore` existed: a failing module sitting exactly on the
      // cap is the best evidence left that the cap bound.
      const capBound =
        mv.status === "fail" &&
        (mv.uncappedScore !== undefined
          ? mv.uncappedScore > mv.score
          : mv.score === FAIL_SCORE_CAP);
      const cappedBy = !capBound
        ? []
        : capRuleV3
          ? triggers(mv.module)
          : [...failedChecks(mv.module), ...criticalNote(mv.critical)];
      return {
        module: mv.module,
        score: mv.score,
        status: mv.status,
        weight: moduleWeight(mv),
        weightShare,
        pointsLost: (100 - mv.score) * weightShare,
        cappedBy,
      };
    })
    .sort((a, b) => b.pointsLost - a.pointsLost || a.module.localeCompare(b.module));

  // Same arithmetic, in the same order, as `computeCompositeVerdict` — `100 − Σ pointsLost` is
  // equal on paper but can round the other way on a .5 in floating point.
  const uncappedScore = Math.round(
    moduleVerdicts.reduce((s, mv) => s + mv.score * moduleWeight(mv), 0) / weightSum,
  );
  const failed = verdict.status === "fail";
  // `verdict.critical` counts inconclusive criticals too, and the status rule fails on them, so
  // they belong here — but named as unjudged, or "status from 1 critical issue" sits next to a
  // dashboard that (rightly) counts zero live criticals.
  const liveCritical = checks
    .flatMap((c) => c.issues)
    .filter((i) => i.severity === "critical" && !i.inconclusive && !i.accepted).length;
  const unjudgedCritical = Math.max(0, verdict.critical - liveCritical);
  const failedBy = failed
    ? [
        ...failedChecks(),
        ...criticalNote(verdict.critical - unjudgedCritical),
        ...(unjudgedCritical > 0 ? [`${unjudgedCritical} critical, inconclusive or accepted`] : []),
      ]
    : [];
  const capBy = capRuleV3 ? triggers() : failedBy;
  if (
    (capBy.length > 0 ? Math.min(uncappedScore, FAIL_SCORE_CAP) : uncappedScore) !== verdict.score
  ) {
    return null;
  }
  const capped = capBy.length > 0 && uncappedScore > FAIL_SCORE_CAP;
  return {
    modules,
    uncappedScore,
    score: verdict.score,
    capped,
    capBy: capped ? capBy : [],
    failedBy,
  };
}
