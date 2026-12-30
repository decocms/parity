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
 *
 * A fragment the page also has outside the section (a link of the menu) proves nothing by being somewhere in the
 * response: it counts when the response has it in the section's own place, and otherwise it is left out.
 */
import type { Page, Response } from "playwright";
import type { SectionRendering } from "../types/migrate.ts";
import { rawResponse } from "./first-viewport-probe.ts";

/** Shipped as source text, for the reason in `first-viewport-probe.ts`. Returns `[found, total, leftOut]` per selector. */
export const SECTION_RENDERING_SOURCE = `(function (arg) {
  var SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1 };
  function squash(s) { return (s || '').replace(/\\s+/g, ' ').trim(); }
  function address(v) {
    try { var u = new URL(v, location.href); return /^http/.test(u.protocol) ? u.host + u.pathname + u.search : null; }
    catch (e) { return null; }
  }
  function read(root, except) {
    var texts = [], refs = {};
    (function walk(n) {
      for (var c = n.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 3) { var t = squash(c.nodeValue); if (t) texts.push(t); continue; }
        if (c.nodeType !== 1 || c === except || SKIP[c.tagName]) continue;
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
  // Looks a fragment up in a part of a page: a text, or the addresses of a link or an image.
  function holds(root, except) {
    var part = read(root, except), text = part.texts.join(' '), refs = {};
    Object.keys(part.refs).forEach(function (k) { part.refs[k].forEach(function (u) { refs[u] = 1; }); });
    return function (f) { return typeof f === 'string' ? text.indexOf(f) >= 0 : f.some(function (u) { return refs[u]; }); };
  }
  function find(root, selector) { try { return root.querySelector(selector); } catch (e) { return null; } }
  var raw = new DOMParser().parseFromString(arg.raw, 'text/html');
  var inResponse = holds(raw.body);
  return arg.selectors.map(function (selector) {
    var el = find(document, selector);
    if (!el) return [0, 0, 0];
    var own = read(el);
    // Shorter ones ("10", "Buy") are found in any page.
    var texts = own.texts.filter(function (t, i, all) { return t.length > 3 && all.indexOf(t) === i; });
    var place = find(raw, selector);
    var inPlace = place ? holds(place) : function () { return false; };
    var elsewhere = holds(document.body, el);
    var found = 0, total = 0, leftOut = 0;
    texts.concat(Object.keys(own.refs).map(function (k) { return own.refs[k]; })).forEach(function (f) {
      if (!inResponse(f)) total++;
      // The place can be off (a script put an element before it): what only this section has is its own anyway.
      else if (inPlace(f) || !elsewhere(f)) { total++; found++; }
      else leftOut++;
    });
    return [found, total, leftOut];
  });
})`;

export type RenderingCounts = [found: number, total: number, leftOut: number];

/**
 * The verdict of one section. Prices and stock differ between the response and the screen on any real page, so
 * neither end asks for all or nothing; what lies between is `unknown`, not the nearer of the two. So is a section of
 * which more was left out than could be looked up: its heading alone says nothing of its content.
 */
export function renderingOf([found, total, leftOut]: RenderingCounts): SectionRendering {
  if (total < 2 || leftOut > total) return "unknown";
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
        | RenderingCounts[]
        | null)
    : null;
  return selectors.map((_, i) => renderingOf(counts?.[i] ?? [0, 0, 0]));
}
