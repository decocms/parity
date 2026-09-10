/**
 * Stand-in bench data — the shape `parity bench` writes to `bench-*.json`
 * (geometry deltas + motion findings). One entry per component; the Diff view
 * reads it for the picker and the detail tables. Real data replaces this when
 * the cockpit server serves `/api/bench`.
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
  viewport: "mobile" | "tablet" | "desktop";
  deltas: BenchDelta[];
  motion: MotionFinding[];
}

export const COMPONENTS: ComponentBench[] = [
  {
    name: "Header",
    scope: "global",
    viewport: "desktop",
    deltas: [
      { key: "header", prop: "rect.height", prod: "72px", cand: "64px", d: -8 },
      { key: "header > .logo", prop: "margin-top", prod: "32px", cand: "24px", d: -8 },
      { key: "header > .logo", prop: "justify-self", prod: "center", cand: "start", d: null },
      { key: "header > nav > a", prop: "gap", prod: "40px", cand: "32px", d: -8 },
    ],
    motion: [
      {
        key: "header > nav > a",
        kind: "missing-transition",
        detail: "prod transitions color+background 300ms; cand only color 150ms",
      },
      {
        key: "header > nav > a::after",
        kind: "missing-element",
        detail: "prod draws a 1px underline via ::after on hover; cand has none",
      },
    ],
  },
  {
    name: "ShelfProducts",
    scope: "page",
    viewport: "desktop",
    deltas: [
      { key: ".shelf .card", prop: "rect.width", prod: "260px", cand: "244px", d: -16 },
      { key: ".shelf .card img", prop: "object-fit", prod: "cover", cand: "contain", d: null },
      { key: ".shelf .card .price", prop: "font-weight", prod: "700", cand: "600", d: null },
      { key: ".shelf", prop: "column-gap", prod: "20px", cand: "16px", d: -4 },
      { key: ".shelf h2", prop: "font-size", prod: "22px", cand: "20px", d: -2 },
    ],
    motion: [
      {
        key: ".shelf .card",
        kind: "missing-transition",
        detail: "prod scales 1.03 on hover over 200ms; cand has no hover transform",
      },
    ],
  },
  {
    name: "Newsletter",
    scope: "page",
    viewport: "desktop",
    deltas: [{ key: ".newsletter input", prop: "height", prod: "48px", cand: "44px", d: -4 }],
    motion: [],
  },
  { name: "HeroBanner", scope: "page", viewport: "desktop", deltas: [], motion: [] },
  { name: "Footer", scope: "global", viewport: "desktop", deltas: [], motion: [] },
];

/** Dirty first — a clean component is not what anyone opened the diff for. */
export function dirtyFirst(list: ComponentBench[]): ComponentBench[] {
  return [...list].sort(
    (a, b) =>
      Number(a.deltas.length === 0) - Number(b.deltas.length === 0) ||
      b.deltas.length - a.deltas.length,
  );
}
