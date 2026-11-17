import type { Page } from "playwright";
import { isBlocked } from "../checks/click-blocker-parity.ts";
import type { ClickProbe } from "../types/schema.ts";
import { readClickProbe } from "./click-probe.ts";

/**
 * In-page reads for `parity probe`: what only a live layout can answer (where a section starts,
 * how tall it is, what an element's computed style is, what a click lands on). Everything that can
 * be read from the HTML (links, images, text, console, requests) is NOT here: it is computed from
 * `PageCapture.html` by `diff/inventory.ts`, so a recording and a live page go through one
 * implementation.
 *
 * Shipped as SOURCE TEXT, like `CLICK_PROBE_SOURCE`: a serialised TS function can be rewritten
 * with a `__name(...)` shim that does not exist in the page.
 */

export interface SectionRead {
  name: string;
  /** Page-absolute top of the section's box, px. */
  top: number;
  height: number;
  /** Skeleton markup and no content (text, links, images) yet: the placeholder never resolved. */
  placeholder: boolean;
  links: number;
  images: number;
}

export interface SectionsRead {
  pageHeight: number;
  sections: SectionRead[];
}

// Same definition of "top-level section" as engine/first-viewport-probe.ts (outermost
// `data-manifest-key`, else a landmark that holds no keyed section), so the two probes name the
// same things the same way; the geometry is what the first-viewport probe does not carry.
export const SECTIONS_SOURCE = `(function () {
  var KEY = 'data-manifest-key';
  var SK = "[aria-busy='true'],[data-skeleton],[data-loading='true'],.skeleton,[class*='skeleton' i],[class*='Skeleton'],[class*='shimmer' i],.animate-pulse,.placeholder-shimmer,.react-loading-skeleton";
  var LM = { header: 'header', main: 'main', footer: 'footer', nav: 'nav' };
  var ROLE = { banner: 'header', main: 'main', contentinfo: 'footer', navigation: 'nav' };
  function landmarkOf(el) {
    var t = el.tagName.toLowerCase();
    return LM[t] || ROLE[el.getAttribute('role') || ''] || null;
  }
  function nameOf(el) {
    var k = el.getAttribute(KEY);
    if (k) return k.split('/').pop().replace(/\\.[a-z]+$/i, '');
    return landmarkOf(el) || el.tagName.toLowerCase();
  }
  var found = [];
  (function walk(parent) {
    for (var i = 0; i < parent.children.length; i++) {
      var el = parent.children[i];
      if (el.hasAttribute(KEY)) { found.push(el); continue; }
      var lm = landmarkOf(el);
      if (lm && !el.querySelector('[' + KEY + ']')) { found.push(el); continue; }
      walk(el);
    }
  })(document.body);
  var sy = window.scrollY;
  return {
    pageHeight: document.documentElement.scrollHeight,
    sections: found.map(function (el) {
      var r = el.getBoundingClientRect();
      var text = (el.innerText || '').replace(/\\s+/g, '').length;
      var links = el.querySelectorAll('a[href]').length;
      var images = el.querySelectorAll('img').length;
      var skeleton = el.matches(SK) || !!el.querySelector(SK);
      return {
        name: nameOf(el),
        top: Math.round(r.top + sy),
        height: Math.round(r.height),
        placeholder: skeleton && (el.matches(SK) || text + links + images === 0),
        links: links,
        images: images
      };
    })
  };
})()`;

export const STYLE_PROPS = [
  "display",
  "position",
  "color",
  "background-color",
  "font-family",
  "font-size",
  "font-weight",
  "line-height",
  "margin",
  "padding",
  "overflow",
  "pointer-events",
  "opacity",
  "z-index",
] as const;

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface ElementRead {
  tag: string;
  /** Page-absolute (scroll-independent) box. */
  rect: Rect;
  visible: boolean;
  styles: Record<string, string>;
  text: string;
  /** Normalised later; raw hrefs of the links inside the element. */
  links: string[];
  ancestors: Array<{ tag: string; cls: string; rect: Rect }>;
}

export interface ElementsRead {
  /** Elements the selector / text anchor matched on this page. 0 = nothing there. */
  found: number;
  /** The first match (the one that is rendered, when any is), tagged `data-parity-probe`. */
  first: ElementRead | null;
}

/**
 * `sel` is a CSS selector OR `anchor` a visible text. An anchor resolves to the DEEPEST elements
 * whose text contains it (an ancestor also contains the text; the box the agent wants is the
 * innermost one), whitespace and case folded.
 */
export const ELEMENT_SOURCE = `(function (arg) {
  var PROPS = ${JSON.stringify(STYLE_PROPS)};
  function fold(s) { return (s || '').replace(/\\s+/g, ' ').trim().toLowerCase(); }
  var list = [];
  if (arg.sel) {
    try { list = [].slice.call(document.querySelectorAll(arg.sel)); } catch (e) { list = []; }
  } else if (arg.anchor) {
    var needle = fold(arg.anchor);
    var all = document.body.querySelectorAll('*');
    for (var i = 0; i < all.length; i++) {
      var el = all[i];
      if (/^(script|style|noscript|template|head)$/i.test(el.tagName)) continue;
      if (fold(el.textContent).indexOf(needle) < 0) continue;
      var deeper = false;
      for (var j = 0; j < el.children.length; j++) {
        if (fold(el.children[j].textContent).indexOf(needle) >= 0) { deeper = true; break; }
      }
      if (!deeper) list.push(el);
    }
  }
  function rectOf(el) {
    var r = el.getBoundingClientRect();
    return { x: Math.round(r.left + window.scrollX), y: Math.round(r.top + window.scrollY), w: Math.round(r.width), h: Math.round(r.height) };
  }
  function shown(el) {
    var r = el.getBoundingClientRect();
    return r.width > 0 && r.height > 0 && (!el.checkVisibility || el.checkVisibility());
  }
  var pick = null;
  for (var k = 0; k < list.length; k++) { if (shown(list[k])) { pick = list[k]; break; } }
  if (!pick) pick = list[0] || null;
  if (!pick) return { found: 0, first: null };
  var old = document.querySelectorAll('[data-parity-probe]');
  for (var o = 0; o < old.length; o++) old[o].removeAttribute('data-parity-probe');
  pick.setAttribute('data-parity-probe', '1');
  var cs = getComputedStyle(pick);
  var styles = {};
  PROPS.forEach(function (p) { styles[p] = cs.getPropertyValue(p); });
  var anc = [];
  var p2 = pick.parentElement;
  for (var n = 0; p2 && n < arg.ancestors; n++, p2 = p2.parentElement) {
    var c = typeof p2.className === 'string' ? p2.className.split(/\\s+/).filter(Boolean).slice(0, 2).join('.') : '';
    anc.push({ tag: p2.tagName.toLowerCase(), cls: c, rect: rectOf(p2) });
  }
  return {
    found: list.length,
    first: {
      tag: pick.tagName.toLowerCase(),
      rect: rectOf(pick),
      visible: shown(pick),
      styles: styles,
      text: (pick.innerText || pick.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, 200),
      links: [].slice.call(pick.querySelectorAll('a[href]')).concat(pick.matches('a[href]') ? [pick] : []).map(function (a) { return a.getAttribute('href'); }).slice(0, 50),
      ancestors: anc
    }
  };
})`;

export async function readElement(
  page: Page,
  target: { sel?: string; anchor?: string },
  ancestors: number,
): Promise<ElementsRead | undefined> {
  return (await page
    .evaluate(`${ELEMENT_SOURCE}(${JSON.stringify({ ...target, ancestors })})`)
    .catch(() => undefined)) as ElementsRead | undefined;
}

export async function readSections(page: Page): Promise<SectionsRead | undefined> {
  return (await page.evaluate(SECTIONS_SOURCE).catch(() => undefined)) as SectionsRead | undefined;
}

// ---- click ----------------------------------------------------------------------------------

const DIALOG = "[role=dialog],[aria-modal=true],dialog[open]";

/** Scroll the tagged element to the middle and say what `elementFromPoint` finds at its centre. */
const AIM_SOURCE = `(function () {
  var el = document.querySelector('[data-parity-probe]');
  if (!el) return null;
  el.scrollIntoView({ block: 'center', inline: 'center' });
  var r = el.getBoundingClientRect();
  var x = Math.round(r.left + r.width / 2);
  var y = Math.round(r.top + r.height / 2);
  var hit = document.elementFromPoint(x, y);
  function describe(e) {
    var s = e.tagName.toLowerCase();
    if (e.id) s += '#' + e.id;
    var cls = typeof e.className === 'string' ? e.className.split(/\\s+/).filter(Boolean).filter(function (c) { return c.length <= 30; }).slice(0, 2) : [];
    if (cls.length) s += '.' + cls.join('.');
    return s;
  }
  var inside = !!hit && (hit === el || el.contains(hit) || hit.contains(el));
  var dialogs = [].slice.call(document.querySelectorAll('${DIALOG}')).filter(function (d) {
    var b = d.getBoundingClientRect();
    return b.width > 0 && b.height > 0 && (!d.checkVisibility || d.checkVisibility());
  }).length;
  return { x: x, y: y, hit: hit ? describe(hit) : null, obscured: !hit || !inside, offscreen: x < 0 || y < 0 || x > innerWidth || y > innerHeight, dialogs: dialogs };
})()`;

const DIALOG_COUNT_SOURCE = `[].slice.call(document.querySelectorAll('${DIALOG}')).filter(function (d) {
  var b = d.getBoundingClientRect();
  return b.width > 0 && b.height > 0 && (!d.checkVisibility || d.checkVisibility());
}).length`;

export interface ClickRead {
  point: { x: number; y: number };
  /** What `elementFromPoint` found at the target's centre before the click. */
  hit: string | null;
  /** The hit is neither the target nor inside / around it: something else would take the click. */
  obscured: boolean;
  offscreen: boolean;
  urlBefore: string;
  urlAfter: string;
  /** Pathname + search changed (a hash change alone is not navigation). */
  navigated: boolean;
  dialogsBefore: number;
  dialogsAfter: number;
  /** Share (0-1) of the click-probe grid an overlay now blocks; null = no probe. */
  overlayShare: number | null;
  newErrors: string[];
}

/** Share of click-probe points a blocking overlay covers, the click-blocker check's own rule. */
export function blockedShare(probe: ClickProbe | undefined): number | null {
  if (!probe || probe.points.length === 0) return null;
  return probe.points.filter(isBlocked).length / probe.points.length;
}

const pathAndSearch = (u: string): string => {
  try {
    const x = new URL(u);
    return x.pathname + x.search;
  } catch {
    return u;
  }
};

export const SETTLE_MS = 700;

/**
 * Click the element tagged `data-parity-probe` at its centre with a REAL pointer event (not
 * `element.click()`): a click that an overlay would swallow must be swallowed here too, because
 * that is the finding. Consent overlays are left alone unless the caller dismissed them first.
 */
export async function readClick(page: Page): Promise<ClickRead | undefined> {
  const aim = (await page.evaluate(AIM_SOURCE).catch(() => null)) as null | {
    x: number;
    y: number;
    hit: string | null;
    obscured: boolean;
    offscreen: boolean;
    dialogs: number;
  };
  if (!aim) return undefined;
  const errors: string[] = [];
  const onConsole = (m: { type(): string; text(): string }) => {
    if (m.type() === "error") errors.push(m.text().slice(0, 200));
  };
  const onPageError = (e: Error) => errors.push(`[pageerror] ${e.message.slice(0, 200)}`);
  page.on("console", onConsole);
  page.on("pageerror", onPageError);
  const urlBefore = page.url();
  try {
    await page.mouse.click(aim.x, aim.y);
    // Bounded settle: a navigation or a drawer animation lands inside it; nothing is waited on
    // forever, and "nothing happened" is a read, not a timeout.
    await Promise.race([
      page.waitForURL((u) => pathAndSearch(u.toString()) !== pathAndSearch(urlBefore), {
        timeout: SETTLE_MS * 2,
      }),
      page.waitForTimeout(SETTLE_MS),
    ]).catch(() => undefined);
    await page.waitForTimeout(150).catch(() => undefined);
    const urlAfter = page.url();
    const dialogsAfter = ((await page.evaluate(DIALOG_COUNT_SOURCE).catch(() => 0)) as number) ?? 0;
    const probe = await readClickProbe(page).catch(() => undefined);
    return {
      point: { x: aim.x, y: aim.y },
      hit: aim.hit,
      obscured: aim.obscured,
      offscreen: aim.offscreen,
      urlBefore,
      urlAfter,
      navigated: pathAndSearch(urlAfter) !== pathAndSearch(urlBefore),
      dialogsBefore: aim.dialogs,
      dialogsAfter,
      overlayShare: blockedShare(probe),
      newErrors: errors.slice(0, 5),
    };
  } finally {
    page.off("console", onConsole);
    page.off("pageerror", onPageError);
  }
}
