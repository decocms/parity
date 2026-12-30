import type { CheckResult, Issue, PageCapture } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { captureKey, pairCaptures } from "./lib/pairing.ts";
import { hasProductEvidence, isPdpPage, productPathShape } from "./lib/product-evidence.ts";

const GALLERY_MAIN_PATTERNS = [
  /data-gallery-main/i,
  /class="[^"]*gallery[^"]*main/i,
  /class="[^"]*productImageTag[^"]*main/i,
  /data-fs-product-images/i,
];
const GALLERY_THUMB_PATTERNS = [
  /data-gallery-thumb/i,
  /class="[^"]*gallery[^"]*thumb/i,
  /role="tab"[^>]+aria-controls="[^"]*gallery/i,
];
const RELATED_PATTERNS = [
  /data-related-products/i,
  /data-shelf="related"/i,
  /class="[^"]*related-products/i,
  /você também pode gostar/i,
  /produtos relacionados/i,
  /related products/i,
];

/**
 * On PDPs: verify gallery main image, thumbnails, and "related products"
 * shelf are present. Critical signals when cand loses gallery (broken
 * product page) or related shelf (lost cross-sell revenue).
 */
export function pdpGalleryRelated(ctx: CheckContext): CheckResult {
  const start = Date.now();
  const issues: Issue[] = [];

  const prodPdps = ctx.prodPages.filter(isPdpUrl);
  const candPdps = ctx.candPages.filter(isPdpUrl);
  // Single-site means a whole side is absent (`parity e2e`), not that one side
  // happened to capture no `/p` URL — that case can't be judged against prod,
  // so it goes out as inconclusive below instead of an absolute-bar finding.
  const single = ctx.prodPages.length === 0 || ctx.candPages.length === 0;
  let judged = 0;

  if (single) {
    for (const page of [...prodPdps, ...candPdps].filter(isProduct)) {
      judged++;
      const html = page.html ?? "";
      if (!matchAny(html, GALLERY_MAIN_PATTERNS)) {
        issues.push({
          id: `pdp-gallery:${page.viewport}:no-main`,
          severity: "critical",
          category: "functional",
          check: "pdp-gallery-related",
          summary: `[${page.viewport}] PDP sem imagem principal de galeria detectável (${page.url})`,
          page: captureKey(page),
          details: `Page URL: ${page.url}`,
        });
      }
      if (!matchAny(html, GALLERY_THUMB_PATTERNS)) {
        issues.push({
          id: `pdp-gallery:${page.viewport}:no-thumbs`,
          severity: "high",
          category: "functional",
          check: "pdp-gallery-related",
          summary: `[${page.viewport}] PDP sem thumbnails de galeria — usuário não consegue ver outras fotos`,
          page: captureKey(page),
          details: `Page URL: ${page.url}`,
        });
      }
      if (!matchAny(html, RELATED_PATTERNS)) {
        issues.push({
          id: `pdp-gallery:${page.viewport}:no-related`,
          severity: "medium",
          category: "functional",
          check: "pdp-gallery-related",
          summary: `[${page.viewport}] PDP sem shelf "Related products" — cross-sell perdido`,
          page: captureKey(page),
          details: `Page URL: ${page.url}`,
        });
      }
    }
  } else {
    const { pairs, orphansProd, orphansCand } = pairCaptures(prodPdps, candPdps);
    // Same path on both sides: a product if EITHER side says so — a cand PDP
    // broken badly enough to lose its JSON-LD and buy button is still the PDP
    // prod proves it to be. Neither side → not a product (a blog post on `/p`).
    const toJudge: { prod: PageCapture; cand: PageCapture }[] = pairs.filter(
      (p) => isProduct(p.prod) || isProduct(p.cand),
    );
    // The purchase journey opens whichever product each side's shelf offers
    // first, so the two PDPs often sit at different paths. Those still pair by
    // viewport — but only product with product. Pairing any `/p` page with any
    // prod PDP is how a blog post was once "missing" a real PDP's related shelf.
    const spare = orphansProd.filter(isProduct);
    for (const cand of orphansCand.filter(isProduct)) {
      const i = spare.findIndex((p) => p.viewport === cand.viewport);
      const prod = i >= 0 ? spare.splice(i, 1)[0] : undefined;
      if (prod) toJudge.push({ prod, cand });
      else issues.push(unjudged(cand, "sem PDP de prod no mesmo viewport para comparar"));
    }

    for (const { prod, cand } of toJudge) {
      if (!prod.html || !cand.html) {
        issues.push(unjudged(cand, `HTML ausente em ${prod.html ? "cand" : "prod"}`));
        continue;
      }
      judged++;
      const lost = (patterns: RegExp[]) =>
        matchAny(prod.html ?? "", patterns) && !matchAny(cand.html ?? "", patterns);
      if (lost(GALLERY_MAIN_PATTERNS)) {
        issues.push({
          id: `pdp-gallery:${cand.viewport}:lost-main`,
          severity: "critical",
          category: "functional",
          check: "pdp-gallery-related",
          summary: `[${cand.viewport}] Imagem principal de PDP ausente em cand (presente em prod)`,
          page: captureKey(cand),
          details: `Page URL: ${cand.url}`,
        });
      }
      if (lost(GALLERY_THUMB_PATTERNS)) {
        issues.push({
          id: `pdp-gallery:${cand.viewport}:lost-thumbs`,
          severity: "high",
          category: "functional",
          check: "pdp-gallery-related",
          summary: `[${cand.viewport}] Thumbnails de PDP ausentes em cand (presentes em prod)`,
          page: captureKey(cand),
          details: `Page URL: ${cand.url}`,
        });
      }
      if (lost(RELATED_PATTERNS)) {
        issues.push({
          id: `pdp-gallery:${cand.viewport}:lost-related`,
          severity: "medium",
          category: "functional",
          check: "pdp-gallery-related",
          summary: `[${cand.viewport}] Shelf "Related products" ausente em cand — cross-sell perdido`,
          page: captureKey(cand),
          details: `Page URL: ${cand.url}`,
        });
      }
    }
  }

  if (judged === 0 && issues.length === 0) {
    return {
      name: "pdp-gallery-related",
      status: "skipped",
      severity: "high",
      durationMs: Date.now() - start,
      summary: "Nenhuma PDP (com evidência de produto) capturada no run",
      issues: [],
    };
  }

  const firm = issues.filter((i) => !i.inconclusive);
  const status: CheckResult["status"] = firm.some((i) => i.severity === "critical")
    ? "fail"
    : firm.length > 0
      ? "warn"
      : "pass";

  return {
    name: "pdp-gallery-related",
    status,
    severity: "critical",
    durationMs: Date.now() - start,
    summary: `${firm.length} issue(s), ${issues.length - firm.length} inconclusiva(s) — mode: ${single ? "single-site" : "comparative"}`,
    issues,
  };
}

function unjudged(page: PageCapture, why: string): Issue {
  return {
    id: `pdp-gallery:${page.viewport}:inconclusive`,
    severity: "low",
    category: "functional",
    check: "pdp-gallery-related",
    summary: `[${page.viewport}] Galeria/related da PDP não comparada — ${why} (${page.url})`,
    page: captureKey(page),
    details: `Page URL: ${page.url}`,
    inconclusive: true,
  };
}

function isPdpUrl(page: PageCapture): boolean {
  return productPathShape(page.url) !== null;
}

function isProduct(page: PageCapture): boolean {
  return productPathShape(page.url) === "product"
    ? hasProductEvidence(page.html ?? "")
    : isPdpPage(page);
}

function matchAny(text: string, patterns: RegExp[]): boolean {
  return patterns.some((re) => re.test(text));
}
