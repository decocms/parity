import type { CheckResult, Issue, PageCapture } from "../../types/schema.ts";
import type { Check, CheckContext } from "../index.ts";
import { addWithheld } from "./counts.ts";
import { captureKey, pairCaptures } from "./pairing.ts";

/**
 * Wrap a check so no capture taken while the local candidate was degraded is judged.
 *
 * `parity run` marks a cand capture `candDegraded` when the server was found degraded during the run
 * AND that capture carries its own evidence (engine/cand-health.ts). Judged as-is, such a page is a
 * truncated document with sections missing and an empty-data branch that throws: findings about the
 * harness, shown as findings about the site. Same shape as `withCapturedPairs`, with the marker as
 * the predicate: the key is withheld on BOTH sides (a one-sided verdict is a guess) and reported as
 * inconclusive, so the run cannot read as a pass. It wraps every check at the one seam where checks
 * are run (`runAllChecks`), so `parity replay` reaches the same verdict from the recording and a new
 * check cannot forget it. Scoped per capture: a page without the marker is judged live.
 */
export function withHealthyCand(check: Check): Check {
  const guarded = async (ctx: CheckContext): Promise<CheckResult> => {
    const bad = new Map<string, PageCapture>();
    for (const p of ctx.candPages) if (p.candDegraded) bad.set(captureKey(p), p);
    if (bad.size === 0) return check(ctx);

    const keep = (pages: PageCapture[]) => pages.filter((p) => !bad.has(captureKey(p)));
    const result = await check({ ...ctx, prodPages: keep(ctx.prodPages), candPages: keep(ctx.candPages) });
    const issues: Issue[] = [...bad].map(([key, page]) => ({
      id: `${result.name}:cand-degraded:${key}`,
      severity: "low",
      inconclusive: true,
      category: "functional",
      page: key,
      check: result.name,
      summary: `${key}: captured while the candidate was degraded; re-run against a warm/healthy server — not compared by ${result.name}`,
      details: `The local candidate server degraded during this run (${page.candDegraded}). A page captured in that state is truncated, so judging it reports the server's condition as the site's. Not a finding about the page.`,
    }));
    // Only a key that is a PAIR was a unit this check would have judged.
    const pairKeys = new Set(pairCaptures(ctx.prodPages, ctx.candPages).pairs.map((p) => p.key));
    const withheld = [...bad.keys()].filter((k) => pairKeys.has(k)).length;
    return addWithheld(
      {
        ...result,
        status: result.status === "pass" ? "warn" : result.status,
        issues: [...result.issues, ...issues],
      },
      withheld,
    );
  };
  Object.defineProperty(guarded, "name", { value: check.name });
  return guarded;
}
