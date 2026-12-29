import { pairCaptures } from "../checks/lib/pairing.ts";
import { moduleOfCheck } from "../checks/modules.ts";
import { applyAcceptedFindings, withoutAccepted } from "../diff/expected-divergence.ts";
import type { CheckResult, ExpectedDivergence, Issue, ParityIgnore, PageCapture } from "../types/schema.ts";
import { isExcluded } from "../scope/capabilities.ts";
import { computeCompositeVerdict, computeModuleVerdicts, computeVerdict } from "./verdict.ts";

/**
 * The headline verdict of a finished set of checks, shared by `parity run` and `parity replay`.
 * One function, not two copies: a replay whose score is assembled differently from the run it
 * replays makes every `expected.json` comparison a statement about the copy.
 *
 * Mutates `results` (applyAcceptedFindings tags accepted issues in place), exactly as `run` always
 * did. What this deliberately leaves to `run`: the explicit `--pages` override
 * (`verdictForPagePairs`), which needs the run's requested paths — a recording does not hold them.
 */
export function scoreChecks(
  results: CheckResult[],
  ignore: Pick<ParityIgnore, "expectedDivergences">,
  pages: { prodPages: PageCapture[]; candPages: PageCapture[] },
  planRules: ExpectedDivergence[] = [],
) {
  // An excluded check was never a unit of this run: left in, a module the run turned off
  // would be reported as `modulesNotMeasured`, a gap instead of a choice.
  const checks = results.filter((c) => !isExcluded(c));
  const allIssues = checks.flatMap((c) => c.issues);
  // User-accepted (as-is) findings stay in the report, tagged; everything that measures remaining
  // work — top issues, headline verdict, --fail-on — reads `remainingChecks` instead (#481).
  const acceptance = applyAcceptedFindings(checks, ignore.expectedDivergences ?? [], planRules);
  const remainingChecks = withoutAccepted(checks);
  const remainingIssues = remainingChecks.flatMap((c) => c.issues);
  // Normalize the score over the number of paired (path × viewport)
  // captures — the unit issues multiply over. See src/engine/verdict.ts.
  const pagesAnalyzed = pairCaptures(pages.prodPages, pages.candPages).pairs.length;
  // Adaptive scoring (M3 phase B): every check belongs to exactly one module
  // (src/checks/modules.ts), so the composite is the reported verdict whenever at least one
  // module matched (essentially always), even if every matched module measured nothing; the legacy
  // `computeVerdict` only covers edge cases where no check name maps to a registered module — see
  // docs/ROADMAP-1.0.md M3 phase B.
  const scoreOf = (c: CheckResult[], i: Issue[]) => {
    const mv = computeModuleVerdicts(c, i);
    return {
      moduleVerdicts: mv,
      verdict: c.some((r) => moduleOfCheck(r.name))
        ? computeCompositeVerdict(mv, c, i)
        : computeVerdict(c, i, { pagesAnalyzed }),
    };
  };
  const scored = scoreOf(remainingChecks, remainingIssues);
  if (acceptance.accepted > 0) scored.verdict.rawScore = scoreOf(checks, allIssues).verdict.score;
  return {
    allIssues,
    acceptance,
    remainingChecks,
    remainingIssues,
    pagesAnalyzed,
    moduleVerdicts: scored.moduleVerdicts,
    verdict: scored.verdict,
  };
}
