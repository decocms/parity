import { writeFile } from "node:fs/promises";
import * as cheerio from "cheerio";
import type { Locator, Page } from "playwright";
import { traceLoadedPage } from "../commands/css-trace.ts";
import { cropPngBuffer } from "./capture-utils.ts";
import {
  type ComputedStylesNotFound,
  type ComputedStylesResult,
  SECTION_STYLE_KEYS,
  readComputedStyles,
} from "./computed-styles.ts";
import { type CssSource, resolveFromTrace } from "./css-source-resolver.ts";

/**
 * Single-selector capture primitive, extracted out of `commands/section.ts`'s
 * `gatherSide` (M5 / parity extract) so both the prod×cand diff path
 * (`section`/`fix`) and the new single-site `extract` path can read
 * HTML/computed-styles/CSS-source for one selector on an ALREADY NAVIGATED
 * AND STABILIZED page without duplicating the read logic.
 *
 * Deliberately does NOT own navigation, `stabilizeCarousels`, or the
 * lazy-load scroll/skeleton-settle dance — those stay in the caller because
 * they're a PAGE-level concern (run once per page load), while this
 * function is a PER-SELECTOR concern (run once per section/component on
 * that same page). `gatherSide` calls this once per side; `extractComponent`
 * calls it once per detected component on the same page.
 */
export interface SectionArtifacts {
  html: string | null;
  htmlError?: string;
  /**
   * Set only when the selector matched no element. `html: null` alone also
   * covers a failed read, and callers that report "component not rendered"
   * must not say so about a page they could not read.
   */
  htmlNoMatch?: true;
  styles: ComputedStylesResult | ComputedStylesNotFound | null;
  /** Map<property, CssSource | null> when `wantCssSource` was on. */
  cssSources?: Map<string, CssSource | null>;
  cssSourceError?: string;
}

export interface CaptureSectionArtifactsOptions {
  selector: string;
  wantHtml: boolean;
  wantStyles: boolean;
  wantCssSource: boolean;
  /** Needed only when `wantCssSource` is on — CDP tracing re-navigates via `traceLoadedPage`. */
  url?: string;
}

export async function captureSectionArtifacts(
  page: Page,
  opts: CaptureSectionArtifactsOptions,
): Promise<SectionArtifacts> {
  const result: SectionArtifacts = { html: null, styles: null };

  if (opts.wantHtml) {
    try {
      const fullHtml = await page.content();
      const $ = cheerio.load(fullHtml);
      const matches = $(opts.selector);
      if (matches.length === 0) {
        result.htmlError = `seletor '${opts.selector}' não casou nenhum elemento`;
        result.htmlNoMatch = true;
      } else {
        result.html = $.html(matches.first());
      }
    } catch (err) {
      result.htmlError = `falha lendo HTML: ${(err as Error).message}`;
    }
  }

  if (opts.wantStyles) {
    result.styles = await readComputedStyles(page, opts.selector);
  }

  if (opts.wantCssSource) {
    try {
      const trace = await traceLoadedPage(page, opts.url ?? page.url(), opts.selector);
      if (trace.found) {
        result.cssSources = resolveFromTrace(trace, SECTION_STYLE_KEYS);
      } else {
        result.cssSourceError = `tracePage não encontrou '${opts.selector}'`;
      }
    } catch (err) {
      result.cssSourceError = `tracePage falhou: ${(err as Error).message}`;
    }
  }

  return result;
}

/**
 * Screenshot of one selector, in its page (not isolated — the element keeps
 * every bit of Tailwind JIT / @media / global-reset context it renders with,
 * which is what issue #51 was about).
 *
 * Two paths, and the default is now `locator.screenshot()`:
 *
 *  - **Default.** Playwright clips the element in the same coordinate space it
 *    painted it. That is the only way to be right about a `position: fixed` or
 *    `sticky` element, because for those the page coordinates `boundingBox()`
 *    reports and the place a full-page capture paints them do NOT agree: after
 *    a full-page scroll, the first cropped capture of a fixed promo bar came
 *    out BLANK while the second came out correct, and neither the element nor
 *    the page had changed. On a normal element both paths produce identical
 *    bytes, so nothing is traded away for it.
 *
 *  - **`preCapturedFullPng`.** A caller that needs MANY crops from the SAME
 *    page (`extract`, capturing N detected components on one page) takes the
 *    expensive full-page screenshot once and crops it N times. Kept, because
 *    the saving is real — but a fixed/sticky element falls back to the default
 *    path even here, since for those the shared buffer cannot be trusted and a
 *    blank crop is worse than a slow one.
 */
export async function captureSectionScreenshot(
  page: Page,
  selector: string,
  outPath: string,
  preCapturedFullPng?: Buffer,
): Promise<string | null> {
  try {
    const loc = page.locator(selector).first();
    if ((await loc.count()) === 0) {
      return `seletor '${selector}' não casou nenhum elemento`;
    }
    await loc.scrollIntoViewIfNeeded({ timeout: 3_000 }).catch(() => undefined);

    // Checked before either path so the "invisible" diagnostic stays the same
    // sentence however we end up capturing.
    const box = await loc.boundingBox({ timeout: 3_000 });
    if (!box || box.width <= 0 || box.height <= 0) {
      return `seletor '${selector}' não tem boundingBox visível`;
    }

    const detached = await isDetachedFromScroll(loc);
    if (preCapturedFullPng && !detached) {
      // `box` is CSS pixels, the buffer is device pixels. Read the ratio from
      // the page rather than from the context options: the buffer may have been
      // taken under a different context, and a site can change the effective
      // ratio with a `<meta viewport>` or zoom.
      const dpr = await page.evaluate(() => window.devicePixelRatio).catch(() => 1);
      // `boundingBox()` is relative to the VIEWPORT, the buffer is the whole
      // PAGE, and `scrollIntoViewIfNeeded` above has just moved the viewport.
      // Without the scroll offset the crop lands `scrollY` pixels too high — on
      // a live capture an "about us" block's evidence showed the section above
      // it, and every component below the first screen was affected the same
      // way. (`pageXOffset`/`pageYOffset`, not `scrollX`/`scrollY`: same
      // values, and the test harness keys its scroll-position stub on the latter.)
      const off = await page
        .evaluate(() => ({ x: window.pageXOffset, y: window.pageYOffset }))
        .catch(() => null);
      const at =
        off && typeof off === "object" && Number.isFinite(off.x) && Number.isFinite(off.y)
          ? off
          : { x: 0, y: 0 };
      await writeFile(
        outPath,
        cropPngBuffer(preCapturedFullPng, { ...box, x: box.x + at.x, y: box.y + at.y }, dpr),
      );
      return null;
    }

    // For a viewport-anchored element the SCROLL POSITION IS PART OF ITS
    // STATE: a hide-on-scroll promo bar is present at the top and gone (or
    // translated away) once the page has moved, and the settle sequence that
    // runs before any capture ends with `scrollFullPage` leaving the page at
    // the bottom. Capturing there photographs whatever the bar is hiding —
    // observed on a live storefront as the hero image where the bar should be.
    // Pinning to the top makes the state reproducible, which is the whole
    // requirement for comparing two of them.
    if (detached) await settleAtTop(page);

    await loc.screenshot({ path: outPath, animations: "disabled", timeout: 15_000 });

    // The obstruction can only be judged AFTER the shutter: `locator.screenshot`
    // scrolls the element itself (a region that fits the viewport ends up
    // aligned near the top), and that scroll is what slides it under a fixed
    // header — before it, the same region was clear. A PNG of the header in
    // place of the heading used to be reported as a success.
    if (!(await probeObstruction(loc, false)).obscured) return null;

    // Hide the covering fixed/sticky element for one more shot, then put it
    // back. The pixels we want exist; the header is only in front of them.
    const { hidden } = await probeObstruction(loc, true);
    try {
      await loc.screenshot({ path: outPath, animations: "disabled", timeout: 15_000 });
      // Whatever still covers the target now is something we do not know how to
      // move. Say so rather than hand back a picture of the cover.
      if ((await probeObstruction(loc, false)).obscured) {
        return `seletor '${selector}' coberto por elemento fixo (obscured); screenshot descartado`;
      }
      return hidden > 0 ? null : `seletor '${selector}' coberto por elemento fixo (obscured)`;
    } finally {
      await page
        .evaluate(() => {
          const w = window as unknown as { __parityRestore?: Array<() => void> };
          for (const f of w.__parityRestore ?? []) f();
          w.__parityRestore = [];
        })
        .catch(() => undefined);
    }
  } catch (err) {
    return `falha no screenshot: ${(err as Error).message}`;
  }
}

/**
 * Return to the top and wait until the page agrees it is there.
 *
 * One `scrollTo(0, 0)` is not enough: scroll anchoring, restoration and
 * lazy-load handlers push back, and a real page was observed sitting at 229px
 * four hundred milliseconds after being told to go to zero. So this asks
 * repeatedly and stops when the position holds, rather than trusting the first
 * request — and gives up quietly, because a slightly-wrong capture beats a
 * missing one.
 */
async function settleAtTop(page: Page, attempts = 4): Promise<void> {
  for (let i = 0; i < attempts; i++) {
    await page.evaluate(() => window.scrollTo(0, 0)).catch(() => undefined);
    await page.waitForTimeout(200);
    const y = await page.evaluate(() => window.scrollY).catch(() => 0);
    if (y === 0) {
      // One more frame so a transition triggered by arriving at the top (the
      // bar sliding back in) has finished before the shutter.
      await page.waitForTimeout(250);
      return;
    }
  }
}

/**
 * Does this element stop moving with the page?
 *
 * `fixed` and `sticky` elements paint relative to the viewport, so where a
 * full-page capture puts them depends on the scroll offset at capture time
 * while `boundingBox()` answers in page coordinates. The two disagree and the
 * crop lands somewhere else — usually on blank space. Every storefront's
 * sticky header and promo bar is in this category.
 */
async function isDetachedFromScroll(loc: Locator): Promise<boolean> {
  return loc
    .evaluate((el) => {
      const p = getComputedStyle(el as Element).position;
      return p === "fixed" || p === "sticky";
    })
    .catch(() => true);
}

/**
 * Is the top area of the element covered by a fixed/sticky element that is not
 * part of it? Samples three points just inside the visible top edge, so a
 * header sliding over the heading is seen even when the rest of the region is
 * clear. Only fixed/sticky covers count: an in-flow neighbour or a modal is a
 * different problem and guessing at it would turn layout into false "obscured".
 * With `hide`, the covering elements are made invisible until `__parityRestore`
 * runs. A probe that cannot run reads as "not obscured" — the capture already
 * succeeded and we only refuse what we positively saw covered.
 */
async function probeObstruction(
  loc: Locator,
  hide: boolean,
): Promise<{ obscured: boolean; hidden: number }> {
  return loc
    .evaluate((el, doHide) => {
      const r = (el as Element).getBoundingClientRect();
      const y = Math.min(Math.max(r.top, 0) + 4, Math.min(r.bottom, innerHeight) - 1);
      const covers = new Set<Element>();
      for (const f of [0.25, 0.5, 0.75]) {
        const x = r.left + r.width * f;
        if (x < 0 || x >= innerWidth || y < 0) continue;
        const hit = document.elementFromPoint(x, y);
        if (!hit || el.contains(hit) || hit.contains(el)) continue;
        for (
          let c: Element | null = hit;
          c && c !== document.documentElement;
          c = c.parentElement
        ) {
          const p = getComputedStyle(c).position;
          if (p === "fixed" || p === "sticky") {
            covers.add(c);
            break;
          }
        }
      }
      if (doHide) {
        const w = window as unknown as { __parityRestore?: Array<() => void> };
        w.__parityRestore ??= [];
        for (const c of covers) {
          const st = (c as HTMLElement).style;
          const prev = [st.getPropertyValue("visibility"), st.getPropertyPriority("visibility")];
          st.setProperty("visibility", "hidden", "important");
          w.__parityRestore.push(() =>
            prev[0]
              ? st.setProperty("visibility", prev[0], prev[1])
              : st.removeProperty("visibility"),
          );
        }
      }
      return { obscured: covers.size > 0, hidden: doHide ? covers.size : 0 };
    }, hide)
    .catch(() => ({ obscured: false, hidden: 0 }));
}
