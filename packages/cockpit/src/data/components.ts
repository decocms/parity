/**
 * Stand-in migration data — the shapes `parity` writes to disk:
 * `migration-plan.json` (pages → components) and `bench-*.json` (geometry
 * deltas + motion findings). The cockpit reads it for the page switcher, the
 * component list and the detail tables. Real data replaces this when the
 * cockpit server serves `/api/board`, `/api/page` and `/api/bench`.
 */
export interface BenchDelta {
  key: string;
  prop: string;
  prod: string;
  cand: string;
  /** Pixel delta, or null for non-numeric props (e.g. justify-self). */
  d: number | null;
}

export interface MotionFinding {
  key: string;
  kind: string;
  detail: string;
}

export interface ComponentBench {
  name: string;
  scope?: "global" | "page";
  provenance?: "library" | "built";
  viewport: "mobile" | "tablet" | "desktop";
  deltas: BenchDelta[];
  motion: MotionFinding[];
  /** From the real plan's task status; when unset the loop status is inferred
   *  from deltas (clean = settled). Set by the live API mapper. */
  settled?: boolean;
  /** Whether a bench result exists — distinguishes "measured and clean" (0
   *  deltas → settled) from "never measured" (→ pending). Set by the API. */
  measured?: boolean;
  /** CSS selector on the page — used to scroll/highlight the component in the
   *  compare iframes when it is selected. From the plan's task selector. */
  selector?: string;
}

export interface PageData {
  path: string;
  kind: "home" | "plp" | "pdp" | "search";
  components: ComponentBench[];
}

const vp = "desktop" as const;
const lib = (name: string, deltas: BenchDelta[] = [], motion: MotionFinding[] = []): ComponentBench => ({
  name,
  scope: "global",
  provenance: "library",
  viewport: vp,
  deltas,
  motion,
});
const built = (name: string, deltas: BenchDelta[] = [], motion: MotionFinding[] = []): ComponentBench => ({
  name,
  scope: "page",
  provenance: "built",
  viewport: vp,
  deltas,
  motion,
});

const HEADER = lib(
  "Header",
  [
    { key: "header", prop: "rect.height", prod: "72px", cand: "64px", d: -8 },
    { key: "header > .logo", prop: "margin-top", prod: "32px", cand: "24px", d: -8 },
    { key: "header > .logo", prop: "justify-self", prod: "center", cand: "start", d: null },
    { key: "header > nav > a", prop: "gap", prod: "40px", cand: "32px", d: -8 },
  ],
  [
    { key: "header > nav > a", kind: "missing-transition", detail: "prod transitions color+background 300ms; cand only color 150ms" },
    { key: "header > nav > a::after", kind: "missing-element", detail: "prod draws a 1px underline via ::after on hover; cand has none" },
  ],
);
const FOOTER = lib("Footer");

export const PAGES: PageData[] = [
  {
    path: "/",
    kind: "home",
    components: [
      HEADER,
      built("HeroBanner"),
      built(
        "ShelfProducts",
        [
          { key: ".shelf .card", prop: "rect.width", prod: "260px", cand: "244px", d: -16 },
          { key: ".shelf .card img", prop: "object-fit", prod: "cover", cand: "contain", d: null },
          { key: ".shelf .card .price", prop: "font-weight", prod: "700", cand: "600", d: null },
          { key: ".shelf", prop: "column-gap", prod: "20px", cand: "16px", d: -4 },
        ],
        [{ key: ".shelf .card", kind: "missing-transition", detail: "prod scales 1.03 on hover 200ms; cand has no hover transform" }],
      ),
      built("Newsletter", [{ key: ".newsletter input", prop: "height", prod: "48px", cand: "44px", d: -4 }]),
      FOOTER,
    ],
  },
  {
    path: "/colecao/feminino",
    kind: "plp",
    components: [
      HEADER,
      built(
        "ProductGrid",
        [
          { key: ".grid", prop: "grid-template-columns", prod: "repeat(4)", cand: "repeat(3)", d: null },
          { key: ".grid .card", prop: "aspect-ratio", prod: "3/4", cand: "1/1", d: null },
          { key: ".grid", prop: "row-gap", prod: "32px", cand: "24px", d: -8 },
        ],
        [],
      ),
      built(
        "Filters",
        [
          { key: ".filters", prop: "rect.width", prod: "240px", cand: "200px", d: -40 },
          { key: ".filters h3", prop: "font-size", prod: "15px", cand: "14px", d: -1 },
        ],
        [{ key: ".filters .accordion", kind: "missing-transition", detail: "prod animates max-height 250ms; cand snaps open" }],
      ),
      built("Pagination"),
      FOOTER,
    ],
  },
  {
    path: "/tenis-arpoador-soft-branco-33238-04/p",
    kind: "pdp",
    components: [
      HEADER,
      built(
        "ProductGallery",
        [
          { key: ".gallery", prop: "rect.height", prod: "620px", cand: "560px", d: -60 },
          { key: ".gallery .thumb", prop: "rect.width", prod: "72px", cand: "64px", d: -8 },
        ],
        [{ key: ".gallery", kind: "missing-element", detail: "prod has a zoom-on-hover lens; cand has none" }],
      ),
      built(
        "BuyBox",
        [
          { key: ".buybox .price", prop: "font-size", prod: "28px", cand: "24px", d: -4 },
          { key: ".buybox button", prop: "rect.height", prod: "52px", cand: "48px", d: -4 },
        ],
        [],
      ),
      built("SizeSelector"),
      FOOTER,
    ],
  },
];

export function pageByPath(path: string): PageData {
  return PAGES.find((p) => p.path === path) ?? PAGES[0]!;
}

/** Dirty first — a clean component is not what anyone opened the diff for. */
export function dirtyFirst(list: ComponentBench[]): ComponentBench[] {
  return [...list].sort(
    (a, b) =>
      Number(a.deltas.length === 0) - Number(b.deltas.length === 0) ||
      b.deltas.length - a.deltas.length,
  );
}
