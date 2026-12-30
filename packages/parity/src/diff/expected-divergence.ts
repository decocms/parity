/**
 * Matching for divergences the team already decided are intentional. Issue #296.
 *
 * The motivating case: a migration target that deliberately ships a BETTER component than prod —
 * usually one brought over from another site. prod stops being the reference for it, so every run
 * reports the same difference forever, the score never reaches its target, and the finding trains
 * the reader to ignore the visual module entirely.
 *
 * Reclassify, don't silence. Suppressing the region would hide a real regression inside the
 * improved component just as effectively as it hides the expected difference.
 */

import { recountPassed } from "../checks/lib/counts.ts";
import { retiredCauseOf } from "../checks/lib/stack-causes.ts";
import { MODULES, moduleOfCheck } from "../checks/modules.ts";
import type { MigrationPlan } from "../migrate/plan.ts";
import type { CheckResult, ExpectedDivergence, Issue } from "../types/schema.ts";

/**
 * The migration plan's per-component decisions as acceptance rules (#541). A component the plan
 * marks `as-is`, `upgrade`, `skipped` or `vanished` was decided by a person (or the standing
 * `vanished` rule), so a finding that names it is a known difference, not new work. Pending,
 * partial and done rows decide nothing and yield no rule — a finding is only ever accepted
 * because a decision exists, and it stays in the report, tagged, with the plan's note.
 */
export function planDecisionRules(plan: Pick<MigrationPlan, "components">): ExpectedDivergence[] {
  const decided = new Set(["as-is", "upgrade", "skipped", "vanished"]);
  return plan.components
    .filter((c) => decided.has(c.status) && c.name.trim().length >= 3)
    .map((c) => ({
      match: c.name,
      note: `plan ${c.status}: ${c.reference?.note?.trim() || "no note recorded"}`,
    }));
}

/** The component name as a whole word: a plan row `Header` must not accept "subheader" findings. */
function namesComponent(rule: ExpectedDivergence, issue: Issue): boolean {
  const name = (rule.match ?? "").trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!name) return false;
  return new RegExp(`(?<![\\p{L}\\p{N}])${name}(?![\\p{L}\\p{N}])`, "iu").test(
    `${issue.summary}\n${issue.details ?? ""}\n${retiredCauseOf(issue)}`,
  );
}

/**
 * The first entry whose `match` appears in any of `haystacks` (case-insensitive), or null.
 *
 * Substring rather than exact: one component surfaces as a section name (`ProductShelf`), a region
 * label (`main`), and prose from the LLM ("the product shelf uses a different card layout"), and a
 * team should not have to write three rules for one decision.
 */
export function matchExpectedDivergence(
  haystacks: (string | undefined)[],
  expected: ExpectedDivergence[],
): ExpectedDivergence | null {
  if (expected.length === 0) return null;
  const text = haystacks
    .filter((h): h is string => Boolean(h))
    .join("   ")
    .toLowerCase();
  if (!text) return null;
  for (const e of expected) {
    const needle = (e.match ?? "").trim().toLowerCase();
    // An empty `match` would silently swallow every finding — the worst possible failure mode for
    // a feature whose whole point is making decisions visible.
    if (!needle) continue;
    if (text.includes(needle)) return e;
  }
  return null;
}

/** Split section names into the ones already accounted for and the ones still worth reporting. */
export function partitionExpectedSections(
  sections: string[],
  expected: ExpectedDivergence[],
): { reportable: string[]; accepted: { section: string; note: string }[] } {
  const reportable: string[] = [];
  const accepted: { section: string; note: string }[] = [];
  for (const section of sections) {
    const hit = matchExpectedDivergence([section], expected);
    if (hit) accepted.push({ section, note: hit.note });
    else reportable.push(section);
  }
  return { reportable, accepted };
}

/**
 * Scoped entries (`check`/`id` set) — findings the USER accepted as-is (#481). Unlike the unscoped
 * visual rule above, the finding keeps its severity and is not made `inconclusive`: it is tagged
 * `accepted` and the caller scores twice — headline without it, `rawScore` with it — so the
 * headline tracks remaining work while the raw number still shows how far cand is from prod.
 *
 * Scope is the conjunction of whatever the entry sets. No `page` means every page on purpose: the
 * motivating cases (third-party trackers, an image CDN, SEO copy) repeat on every page, and one
 * decision should not need one rule per page. Set `page` (or `id`) to accept a single occurrence —
 * the same check on another page is then still reported.
 *
 * A `critical` finding is only accepted by an entry naming its exact `id`. A check-wide rule is
 * written once against today's findings and then applies to every later run, so without this a
 * NEW critical one under `--check network` would vanish from the score, top issues and `--fail-on`.
 */
export function applyAcceptedFindings(
  checks: CheckResult[],
  expected: ExpectedDivergence[],
  planRules: ExpectedDivergence[] = [],
): {
  accepted: number;
  bySeverity: Record<Issue["severity"], number>;
  stale: ExpectedDivergence[];
} {
  const scoped = expected.filter((e) => e.check || e.id);
  const rules = [...scoped, ...planRules];
  const bySeverity = { critical: 0, high: 0, medium: 0, low: 0 };
  if (rules.length === 0) return { accepted: 0, bySeverity, stale: [] };
  const hits = new Set<ExpectedDivergence>();
  let accepted = 0;
  for (const check of checks) {
    let acceptedHere = 0;
    for (const issue of check.issues) {
      const rule = rules.find((r) =>
        planRules.includes(r)
          ? issue.severity !== "critical" && namesComponent(r, issue)
          : ruleMatches(r, issue),
      );
      if (!rule) continue;
      hits.add(rule);
      issue.accepted = { note: rule.note };
      accepted++;
      acceptedHere++;
      bySeverity[issue.severity]++;
    }
    // An accepted finding is a decided difference, so its unit is clean again in the audit counts.
    if (acceptedHere > 0) recountPassed(check);
  }
  // Stale only when the scope actually ran: under `--only seo` a `network` acceptance matched
  // nothing because nothing was measured, not because the difference is gone. A `check` that names
  // no known check or module (a typo) can never match, so it is stale on every run.
  const ran = checks.filter((c) => c.status !== "skipped").map((c) => c.name);
  const scopeRan = (scope: string) =>
    !Object.hasOwn(MODULES, scope) && !moduleOfCheck(scope)
      ? true
      : ran.some((name) => name === scope || moduleOfCheck(name) === scope);
  // A plan decision with no finding is the good case (the component is clean), not a stale rule.
  const stale = scoped.filter((r) => !hits.has(r) && (!r.check || scopeRan(r.check)));
  return { accepted, bySeverity, stale };
}

function ruleMatches(rule: ExpectedDivergence, issue: Issue): boolean {
  if (issue.severity === "critical" && !rule.id) return false;
  if (rule.id && rule.id !== issue.id) return false;
  if (rule.check && rule.check !== issue.check && moduleOfCheck(issue.check) !== rule.check)
    return false;
  if (rule.page && rule.page !== issue.page) return false;
  if (
    rule.match?.trim() &&
    !matchExpectedDivergence([issue.summary, issue.details, retiredCauseOf(issue)], [rule])
  )
    return false;
  return true;
}

/**
 * What the headline verdict is computed over: accepted issues dropped, and a check whose every
 * finding was accepted counted as passing — otherwise a check that sets `fail` on a non-critical
 * finding (meta-seo does) keeps the score under `FAIL_SCORE_CAP` forever over a decided difference.
 *
 * Same when what is left is only `inconclusive`: those are informational and carry no penalty, so
 * a `fail` resting on them alone capped a run whose every real finding was decided. It drops to
 * `warn`, not `pass` — the check still could not judge something, and that has to stay visible.
 */
export function withoutAccepted(checks: CheckResult[]): CheckResult[] {
  return checks.map((c) => {
    const issues = c.issues.filter((i) => !i.accepted);
    if (issues.length === c.issues.length) return c;
    const status =
      issues.length === 0
        ? "pass"
        : c.status === "fail" && issues.every((i) => i.inconclusive)
          ? "warn"
          : c.status;
    return { ...c, issues, status };
  });
}

/** ` (0 critical, 3 high, 9 medium, 2 low)` — empty for reports written before the breakdown. */
export function formatAcceptedSeverities(by?: Record<Issue["severity"], number>): string {
  if (!by) return "";
  return ` (${by.critical} critical, ${by.high} high, ${by.medium} medium, ${by.low} low)`;
}

/**
 * A card-count gap is a regression only when both sides were read to the end of the grid. A dev
 * candidate on localhost renders its grid client-side, so a shallow scroll sees fewer cards than
 * prod's SSR; and a side that is only partway down (depth scroll, load-more, infinite scroll) holds
 * however many cards the scroll happened to trigger. Either way the gap measures the read, not the
 * page, so it is `inconclusive`, never a finding and never "same".
 *
 * Tolerance: the larger of 2 cards or 10%. Two catalogs synced at different moments differ by a few
 * sold-out or new products without anything being broken.
 */
export function cardCountDivergence(o: {
  prod: number;
  cand: number;
  prodFull: boolean;
  candFull: boolean;
  candLocal: boolean;
}): { verdict: "same" } | { verdict: "inconclusive" | "differs"; why: string } {
  if (o.prod === o.cand) return { verdict: "same" };
  if (o.candLocal && !o.candFull)
    return {
      verdict: "inconclusive",
      why: "localhost candidate renders the grid client-side and was not scrolled to the end (--scroll full)",
    };
  if (!o.prodFull || !o.candFull)
    return {
      verdict: "inconclusive",
      why: `${o.prodFull ? "cand" : "prod"} grid not read to the end (use --scroll full or a paginated page)`,
    };
  const tol = Math.max(2, Math.round(Math.max(o.prod, o.cand) * 0.1));
  return Math.abs(o.prod - o.cand) <= tol
    ? { verdict: "same" }
    : { verdict: "differs", why: `beyond a tolerance of ${tol}, both grids read in full` };
}
