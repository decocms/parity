/**
 * Pairing one element across two stacks — the cockpit's click, `parity pair`,
 * and the `parity section --task` QA runs all use THIS code, so the
 * element a reviewer pointed at is the element the CLI finds and QA compares.
 *
 * Every function here is self-contained (no imports, no module scope) because
 * the CLI ships them into a page with `page.evaluate(fn, arg)`, which
 * serializes the function's source. The cockpit calls them directly with an
 * iframe's document. Keep it that way: a helper hoisted out of a function body
 * works in the cockpit and throws `ReferenceError` in the CLI.
 */

export interface PairSnapshot {
  selector: string;
  viewport: { width: number; height: number; dpr: number };
  scrollY: number;
  rect: { x: number; y: number; width: number; height: number };
  styles: Record<string, string>;
  /** Offsets are relative to the element, so rows/columns can be counted. */
  children: Array<{ tag: string; x: number; y: number; width: number; height: number }>;
  childCount: number;
  text: string;
  html: string;
}

/** What identifies an element independently of its markup. */
export interface PairSignature {
  words: string[];
  /** Characters of text the element holds — caps how big a match may be. */
  size?: number;
  imageKey: string | null;
  /** Viewport point of the element's center — the last-resort fallback. */
  point: { x: number; y: number };
  snapshot: PairSnapshot;
}

export interface PairMatch {
  by: "text" | "image" | "position";
  snapshot: PairSnapshot;
  /** Other elements that matched equally well. >0 means "could not tell". */
  ambiguous: number;
  /** Set when every candidate was hidden (display:none, visibility:hidden, no box): the pick is real but invisible. */
  hidden?: boolean;
}

/** Signature + measurements of the element `selector` names (or `el`). */
export function signatureOf(
  target: string | Element,
  doc: Document = document,
): PairSignature | null {
  const el = typeof target === "string" ? doc.querySelector(target) : target;
  if (!el) return null;
  const win = doc.defaultView as Window;

  const HASHY = /[0-9a-f]{6,}|\d{4,}|^(css|sc|jsx|emotion)-/i;
  const nthPath = (n: Element, stop: Element | null): string => {
    const parts: string[] = [];
    let node: Element | null = n;
    while (node && node !== stop && node.tagName !== "BODY" && node.tagName !== "HTML") {
      const cur: Element = node;
      const parent: Element | null = cur.parentElement;
      const same = parent ? [...parent.children].filter((c) => c.tagName === cur.tagName) : [];
      const tag = cur.tagName.toLowerCase();
      parts.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(cur) + 1})` : tag);
      node = parent;
    }
    return parts.join(" > ");
  };
  // A selector for one node that survives a reload: an id, a data-* attribute,
  // a CSS-module class minus its build hash, or a plain class — unique or null.
  const stableOf = (n: Element): string | null => {
    const tag = n.tagName.toLowerCase();
    const tries: string[] = [];
    if (n.id && /^[A-Za-z][\w-]*$/.test(n.id) && !HASHY.test(n.id)) tries.push(`#${n.id}`);
    for (const a of n.attributes) {
      if (!a.name.startsWith("data-") || a.value.length > 40 || HASHY.test(a.value)) continue;
      tries.push(a.value ? `${tag}[${a.name}="${a.value}"]` : `${tag}[${a.name}]`);
    }
    for (const c of n.classList) {
      const mod = c.match(/^([A-Z][A-Za-z0-9]+_[A-Za-z0-9_]+?__)[A-Za-z0-9_-]{5}$/);
      if (mod) tries.push(`${tag}[class*="${mod[1]}"]`);
      else if (!HASHY.test(c) && c.length < 80 && /^[A-Za-z][\w-]*$/.test(c))
        tries.push(`${tag}.${c}`);
    }
    return tries.find((t) => doc.querySelectorAll(t).length === 1) ?? null;
  };
  // Anchor on the nearest stable ancestor; only a short positional tail below
  // it. A nine-level `div:nth-of-type` chain breaks on the next page load.
  const selectorFor = (n: Element): string => {
    let node: Element | null = n;
    for (let depth = 0; node && node.tagName !== "BODY" && depth < 8; depth++) {
      const anchor = stableOf(node);
      if (anchor) {
        const tail = node === n ? "" : nthPath(n, node);
        const sel = tail ? `${anchor} > ${tail}` : anchor;
        if (doc.querySelectorAll(sel).length === 1) return sel;
      }
      node = node.parentElement;
    }
    return nthPath(n, null);
  };

  const STYLE_KEYS = [
    "display",
    "position",
    "box-sizing",
    "width",
    "height",
    "min-width",
    "max-width",
    "margin",
    "padding",
    "gap",
    "grid-template-columns",
    "grid-auto-flow",
    "flex-direction",
    "flex-wrap",
    "justify-content",
    "align-items",
    "font-family",
    "font-size",
    "font-weight",
    "line-height",
    "letter-spacing",
    "text-transform",
    "color",
    "background-color",
    "border",
    "border-radius",
    "overflow",
  ];
  const r = el.getBoundingClientRect();
  const cs = win.getComputedStyle(el);
  const styles: Record<string, string> = {};
  for (const k of STYLE_KEYS) styles[k] = cs.getPropertyValue(k);
  const visible = (n: Element) => [...n.children].filter((c) => c.getClientRects().length > 0);
  // Step through single-child wrappers (a carousel track, a layout div) down to
  // where the siblings are: "the cards" can sit three levels deeper in prod.
  let holder: Element = el;
  for (let i = 0; i < 4 && visible(holder).length === 1; i++)
    holder = visible(holder)[0] as Element;
  const kids = visible(holder);
  const round = (x: number) => Math.round(x * 10) / 10;

  // Per text node: `textContent` glues siblings into one long word.
  const words = new Set<string>();
  const walk = doc.createTreeWalker(el, NodeFilter.SHOW_TEXT);
  for (let t = walk.nextNode(); t; t = walk.nextNode()) {
    const tag = t.parentElement?.tagName;
    if (tag === "SCRIPT" || tag === "STYLE") continue;
    for (const w of (t.nodeValue ?? "").toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
      if (w.length >= 3) words.add(w);
    }
  }
  const img = el.closest("img") ?? el.querySelector("img");
  const imageKey = img
    ? (img.getAttribute("alt") ?? "").trim() ||
      ((img.getAttribute("src") ?? "").split("/").pop() ?? "").split("?")[0] ||
      null
    : null;

  return {
    words: [...words].slice(0, 40),
    size: (el.textContent ?? "").length,
    imageKey,
    point: { x: r.left + r.width / 2, y: r.top + Math.min(r.height / 2, 40) },
    snapshot: {
      selector: selectorFor(el),
      viewport: { width: win.innerWidth, height: win.innerHeight, dpr: win.devicePixelRatio },
      scrollY: Math.round(win.scrollY),
      rect: {
        x: round(r.left),
        y: round(r.top + win.scrollY),
        width: round(r.width),
        height: round(r.height),
      },
      styles,
      children: kids.slice(0, 24).map((c) => {
        const b = c.getBoundingClientRect();
        return {
          tag: c.tagName.toLowerCase(),
          x: round(b.left - r.left),
          y: round(b.top - r.top),
          width: round(b.width),
          height: round(b.height),
        };
      }),
      childCount: kids.length,
      text: ((el as HTMLElement).innerText ?? "").replace(/\s+/g, " ").trim().slice(0, 240),
      html: el.outerHTML.slice(0, 2000),
    },
  };
}

/**
 * The element on this side that matches `sig`. Markup differs between stacks —
 * that is the point of a migration — so selectors do not carry over. Words do:
 * the smallest element holding ≥80% of them. Then the image; then the point.
 * Equally good disjoint matches are counted, not silently dropped: a caller
 * that needs certainty (`parity locate`) refuses on `ambiguous > 0`.
 */
export function matchSignature(
  sig: Pick<PairSignature, "words" | "imageKey" | "point" | "size">,
  doc: Document = document,
  snapshotOf: (el: Element, doc: Document) => PairSnapshot | null = (el, d) =>
    // biome-ignore lint/suspicious/noExplicitAny: set by the CLI when serialized
    ((globalThis as any).__paritySignatureOf ?? signatureOf)(el, d)?.snapshot ?? null,
): PairMatch | null {
  const wordsOf = (root: Element) => {
    const out = new Set<string>();
    const w = doc.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    for (let t = w.nextNode(); t; t = w.nextNode()) {
      const tag = t.parentElement?.tagName;
      if (tag === "SCRIPT" || tag === "STYLE") continue;
      for (const x of (t.nodeValue ?? "").toLowerCase().split(/[^\p{L}\p{N}]+/u)) {
        if (x.length >= 3) out.add(x);
      }
    }
    return out;
  };
  // Responsive pages ship twin copies of the same text (a `nav.hidden` mobile
  // menu); the hidden one has the same words and is often the innermost, so
  // without this the counterpart is an invisible zero-size box. The box test
  // only applies when the document has layout at all (the body has a box) —
  // a layout-less DOM would otherwise read every element as hidden.
  const view = doc.defaultView as Window;
  const hasLayout = doc.body.getBoundingClientRect().width > 0;
  const isHidden = (el: Element) => {
    for (let n: Element | null = el; n; n = n.parentElement) {
      const cs = view.getComputedStyle(n);
      if (cs.display === "none") return true;
      if (n === el && (cs.visibility === "hidden" || cs.visibility === "collapse")) return true;
    }
    if (!hasLayout) return false;
    const r = el.getBoundingClientRect();
    return r.width === 0 || r.height === 0;
  };
  const done = (
    el: Element,
    by: PairMatch["by"],
    ambiguous: number,
    hidden = false,
  ): PairMatch | null => {
    const snapshot = snapshotOf(el, doc);
    return snapshot ? { by, snapshot, ambiguous, ...(hidden ? { hidden } : {}) } : null;
  };

  if (sig.words.length) {
    type Hit = { el: Element; cover: number; len: number };
    let hits: Hit[] = [];
    // A container holding the whole page contains every word of anything on
    // it; without a ceiling the page root "matches" a footer whose links
    // differ a little between the stacks.
    const ceiling = sig.size ? sig.size * 3 + 400 : Number.POSITIVE_INFINITY;
    for (const c of doc.body.querySelectorAll("*")) {
      if (c.tagName === "SCRIPT" || c.tagName === "STYLE") continue;
      const len = (c.textContent ?? "").length;
      if (!len || len > ceiling) continue;
      const have = wordsOf(c);
      const cover = sig.words.filter((x) => have.has(x)).length / sig.words.length;
      if (cover >= 0.8) hits.push({ el: c, cover, len });
    }
    // Visible candidates win; hidden ones only count when nothing visible matches.
    const shown = hits.filter((h) => !isHidden(h.el));
    const allHidden = hits.length > 0 && !shown.length;
    if (shown.length) hits = shown;
    if (hits.length) {
      const top = Math.max(...hits.map((h) => h.cover));
      // Among the best-covering, the innermost: ancestors of it hold the same words.
      const best = hits
        .filter((h) => h.cover === top)
        .reduce((a, b) => (a.el.contains(b.el) ? b : a));
      const rivals = hits.filter(
        (h) =>
          h.cover === top &&
          h.el !== best.el &&
          !h.el.contains(best.el) &&
          !best.el.contains(h.el) &&
          Math.abs(h.len - best.len) <= best.len * 0.1,
      ).length;
      return done(best.el, "text", rivals, allHidden);
    }
  }
  if (sig.imageKey) {
    const imgs = [...doc.images].filter(
      (i) =>
        (i.getAttribute("alt") ?? "").trim() === sig.imageKey ||
        (i.getAttribute("src") ?? "").includes(sig.imageKey ?? "\u0000"),
    );
    const seen = imgs.filter((i) => !isHidden(i));
    const pool = seen.length ? seen : imgs;
    if (pool[0]) return done(pool[0], "image", pool.length - 1, !seen.length);
  }
  const at = doc.elementFromPoint(sig.point.x, sig.point.y);
  return at && at !== doc.body && at !== doc.documentElement ? done(at, "position", 0) : null;
}

/**
 * The element a component NAME most plausibly names, when no selector holds:
 * `footer` → `<footer>` or a class/id carrying "footer" (VTEX's
 * `vtex-store-footer`), `category-banner` → one carrying both words. The
 * outermost visible match wins — a name labels a region, not a link inside it.
 * The capture's positional selectors do not survive a live page (a footer's
 * `div > div:nth-of-type(1) > …` matched nothing, or a 100×10 link), so this is
 * what pairing falls back to. Self-contained, like the rest of this file.
 */
export function findByName(name: string, doc: Document = document): string | null {
  const words = name
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length >= 3);
  if (!words.length) return null;
  const view = doc.defaultView as Window;
  const hits: Element[] = [];
  for (const el of doc.body.querySelectorAll("*")) {
    if (el.tagName === "SCRIPT" || el.tagName === "STYLE") continue;
    const hay =
      `${el.tagName} ${el.id} ${typeof el.className === "string" ? el.className : ""}`.toLowerCase();
    if (!words.every((w) => hay.includes(w))) continue;
    const r = el.getBoundingClientRect();
    if (r.width < 40 || r.height < 20) continue;
    // Tall wrappers that merely carry the word (a page shell) are not the component.
    if (r.height > view.innerHeight * 3 && words[0] !== "main") continue;
    hits.push(el);
  }
  // Outermost: drop any hit that sits inside another hit.
  const outer = hits.filter((h) => !hits.some((o) => o !== h && o.contains(h)));
  if (!outer.length) return null;
  const best = outer.reduce((a, b) => {
    const ra = a.getBoundingClientRect();
    const rb = b.getBoundingClientRect();
    return rb.width * rb.height > ra.width * ra.height ? b : a;
  });
  return signatureOf(best, doc)?.snapshot.selector ?? null;
}
