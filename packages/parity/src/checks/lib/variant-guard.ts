import { describeMix, stackCounts } from "../../engine/variant.ts";
import type { CheckResult, Issue, PageCapture } from "../../types/schema.ts";
import type { Check, CheckContext } from "../index.ts";
import { addWithheld } from "./counts.ts";
import { captureKey, pairCaptures } from "./pairing.ts";

/**
 * Pairs a stack-sensitive check must not judge, keyed by capture key.
 *
 * Only in a run where one side was served MORE THAN ONE stack. A Fresh prod
 * against a TanStack cand is the normal deco migration — that is the
 * comparison parity exists to make, and withholding it would blank every
 * such run. What is not a comparison is prod handing out Fresh on one page
 * and TanStack on the next (an A/B split between the two builds): then the
 * pairs whose stacks differ measure the bucket the context drew, and their
 * "+3 scripts" or vitals swing is framework, not migration. Unknown stacks
 * never count as a difference — guessing one is how a clean run goes grey.
 */
export function variantMismatches(
  prodPages: PageCapture[],
  candPages: PageCapture[],
): { mixed: string; keys: Map<string, string> } | null {
  const prodMix = describeMix(stackCounts(prodPages, captureKey));
  const candMix = describeMix(stackCounts(candPages, captureKey));
  if (!prodMix && !candMix) return null;
  const mixed = [
    prodMix && `prod served mixed variants: ${prodMix}`,
    candMix && `cand served mixed variants: ${candMix}`,
  ]
    .filter(Boolean)
    .join("; ");
  const keys = new Map<string, string>();
  for (const { key, prod, cand } of pairCaptures(prodPages, candPages).pairs) {
    const p = prod.variant?.stack;
    const c = cand.variant?.stack;
    if (p && c && p !== "unknown" && c !== "unknown" && p !== c)
      keys.set(key, `prod=${p}, cand=${c}`);
  }
  return { mixed, keys };
}

/**
 * Wrap a check whose numbers move with the serving stack (script counts,
 * request volume, vitals) so a mixed-variant pair is withheld from it on BOTH
 * sides and reported as inconclusive instead. Same shape as `withHtmlSnapshot`.
 */
export function withSameVariant(check: Check): Check {
  const guarded = async (ctx: CheckContext): Promise<CheckResult> => {
    const mismatch = variantMismatches(ctx.prodPages, ctx.candPages);
    if (!mismatch || mismatch.keys.size === 0) return check(ctx);
    const keep = (pages: PageCapture[]) => pages.filter((p) => !mismatch.keys.has(captureKey(p)));
    const result = await check({
      ...ctx,
      prodPages: keep(ctx.prodPages),
      candPages: keep(ctx.candPages),
    });
    const issues: Issue[] = [...mismatch.keys].map(([key, stacks]) => ({
      id: `${result.name}:variant-mismatch:${key}`,
      severity: "low",
      inconclusive: true,
      category: "functional",
      page: key,
      check: result.name,
      summary: `${key}: prod and cand served by different builds (${stacks}) — not compared by ${result.name}`,
      details: `${mismatch.mixed} — pin with --prod-cookie/--prod-header. Script counts, request volume and vitals of a pair served by two different stacks measure the A/B bucket, not the migration.`,
    }));
    // `keys` are pair keys (see `variantMismatches`): each is one unit withheld from the check.
    return addWithheld(
      {
        ...result,
        status: result.status === "pass" ? "warn" : result.status,
        issues: [...result.issues, ...issues],
      },
      mismatch.keys.size,
    );
  };
  Object.defineProperty(guarded, "name", { value: check.name });
  return guarded;
}
