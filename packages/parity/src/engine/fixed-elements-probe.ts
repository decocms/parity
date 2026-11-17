import type { Page } from "playwright";
import { TOLERANCES } from "../checks/tolerances.ts";
import type { FixedElementsProbe } from "../types/schema.ts";

/**
 * Fixed/sticky element probe: the computed style of every `position: fixed|sticky` bar at load.
 *
 * WHY it exists: a floating header wrapper (fixed, `opacity: 0` until a scroll reveals it) was
 * `rgba(255,255,255,0.08)` + `backdrop-filter: blur(6px)` on production and opaque white with no
 * backdrop on the candidate. Nothing saw it: the pixel pass captures at scrollY 0, where the
 * wrapper is invisible on both sides; the box-tree is only read for regions the pixel diff
 * flagged. The difference IS in the computed styles at load, on identical rects, so it is read
 * here, once per page, from one `evaluate` and no navigation.
 *
 * Only elements that intersect the viewport at load, and outermost fixed/sticky ones only: a fixed child of a fixed wrapper is the wrapper's
 * business, and listing both would pair twice and report one defect twice.
 *
 * Shipped as SOURCE TEXT, not a TS function, for the reason documented on `CLICK_PROBE_SOURCE`
 * (a transpiler's `__name(...)` shim does not exist in the page). The tests evaluate this exact
 * text against a DOM.
 */
export const FIXED_ELEMENTS_SOURCE = `(function (minPx, minShare, maxEls, maxScan) {
  var vw = window.innerWidth;
  var vh = window.innerHeight;
  var SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1 };
  function firstText(el) {
    var w = document.createTreeWalker(el, NodeFilter.SHOW_TEXT, null);
    for (var n = w.nextNode(); n; n = w.nextNode()) {
      if (n.parentElement && SKIP[n.parentElement.tagName]) continue;
      var t = (n.nodeValue || '').replace(/\\s+/g, ' ').trim();
      if (t) return t.slice(0, 40);
    }
    return '';
  }
  var found = [];
  var all = document.body ? document.body.getElementsByTagName('*') : [];
  var truncated = all.length > maxScan;
  var n = Math.min(all.length, maxScan);
  for (var i = 0; i < n; i++) {
    var el = all[i];
    var cs = getComputedStyle(el);
    var pos = cs.position;
    if (pos !== 'fixed' && pos !== 'sticky') continue;
    var inside = false;
    for (var k = 0; k < found.length; k++) if (found[k].el.contains(el)) { inside = true; break; }
    if (inside) continue;
    var r = el.getBoundingClientRect();
    if (cs.display === 'none' || r.width <= 0 || r.height <= 0) continue;
    // Off-canvas drawers (translateX(-100%), parked below the fold) are not on screen at load and a
    // storefront has a dozen of them, each full-viewport: on a real pair they filled the cap and
    // pushed the header wrapper out of it. What a drawer looks like when open is an interaction
    // question, not a load one.
    if (r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) continue;
    if (r.width < minPx && r.width < minShare * vw) continue;
    found.push({ el: el, cs: cs, r: r, pos: pos });
  }
  found.sort(function (a, b) { return b.r.width * b.r.height - a.r.width * a.r.height; });
  if (found.length > maxEls) { truncated = true; found.length = maxEls; }
  var elements = found.map(function (f) {
    var cs = f.cs;
    var bw = parseFloat(cs.borderBottomWidth) || 0;
    var bstyle = cs.borderBottomStyle;
    var shadow = cs.boxShadow;
    var bg = cs.backgroundImage;
    return {
      position: f.pos,
      rect: { x: Math.round(f.r.left), y: Math.round(f.r.top), width: Math.round(f.r.width), height: Math.round(f.r.height) },
      top: cs.top,
      bottom: cs.bottom,
      zIndex: cs.zIndex,
      // NaN would not survive JSON (null) and fails the schema, losing the whole page's probe.
      opacity: isNaN(parseFloat(cs.opacity)) ? 1 : parseFloat(cs.opacity),
      visibility: cs.visibility,
      pointerEvents: cs.pointerEvents,
      backgroundColor: cs.backgroundColor,
      hasBackgroundImage: !!bg && bg !== 'none' && bg !== 'initial',
      backdropFilter: cs.backdropFilter || cs.webkitBackdropFilter || 'none',
      hasBoxShadow: !!shadow && shadow !== 'none' && shadow !== 'initial',
      borderBottomWidth: bstyle === 'none' || bstyle === 'hidden' ? 0 : bw,
      borderBottomColor: cs.borderBottomColor,
      landmark: {
        tag: f.el.tagName.toLowerCase(),
        role: f.el.getAttribute('role') || '',
        label: (f.el.getAttribute('aria-label') || firstText(f.el) || '').slice(0, 40)
      }
    };
  });
  return { viewportWidth: vw, viewportHeight: vh, elements: elements, truncated: truncated };
})`;

/** One `page.evaluate`. Never throws: a wedged or navigating page yields undefined ("cannot judge"). */
export async function readFixedElements(page: Page): Promise<FixedElementsProbe | undefined> {
  const { minWidthPx, minWidthShare, maxElements } = TOLERANCES.fixedStyle;
  return (
    (await page
      .evaluate(
        `${FIXED_ELEMENTS_SOURCE}(${minWidthPx.value}, ${minWidthShare.value}, ${maxElements.value}, 30000)`,
      )
      .then((r) => r as FixedElementsProbe)
      .catch(() => undefined)) ?? undefined
  );
}
