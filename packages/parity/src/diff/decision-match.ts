import { retiredCauseOf } from "../checks/lib/stack-causes.ts";
import type { ExpectedDivergence, Issue } from "../types/schema.ts";

// Apart from expected-divergence.ts: a check reads it, and that module reaches the check registry.

/** The component name as a whole word: a plan row `Header` must not accept "subheader" findings. */
export function namesComponent(rule: ExpectedDivergence, issue: Issue): boolean {
  const name = (rule.match ?? "").trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  if (!name) return false;
  return new RegExp(`(?<![\\p{L}\\p{N}])${name}(?![\\p{L}\\p{N}])`, "iu").test(
    `${issue.summary}\n${issue.details ?? ""}\n${retiredCauseOf(issue)}`,
  );
}

/**
 * The plan decision that names one of `texts` as a whole word, as `applyAcceptedFindings` reads it: a check that
 * leaves a decided section out of a figure must leave out exactly what the score will accept.
 */
export function decisionNaming(
  texts: string[],
  rules: readonly ExpectedDivergence[],
): ExpectedDivergence | null {
  const issue = { id: "", summary: texts.filter(Boolean).join("\n") } as Issue;
  return rules.find((r) => namesComponent(r, issue)) ?? null;
}
