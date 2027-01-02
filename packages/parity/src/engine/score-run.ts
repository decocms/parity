import { pairCaptures } from "../checks/lib/pairing.ts";
import { moduleOfCheck } from "../checks/modules.ts";
import {
  type ProdFinding,
  type VaryingPage,
  applyAcceptedFindings,
  applyProdFindings,
  applyProdVariance,
  applyProductDivergence,
  withoutAccepted,
} from "../diff/expected-divergence.ts";
import { type ProductMatch, productMatch } from "../diff/product-identity.ts";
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
  pages: {
    prodPages: PageCapture[];
    candPages: PageCapture[];
    /** `--different-product`, as the checks read it (`CheckContext.differentProduct`). */
    differentProduct?: boolean | string[];
    /**
     * Production's own variation per `path::viewport`, measured on the golden this run read
     * (`migrate/prod-varies.ts`). Undefined = no golden or never measured: nothing is set aside.
     */
    prodVaries?: ReadonlyMap<string, VaryingPage>;
    /** What production has against itself, from the same recording. Undefined = never measured: nothing is set aside. */
    prodFindings?: ProdFinding[];
  },
  planRules: ExpectedDivergence[] = [],
) {
  // An excluded check was never a unit of this run: left in, a module the run turned off
  // would be reported as `modulesNotMeasured`, a gap instead of a choice.
  const checks = results.filter((c) => !isExcluded(c));
  // Two different products on a page: its product values are not defects (#1067). Before anything reads the
  // issues, so the score, top issues and acceptance all see them as not compared. Same in a replay.
  const products = applyProductDivergence(checks, productMatches(pages));
  // A finding inside a region where production differs from itself is not the candidate's (#908). Same place, same
  // reason: before the score and acceptance read the issues.
  const prodVaries = pages.prodVaries ? applyProdVariance(checks, pages.prodVaries) : null;
  const prodFindings = pages.prodFindings
    ? applyProdFindings(checks, pages.prodFindings, pages)
    : undefined;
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
    products,
    prodVaries,
    prodFindings,
    allIssues,
    acceptance,
    remainingChecks,
    remainingIssues,
    pagesAnalyzed,
    moduleVerdicts: scored.moduleVerdicts,
    verdict: scored.verdict,
  };
}

/** One answer per page path, from its first viewport that can tell: every viewport of a path shows one product. */
function productMatches(pages: Parameters<typeof scoreChecks>[2]): Map<string, ProductMatch> {
  const out = new Map<string, ProductMatch>();
  for (const pair of pairCaptures(pages.prodPages, pages.candPages).pairs) {
    const path = pair.key.split("::")[0] ?? pair.key;
    if (out.has(path) && out.get(path)?.answer !== "unknown") continue;
    const m = productMatch(
      path,
      pair.prod.html || pair.prod.serverHtml,
      pair.cand.html || pair.cand.serverHtml,
      pages.differentProduct,
    );
    out.set(path, m);
  }
  return out;
}
