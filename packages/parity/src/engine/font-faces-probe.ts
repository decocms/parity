import type { Page } from "playwright";
import type { FontFacesProbe } from "../types/schema.ts";

/**
 * Which font face a page actually renders with, for a heading, a paragraph and a button.
 *
 * WHY it exists (#533): a QA gate approved "fonts loaded on both sides" while cand rendered `Times`
 * and prod `Lato`. Comparing font FILES cannot see that: a file can load and not be the one in use
 * (wrong family name in `@font-face`, a stack whose first entry never resolves), and the same face
 * can arrive through a different URL on each side. The only thing that is the face is the computed
 * `font-family` stack resolved against what the browser could actually use, so that is what is read:
 * walk the stack and take the first family that is a loaded `FontFace` in `document.fonts`, an
 * installed system font, or a generic keyword.
 *
 * "Installed" cannot use `document.fonts.check` (it answers true for a family nobody declared, as
 * there is nothing to load). It is detected the classic way: text measured in `"Name", X` differs
 * from `X` for at least one of three baselines, so the name resolved to something other than X.
 *
 * Shipped as SOURCE TEXT for the reason given on `FIXED_ELEMENTS_SOURCE`. Waits (bounded) for
 * `document.fonts.ready` first: a face still loading would read as its fallback on the side that
 * happens to be slower.
 */
const FONT_FACES_SOURCE = `(async function () {
  try {
    await Promise.race([document.fonts.ready, new Promise(function (r) { setTimeout(r, 1500); })]);
  } catch (e) {}
  var GENERIC = { 'serif': 1, 'sans-serif': 1, 'monospace': 1, 'cursive': 1, 'fantasy': 1, 'system-ui': 1,
    'ui-sans-serif': 1, 'ui-serif': 1, 'ui-monospace': 1, 'ui-rounded': 1, 'emoji': 1, 'math': 1,
    'fangsong': 1, '-apple-system': 1, 'blinkmacsystemfont': 1 };
  var ctx = document.createElement('canvas').getContext('2d');
  var SAMPLE = 'mmmmmmmmmmlli0Oo';
  function w(font) { ctx.font = font; return ctx.measureText(SAMPLE).width; }
  function unq(s) { return s.trim().replace(/^["']|["']$/g, ''); }
  function loaded(name) {
    var hit = false;
    document.fonts.forEach(function (ff) {
      if (ff.status === 'loaded' && unq(ff.family).toLowerCase() === name.toLowerCase()) hit = true;
    });
    return hit;
  }
  function installed(name, style, weight) {
    var bases = ['monospace', 'serif', 'sans-serif'];
    for (var i = 0; i < bases.length; i++) {
      var pre = style + ' ' + weight + ' 72px ';
      if (w(pre + '"' + name + '", ' + bases[i]) !== w(pre + bases[i])) return true;
    }
    return false;
  }
  function resolve(stack, style, weight) {
    var parts = stack.match(/"[^"]*"|'[^']*'|[^,]+/g) || [];
    for (var i = 0; i < parts.length; i++) {
      var n = unq(parts[i]);
      if (!n) continue;
      if (GENERIC[n.toLowerCase()]) return { family: n.toLowerCase(), kind: 'generic' };
      if (loaded(n)) return { family: n, kind: 'web' };
      if (installed(n, style, weight)) return { family: n, kind: 'system' };
    }
    return { family: 'default', kind: 'generic' };
  }
  function visible(el) {
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && getComputedStyle(el).display !== 'none';
  }
  function firstVisible(sel, needText) {
    var list = document.querySelectorAll(sel);
    for (var i = 0; i < list.length; i++) {
      var t = (list[i].textContent || list[i].value || '').replace(/\\s+/g, ' ').trim();
      if (visible(list[i]) && (!needText || t.length >= 8)) return list[i];
    }
    return null;
  }
  var picks = [
    ['heading', firstVisible('h1', false) || firstVisible('h2', false)],
    ['body', firstVisible('main p, p', true) || document.body],
    ['button', firstVisible('button, [role=button], input[type=submit]', false)]
  ];
  var elements = [];
  picks.forEach(function (p) {
    var el = p[1];
    if (!el) return;
    var cs = getComputedStyle(el);
    elements.push({
      role: p[0],
      tag: el.tagName.toLowerCase(),
      text: (el.textContent || el.value || '').replace(/\\s+/g, ' ').trim().slice(0, 40),
      declared: cs.fontFamily,
      weight: cs.fontWeight,
      style: cs.fontStyle,
      face: resolve(cs.fontFamily, cs.fontStyle, cs.fontWeight)
    });
  });
  var seen = {};
  document.fonts.forEach(function (ff) { if (ff.status === 'loaded') seen[unq(ff.family)] = 1; });
  return { elements: elements, loadedFamilies: Object.keys(seen).slice(0, 20) };
})()`;

/** One `page.evaluate`. Never throws: a wedged or navigating page yields undefined ("cannot judge"). */
export async function readFontFaces(page: Page): Promise<FontFacesProbe | undefined> {
  return (
    (await page
      .evaluate(FONT_FACES_SOURCE)
      .then((r) => r as FontFacesProbe)
      .catch(() => undefined)) ?? undefined
  );
}
