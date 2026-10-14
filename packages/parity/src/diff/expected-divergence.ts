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

import { MODULES, moduleOfCheck } from "../checks/modules.ts";
import type { CheckResult, ExpectedDivergence, Issue } from "../types/schema.ts";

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
 */
export function applyAcceptedFindings(
  checks: CheckResult[],
  expected: ExpectedDivergence[],
): { accepted: number; stale: ExpectedDivergence[] } {
  const rules = expected.filter((e) => e.check || e.id);
  if (rules.length === 0) return { accepted: 0, stale: [] };
  const hits = new Set<ExpectedDivergence>();
  let accepted = 0;
  for (const check of checks) {
    for (const issue of check.issues) {
      const rule = rules.find((r) => ruleMatches(r, issue));
      if (!rule) continue;
      hits.add(rule);
      issue.accepted = { note: rule.note };
      accepted++;
    }
  }
  // Stale only when the scope actually ran: under `--only seo` a `network` acceptance matched
  // nothing because nothing was measured, not because the difference is gone. A `check` that names
  // no known check or module (a typo) can never match, so it is stale on every run.
  const ran = checks.filter((c) => c.status !== "skipped").map((c) => c.name);
  const scopeRan = (scope: string) =>
    !Object.hasOwn(MODULES, scope) && !moduleOfCheck(scope)
      ? true
      : ran.some((name) => name === scope || moduleOfCheck(name) === scope);
  const stale = rules.filter((r) => !hits.has(r) && (!r.check || scopeRan(r.check)));
  return { accepted, stale };
}

function ruleMatches(rule: ExpectedDivergence, issue: Issue): boolean {
  if (rule.id && rule.id !== issue.id) return false;
  if (rule.check && rule.check !== issue.check && moduleOfCheck(issue.check) !== rule.check)
    return false;
  if (rule.page && rule.page !== issue.page) return false;
  if (rule.match?.trim() && !matchExpectedDivergence([issue.summary, issue.details], [rule]))
    return false;
  return true;
}

/**
 * What the headline verdict is computed over: accepted issues dropped, and a check whose every
 * finding was accepted counted as passing — otherwise a check that sets `fail` on a non-critical
 * finding (meta-seo does) keeps the score under `FAIL_SCORE_CAP` forever over a decided difference.
 */
export function withoutAccepted(checks: CheckResult[]): CheckResult[] {
  return checks.map((c) => {
    const issues = c.issues.filter((i) => !i.accepted);
    if (issues.length === c.issues.length) return c;
    return { ...c, issues, status: issues.length === 0 ? "pass" : c.status };
  });
}
