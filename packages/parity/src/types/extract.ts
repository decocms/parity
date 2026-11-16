/**
 * Types for `parity extract` (M5) — single-site, AI-ready component
 * extraction. Kept in a dedicated file (separate from `schema.ts`, which
 * owns the prod×cand `run`/report types) because these shapes describe a
 * single-site artifact bundle with no comparison semantics at all.
 */

export interface DetectedComponent {
  /** Semantic role guessed for this component, e.g. "header", "shelf-1". */
  role: string;
  /** CSS selector that uniquely (enough) identifies this component. */
  selector: string;
  boundingBox: { x: number; y: number; width: number; height: number } | null;
  /**
   * What the PAGE says this element is (`data-manifest-key`, `data-section`,
   * `data-deco-section`), when it says anything. Absent = the role is a guess.
   */
  liveType?: string;
  /** Which attribute `liveType` was read from. */
  liveTypeAttr?: string;
  /** Where `role` came from: the page's own marker, or the detector's heuristics. */
  nameFrom?: "manifest" | "heuristic";
  /**
   * The element arrived after load through a deferred (lazy) swap, and how:
   * the page's own loader ran (`rendered`) or we requested the section URL (`fetched`).
   */
  deferred?: "rendered" | "fetched";
  /**
   * Selector of a pass-through wrapper this section sits in (a lazy-loading
   * container holding nothing but the section). Kept so the wrapper is not
   * mistaken for a second component, and so a porter can still find it.
   */
  wrapperSelector?: string;
  /** Inner structures folded into this section (a list, its slides) instead of becoming siblings. */
  children?: { role: string; selector: string }[];
  /** How many more were folded than `children` lists. */
  childrenOmitted?: number;
}

export interface ExtractedComponentAssets {
  images: string[];
  backgroundImages: string[];
  fonts: string[];
}

export interface ExtractedComponentLink {
  href: string;
  text: string;
}

export interface ExtractedComponent {
  role: string;
  selector: string;
  html: string;
  computedStyles: Record<string, string> | null;
  screenshotPath: string;
  assets: ExtractedComponentAssets;
  links: ExtractedComponentLink[];
  textContent: string[];
  /** Set when dedup collapsed this many structurally-identical siblings into this one (e.g. a carousel's `<li>`s). */
  repeated?: number;
  /** See {@link DetectedComponent}; carried through unchanged so the plan can read them. */
  liveType?: string;
  liveTypeAttr?: string;
  nameFrom?: "manifest" | "heuristic";
  deferred?: "rendered" | "fetched";
  wrapperSelector?: string;
  children?: { role: string; selector: string }[];
  childrenOmitted?: number;
}

/** One resolved page (home / category-auto / pdp-auto / literal path) with its extracted components. */
export interface ExtractedPage {
  url: string;
  path: string;
  components: ExtractedComponent[];
}

export interface ExtractBundle {
  url: string;
  timestamp: string;
  viewport: string;
  /** Flattened across all resolved pages — kept for the exact shape the spec asked for. */
  components: ExtractedComponent[];
  /** Per-page breakdown (present when `--pages` resolved to more than one page). */
  pages?: ExtractedPage[];
}
