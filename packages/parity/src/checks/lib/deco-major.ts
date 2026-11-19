import type { PageCapture, ParityRc } from "../../types/schema.ts";

/**
 * Lives apart from `diff/expected-divergence.ts`: that module imports `checks/modules`, which
 * imports every check, so a check importing it back is a cycle.
 */
/**
 * The deco major a page was rendered by, when its HTML says so. Only `8` is ever
 * returned: v8 stamps a page with `<meta name="deco:page" data-deco-page>`
 * (`StudioPage` in blocks' `v8/preview/StudioBridge.ts`), and v7 has no positive
 * marker of its own — `data-manifest-key` is emitted by both, so reading it as
 * "v7" would misjudge every v8 site. `undefined` means unknown, and every caller
 * must keep its v7-shaped behaviour then: the page may simply not render
 * `StudioPage`, which is not evidence of v7.
 */
export function detectDecoMajorFromPage(html: string | undefined): 8 | undefined {
  if (!html) return undefined;
  return /<meta\b[^>]*\bname=["']deco:page["']|\bdata-deco-page(?=[\s=>])/i.test(html)
    ? 8
    : undefined;
}

/**
 * The candidate's deco major: the explicit `rc.candMajor` wins, else any cand page
 * that carries the v8 marker. Used by checks that expect v7-only routes
 * (`/deco/render`, `/deco/invoke`), which v8 does not have at all.
 */
export function candDecoMajor(
  rc: Pick<ParityRc, "candMajor">,
  candPages: Pick<PageCapture, "html">[],
): 7 | 8 | undefined {
  if (rc.candMajor) return rc.candMajor;
  return candPages.some((p) => detectDecoMajorFromPage(p.html) === 8) ? 8 : undefined;
}
