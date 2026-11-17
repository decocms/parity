import type { Page } from "playwright";
import { TOLERANCES } from "../checks/tolerances.ts";
import type { ClickProbe } from "../types/schema.ts";

/**
 * Click probe: samples a fixed grid of viewport points with `elementFromPoint` and records, per
 * point, what a click would land on and whether the user could see it.
 *
 * WHY it exists: a migrated consent section mounted as a full-viewport layer that painted almost
 * nothing and swallowed every click. A transparent layer changes no pixel, so the visual checks
 * were green, and the only symptom was a flow failing with "no category link found". Nothing
 * else in parity measures "can the user click the page", so this records it.
 *
 * WHEN it runs (see `capturePage`): after load and settle, BEFORE the autoscroll and before any
 * consent dismissal. `capturePage` never dismisses consent itself (only `settlePage` callers and
 * flow steps do, and each flow navigates fresh through `capturePage`), so the first-visit state
 * is what gets judged; sampling after a dismissal would erase the very defect this looks for.
 *
 * The function is shipped as SOURCE TEXT, not a TS function: Playwright serialises a function it
 * is given, and a transpiler that wraps named helpers in a `__name(...)` shim makes the
 * serialised copy throw `ReferenceError: __name is not defined` in the page, swallowed by the
 * `.catch` (the same trap documented on `scrollFullPage`). A string cannot be rewritten. The
 * tests evaluate this exact text against a DOM, so what is tested is what ships.
 */
/**
 * What counts as an interactive element. One list for the click probe and for `parity gate`'s
 * element count, so "how many things can the user act on" means the same in both.
 */
export const INTERACTIVE_SELECTOR =
  "a[href],button,input:not([type=hidden]),select,textarea,summary,[role=button],[role=link],[role=menuitem],[role=tab],[onclick]";

export const CLICK_PROBE_SOURCE = `(function (cols, rows, minPaintAlpha) {
  var vw = window.innerWidth;
  var vh = window.innerHeight;
  var INTERACTIVE = '${INTERACTIVE_SELECTOR}';

  function describe(el) {
    var s = el.tagName.toLowerCase();
    if (el.id) s += '#' + el.id;
    var cls = typeof el.className === 'string' ? el.className.split(/\\s+/).filter(Boolean) : [];
    // Hashed utility classes (css-1x2y3z, long generated names) are noise, not identity.
    cls = cls.filter(function (c) { return c.length <= 30; }).slice(0, 2);
    if (cls.length) s += '.' + cls.join('.');
    var role = el.getAttribute('role');
    if (role) s += '[role=' + role + ']';
    return s;
  }
  function describeInteractive(el) {
    var t = (el.getAttribute('aria-label') || el.textContent || '').replace(/\\s+/g, ' ').trim();
    return describe(el) + (t ? ' "' + t.slice(0, 24) + '"' : '');
  }
  function alphaOf(color) {
    if (!color || color === 'transparent') return 0;
    var m = color.match(/^rgba?\\(([^)]+)\\)$/);
    if (m) {
      var parts = m[1].split(/[ ,\\/]+/).filter(Boolean);
      return parts.length > 3 ? parseFloat(parts[3]) : 1;
    }
    // color(srgb r g b / a), oklch(... / a): alpha follows the slash, absent means opaque.
    var slash = color.split('/');
    return slash.length > 1 ? parseFloat(slash[1]) : 1;
  }
  function viewportCoverage(el) {
    var r = el.getBoundingClientRect();
    var w = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
    var h = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
    return vw * vh > 0 ? (w * h) / (vw * vh) : 0;
  }
  function isModalDialog(el) {
    if (el.tagName !== 'DIALOG' || !el.hasAttribute('open')) return false;
    try { return el.matches(':modal'); } catch (e) { return false; }
  }
  function overlayKind(el, cs) {
    if (el.tagName === 'DIALOG' && el.hasAttribute('open')) return 'dialog';
    try { if (el.matches(':popover-open') || el.matches(':fullscreen')) return 'top-layer'; } catch (e) {}
    if (cs.position === 'fixed') return 'fixed';
    // An absolutely positioned layer is an overlay only when it spans (nearly) the whole viewport:
    // ordinary absolute children (badges, dropdowns) are page content.
    if (cs.position === 'absolute' && viewportCoverage(el) >= 0.9) return 'absolute-cover';
    return null;
  }
  function paintsSelf(el, cs) {
    if (alphaOf(cs.backgroundColor) >= minPaintAlpha) return true;
    // 'initial' is what a DOM without a style engine reports for an unset image; browsers say 'none'.
    if (cs.backgroundImage && cs.backgroundImage !== 'none' && cs.backgroundImage !== 'initial') return true;
    var bw = parseFloat(cs.borderTopWidth) + parseFloat(cs.borderRightWidth) +
      parseFloat(cs.borderBottomWidth) + parseFloat(cs.borderLeftWidth);
    if (bw > 0 && cs.borderTopStyle !== 'none' && cs.borderTopStyle !== 'initial' && alphaOf(cs.borderTopColor) >= minPaintAlpha) return true;
    var tag = el.tagName;
    if (tag === 'IMG' || tag === 'VIDEO' || tag === 'CANVAS' || tag === 'SVG' || tag === 'PICTURE' || tag === 'IFRAME') return true;
    if (alphaOf(cs.color) >= minPaintAlpha) {
      for (var n = el.firstChild; n; n = n.nextSibling) {
        if (n.nodeType === 3 && n.nodeValue && n.nodeValue.trim()) return true;
      }
    }
    return false;
  }

  var points = [];
  for (var r = 0; r < rows; r++) {
    for (var c = 0; c < cols; c++) {
      var x = Math.round(((c + 0.5) / cols) * vw);
      var y = Math.round(((r + 0.5) / rows) * vh);
      var hitEl = vw > 0 && vh > 0 ? document.elementFromPoint(x, y) : null;
      var point = { x: x, y: y, hit: null, pointerEvents: 'auto', paints: false, overlay: null, under: null, underInteractive: null };
      if (hitEl) {
        var hcs = getComputedStyle(hitEl);
        point.hit = describe(hitEl);
        point.pointerEvents = hcs.pointerEvents || 'auto';
        // Nearest overlay ancestor (inclusive), collecting the chain to test what is painted.
        var chain = [];
        var root = null;
        var kind = null;
        for (var el = hitEl; el && el !== document.body && el !== document.documentElement; el = el.parentElement) {
          chain.push(el);
          kind = overlayKind(el, getComputedStyle(el));
          if (kind) { root = el; break; }
        }
        // Point-level paint test. Opacity multiplies down the chain: a fully faded button inside
        // an opaque-looking wrapper still paints nothing.
        var opacity = 1;
        var paints = false;
        var scan = root ? chain : [hitEl];
        for (var i = 0; i < scan.length; i++) {
          var cs = getComputedStyle(scan[i]);
          var o = parseFloat(cs.opacity);
          opacity *= isNaN(o) ? 1 : o;
          if (paintsSelf(scan[i], cs)) paints = true;
        }
        if (root && kind === 'dialog' && isModalDialog(root)) {
          // A modal dialog's ::backdrop paints the page outside the dialog box; the dialog itself
          // is what elementFromPoint reports there.
          var rr = root.getBoundingClientRect();
          var inside = x >= rr.left && x <= rr.right && y >= rr.top && y <= rr.bottom;
          if (!inside) {
            var bcs = getComputedStyle(root, '::backdrop');
            paints = alphaOf(bcs.backgroundColor) >= minPaintAlpha;
          }
        }
        point.paints = paints && opacity >= minPaintAlpha;
        if (root) {
          point.overlay = {
            selector: describe(root),
            kind: kind,
            // A modal dialog makes the whole page inert whatever its own box measures.
            coverage: Math.round((kind === 'dialog' && isModalDialog(root) ? 1 : viewportCoverage(root)) * 100) / 100,
          };
          if (kind === 'dialog' && isModalDialog(root)) {
            // The page behind a modal dialog is inert, and an inert element is not hit-testable:
            // elementsFromPoint lists nothing beneath it. That is not "nothing to click" (the
            // clicks are swallowed all the same), so name the first page control it disables.
            point.under = 'page (inert behind modal dialog)';
            var ctl = Array.prototype.find.call(document.querySelectorAll(INTERACTIVE), function (e) {
              return !root.contains(e);
            });
            if (ctl) point.underInteractive = describeInteractive(ctl);
            points.push(point);
            continue;
          }
          var stack = document.elementsFromPoint(x, y);
          var seen = false;
          for (var j = 0; j < stack.length; j++) {
            var s = stack[j];
            if (s === root) { seen = true; continue; }
            if (!seen) continue;
            // Ancestors of the overlay (app wrappers, body) are not "beneath" it.
            if (s === document.body || s === document.documentElement || s.contains(root)) continue;
            if (point.under === null) point.under = describe(s);
            if (point.underInteractive === null && s.matches(INTERACTIVE)) {
              point.underInteractive = describeInteractive(s);
              break;
            }
          }
        }
      }
      points.push(point);
    }
  }
  return { viewportWidth: vw, viewportHeight: vh, points: points };
})`;

/**
 * One `page.evaluate`. Never throws: a page that is navigating or wedged yields undefined, which
 * the check reads as "cannot judge", not "nothing blocks".
 */
export async function readClickProbe(page: Page): Promise<ClickProbe | undefined> {
  const { gridCols, gridRows, paintAlpha } = TOLERANCES.clickProbe;
  return (
    (await page
      .evaluate(
        `${CLICK_PROBE_SOURCE}(${gridCols.value}, ${gridRows.value}, ${paintAlpha.value})`,
      )
      .then((r) => r as ClickProbe)
      .catch(() => undefined)) ?? undefined
  );
}
