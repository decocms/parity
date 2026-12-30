import type { CheckResult, Issue, PageCapture } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { hasAnyBreadcrumbSignal } from "./lib/breadcrumb-detect.ts";
import { captureKey } from "./lib/pairing.ts";
import { isPdpPage, productPathShape } from "./lib/product-evidence.ts";

/**
 * PDP breadcrumb presence/parity. Operates on ALREADY-CAPTURED PDP page
 * HTML (whatever flow — purchase-journey, pdp — already ran and put PDP
 * pages in `ctx.prodPages` / `ctx.candPages`), so this check is pure/fast
 * and needs zero extra browser time. NOT flow-dependent: it just needs a
 * PDP page to already be in scope, which happens whenever purchase-journey
 * or the standalone `pdp` flow ran.
 *
 * Detects breadcrumbs via two independent signals (either is enough):
 *   - markup: `nav[aria-label*="breadcrumb"]` / `[class*="breadcrumb"]` /
 *     `[data-breadcrumb]`
 *   - structured data: a schema.org `BreadcrumbList` JSON-LD block
 *
 * A prod page with breadcrumbs whose cand counterpart has neither signal
 * is a real regression — it hurts both UX (no trail to navigate up) and
 * SEO (rich-result breadcrumbs disappear from search listings).
 */
export function pdpBreadcrumbs(ctx: CheckContext): CheckResult {
  const start = Date.now();
  const issues: Issue[] = [];

  const all = [...ctx.prodPages, ...ctx.candPages];
  // Proven on either side is proven on both: a cand PDP that lost its JSON-LD is still the PDP.
  const pdpPaths = new Set(all.filter(isPdpPage).map((p) => pathOf(p.url)));
  const isPdp = (p: PageCapture): boolean => pdpPaths.has(pathOf(p.url));
  const prodPdps = ctx.prodPages.filter(isPdp);
  const candPdps = ctx.candPages.filter(isPdp);
  if (prodPdps.length === 0 && candPdps.length === 0) {
    const unsure = all.filter((p) => productPathShape(p.url) === "ambiguous").length;
    return {
      name: "pdp-breadcrumbs",
      status: "skipped",
      severity: "medium",
      durationMs: Date.now() - start,
      summary: `Nenhuma captura de PDP no run${unsure > 0 ? ` (${unsure} página(s) com URL que pode ser de produto ou de categoria, sem evidência de produto no HTML)` : ""}`,
      issues: [],
    };
  }

  const single = prodPdps.length === 0 || candPdps.length === 0;
  const sourcePages = single ? (candPdps.length > 0 ? candPdps : prodPdps) : candPdps;

  for (const page of sourcePages) {
    const pair = single ? undefined : prodPdps.find((p) => p.viewport === page.viewport);
    const candHas = hasAnyBreadcrumbSignal(page.html ?? "");

    if (single) {
      if (!candHas) {
        issues.push({
          id: `pdp-breadcrumbs:${page.viewport}:missing`,
          severity: "medium",
          category: "seo",
          check: "pdp-breadcrumbs",
          summary: `[${page.viewport}] PDP sem breadcrumbs detectáveis (nem markup, nem JSON-LD BreadcrumbList) — ${page.url}`,
          page: captureKey(page),
          details: `Page URL: ${page.url}`,
        });
      }
    } else if (pair) {
      const prodHas = hasAnyBreadcrumbSignal(pair.html ?? "");
      if (prodHas && !candHas) {
        issues.push({
          id: `pdp-breadcrumbs:${page.viewport}:lost`,
          severity: "medium",
          category: "seo",
          check: "pdp-breadcrumbs",
          summary: `[${page.viewport}] Breadcrumbs ausentes em cand (presentes em prod) — impacto em UX e em SEO estruturado (rich results)`,
          page: captureKey(page),
          details: `Page URL: ${page.url}`,
        });
      }
    }
  }

  const status: CheckResult["status"] = issues.length > 0 ? "warn" : "pass";

  return {
    name: "pdp-breadcrumbs",
    status,
    severity: "medium",
    durationMs: Date.now() - start,
    summary: `${issues.length} issue(s) — mode: ${single ? "single-site" : "comparative"}`,
    issues,
  };
}

function pathOf(url: string): string {
  return new URL(url).pathname.replace(/\/+$/, "");
}
