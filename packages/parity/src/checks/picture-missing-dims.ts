import type * as cheerio from "cheerio";
import { loadHtml } from "../diff/load-html.ts";
import type { CheckResult, Issue, PageCapture } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { captureKey } from "./lib/pairing.ts";

/**
 * Picture-without-dimensions CLS detector (issue #54, Tier 0).
 *
 * Root cause from the store-b migration: components rendered
 *
 *   <Picture>
 *     <Source media="..." srcset="..."/>
 *     <Source media="..." srcset="..."/>
 *     <img src="fallback.jpg" />                  ← no width/height
 *   </Picture>
 *
 * The browser uses `<source>` to pick a srcset but has no fallback
 * dimensions for layout reservation. On slow networks the surrounding
 * content shifted 100–300 px when each image finished decoding.
 *
 * The scan is static HTML, and the verdict is relative: prod is the baseline. Judged on cand
 * alone it filed 19 medium findings on a migration (store-d) whose prod ships the very same
 * <img>s without dimensions — a pre-existing gap, not a migration defect. Only what cand made
 * WORSE is medium; what prod shares is low "pre-existing — worth fixing" (the way
 * console-errors treats a shared error). No prod HTML to compare → inconclusive: a one-sided
 * read cannot say whether cand regressed. Single-site runs (`parity e2e` / sweep: no prod pages
 * at all) keep the absolute verdict — there is no baseline to be relative to.
 *
 * The finding is about `<picture>`, the baseline is every `<img>`: a prod that uses no `<picture>`
 * and ships hundreds of bare `<img>` without dimensions read as 0, and the candidate was blamed
 * for its 11. So "more than prod" has to hold for the `<picture>` images AND for all the images
 * of the page.
 *
 * Tier 0 of the issue #54 epic. Other Tier 0 checks
 * (hydration-mutation, pre-hydration MutationObserver, CLS attribution)
 * need browser-side instrumentation and ship as separate PRs.
 */

const FIX =
  "Adicione width + height (ou aspect-ratio) ao <img> dentro do <Picture>. Use as dimensões intrínsecas da imagem ou as do design (a media query é tratada pelo <source>).";

export function pictureMissingDims(ctx: CheckContext): CheckResult {
  const start = Date.now();
  const issues: Issue[] = [];
  const single = ctx.prodPages.length === 0;
  const prodByKey = new Map(ctx.prodPages.map((p) => [captureKey(p), p]));
  // Flows recapture the same page (plp, pdp and purchase-journey all land on the PLP): last wins,
  // like pairCaptures, so one page is one issue.
  const candByKey = new Map(ctx.candPages.map((c) => [captureKey(c), c]));

  for (const [pairKey, cand] of candByKey) {
    const offenders = scanOffenders(cand);
    if (offenders.length === 0) continue;
    // `key` stays in the id and the text (baselines and accept rules match the id); `page` is the
    // `path::viewport` every other check files under. The URL form matched no page of the report.
    const key = `${cand.viewport}:${cand.url}`;
    const base = {
      id: `picture-missing-dims:${key}`,
      category: "performance" as const,
      page: pairKey,
      check: "picture-missing-dims",
      suggestedFix: FIX,
    };
    if (single) {
      issues.push({
        ...base,
        severity: "medium",
        summary: `${offenders.length} <Picture><img/> sem width/height em ${key} — risco de CLS`,
        details: list("Elementos afetados", offenders),
      });
      continue;
    }
    const prod = prodByKey.get(pairKey);
    if (!prod?.html || prod.htmlSnapshotFailed) {
      issues.push({
        ...base,
        severity: "low",
        inconclusive: true,
        summary: `${offenders.length} <Picture><img/> sem width/height em ${key} — sem HTML de prod pra comparar`,
        details: list("Elementos em cand", offenders),
      });
      continue;
    }
    const prodOffenders = scanOffenders(prod);
    const prodAll = scanOffenders(prod, SHOWN_IMAGES).length;
    const candAll = scanOffenders(cand, "img").length;
    const delta = Math.min(offenders.length - prodOffenders.length, candAll - prodAll);
    if (delta > 0) {
      // Name the images prod does not share by file name — hosts and resize params differ
      // between the two stacks' CDNs, the file name survives. Fall back to the whole list when
      // every name matches (cand repeats an image prod has once).
      const prodFiles = new Set(scanOffenders(prod, "img").map((o) => o.file));
      const fresh = offenders.filter((o) => !prodFiles.has(o.file));
      issues.push({
        ...base,
        severity: "medium",
        summary: `${delta} <Picture><img/> a mais sem width/height em ${key} que em prod (cand ${offenders.length} · prod ${prodOffenders.length}) — risco de CLS`,
        details: list("Elementos sem dimensões só em cand", fresh.length > 0 ? fresh : offenders),
      });
    } else {
      issues.push({
        ...base,
        severity: "low",
        summary: `${offenders.length} <Picture><img/> sem width/height em ${key} — pré-existente em prod (prod ${prodOffenders.length}${prodAll > prodOffenders.length ? `; <img> sem dimensões na página toda: prod ${prodAll}, cand ${candAll}` : ""}), vale corrigir`,
        details: `${list("Elementos afetados", offenders)}\n\nProd ships the same gap: not a cand regression, but a CLS source worth fixing on both.`,
      });
    }
  }

  const status: CheckResult["status"] = issues.length > 0 ? "warn" : "pass";
  return {
    name: "picture-missing-dims",
    status,
    severity: "medium",
    durationMs: Date.now() - start,
    summary:
      issues.length === 0
        ? `${candByKey.size} página(s) sem <Picture><img/> sem dimensões`
        : `${issues.length} página(s) com <Picture><img/> sem width/height`,
    issues,
    data: { pagesScanned: candByKey.size, pagesWithOffenders: issues.length },
  };
}

function list(title: string, offenders: Offender[]): string {
  return [
    "Picture/img fallbacks sem width+height fazem o browser não reservar espaço",
    "antes do decode. Em network lento, isso vira layout-shift visível.",
    "",
    `${title} (até 10 mostrados):`,
    ...offenders.slice(0, 10).map((o, i) => `  ${i + 1}. ${o.desc}`),
    offenders.length > 10 ? `  … e mais ${offenders.length - 10}` : "",
  ]
    .filter(Boolean)
    .join("\n");
}

interface Offender {
  desc: string;
  /** Last path segment of the src, query stripped — the image's identity across two CDNs. */
  file: string;
}

/**
 * Scan the HTML of a single page for `<picture>` elements whose inner
 * `<img>` is missing width or height attributes. Returns a short
 * description per offender (selector hint + src) so the user can
 * locate it in the source quickly.
 */
export function scanForPictureMissingDims(page: PageCapture): string[] {
  return scanOffenders(page).map((o) => o.desc);
}

const IN_PICTURE = "picture img";
/** Prod's baseline leaves out what takes no space (a tracking pixel, a closed panel): it would hide a real gap on cand. */
const SHOWN_IMAGES =
  "img:not([hidden], [hidden] *, [style*='display:none'], [style*='display:none'] *, [style*='display: none'], [style*='display: none'] *)";

function scanOffenders(page: PageCapture, which = IN_PICTURE): Offender[] {
  if (!page.html) return [];
  const $ = loadHtml(page.html);
  const offenders: Offender[] = [];
  $(which).each((_, img) => {
    const $img = $(img);
    if (hasReservedSpace($img)) return;
    const src = $img.attr("src") ?? $img.attr("data-src") ?? "(no src)";
    const cls = $img.attr("class");
    const desc = cls
      ? `<img class="${cls.slice(0, 40)}"… src="${src.slice(0, 80)}">`
      : `<img src="${src.slice(0, 80)}">`;
    offenders.push({ desc, file: src.split(/[?#]/)[0]?.split("/").pop() || src });
  });
  return offenders;
}

/**
 * True when the `<img>` has *any* form of layout-reservation hint that
 * the browser can use to avoid CLS. We accept three signals (review
 * feedback on PR #65):
 *
 *  1. `width` AND `height` HTML attributes (classic, explicit).
 *  2. Inline `style="aspect-ratio: …"` (modern CSS path; case-
 *     insensitive match. The check's own `suggestedFix` recommends
 *     this approach — flagging it would be ironic).
 *  3. Inline `style="width:…; height:…"` (functionally equivalent to (1)).
 *
 * Empty-string attrs (e.g. `width=""`) are treated as MISSING — they
 * don't reserve space either.
 */
type CheerioImg = ReturnType<cheerio.CheerioAPI>;
function hasReservedSpace($img: CheerioImg): boolean {
  const w = $img.attr("width");
  const h = $img.attr("height");
  if (w && h) return true;
  const style = $img.attr("style") ?? "";
  if (/aspect-ratio\s*:/i.test(style)) return true;
  // both width and height in style
  const styleHasWidth = /(^|;)\s*width\s*:/i.test(style);
  const styleHasHeight = /(^|;)\s*height\s*:/i.test(style);
  if (styleHasWidth && styleHasHeight) return true;
  return false;
}
