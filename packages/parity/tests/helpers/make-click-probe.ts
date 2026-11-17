import type { ClickProbe, ClickProbePoint } from "../../src/types/schema.ts";

/** A page point that is plain content: no overlay, paints, takes clicks. */
export function contentPoint(over: Partial<ClickProbePoint> = {}): ClickProbePoint {
  return {
    x: 0,
    y: 0,
    hit: "div.content",
    pointerEvents: "auto",
    paints: true,
    overlay: null,
    under: null,
    underInteractive: null,
    ...over,
  };
}

type Overlay = NonNullable<ClickProbePoint["overlay"]>;

/** A point whose hit sits in `overlay`, with page content beneath it. */
export function overlayPoint(
  overlay: Partial<Overlay> & { paints?: boolean; pointerEvents?: string } = {},
): ClickProbePoint {
  const { paints = false, pointerEvents = "auto", ...o } = overlay;
  return contentPoint({
    hit: "div.layer",
    paints,
    pointerEvents,
    overlay: { selector: "div#layer", kind: "fixed", coverage: 1, ...o },
    under: "main",
    underInteractive: 'a[href] "Shoes"',
  });
}

/** 25-point probe: the first `n` points come from `make`, the rest are plain content. */
export function makeClickProbe(n: number, make: () => ClickProbePoint): ClickProbe {
  return {
    viewportWidth: 1000,
    viewportHeight: 1000,
    points: Array.from({ length: 25 }, (_, i) => (i < n ? make() : contentPoint())),
  };
}
