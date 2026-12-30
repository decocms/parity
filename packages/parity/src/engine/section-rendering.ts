/**
 * Where each section's content comes from on a live page (#999 b): the server's HTML response, or later. The
 * migration keeps it, so a section that production sends in the response is not deferred in the target, and one it
 * loads later is not moved to the server.
 *
 * The question is about CONTENT, not about the element: a lazy section's wrapper and skeleton are in the response
 * too. So what is looked up in the response are the fragments of the section as it ends up on screen: its text, the
 * targets of its links, the addresses of its images. Script, style, noscript and template are skipped, so a
 * serialized state payload never reads as rendered HTML. The raw response is parsed by the page's own `DOMParser`,
 * which runs nothing.
 */
import type { Page, Response } from "playwright";
import type { SectionRendering } from "../types/migrate.ts";
import { rawResponse } from "./first-viewport-probe.ts";

/** Shipped as source text, for the reason in `first-viewport-probe.ts`. Returns `[found, total]` per selector. */
export const SECTION_RENDERING_SOURCE = `(function (arg) {
  var SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1 };
  function squash(s) { return (s || '').replace(/\\s+/g, ' ').trim(); }
  function address(v) {
    try { var u = new URL(v, location.href); return /^http/.test(u.protocol) ? u.host + u.pathname + u.search : null; }
    catch (e) { return null; }
  }
  function read(root) {
    var texts = [], refs = {};
    (function walk(n) {
      for (var c = n.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 3) { var t = squash(c.nodeValue); if (t) texts.push(t); continue; }
        if (c.nodeType !== 1 || SKIP[c.tagName]) continue;
        var urls = [];
        if (c.tagName === 'A') urls = [c.getAttribute('href')];
        // A lazy image is in the response under data-src: the same picture, not a deferred one.
        if (c.tagName === 'IMG') {
          urls = [c.getAttribute('src'), c.getAttribute('data-src')];
          [c.getAttribute('srcset'), c.getAttribute('data-srcset')].forEach(function (s) {
            (s || '').split(/,\\s+/).forEach(function (x) { urls.push(x.trim().split(/\\s+/)[0]); });
          });
        }
        urls = urls.map(function (u) { return u ? address(u) : null; }).filter(Boolean);
        // One picture is one fragment, whatever number of widths it is offered in.
        if (urls.length) refs[c.tagName + urls[0]] = urls;
        walk(c);
      }
    })(root);
    return { texts: texts, refs: refs };
  }
  var raw = read(new DOMParser().parseFromString(arg.raw, 'text/html').body);
  var rawText = raw.texts.join(' ');
  var rawRefs = {};
  Object.keys(raw.refs).forEach(function (k) { raw.refs[k].forEach(function (u) { rawRefs[u] = 1; }); });
  return arg.selectors.map(function (selector) {
    var el = null;
    try { el = document.querySelector(selector); } catch (e) {}
    if (!el) return [0, 0];
    var own = read(el);
    // Shorter ones ("10", "Buy") are found in any page.
    var texts = own.texts.filter(function (t, i, all) { return t.length > 3 && all.indexOf(t) === i; });
    var refs = Object.keys(own.refs);
    var found = texts.filter(function (t) { return rawText.indexOf(t) >= 0; }).length +
      refs.filter(function (k) { return own.refs[k].some(function (u) { return rawRefs[u]; }); }).length;
    return [found, texts.length + refs.length];
  });
})`;

/**
 * The verdict of one section. Prices, stock and the menu's shared links differ between the response and the screen
 * on any real page, so neither end asks for all or nothing; what lies between is `unknown`, not the nearer of the two.
 */
export function renderingOf([found, total]: [number, number]): SectionRendering {
  if (total < 2) return "unknown";
  const share = found / total;
  return share >= 0.8 ? "server" : share <= 0.2 ? "deferred" : "unknown";
}

/** One verdict per selector. Never throws: a response that cannot be read is `unknown` for every section. */
export async function readSectionRendering(
  page: Page,
  response: Response | null,
  selectors: string[],
): Promise<SectionRendering[]> {
  const raw = await rawResponse(page, response);
  const arg = JSON.stringify({ raw, selectors });
  const counts = raw
    ? ((await page.evaluate(`${SECTION_RENDERING_SOURCE}(${arg})`).catch(() => null)) as
        | [number, number][]
        | null)
    : null;
  return selectors.map((_, i) => renderingOf(counts?.[i] ?? [0, 0]));
}
