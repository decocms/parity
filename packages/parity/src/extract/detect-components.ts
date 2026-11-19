import type { Page } from "playwright";
import { isUnderstandingAvailable } from "../llm/section-understanding.ts";
import { DEFERRED_TRIGGER_SRC } from "../migrate/deferred.ts";
import type { DetectedComponent } from "../types/extract.ts";

/**
 * Component auto-detection for `parity extract` (M5).
 *
 * A heuristic pass ALWAYS runs (no LLM required) — it walks semantic
 * HTML/selectors that show up across both classic Deco (Fresh/Preact,
 * `data-section`/`data-deco-section`) and TanStack Start sites, plus a
 * geometry pass for above-the-fold hero/banner content that has no
 * semantic marker at all.
 *
 * An OPTIONAL LLM refinement pass can relabel/merge/split the heuristic
 * candidates — gated by `opts.llm && isComponentDetectionLlmAvailable()`,
 * mirroring the `isUnderstandingAvailable()` gate `section-understanding.ts`
 * uses for `--llm-summary`. See `refineComponentsWithLlm` in
 * `component-refine.ts` for what's actually wired vs stubbed.
 */

export interface Rect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface RawCandidate {
  role: string;
  selector: string;
  rect: Rect;
  /** Larger = prefer keeping this candidate over an overlapping one with a lower priority. */
  priority: number;
  /** Section-type marker the page put on this element; see {@link DetectedComponent.liveType}. */
  liveType?: string;
  liveTypeAttr?: string;
  nameFrom?: "manifest" | "heuristic";
  deferred?: "rendered" | "fetched";
  wrapperSelector?: string;
  children?: { role: string; selector: string }[];
  childrenOmitted?: number;
  /**
   * Selector of the declared section this candidate sits inside in the DOM.
   * Geometry cannot say it: a carousel's slides and a header's off-canvas menu
   * lie outside their section's box while being, unambiguously, part of it.
   */
  within?: string;
}

export async function detectComponents(
  page: Page,
  opts?: { llm?: boolean },
): Promise<DetectedComponent[]> {
  const raw = await page.evaluate(collectCandidatesInPage, DEFERRED_TRIGGER_SRC);
  const deduped = disambiguateLiveRoles(dedupeByContainment(applyManifestRoles(raw)));
  const components: DetectedComponent[] = deduped.map((c) => ({
    role: c.role,
    selector: c.selector,
    boundingBox: c.rect,
    ...(c.liveType ? { liveType: c.liveType, liveTypeAttr: c.liveTypeAttr } : {}),
    ...(c.nameFrom ? { nameFrom: c.nameFrom } : {}),
    ...(c.deferred ? { deferred: c.deferred } : {}),
    ...(c.wrapperSelector ? { wrapperSelector: c.wrapperSelector } : {}),
    ...(c.children?.length ? { children: c.children } : {}),
    ...(c.childrenOmitted ? { childrenOmitted: c.childrenOmitted } : {}),
  }));

  if (opts?.llm && isComponentDetectionLlmAvailable()) {
    const { refineComponentsWithLlm } = await import("../llm/component-refine.ts");
    // The model only ever sees the names that ARE guesses. A role the page
    // stated for itself is not up for relabelling: relabelling is how a
    // text-with-image block became a `cta-banner` and a row of video embeds a
    // `testimonials-carousel`, two names that sent porters to build the wrong thing.
    const guesses = components.filter((c) => c.nameFrom !== "manifest");
    const refined = guesses.length ? await refineComponentsWithLlm(page, guesses) : null;
    if (refined) {
      const bySelector = new Map(refined.map((c) => [c.selector, c.role]));
      return sanitizeDetectedComponents(
        components.map((c) =>
          c.nameFrom === "manifest" ? c : { ...c, role: bySelector.get(c.selector) ?? c.role },
        ),
      );
    }
  }

  return sanitizeDetectedComponents(components);
}

/** Same "is a provider configured" gate other optional LLM passes use. */
export function isComponentDetectionLlmAvailable(): boolean {
  return isUnderstandingAvailable();
}

/**
 * Tokens that name a layout wrapper, not a content component. A role built
 * ENTIRELY from these (`main-wrapper`, `portal-root`, `overlay-container`,
 * `modal-dialog`) is DOM plumbing the live capture snagged — never a migratable
 * section. A role that also carries a content noun (`newsletter-modal`,
 * `product-hero`) is kept.
 */
const STRUCTURAL_TOKENS = new Set([
  "wrapper",
  "container",
  "root",
  "overlay",
  "portal",
  "backdrop",
  "modal",
  "dialog",
  "layout",
  "main",
  "site",
  "page",
  "app",
  "body",
  "inner",
  "outer",
  "scroll",
  "sticky",
  "shell",
  "region",
  "content",
]);

/** Synonyms that all mean the same shared global block. */
const HEADER_SYNONYMS = new Set(["header", "masthead"]);
const FOOTER_SYNONYMS = new Set(["footer"]);
const NAV_SYNONYMS = new Set(["nav", "navbar", "navigation", "menu", "megamenu", "mega"]);

function roleTokens(role: string): string[] {
  return role
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);
}

/** All tokens are structural plumbing (or numeric) → not a real component. */
export function isStructuralJunkRole(role: string): boolean {
  const tokens = roleTokens(role);
  if (tokens.length === 0) return true;
  return tokens.every((t) => STRUCTURAL_TOKENS.has(t) || /^\d+$/.test(t));
}

/**
 * Fold a role's many capture-time spellings down to a canonical shared-global
 * name so global dedup + target reconcile actually match. `site-header` →
 * `header`, `main-navigation`/`navigation-mega-menu` → `nav`, `footer-content`
 * → `footer`. Only folds when EVERY non-structural token is a synonym of that
 * global — so `product-navigation`/`product-header` stay distinct.
 */
export function canonicalRole(role: string): string {
  const meaningful = roleTokens(role).filter((t) => !STRUCTURAL_TOKENS.has(t));
  if (meaningful.length === 0) return role; // pure junk — the filter drops it
  if (meaningful.every((t) => HEADER_SYNONYMS.has(t))) return "header";
  if (meaningful.every((t) => FOOTER_SYNONYMS.has(t))) return "footer";
  if (meaningful.every((t) => NAV_SYNONYMS.has(t))) return "nav";
  return role;
}

/**
 * Post-process detected/refined components: drop structural-wrapper junk the
 * capture snagged (`portal-root`, `overlay-container`, `modal-overlay`) and
 * canonicalize shared-global spellings, collapsing the many `site-header` /
 * `navigation-*` / `footer-*` variants to ONE `header`/`nav`/`footer` each.
 * Pure — unit-tested. Without this, a live-only capture emits 25+ rows where
 * ~half are DOM plumbing and ~half are re-spellings of the same shell.
 */
export function sanitizeDetectedComponents(components: DetectedComponent[]): DetectedComponent[] {
  const seenGlobal = new Set<string>();
  const out: DetectedComponent[] = [];
  for (const c of components) {
    // `Container.tsx` as a section the page declares is a real component, however
    // plumbing-like its name reads; the junk filter is for guessed roles only.
    if (c.nameFrom !== "manifest" && isStructuralJunkRole(c.role)) continue;
    const role = canonicalRole(c.role);
    if (role === "header" || role === "footer" || role === "nav") {
      if (seenGlobal.has(role)) continue; // keep the first spelling only
      seenGlobal.add(role);
    }
    out.push(role === c.role ? c : { ...c, role });
  }
  return out;
}

/**
 * Pure containment-based dedup — isolated (no Page dependency) so it's
 * unit-testable with plain bounding-box fixtures.
 *
 * Rule: sort candidates by AREA descending (biggest first). Greedily
 * accept a candidate unless it's ≥90% contained within an ALREADY
 * accepted box AND that box has priority ≥ the candidate's priority —
 * this drops e.g. a `nav` nested inside `header` (nav ⊂ header, header
 * has ≥ priority) while still keeping two same-size siblings (neither
 * contained in the other) and keeping a higher-priority small element
 * (e.g. `minicart`) even if it happens to sit inside a lower-priority
 * large one.
 */
/**
 * Landmark roles whose own box is allowed to be empty.
 *
 * A `<header>` with `height: 0` and absolutely-positioned children is a
 * positioning shell, not an invisible element — it is a common overlay-header
 * pattern, and the zero-area filter below dropped it silently. On one real
 * migration that meant the plan had a `footer` row and NO `header` row, so the
 * one global component whose difference was deliberate and permanent was the
 * one component the plan could not record a decision about.
 *
 * Deliberately narrow: the filter exists to keep noise out, and loosening it
 * for every element would let every zero-height wrapper back in. These four are
 * enumerated explicitly by the detector, so a false positive here is bounded.
 */
const ZERO_AREA_ALLOWED = new Set(["header", "footer", "nav", "banner"]);

export function dedupeByContainment(candidates: RawCandidate[]): RawCandidate[] {
  const valid = candidates.filter(
    (c) => (c.rect.width > 0 && c.rect.height > 0) || ZERO_AREA_ALLOWED.has(c.role),
  );
  const bySize = [...valid].sort((a, b) => boxArea(b.rect) - boxArea(a.rect));
  // Sections the page declares are placed first, whatever their size: the list
  // inside a carousel is WIDER than its section (all the slides side by side),
  // so by size alone it would be placed before the section it belongs to and
  // never see it as a container.
  const sorted = [...bySize.filter((c) => c.liveType), ...bySize.filter((c) => !c.liveType)];
  const accepted: RawCandidate[] = [];
  for (const candidate of sorted) {
    // DOM ancestry first. It beats geometry for a declared section because the
    // page itself says what is inside it; box overlap is only the fallback.
    const declaredParent = candidate.within
      ? accepted.find((a) => a.liveType && a.selector === candidate.within)
      : undefined;
    // A zero-area box has no meaningful containment relationship in either
    // direction: `containmentRatio` divides by the candidate's area, so an
    // empty box would read as 0% contained (never dropped) while itself
    // "containing" nothing. Skip the check for it rather than letting the
    // arithmetic decide.
    const container =
      declaredParent ??
      (boxArea(candidate.rect) > 0
        ? accepted.find(
            (a) =>
              boxArea(a.rect) > 0 &&
              a.priority >= candidate.priority &&
              // Two sections the page declares are two components even when one
              // sits inside the other: the page, not the geometry, said so.
              // (A pass-through wrapper never gets here — the collector drops it.)
              !(a.liveType && candidate.liveType) &&
              containmentRatio(candidate.rect, a.rect) >= 0.9,
          )
        : undefined);
    if (container) {
      // What a declared section swallows is part OF it, not a sibling: the
      // list inside a carousel, its slides, the nav inside a header. Listed on
      // the section so the structure is not lost with the row.
      if (container.liveType) {
        container.children ??= [];
        if (container.children.length < CHILDREN_CAP)
          container.children.push({ role: candidate.role, selector: candidate.selector });
        else container.childrenOmitted = (container.childrenOmitted ?? 0) + 1;
      }
      continue;
    }
    accepted.push(candidate);
  }
  // Restore document order (top-to-bottom) for a more readable output.
  return accepted.sort((a, b) => a.rect.y - b.rect.y);
}

const CHILDREN_CAP = 20;

/** Directories where a framework keeps components; they say where, not which. */
const LIVE_TYPE_DIR_NOISE = new Set([
  "site",
  "src",
  "app",
  "components",
  "sections",
  "islands",
  "blocks",
  "website",
]);

function kebab(s: string): string {
  return (
    s
      .replace(/([a-z0-9])([A-Z])/g, "$1-$2")
      .replace(/([A-Z]+)([A-Z][a-z])/g, "$1-$2")
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "section"
  );
}

/**
 * A role from the section-type the page declares:
 * `site/sections/TextImageSection.tsx` → `text-image-section`. The file name is
 * the identity; `index`-style names borrow their folder.
 */
export function roleFromManifestKey(key: string): string {
  const parts = key.split("/").filter(Boolean);
  let base = (parts[parts.length - 1] ?? "").replace(/\.[jt]sx?$/, "");
  if (/^(index|mod|main)$/i.test(base) && parts.length > 1) base = parts[parts.length - 2]!;
  return kebab(base);
}

/** Give each declared section its own name before geometry gets a say (zero-area header rules read the role). */
export function applyManifestRoles(candidates: RawCandidate[]): RawCandidate[] {
  return candidates.map((c) =>
    c.liveTypeAttr === "data-manifest-key" && c.liveType
      ? { ...c, role: roleFromManifestKey(c.liveType) }
      : c,
  );
}

/**
 * Two different section types can share a file name (`Hero/Banner.tsx`,
 * `Footer/Banner.tsx`). The plan keys rows by name, so they would silently
 * merge into one; lengthen both with their folders instead.
 */
export function disambiguateLiveRoles(candidates: RawCandidate[]): RawCandidate[] {
  const types = new Map<string, Set<string>>();
  for (const c of candidates) {
    if (c.liveTypeAttr !== "data-manifest-key" || !c.liveType) continue;
    const set = types.get(c.role) ?? new Set<string>();
    set.add(c.liveType);
    types.set(c.role, set);
  }
  return candidates.map((c) => {
    if (c.liveTypeAttr !== "data-manifest-key" || !c.liveType || (types.get(c.role)?.size ?? 0) < 2)
      return c;
    const segs = c.liveType
      .replace(/\.[jt]sx?$/, "")
      .split("/")
      .filter((p) => !LIVE_TYPE_DIR_NOISE.has(p));
    return { ...c, role: kebab(segs.join("-")) };
  });
}

export function boxArea(box: Rect): number {
  return Math.max(0, box.width) * Math.max(0, box.height);
}

/** Area of `inner` that overlaps with `outer`, in px². */
export function boxOverlapArea(inner: Rect, outer: Rect): number {
  const x1 = Math.max(inner.x, outer.x);
  const y1 = Math.max(inner.y, outer.y);
  const x2 = Math.min(inner.x + inner.width, outer.x + outer.width);
  const y2 = Math.min(inner.y + inner.height, outer.y + outer.height);
  return Math.max(0, x2 - x1) * Math.max(0, y2 - y1);
}

/** Fraction of `inner`'s area that overlaps with `outer` (0..1). */
export function containmentRatio(inner: Rect, outer: Rect): number {
  const innerArea = boxArea(inner);
  if (innerArea === 0) return 0;
  return boxOverlapArea(inner, outer) / innerArea;
}

/**
 * Runs INSIDE the page via `page.evaluate` — no access to Node-only
 * symbols. Kept as a single function (not split across files) since
 * Playwright serializes it as a source string.
 */
export function collectCandidatesInPage(deferredTriggerSrc: string): RawCandidate[] {
  const deferredRe = new RegExp(deferredTriggerSrc, "i");
  // An id the framework mints per render (`:r1:` / `«r1»` React useId, `P0-12` and
  // `P0-0219214` Preact/site useId helpers, radix/headlessui counters) names nothing:
  // the next capture has a different one, so the selector cannot be re-found and the
  // component inferred from its content becomes a phantom "missing" issue (#530).
  // Skip it as an anchor and let the path fall back to the next stable ancestor.
  // In-page: must stay inline, Playwright serializes this function as a string.
  const generatedId = /^(:[a-z0-9]+:|«[a-z0-9]+»|P\d+-\d+|(radix|headlessui|react-aria|mantine|downshift)[-:_].*)$/i;
  const stableId = (e: Element): string => (e.id && !generatedId.test(e.id) ? e.id : "");
  function cssPath(el: Element): string {
    if (stableId(el)) return `#${CSS.escape(el.id)}`;
    const parts: string[] = [];
    let node: Element | null = el;
    let depth = 0;
    while (node && node.nodeType === 1 && depth < 6) {
      let selector = node.tagName.toLowerCase();
      if (stableId(node)) {
        parts.unshift(`#${CSS.escape(node.id)}`);
        break;
      }
      const parent: Element | null = node.parentElement;
      if (parent) {
        const siblings = Array.from(parent.children).filter((c) => c.tagName === node!.tagName);
        if (siblings.length > 1) {
          const idx = siblings.indexOf(node) + 1;
          selector += `:nth-of-type(${idx})`;
        }
      }
      parts.unshift(selector);
      node = parent;
      depth++;
    }
    return parts.join(" > ");
  }

  function rectOf(el: Element) {
    const r = el.getBoundingClientRect();
    return { x: r.x, y: r.y, width: r.width, height: r.height };
  }

  function slug(s: string): string {
    return (
      s
        .toLowerCase()
        .trim()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 40) || "section"
    );
  }

  const priorityByRole: Record<string, number> = {
    header: 100,
    footer: 100,
    nav: 60,
    banner: 70,
    hero: 80,
    minicart: 90,
    shelf: 50,
    carousel: 40,
    section: 30,
  };

  const seen = new Set<Element>();
  const out: RawCandidate[] = [];
  const elOf = new Map<RawCandidate, Element>();
  const candOf = new Map<Element, RawCandidate>();

  function push(role: string, el: Element, live?: { type: string; attr: string }): void {
    if (seen.has(el)) return;
    seen.add(el);
    const c: RawCandidate = {
      role,
      selector: cssPath(el),
      rect: rectOf(el),
      priority: priorityByRole[role] ?? 30,
    };
    if (live) {
      c.liveType = live.type;
      c.liveTypeAttr = live.attr;
      c.nameFrom = "manifest";
    }
    out.push(c);
    elOf.set(c, el);
    candOf.set(el, c);
  }

  for (const el of Array.from(document.querySelectorAll("header"))) push("header", el);
  for (const el of Array.from(document.querySelectorAll("footer"))) push("footer", el);
  for (const el of Array.from(document.querySelectorAll("nav"))) push("nav", el);
  for (const el of Array.from(document.querySelectorAll("[role='banner']"))) push("banner", el);
  for (const el of Array.from(
    document.querySelectorAll("[class*='minicart' i], [data-minicart], [data-cart-drawer]"),
  ))
    push("minicart", el);
  for (const el of Array.from(document.querySelectorAll("[class*='shelf' i]"))) push("shelf", el);
  for (const el of Array.from(document.querySelectorAll("[class*='carousel' i]")))
    push("carousel", el);

  // Deco-authored sections — same convention `carousel-stabilizer.ts` /
  // `lazy-sections.ts` use: `[data-section]`, `[data-deco-section]`.
  for (const el of Array.from(document.querySelectorAll("[data-section], [data-deco-section]"))) {
    const name =
      el.getAttribute("data-section") ?? el.getAttribute("data-deco-section") ?? "section";
    push(`section-${slug(name)}`, el, {
      type: name,
      attr: el.hasAttribute("data-section") ? "data-section" : "data-deco-section",
    });
  }

  // Section roots as the page declares them (`data-manifest-key` — deco emits it
  // on every section it renders, with the section's source path as the value).
  // That is the page stating what each block is, which beats a role guessed from
  // a class name or a box, and it is the only reliable unit on a page whose
  // sections arrive through a lazy-loading wrapper.
  const IGNORABLE = /^(SCRIPT|STYLE|TEMPLATE|NOSCRIPT|LINK|META)$/;
  function contentChildren(el: Element): Element[] {
    return Array.from(el.children).filter((c) => !IGNORABLE.test(c.tagName));
  }
  // Follow `el`'s sole-child chain looking for a descendant that satisfies
  // `pred`. "Sole" is the point: a wrapper is something that holds NOTHING but
  // the thing inside it. A container with a sibling next to the section is
  // content, not plumbing, and stays a component.
  function throughTo(el: Element, pred: (e: Element) => boolean): Element | null {
    let cur: Element = el;
    for (let i = 0; i < 8; i++) {
      const kids = contentChildren(cur);
      if (kids.length !== 1) return null;
      cur = kids[0]!;
      if (pred(cur)) return cur;
    }
    return null;
  }
  // Same signal `migrate/deferred.ts` resolves on: an `hx-get` with a trigger
  // that fires without a user action. A button that loads on click is not one.
  function isPending(e: Element): boolean {
    const hasGet = e.hasAttribute("hx-get") || e.hasAttribute("data-hx-get");
    return (
      hasGet &&
      deferredRe.test(e.getAttribute("hx-trigger") ?? e.getAttribute("data-hx-trigger") ?? "")
    );
  }
  const dropped = new Set<Element>(); // wrappers and unresolved shells: never components
  const wrapperOf = new Map<Element, string>();
  for (const el of Array.from(document.querySelectorAll("[data-manifest-key]"))) {
    // An unresolved placeholder dressed as a section (its lazy wrapper still
    // holding the spinner). It is reported by the deferral pass, not inventoried:
    // naming it after the wrapper would put a `lazy` row in the plan.
    if (isPending(el) || throughTo(el, isPending)) {
      dropped.add(el);
      continue;
    }
    const inner = throughTo(el, (e) => e.hasAttribute("data-manifest-key"));
    if (inner) {
      dropped.add(el);
      // Outermost wrapper wins, so a wrapper in a wrapper still resolves to one selector.
      wrapperOf.set(inner, wrapperOf.get(el) ?? cssPath(el));
      continue;
    }
    const key = el.getAttribute("data-manifest-key") ?? "";
    if (!key) continue;
    const existing = candOf.get(el);
    if (!existing) {
      push("section", el, { type: key, attr: "data-manifest-key" });
      candOf.get(el)!.priority = 100;
    } else if (existing.liveTypeAttr === undefined) {
      // Already found by a heuristic (a `<header>`, a `[class*=carousel]`): the
      // page's own name replaces the guess. An element that already carries
      // `data-section` keeps the name it has always had.
      existing.liveType = key;
      existing.liveTypeAttr = "data-manifest-key";
      existing.nameFrom = "manifest";
      existing.priority = 100;
    }
  }
  for (const [inner, wrapper] of wrapperOf) {
    const c = candOf.get(inner);
    if (c) c.wrapperSelector = wrapper;
  }

  // Geometry heuristic: above-the-fold, full-width, non-semantic content
  // (hero/banner candidates that carry no semantic tag or data attr at
  // all). Only look at direct children of <main>/<body> to avoid deeply
  // nested false positives.
  const viewportWidth = window.innerWidth || document.documentElement.clientWidth;
  const root = document.querySelector("main") ?? document.body;
  if (root) {
    let heroAssigned = false;
    for (const el of Array.from(root.children)) {
      const tag = el.tagName.toLowerCase();
      if (["header", "footer", "nav", "script", "style"].includes(tag)) continue;
      if (seen.has(el) || dropped.has(el)) continue;
      const rect = rectOf(el);
      if (rect.width === 0 || rect.height === 0) continue;
      const isFullWidth = rect.width >= viewportWidth * 0.9;
      const isAboveFold = rect.y < window.innerHeight * 1.2;
      if (isFullWidth && isAboveFold) {
        push(heroAssigned ? "banner" : "hero", el);
        heroAssigned = true;
      }
    }
  }

  // Fallback header/footer for sites that render them as plain <div>s with no
  // semantic tag (e.g. VTEX IO). Only fires when nothing semantic matched, so
  // it can't regress sites that DO use <header>/<footer>.
  const docHeight = Math.max(
    document.documentElement.scrollHeight,
    document.body?.scrollHeight ?? 0,
  );
  function widest(els: Element[]): Element | null {
    let best: Element | null = null;
    let bestArea = 0;
    for (const el of els) {
      const r = rectOf(el);
      if (r.width < viewportWidth * 0.85) continue;
      const area = r.width * r.height;
      if (area > bestArea && area > 0) {
        best = el;
        bestArea = area;
      }
    }
    return best;
  }

  if (!out.some((c) => c.role === "header")) {
    // Anchor: the top-most full-width ancestor of the nav / logo / search.
    let header: Element | null = null;
    const anchor = document.querySelector("nav, [class*='logo' i], [class*='search' i]");
    let el: Element | null = anchor;
    while (el?.parentElement) {
      const r = rectOf(el.parentElement);
      if (r.y <= 5 && r.width >= viewportWidth * 0.85 && r.height < window.innerHeight * 1.5) {
        header = el.parentElement;
      }
      el = el.parentElement;
    }
    header ??= widest(
      Array.from(document.querySelectorAll("[class*='header' i]")).filter((e) => rectOf(e).y < 200),
    );
    if (header) push("header", header);
  }

  if (!out.some((c) => c.role === "footer")) {
    const footer =
      widest(
        Array.from(document.querySelectorAll("[class*='footer' i]")).filter((e) => {
          const r = rectOf(e);
          return (
            r.y + r.height > docHeight - window.innerHeight && e.querySelectorAll("a").length >= 4
          );
        }),
      ) ??
      // Geometry fallback: bottom full-width block with many links.
      widest(
        Array.from(document.querySelectorAll("div, section")).filter((e) => {
          const r = rectOf(e);
          return (
            r.y + r.height > docHeight - window.innerHeight * 0.6 &&
            r.y > docHeight * 0.5 &&
            e.querySelectorAll("a").length >= 6
          );
        }),
      );
    if (footer) push("footer", footer);
  }

  // How each element got here. The loader labels the content it swaps in on the
  // wrapper (the response's outermost node), so the section — one level down —
  // finds it through `closest`.
  for (const c of out) {
    const el = elOf.get(c);
    const via = el?.closest("[data-parity-deferred]")?.getAttribute("data-parity-deferred");
    if (via === "rendered" || via === "fetched") c.deferred = via;
    if (!c.nameFrom) c.nameFrom = "heuristic";
    if (!c.liveType && el) {
      for (let up = el.parentElement; up; up = up.parentElement) {
        const owner = candOf.get(up);
        if (owner?.liveType) {
          c.within = owner.selector;
          break;
        }
      }
    }
  }

  return out;
}
