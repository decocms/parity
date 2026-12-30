import type { Page, Response } from "playwright";
import { TOLERANCES } from "../checks/tolerances.ts";
import type { FirstViewportProbe } from "../types/schema.ts";

/**
 * First-viewport probe: for every top-level section/landmark of the page, how much of its FINAL
 * content (links, images, text, form fields) was already in the server response.
 *
 * WHY it exists: a migrated storefront reloaded with an empty grey block where the header should
 * be, because the header section is deferred (a skeleton in the server HTML, resolved by client
 * JS). `ssr-no-js` passed on "the page renders 4116 chars without JS" (the footer and the rest
 * carried that), and `lazy-section-presence` passed because the final DOM has the section on both
 * sides. Nothing asked the per-section question for the part the user sees first.
 *
 * HOW (why not a second, JS-disabled render): the server side is the navigation response's own
 * body, the exact bytes this browser, with this user agent and these cookies, was served: no
 * second request that a CDN or bot rule could answer differently, no second render to keep at the
 * same viewport. The final side is the live DOM after load and settle. Both are measured by the
 * SAME function in the same page (the raw HTML is parsed with `DOMParser`, which builds a
 * document without running a script or loading anything), so a difference between the two numbers
 * is a difference in the document, not in two implementations of "count the links". Layout only
 * matters for the final side (which sections are in the viewport, and how much of it they cover),
 * and that is the side that has it. The result is a small per-section summary; the HTML is not
 * stored a second time.
 *
 * WHAT counts as content: visible text (script, style, noscript and template subtrees are
 * skipped, so a serialized state payload in a `<script>` never reads as server-rendered text),
 * `a[href]`, `img`/`video`, and form fields. WHAT a section is: the outermost element carrying
 * `data-manifest-key`, else a landmark (`header`, `main`, `footer`, `nav` or their roles) that
 * holds no keyed section. Matching a final section to its server counterpart is by identity, never
 * by position: the n-th element with the same own key (a lazy wrapper keeps its key in both
 * documents, whatever it holds), else any shared inner key, else the same landmark. A wrapper's
 * own key is dropped from the identity recorded for cross-side pairing when it wraps another keyed
 * section, so two stacks that wrap the same header in differently named lazy wrappers still pair
 * on the header's key.
 *
 * WHEN it runs (see `capturePage`): next to the click probe, after load and settle and before the
 * autoscroll, so both sides are read at the same point and the first viewport is the real first
 * viewport.
 *
 * Shipped as SOURCE TEXT for the same reason as `CLICK_PROBE_SOURCE`: a serialised TS function
 * can be rewritten with a `__name(...)` shim that does not exist in the page. The tests evaluate
 * this exact text against a DOM.
 */
export const FIRST_VIEWPORT_PROBE_SOURCE = `(function (arg) {
  var vw = window.innerWidth;
  var vh = window.innerHeight;
  var SKIP = { SCRIPT: 1, STYLE: 1, NOSCRIPT: 1, TEMPLATE: 1, LINK: 1, META: 1 };
  var LANDMARK = 'header,[role=banner],main,[role=main],footer,[role=contentinfo],nav,[role=navigation]';
  var KEY = 'data-manifest-key';

  function landmarkName(el) {
    var tag = el.tagName.toLowerCase();
    var role = el.getAttribute('role');
    if (tag === 'header' || role === 'banner') return 'header';
    if (tag === 'main' || role === 'main') return 'main';
    if (tag === 'footer' || role === 'contentinfo') return 'footer';
    if (tag === 'nav' || role === 'navigation') return 'nav';
    return null;
  }
  function landmarkOf(el) {
    var self = el.matches(LANDMARK) ? el : el.querySelector(LANDMARK);
    return self ? landmarkName(self) : null;
  }
  // Outermost keyed elements; a landmark only when nothing keyed lives inside it (otherwise the
  // keyed children are the sections and the landmark is just their container).
  function collect(doc) {
    var out = [];
    (function walk(parent) {
      for (var c = parent.firstElementChild; c; c = c.nextElementSibling) {
        if (SKIP[c.tagName]) continue;
        if (c.hasAttribute(KEY)) { out.push(c); continue; }
        if (c.matches(LANDMARK)) {
          if (c.querySelector('[' + KEY + ']')) walk(c); else out.push(c);
          continue;
        }
        walk(c);
      }
    })(doc.body || doc.documentElement);
    return out;
  }
  function ownId(el) {
    var k = el.getAttribute(KEY);
    return k ? 'k:' + k : 't:' + el.tagName.toLowerCase() + ':' + (el.getAttribute('role') || '');
  }
  function innerKeys(el) {
    var seen = {};
    var keys = [];
    var nodes = el.querySelectorAll('[' + KEY + ']');
    for (var i = 0; i < nodes.length && keys.length < 6; i++) {
      var k = nodes[i].getAttribute(KEY);
      if (k && !seen[k]) { seen[k] = 1; keys.push(k); }
    }
    return keys;
  }
  function keysOf(el) {
    var inner = innerKeys(el);
    if (inner.length) return inner;
    var own = el.getAttribute(KEY);
    return own ? [own] : [];
  }
  function nameOf(el, keys) {
    if (keys.length) return keys[0].split('/').pop().replace(/\\.(tsx|ts|jsx|js|mjs)$/i, '');
    return landmarkOf(el) || el.tagName.toLowerCase();
  }
  function metrics(el) {
    var buf = '';
    var links = 0, images = 0, inputs = 0;
    (function walk(n) {
      for (var c = n.firstChild; c; c = c.nextSibling) {
        if (c.nodeType === 3) { buf += ' ' + c.nodeValue; continue; }
        if (c.nodeType !== 1 || SKIP[c.tagName]) continue;
        var t = c.tagName;
        if (t === 'A' && c.hasAttribute('href')) links++;
        else if (t === 'IMG' || t === 'VIDEO') images++;
        else if (t === 'SELECT' || t === 'TEXTAREA' || (t === 'INPUT' && c.getAttribute('type') !== 'hidden')) inputs++;
        walk(c);
      }
    })(el);
    return { text: buf.replace(/\\s+/g, ' ').trim().length, links: links, images: images, inputs: inputs };
  }
  // A modal, drawer, consent bar or chat bubble: a fixed layer that is bottom-anchored or covers
  // at least half the viewport (a fixed TOP header is neither). It is client-only by nature and
  // click-blocker-parity's business, not a section whose server rendering the user waits for.
  function isLayer(el, r, cs) {
    if (el.tagName === 'DIALOG' || el.getAttribute('role') === 'dialog' || el.getAttribute('aria-modal') === 'true') return true;
    if (cs.position !== 'fixed') return false;
    var w = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
    var h = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
    return r.top > vh * 0.5 || (vw * vh > 0 && (w * h) / (vw * vh) >= 0.5);
  }
  // A section wrapper can be 0px tall while its content is positioned out of flow (an absolute or
  // fixed header over the hero: seen on a real storefront, where the keyed header section measured
  // 0x1440 and the header inside it 134px). With no box of its own, the section is where its
  // content is: its landmark's box, else the union of its visible descendants' boxes (a menu panel
  // that is hidden or transparent has a box and must not widen it), layers excluded.
  function boxOf(el, cs) {
    var own = el.getBoundingClientRect();
    if (cs.display !== 'contents' && own.width * own.height > 0) return own;
    var lm = el.querySelector(LANDMARK);
    if (lm) {
      var lr = lm.getBoundingClientRect();
      if (lr.width * lr.height > 0 && !isLayer(lm, lr, getComputedStyle(lm))) return lr;
    }
    var l = 1e9, t = 1e9, r = -1e9, b = -1e9;
    var nodes = el.querySelectorAll('*');
    var layers = [];
    for (var i = 0; i < nodes.length && i < 300; i++) {
      // Document order: a layer is seen before its children, which are part of it.
      if (layers.some(function (L) { return L.contains(nodes[i]); })) continue;
      var cr = nodes[i].getBoundingClientRect();
      if (cr.width * cr.height <= 0) continue;
      var ncs = getComputedStyle(nodes[i]);
      if (isLayer(nodes[i], cr, ncs)) { layers.push(nodes[i]); continue; }
      if (ncs.visibility === 'hidden' || ncs.opacity === '0') continue;
      l = Math.min(l, cr.left); t = Math.min(t, cr.top); r = Math.max(r, cr.right); b = Math.max(b, cr.bottom);
    }
    return r < l ? own : { left: l, top: t, right: r, bottom: b };
  }

  var rawDoc = new DOMParser().parseFromString(arg.raw, 'text/html');
  var rawCands = collect(rawDoc);
  var rawById = {};
  rawCands.forEach(function (el) { (rawById[ownId(el)] = rawById[ownId(el)] || []).push(el); });
  var used = [];
  var seenOwn = {};

  function serverCounterpart(el, keys) {
    var id = ownId(el);
    var n = seenOwn[id] || 0;
    seenOwn[id] = n + 1;
    var hit = rawById[id] && rawById[id][n];
    if (!hit) {
      hit = rawCands.filter(function (r) {
        return used.indexOf(r) < 0 && keysOf(r).some(function (k) { return keys.indexOf(k) >= 0; });
      })[0];
    }
    var lm = landmarkOf(el);
    if (!hit && lm) hit = rawCands.filter(function (r) { return used.indexOf(r) < 0 && landmarkOf(r) === lm; })[0];
    if (hit) used.push(hit);
    return hit ? metrics(hit) : null;
  }

  var sections = [];
  collect(document).forEach(function (el) {
    var keys = keysOf(el);
    // Counted before any exclusion so the n-th-own-key pairing stays aligned with the server HTML.
    var server = serverCounterpart(el, keys);
    var cs = getComputedStyle(el);
    var share = 0;
    if (cs.display !== 'none' && cs.visibility !== 'hidden') {
      var r = boxOf(el, cs);
      if (isLayer(el, r, cs)) return;
      var w = Math.max(0, Math.min(r.right, vw) - Math.max(r.left, 0));
      var h = Math.max(0, Math.min(r.bottom, vh) - Math.max(r.top, 0));
      share = vw * vh > 0 ? Math.round((w * h) / (vw * vh) * 1000) / 1000 : 0;
    }
    sections.push({
      name: nameOf(el, keys),
      keys: keys,
      landmark: landmarkOf(el),
      share: share,
      final: metrics(el),
      server: server
    });
  });
  // In-viewport sections first: the cap must never drop the part the check is about.
  sections = sections
    .map(function (s, i) { return { s: s, i: i }; })
    .sort(function (a, b) { return (b.s.share > 0) - (a.s.share > 0) || a.i - b.i; })
    .map(function (x) { return x.s; })
    .slice(0, arg.maxSections);
  return { viewportWidth: vw, viewportHeight: vh, serverChars: arg.raw.length, sections: sections };
})`;

/** Raw HTML above this is not shipped into the page: the probe reads "cannot judge" instead. */
const MAX_RAW_CHARS = 8_000_000;

function sameDocument(a: string, b: string): boolean {
  try {
    const x = new URL(a);
    const y = new URL(b);
    return x.origin === y.origin && x.pathname === y.pathname && x.search === y.search;
  } catch {
    return false;
  }
}

/**
 * The navigation response's HTML, or null when it cannot be read, is too large, or belongs to another document.
 *
 * The same-document guard is load-bearing. When the page redirects on the client after the
 * navigation (a locale redirect in an inline script), the response body is the document it left,
 * and measuring it against the final DOM would report every section as missing from the server.
 */
export async function rawResponse(page: Page, response: Response | null): Promise<string | null> {
  if (!response || !sameDocument(response.url(), page.url())) return null;
  const raw = await response.text().catch(() => null);
  return raw && raw.length <= MAX_RAW_CHARS ? raw : null;
}

/** Never throws: undefined is what the check reads as "cannot judge", not "server-rendered". */
export async function readFirstViewportProbe(
  page: Page,
  response: Response | null,
): Promise<FirstViewportProbe | undefined> {
  try {
    const raw = await rawResponse(page, response);
    if (!raw) return undefined;
    return (
      ((await page
        .evaluate(
          // Interpolated, not passed as `evaluate`'s argument: Playwright does not call a function
          // given as a string with the argument, it hands back undefined (found on a real page).
          `${FIRST_VIEWPORT_PROBE_SOURCE}(${JSON.stringify({
            raw,
            maxSections: TOLERANCES.firstViewportSsr.maxSections.value,
          })})`,
        )
        .catch(() => undefined)) as FirstViewportProbe | undefined) ?? undefined
    );
  } catch {
    return undefined;
  }
}
