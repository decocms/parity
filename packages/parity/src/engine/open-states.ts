/**
 * What opens on a click or a hover — a side menu, the minicart, the search panel, a mega menu,
 * filters on mobile, a size guide, a modal — found, opened and read.
 *
 * Every other capture in the tool reads a page as it loads, and a drawer at load is a closed shell:
 * no text, no link, often a portal on `<body>` pushed off-screen by a transform. A plan row made of
 * that shell gives the porter nothing to port, and comparing two closed shells says "identical", so
 * the one difference a person sees first when they tap the hamburger is the one no instrument sees.
 *
 * Deterministic: triggers come from what the markup declares (`aria-haspopup`, `aria-expanded`,
 * `aria-controls`, a `<label for>` of a checkbox drawer, a `<summary>`, a `:hover` rule that shows a
 * hidden descendant) and from the words a store's own blocks use (drawer, minicart, modal, submenu).
 * Opened, a panel is told apart from the page by what became visible that was not: no selector of
 * the opened thing needs to be known in advance, which is what lets the same reader run on
 * production and on a port whose markup shares nothing with it.
 *
 * Only openings. A trigger that submits a form, adds to a cart, logs in or leaves the page is
 * never exercised (`classifyOpener`), and one that leaves the page anyway is recorded as such and
 * dropped: a navigation is not a state of this page.
 */

import type { Page } from "playwright";
import { classifyE2eKey } from "../migrate/interactions.ts";
import { type BoxNode, readBoxTree } from "./box-tree.ts";

export type OpenerKind =
  | "menu"
  | "minicart"
  | "search"
  | "megamenu"
  | "filters"
  | "size-guide"
  | "modal"
  | "disclosure";

export type OpenerAction = "click" | "hover";

/** Why an interactive element was not exercised. */
export type NotOpener = "navigates" | "submits" | "buys" | "logs-in" | "not-an-opener";

/** What the in-page scan reads of one interactive element. */
export interface RawTrigger {
  /** nth-of-type chain from `html`, stable across a reload of the same document. */
  path: string;
  /** Shortest unique selector the markup offers (id, data-testid, aria-label), else `path`. */
  selector: string;
  tag: string;
  label: string;
  /** Lowercased label + aria-label + class + id + href, for the words. */
  hint: string;
  href: string | null;
  /** The element would submit a form when clicked. */
  submits: boolean;
  hasPopup: string | null;
  expanded: string | null;
  controls: string | null;
  /** A `<label for>` pointing at a checkbox (a CSS-only drawer's toggle). */
  togglesCheckbox: boolean;
  summary: boolean;
  /** A hidden descendant with links that a `:hover` rule (or a nav's list item) shows. */
  hoverPanel: boolean;
  /** Inside `header`, `nav` or `[role=navigation]`: a global trigger, in practice. */
  inHeader: boolean;
}

export type OpenerVerdict =
  | { opener: true; kind: OpenerKind; action: OpenerAction }
  | { opener: false; why: NotOpener };

const WORDS: Array<[OpenerKind, RegExp]> = [
  ["minicart", /minicart|mini-cart|\bcart\b|carrinho|sacola|\bbag\b|basket/],
  ["filters", /filtr|filter|ordenar|\bsort\b|sort-by|order-by/],
  ["size-guide", /guia de tamanho|tabela de medida|size[- ]guide|size[- ]chart|medidas/],
  ["search", /search|busca|buscar|pesquis|lupa/],
  ["menu", /hamburger|hamburguer|\bmenu\b|menu-|drawer|categorias|departamentos|sidebar/],
  ["modal", /modal|dialog|popup|pop-up/],
];

/** A listing's own classes say "search-result" on every button in it: that names the page, not what opens. */
const kindFromWords = (hint: string): OpenerKind | null =>
  WORDS.find(([, re]) => re.test(hint.replace(/search-?result[\w-]*/g, " ")))?.[0] ?? null;

/** A third-party accessibility widget or a skip link: its words say "menu", and it opens none of the store's. */
const NOT_THE_STORES =
  /acessib|accessib|a11y|skip[- ](to|nav)|acessar o menu|ir para o (menu|conte)/;

/** A carousel's arrows and dots turn a slide; they open nothing. */
const CAROUSEL =
  /\b(slide|slick|swiper|dot \d|carousel|carrossel)|next-arrow|prev-arrow|slider-?(arrow|dot)/;

/** An href that loads another document. `#x` and `javascript:` are a script's handle, not a page. */
function leaves(href: string | null): boolean {
  if (href === null) return false;
  const h = href.trim();
  return h !== "" && !h.startsWith("#") && !/^javascript:/i.test(h);
}

/**
 * The one decision of what may be exercised. Pure, exported for the test.
 *
 * Declared intent first: `aria-haspopup`/`aria-expanded` is the author saying "this opens
 * something", and it wins over a link's href (a mega menu's top item is often an `<a href>` with
 * `aria-haspopup`; hovering it opens the panel, clicking it would leave). A `:hover` panel is
 * hovered, never clicked, for the same reason. Then the refusals, before any word can say "cart":
 * "adicionar ao carrinho" contains the minicart's word and must never be clicked.
 */
export function classifyOpener(t: RawTrigger): OpenerVerdict {
  const e2e = classifyE2eKey(t.hint, t.tag === "input" ? "input" : "button");
  const declared =
    (t.hasPopup !== null && t.hasPopup !== "false") ||
    t.expanded === "false" ||
    t.togglesCheckbox ||
    t.summary;
  if (e2e === "buyButton" || e2e === "checkoutButton" || e2e === "cartRemoveItem")
    return { opener: false, why: "buys" };
  if (e2e === "quantityIncrement") return { opener: false, why: "buys" };
  if (NOT_THE_STORES.test(t.hint) || CAROUSEL.test(t.hint))
    return { opener: false, why: "not-an-opener" };
  if (t.hoverPanel) return { opener: true, kind: "megamenu", action: "hover" };
  // A panel's own close button carries the panel's name (`close-cart`, "fechar menu"): it closes, it opens nothing.
  if (/\b(fechar|close|dismiss|voltar\b|back\b)/.test(t.hint) && !declared)
    return { opener: false, why: "not-an-opener" };
  if (e2e === "loginTrigger" && !declared) return { opener: false, why: "logs-in" };
  if (t.submits && !declared) return { opener: false, why: "submits" };
  if (leaves(t.href) && !declared) return { opener: false, why: "navigates" };
  const kind = kindFromWords(t.hint);
  if (declared || t.controls) {
    if (kind) return { opener: true, kind, action: "click" };
    return {
      opener: true,
      kind: t.hasPopup === "dialog" ? "modal" : "disclosure",
      action: "click",
    };
  }
  // An undeclared button named for what it opens: how most storefront drawers are written.
  if (
    kind &&
    (t.tag === "button" ||
      t.tag === "label" ||
      t.tag === "div" ||
      t.tag === "span" ||
      t.tag === "a")
  )
    return { opener: true, kind, action: "click" };
  return { opener: false, why: "not-an-opener" };
}

/** Kinds a person reaches for first; disclosures (an FAQ's accordion) fill what is left. */
const KIND_ORDER: OpenerKind[] = [
  "menu",
  "minicart",
  "search",
  "megamenu",
  "filters",
  "size-guide",
  "modal",
  "disclosure",
];

export interface FoundTrigger {
  raw: RawTrigger;
  kind: OpenerKind;
  action: OpenerAction;
}

export interface TriggerScan {
  openers: FoundTrigger[];
  /** Interactive elements named like an opener that were refused, and why. */
  refused: Array<{ raw: RawTrigger; why: NotOpener }>;
  /** More openers than the cap: the rest were not exercised. */
  truncated: boolean;
}

/** Ranked, deduplicated by label and kind, capped. Pure, exported for the test. */
export function rankTriggers(raws: RawTrigger[], max: number): TriggerScan {
  const openers: FoundTrigger[] = [];
  const refused: TriggerScan["refused"] = [];
  const seen = new Set<string>();
  const hovered = raws.filter((r) => classifyOpener(r).opener && r.hoverPanel).map((r) => r.path);
  for (const read of raws) {
    const v = classifyOpener(read);
    // The link inside a mega menu's item names the same panel the item opens; a declared toggle in it is its own.
    const toggle = read.expanded !== null || read.hasPopup !== null || read.controls !== null;
    if (v.opener && !toggle && hovered.some((p) => read.path.startsWith(`${p} > `))) continue;
    // "0Carrinho": the badge's count is the visit's, not the trigger's name.
    const raw =
      v.opener && v.kind === "minicart"
        ? { ...read, label: read.label.replace(/^\d+\s*(?=\p{L})/u, "") }
        : read;
    if (!v.opener) {
      // Only the ones a reader would have expected to open something: a footer link is not news.
      if (v.why !== "not-an-opener" && kindFromWords(raw.hint)) refused.push({ raw, why: v.why });
      continue;
    }
    // The same control twice (a desktop and a mobile copy, both visible) is one opening.
    const id = `${v.kind}|${raw.label.toLowerCase()}|${v.kind === "megamenu" || v.kind === "disclosure" ? raw.path : ""}`;
    if (seen.has(id)) continue;
    seen.add(id);
    openers.push({ raw, kind: v.kind, action: v.action });
  }
  openers.sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind));
  // Disclosures are bounded on their own: a footer of twelve accordions must not crowd out the menu.
  const disclosures = openers.filter((o) => o.kind === "disclosure").slice(0, 2);
  const kept = [...openers.filter((o) => o.kind !== "disclosure"), ...disclosures];
  return { openers: kept.slice(0, max), refused, truncated: kept.length > max };
}

/**
 * Read the interactive elements under `scope` (the document when absent) that are visible now.
 * Only visible ones: a hamburger hidden on desktop is a mobile opening, and the same scan at the
 * other viewport says so by not finding it.
 */
export function scanRawTriggers(page: Page, scope?: string): Promise<RawTrigger[]> {
  return page
    .evaluate((scopeSel) => {
      const root = scopeSel ? document.querySelector(scopeSel) : document.body;
      if (!root) return [];
      const pathOf = (el: Element): string => {
        const parts: string[] = [];
        let cur: Element | null = el;
        while (cur && cur !== document.documentElement) {
          const tag = cur.tagName.toLowerCase();
          const parent: Element | null = cur.parentElement;
          if (!parent) break;
          const same = Array.from(parent.children).filter((c) => c.tagName === cur?.tagName);
          parts.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(cur) + 1})` : tag);
          cur = parent;
        }
        return `html > ${parts.join(" > ")}`;
      };
      const esc = (s: string) => (window.CSS?.escape ? window.CSS.escape(s) : s);
      const unique = (sel: string) => {
        try {
          return document.querySelectorAll(sel).length === 1;
        } catch {
          return false;
        }
      };
      const selectorOf = (el: Element, path: string): string => {
        const tag = el.tagName.toLowerCase();
        const cands = [
          el.id && !/\d{3,}|^[:_]|[:]/.test(el.id) ? `#${esc(el.id)}` : "",
          el.getAttribute("data-testid") ? `[data-testid="${el.getAttribute("data-testid")}"]` : "",
          el.getAttribute("aria-label")
            ? `${tag}[aria-label="${el.getAttribute("aria-label")}"]`
            : "",
        ].filter(Boolean);
        return cands.find(unique) ?? path;
      };
      const visible = (el: Element) => {
        const r = el.getBoundingClientRect();
        if (r.width < 2 || r.height < 2) return false;
        // Parked beside the screen: a closed drawer's own buttons (its close, its links) are not triggers now.
        if (r.right <= 0 || r.left >= innerWidth) return false;
        const cs = getComputedStyle(el);
        return cs.visibility !== "hidden" && cs.display !== "none" && Number(cs.opacity) > 0.05;
      };
      const hiddenWithLinks = (el: Element) =>
        Array.from(el.querySelectorAll("ul, ol, nav, div, section")).some(
          (d) => !visible(d) && d.querySelectorAll("a[href]").length >= 2,
        );
      // Bases of `:hover` rules that reach a descendant (`li:hover > nav`, `.item:hover .panel`).
      const hoverBases: string[] = [];
      for (const sheet of Array.from(document.styleSheets)) {
        let rules: CSSRuleList;
        try {
          rules = (sheet as CSSStyleSheet).cssRules;
        } catch {
          continue;
        }
        const walk = (list: CSSRuleList) => {
          for (const rule of Array.from(list)) {
            const inner = (rule as CSSGroupingRule).cssRules;
            if (inner && !(rule as CSSStyleRule).selectorText) {
              walk(inner);
              continue;
            }
            const text = (rule as CSSStyleRule).selectorText;
            if (!text?.includes(":hover")) continue;
            for (const part of text.split(",")) {
              const [base, after] = part.split(":hover");
              if (base?.trim() && after && /^[^,{]*[\s>+~]\s*[^\s]/.test(after))
                hoverBases.push(base.trim());
            }
          }
        };
        walk(rules);
      }
      const hoverRule = (el: Element) =>
        hoverBases.some((b) => {
          try {
            return el.matches(b);
          } catch {
            return false;
          }
        });
      const inNav = (el: Element) => Boolean(el.closest("header, nav, [role='navigation']"));
      const nodes = new Set<Element>(
        Array.from(
          root.querySelectorAll(
            "button, [role='button'], summary, label[for], a, [aria-haspopup], [aria-expanded], [aria-controls], [onclick]",
          ),
        ),
      );
      // A nav's list item that holds a hidden panel of links: a mega menu, CSS-driven or not.
      for (const li of Array.from(root.querySelectorAll("li"))) if (inNav(li)) nodes.add(li);
      // A hamburger written as a bare `<div>` with a script's listener declares nothing: the pointer cursor is
      // its only mark. In the header (or the top of the page) only, and the words still decide.
      for (const el of Array.from(root.querySelectorAll("div, span, i, svg"))) {
        if (getComputedStyle(el).cursor !== "pointer") continue;
        if (el.parentElement && getComputedStyle(el.parentElement).cursor === "pointer") continue;
        if (el.closest("a, button, [role='button'], label, summary")) continue;
        if (scopeSel || inNav(el) || el.getBoundingClientRect().top + scrollY < 200) nodes.add(el);
      }
      const out = [];
      for (const el of nodes) {
        if (!visible(el)) continue;
        const tag = el.tagName.toLowerCase();
        const forId = tag === "label" ? el.getAttribute("for") : null;
        const target = forId ? document.getElementById(forId) : null;
        const togglesCheckbox = target instanceof HTMLInputElement && target.type === "checkbox";
        const form = el.closest("form");
        const type = (el.getAttribute("type") ?? "").toLowerCase();
        const submits =
          Boolean(form) &&
          ((tag === "button" && (type === "" || type === "submit")) ||
            (tag === "input" && (type === "submit" || type === "image")));
        const isLi = tag === "li";
        const hoverPanel = (isLi || hoverRule(el)) && inNav(el) && hiddenWithLinks(el);
        if (isLi && !hoverPanel) continue;
        const href = tag === "a" ? el.getAttribute("href") : null;
        const label = (
          el.getAttribute("aria-label") ||
          (isLi ? (el.querySelector("a, button, span")?.textContent ?? "") : (el.textContent ?? ""))
        )
          .replace(/\s+/g, " ")
          .trim()
          .slice(0, 80);
        const cls = el.getAttribute("class") ?? "";
        const path = pathOf(el);
        out.push({
          path,
          selector: selectorOf(el, path),
          tag,
          label,
          hint: [
            label,
            el.getAttribute("aria-label") ?? "",
            el.getAttribute("title") ?? "",
            cls,
            el.id,
            href ?? "",
            forId ?? "",
          ]
            .join(" ")
            .toLowerCase(),
          href,
          submits,
          hasPopup: el.getAttribute("aria-haspopup"),
          expanded: el.getAttribute("aria-expanded"),
          controls: el.getAttribute("aria-controls"),
          togglesCheckbox,
          summary: tag === "summary",
          hoverPanel,
          inHeader: inNav(el),
        });
      }
      return out;
    }, scope ?? null)
    .catch(() => []);
}

/* ─────────────────────────── opening one ─────────────────────────── */

export interface OpenLink {
  href: string;
  text: string;
  /** 1 = shown when the panel opens; 2 = shown only after a second level inside it opens. */
  level: 1 | 2;
}

export interface OpenLevel {
  label: string;
  links: OpenLink[];
  shot?: string;
}

export interface OpenFacts {
  /** Focus moved inside the panel when it opened. Null: not measured (a hover). */
  focusInside: boolean | null;
  /** Escape closed it. Null: not tried (a hover, or it had already closed). */
  escapeCloses: boolean | null;
  /** A click outside the panel closed it. Null: not tried (Escape already closed it, or no safe spot). */
  outsideCloses: boolean | null;
  /** A hover panel also opens from the keyboard (focus on its trigger). Null for a click. */
  focusOpens: boolean | null;
}

export type OpenResult =
  | {
      status: "open";
      /** What opened it: a hover item that only opened by a tap says `click`. */
      action: OpenerAction;
      /** nth-of-type chain of the opened panel in the document. */
      panelPath: string;
      box: { x: number; y: number; width: number; height: number };
      html: string;
      text: string;
      links: OpenLink[];
      images: string[];
      boxTree: BoxNode[] | null;
      levels: OpenLevel[];
      facts: OpenFacts;
      /** The panel was in the document before opening, with no text, link or image: the closed shell. */
      emptyWhenClosed: boolean;
      shot?: string;
    }
  | { status: "navigates"; to: string }
  | { status: "did-not-open"; why: string };

const OPEN_WAIT_MS = 3_000;
const SETTLE_MS = 450;
const MIN_PANEL_AREA = 1_500;
const MAX_HTML = 200_000;
export const MAX_LEVELS = 6;

/**
 * Remember what is on screen now, so what opens is what became visible after. "Shown" is on
 * screen, with a box, and not hidden by an ancestor's opacity, visibility or a zero-height clip —
 * the three ways a closed drawer is written (a transform off-screen, opacity 0, max-height 0).
 */
function snapshotShown(page: Page): Promise<void> {
  return page.evaluate(() => {
    const w = window as unknown as {
      __parityShown?: WeakSet<Element>;
      __parityIsShown?: (e: Element) => boolean;
    };
    const memo = new Map<Element, boolean>();
    // Whether an ancestor hides what is in it: not displayed, faded out, or clipped to nothing. An ancestor's own
    // size or place says nothing (a `fixed` drawer lives in a wrapper of 0×0, which is how many are written).
    const reached = (el: Element | null, clips: boolean): boolean => {
      if (!el || el === document.body || el === document.documentElement) return true;
      const hit = clips ? memo.get(el) : undefined;
      if (hit !== undefined) return hit;
      const cs = getComputedStyle(el);
      let ok = cs.display !== "none" && Number(cs.opacity) >= 0.05;
      if (ok && clips && cs.overflow !== "visible") {
        const r = el.getBoundingClientRect();
        ok = r.height >= 1 && r.width >= 1;
      }
      // A fixed element is laid out on the viewport: no ancestor's overflow cuts it.
      ok = ok && reached(el.parentElement, clips && cs.position !== "fixed");
      if (clips) memo.set(el, ok);
      return ok;
    };
    const isShown = (el: Element): boolean => {
      const cs = getComputedStyle(el);
      if (cs.visibility === "hidden") return false;
      if (cs.display !== "contents") {
        const r = el.getBoundingClientRect();
        if (r.width < 1 || r.height < 1) return false;
        if (r.right <= 0 || r.bottom <= 0 || r.left >= innerWidth || r.top >= innerHeight)
          return false;
      }
      return reached(el, true);
    };
    w.__parityIsShown = (e: Element) => {
      memo.clear();
      return isShown(e);
    };
    const set = new WeakSet<Element>();
    for (const el of Array.from(document.body.querySelectorAll("*"))) if (isShown(el)) set.add(el);
    w.__parityShown = set;
  });
}

interface NewRoot {
  path: string;
  area: number;
  links: number;
  text: number;
  images: number;
  /** It existed before the action (closed), as opposed to rendered on open. */
  existed: boolean;
  /** Before opening it had no text, link or image: the empty shell a load-time capture reads. */
  emptyBefore: boolean;
}

/** The outermost elements shown now that were not in the snapshot, with something in them. */
function newRoots(page: Page, within?: string): Promise<NewRoot[]> {
  return page
    .evaluate(
      ({ minArea, within }) => {
        const w = window as unknown as {
          __parityShown?: WeakSet<Element>;
          __parityIsShown?: (e: Element) => boolean;
          __parityBefore?: WeakMap<Element, boolean>;
        };
        const before = w.__parityShown;
        const isShown = w.__parityIsShown;
        if (!before || !isShown) return [];
        const scope = within ? (document.querySelector(within) ?? document.body) : document.body;
        const fresh = new Set<Element>();
        for (const el of Array.from(scope.querySelectorAll("*")))
          if (!before.has(el) && isShown(el)) fresh.add(el);
        const pathOf = (el: Element): string => {
          const parts: string[] = [];
          let cur: Element | null = el;
          while (cur && cur !== document.documentElement) {
            const parent: Element | null = cur.parentElement;
            if (!parent) break;
            const same = Array.from(parent.children).filter((c) => c.tagName === cur?.tagName);
            const tag = cur.tagName.toLowerCase();
            parts.unshift(same.length > 1 ? `${tag}:nth-of-type(${same.indexOf(cur) + 1})` : tag);
            cur = parent;
          }
          return `html > ${parts.join(" > ")}`;
        };
        const existedBefore = w.__parityBefore;
        const out = [];
        for (const el of fresh) {
          if (el.parentElement && fresh.has(el.parentElement)) continue;
          // A banner that turns by itself while we wait brings its next slide in: nobody opened it.
          if (
            el.closest(
              "[class*='slick-'], [class*='swiper'], [class*='slider' i], [class*='carousel' i]",
            )
          )
            continue;
          const r = el.getBoundingClientRect();
          const area =
            Math.max(0, Math.min(r.right, innerWidth) - Math.max(r.left, 0)) *
            Math.max(0, Math.min(r.bottom, innerHeight) - Math.max(r.top, 0));
          const links = el.querySelectorAll("a[href]").length;
          const text = ((el as HTMLElement).innerText ?? "").replace(/\s+/g, " ").trim().length;
          const images = el.querySelectorAll("img, svg, picture").length;
          if (area < minArea || (links === 0 && text === 0 && images === 0)) continue;
          out.push({
            path: pathOf(el),
            area,
            links,
            text,
            images,
            existed: existedBefore?.has(el) ?? false,
            emptyBefore: existedBefore?.get(el) ?? false,
          });
        }
        return out.sort((a, b) => b.links - a.links || b.area - a.area);
      },
      { minArea: MIN_PANEL_AREA, within: within ?? null },
    )
    .catch(() => []);
}

/** Which elements existed before the action, and whether each was empty then (no text, link, image). */
function snapshotContents(page: Page): Promise<void> {
  return page.evaluate(() => {
    const w = window as unknown as { __parityBefore?: WeakMap<Element, boolean> };
    const map = new WeakMap<Element, boolean>();
    for (const el of Array.from(document.body.querySelectorAll("*"))) {
      const empty =
        (el.textContent ?? "").trim() === "" &&
        !el.querySelector("a[href], img") &&
        el.tagName !== "IMG";
      map.set(el, empty);
    }
    w.__parityBefore = map;
  });
}

/** The document a URL names: no hash, and `https://a.com` is `https://a.com/`. */
const stripHash = (u: string) => {
  try {
    const x = new URL(u);
    x.hash = "";
    return x.href;
  } catch {
    return u.split("#")[0] ?? u;
  }
};

async function act(page: Page, selector: string, action: OpenerAction): Promise<boolean> {
  const target = page.locator(`${selector} >> visible=true`).first();
  if ((await target.count().catch(() => 0)) === 0) return false;
  return (action === "hover" ? target.hover({ timeout: 3_000 }) : target.click({ timeout: 3_000 }))
    .then(() => true)
    .catch(() => false);
}

/** Tap a hover item's own head, when that is no link that leaves. False: nothing in it is safe to tap. */
function tapItem(page: Page, selector: string): Promise<boolean> {
  return page
    .evaluate((sel) => {
      const shown = (e: Element) => {
        const r = e.getBoundingClientRect();
        return r.width > 1 && r.height > 1 && getComputedStyle(e).visibility !== "hidden";
      };
      let el = Array.from(document.querySelectorAll(sel)).find(shown);
      // Down to the deepest first visible child: a tap bubbles to whichever of them listens.
      while (el) {
        const href = el.tagName === "A" ? (el.getAttribute("href") ?? "") : "";
        if (href && !/^(#|javascript:)/i.test(href)) return false;
        if (el.closest("form") || /comprar|adicionar|add to/i.test(el.textContent ?? ""))
          return false;
        const next: Element | undefined = Array.from(el.children).find(shown);
        if (!next) break;
        el = next;
      }
      if (!el) return false;
      el.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true, view: window }));
      return true;
    }, selector)
    .catch(() => false);
}

/** Wait until something opened (a new root), or the page left. Returns the roots, or the URL it went to. */
async function waitOpened(
  page: Page,
  from: string,
  within?: string,
  waitMs = OPEN_WAIT_MS,
): Promise<NewRoot[] | string> {
  const until = Date.now() + waitMs;
  let roots: NewRoot[] = [];
  while (Date.now() < until) {
    if (stripHash(page.url()) !== stripHash(from)) return page.url();
    roots = await newRoots(page, within);
    if (roots.length) break;
    await page.waitForTimeout(120);
  }
  if (!roots.length) return [];
  // Let a transition finish, then read again: mid-slide the panel is half off-screen.
  await page.waitForTimeout(SETTLE_MS);
  if (stripHash(page.url()) !== stripHash(from)) return page.url();
  const again = await newRoots(page, within);
  return again.length ? again : roots;
}

const MARK = "data-parity-open";

interface PanelRead {
  box: { x: number; y: number; width: number; height: number };
  html: string;
  text: string;
  links: Array<{ href: string; text: string; shown: boolean }>;
  images: string[];
  focusInside: boolean;
}

function readPanel(page: Page, path: string): Promise<PanelRead | null> {
  return page
    .evaluate(
      ({ path, mark, maxHtml }) => {
        const el = document.querySelector(path);
        if (!el) return null;
        const w = window as unknown as { __parityIsShown?: (e: Element) => boolean };
        const shown = (e: Element) => (w.__parityIsShown ? w.__parityIsShown(e) : true);
        const r = el.getBoundingClientRect();
        const norm = (href: string) => {
          try {
            const u = new URL(href, location.href);
            return u.origin === location.origin ? u.pathname + u.search : u.href;
          } catch {
            return href;
          }
        };
        el.removeAttribute(mark);
        return {
          box: { x: r.x, y: r.y, width: r.width, height: r.height },
          html: el.outerHTML.slice(0, maxHtml),
          text: ((el as HTMLElement).innerText ?? "").replace(/\s+/g, " ").trim().slice(0, 4_000),
          links: Array.from(el.querySelectorAll("a[href]")).map((a) => ({
            href: norm(a.getAttribute("href") ?? ""),
            text: (a.textContent ?? "").replace(/\s+/g, " ").trim().slice(0, 80),
            shown: shown(a),
          })),
          images: Array.from(el.querySelectorAll("img"))
            .map((i) => i.getAttribute("src") ?? "")
            .filter(Boolean)
            .slice(0, 40),
          focusInside: Boolean(document.activeElement && el.contains(document.activeElement)),
        };
      },
      { path, mark: MARK, maxHtml: MAX_HTML },
    )
    .catch(() => null);
}

async function shotOf(page: Page, box: PanelRead["box"], to: string): Promise<string | undefined> {
  const vp = page.viewportSize();
  if (!vp) return undefined;
  const x = Math.max(0, box.x);
  const y = Math.max(0, box.y);
  const width = Math.min(vp.width, box.x + box.width) - x;
  const height = Math.min(vp.height, box.y + box.height) - y;
  if (width < 2 || height < 2) return undefined;
  return page
    .screenshot({ path: to, clip: { x, y, width, height } })
    .then(() => to)
    .catch(() => undefined);
}

async function shownNow(page: Page, path: string): Promise<boolean> {
  return page
    .evaluate((p) => {
      const el = document.querySelector(p);
      const w = window as unknown as { __parityIsShown?: (e: Element) => boolean };
      return Boolean(el && w.__parityIsShown?.(el));
    }, path)
    .catch(() => false);
}

async function waitClosed(page: Page, path: string, ms = 1_500): Promise<boolean> {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    if (!(await shownNow(page, path))) return true;
    await page.waitForTimeout(100);
  }
  return false;
}

/**
 * A spot outside the panel that is safe to click: on the overlay or the page, never on a link or a
 * control (a click there is a navigation or an action, not a close). Null when there is none.
 */
function outsideSpot(page: Page, path: string): Promise<{ x: number; y: number } | null> {
  return page
    .evaluate((p) => {
      const panel = document.querySelector(p);
      if (!panel) return null;
      const r = panel.getBoundingClientRect();
      const spots = [
        { x: 8, y: innerHeight / 2 },
        { x: innerWidth - 8, y: innerHeight / 2 },
        { x: innerWidth / 2, y: innerHeight - 8 },
      ];
      for (const s of spots) {
        if (s.x >= r.left && s.x <= r.right && s.y >= r.top && s.y <= r.bottom) continue;
        const hit = document.elementFromPoint(s.x, s.y);
        if (!hit || panel.contains(hit)) continue;
        if (hit.closest("a, button, input, select, textarea, label, [role='button'], [onclick]"))
          continue;
        return s;
      }
      return null;
    }, path)
    .catch(() => null);
}

export interface OpenOptions {
  /** Directory the pictures go in; none = no pictures. */
  shotDir?: string;
  /** File stem for this opening's pictures. */
  shotName?: string;
  maxLevels?: number;
  /** Reload the page to a clean state (the caller's, so it can dismiss its banners the same way). */
  reload: () => Promise<void>;
}

/**
 * Open one trigger on a page already at `url` and read what opened. Leaves the page closed again
 * when it can (Escape, then a safe click outside), else reloads it; the facts record which worked.
 */
export async function openOne(
  page: Page,
  url: string,
  trigger: { selector: string; action: OpenerAction },
  opts: OpenOptions,
): Promise<OpenResult> {
  // On screen first: a click scrolls to its target, and everything the scroll brings in (a lazy footer) would
  // read as "opened" against a snapshot taken before it.
  await page
    .locator(`${trigger.selector} >> visible=true`)
    .first()
    .scrollIntoViewIfNeeded({ timeout: 2_000 })
    .then(() => page.waitForTimeout(SETTLE_MS))
    .catch(() => undefined);
  await snapshotShown(page);
  await snapshotContents(page);
  const acted = await act(page, trigger.selector, trigger.action);
  if (!acted) {
    if (stripHash(page.url()) !== stripHash(url)) {
      const to = page.url();
      await opts.reload();
      return { status: "navigates", to };
    }
    return {
      status: "did-not-open",
      why: "the trigger was not found visible, or could not be clicked",
    };
  }
  let action = trigger.action;
  let got = await waitOpened(page, url);
  // The phone's version of a hover menu is an accordion: the same item opens by a tap.
  if (action === "hover" && !got.length && (await tapItem(page, trigger.selector))) {
    action = "click";
    got = await waitOpened(page, url);
  }
  if (typeof got === "string") {
    await opts.reload();
    return { status: "navigates", to: got };
  }
  const root = got[0];
  if (!root) {
    await opts.reload();
    return {
      status: "did-not-open",
      why:
        action === "hover"
          ? "nothing new became visible after hovering it"
          : "nothing new became visible after clicking it",
    };
  }
  const tree = await page
    .evaluate(
      ({ p, mark }) => {
        document.querySelector(p)?.setAttribute(mark, "1");
      },
      { p: root.path, mark: MARK },
    )
    .then(() => readBoxTree(page, `[${MARK}]`, { maxNodes: 300 }))
    .catch(() => null);
  const read = await readPanel(page, root.path);
  if (!read) {
    await opts.reload();
    return { status: "did-not-open", why: "the opened panel could not be read" };
  }
  const shot =
    opts.shotDir && opts.shotName
      ? await shotOf(page, read.box, `${opts.shotDir}/${opts.shotName}.png`)
      : undefined;

  // Second levels: what opens inside the panel. Each one is clicked with the panel open; when a
  // level replaced the view (a drawer that slides to its submenu), the next trigger is no longer
  // visible and the panel is opened again from a clean page.
  const levels: OpenLevel[] = [];
  const shownHrefs = new Set(read.links.filter((l) => l.shown).map((l) => `${l.href}|${l.text}`));
  const inner = rankTriggers(
    await scanRawTriggers(page, root.path),
    opts.maxLevels ?? MAX_LEVELS,
  ).openers.filter((o) => o.raw.path !== root.path);
  for (const sub of inner) {
    if (stripHash(page.url()) !== stripHash(url)) break;
    let visible = await page
      .locator(`${sub.raw.path} >> visible=true`)
      .count()
      .catch(() => 0);
    if (!visible) {
      await opts.reload();
      await (action === trigger.action
        ? act(page, trigger.selector, action)
        : tapItem(page, trigger.selector));
      await waitOpened(page, url).catch(() => []);
      visible = await page
        .locator(`${sub.raw.path} >> visible=true`)
        .count()
        .catch(() => 0);
      if (!visible) continue;
    }
    await snapshotShown(page);
    const subGot = await waitOpenedAfter(page, url, sub.raw.path, sub.action);
    if (typeof subGot === "string") {
      await opts.reload();
      break;
    }
    const subRoot = subGot[0];
    if (!subRoot) continue;
    const subRead = await readPanel(page, subRoot.path);
    if (!subRead) continue;
    const levelShot =
      opts.shotDir && opts.shotName
        ? await shotOf(
            page,
            subRead.box,
            `${opts.shotDir}/${opts.shotName}-l${levels.length + 1}.png`,
          )
        : undefined;
    levels.push({
      label: sub.raw.label,
      links: subRead.links
        .filter((l) => l.shown && !shownHrefs.has(`${l.href}|${l.text}`))
        .map((l) => ({ href: l.href, text: l.text, level: 2 as const })),
      ...(levelShot ? { shot: levelShot } : {}),
    });
  }

  // Facts: how it closes. The panel may have been re-opened by the level pass; read where it is now.
  const facts: OpenFacts = {
    focusInside: action === "click" ? read.focusInside : null,
    escapeCloses: null,
    outsideCloses: null,
    focusOpens: null,
  };
  const stillOpen = await shownNow(page, root.path);
  if (action === "click" && stillOpen) {
    await page.keyboard.press("Escape").catch(() => undefined);
    facts.escapeCloses = await waitClosed(page, root.path);
    if (!facts.escapeCloses) {
      const spot = await outsideSpot(page, root.path);
      if (spot) {
        await page.mouse.click(spot.x, spot.y).catch(() => undefined);
        facts.outsideCloses =
          stripHash(page.url()) === stripHash(url) ? await waitClosed(page, root.path) : null;
      }
    }
  }
  if (action === "hover") {
    // Whether the keyboard reaches it: focus on the trigger's first focusable element, as a Tab would land, and
    // nothing pressed (Enter on a mega menu's top link is a navigation). Only once the hover panel has closed: a
    // panel still open from the mouse would read as opened by focus. A reload first when it can, so a level opened
    // above does not linger either.
    await opts.reload();
    await page.mouse.move(1, 1).catch(() => undefined);
    await snapshotShown(page);
    if (await waitClosed(page, root.path, 800).catch(() => false)) {
      await snapshotShown(page);
      await page
        .evaluate((sel) => {
          const t = document.querySelector(sel);
          const f = t?.matches("a[href], button, [tabindex]")
            ? t
            : t?.querySelector("a[href], button, [tabindex]");
          (f as HTMLElement | null | undefined)?.focus();
        }, trigger.selector)
        .catch(() => undefined);
      // A focus that opens does so at once (`:focus-within`); this is not the time a click gets.
      const f = await waitOpened(page, url, undefined, 800);
      facts.focusOpens = Array.isArray(f) ? f.length > 0 : null;
    }
  }
  // Closed by Escape or a click outside: the page is as it was, and the next opening needs no reload.
  if (!(facts.escapeCloses || facts.outsideCloses) || action === "hover") await opts.reload();

  const links: OpenLink[] = [
    ...read.links
      .filter((l) => l.shown)
      .map((l) => ({ href: l.href, text: l.text, level: 1 as const })),
    ...levels.flatMap((l) => l.links),
  ];
  return {
    status: "open",
    action,
    panelPath: root.path,
    box: read.box,
    html: read.html,
    text: read.text,
    links,
    images: read.images,
    boxTree: tree?.found ? tree.nodes : null,
    levels,
    facts,
    emptyWhenClosed: root.existed && root.emptyBefore,
    ...(shot ? { shot } : {}),
  };
}

async function waitOpenedAfter(
  page: Page,
  url: string,
  selector: string,
  action: OpenerAction,
): Promise<NewRoot[] | string> {
  if (!(await act(page, selector, action))) return [];
  // Inside a panel that is already open, a level opens at once or not at all.
  return waitOpened(page, url, undefined, 1_500);
}
