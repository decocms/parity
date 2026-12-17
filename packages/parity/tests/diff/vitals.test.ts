import { describe, expect, it } from "vitest";
import { DEFAULT_THRESHOLDS, diffVitals } from "../../src/diff/vitals.ts";

describe("diffVitals", () => {
  it("passa quando cand está dentro do threshold", () => {
    const d = diffVitals(
      { lcp: 2000, cls: 0.05, fcp: 1000, ttfb: 200, inp: 100 },
      { lcp: 2200, cls: 0.05, fcp: 1100, ttfb: 210, inp: 110 },
    );
    expect(d.anyFailed).toBe(false);
  });

  it("falha quando LCP cresce mais que 20% e sai da faixa good (1.8s → 3.2s)", () => {
    const d = diffVitals(
      { lcp: 1800, cls: 0, fcp: 500, ttfb: 100, inp: 50 },
      { lcp: 3200, cls: 0, fcp: 500, ttfb: 100, inp: 50 },
    );
    expect(d.lcp.passed).toBe(false);
    expect(d.anyFailed).toBe(true);
  });

  it("falha quando CLS cresce mais que 0.05 absoluto e sai da faixa good (0.02 → 0.15)", () => {
    const d = diffVitals(
      { lcp: 1000, cls: 0.02, fcp: 500, ttfb: 100, inp: 50 },
      { lcp: 1000, cls: 0.15, fcp: 500, ttfb: 100, inp: 50 },
    );
    expect(d.cls.passed).toBe(false);
  });

  it("tolera quando uma das medidas é null (não bloqueia)", () => {
    const d = diffVitals(
      { lcp: null, cls: null, fcp: null, ttfb: null, inp: null },
      { lcp: 10_000, cls: 1, fcp: 5000, ttfb: 1000, inp: 1000 },
    );
    expect(d.anyFailed).toBe(false);
  });

  it("aceita thresholds customizados", () => {
    const d = diffVitals(
      { lcp: 2200, cls: 0, fcp: 500, ttfb: 100, inp: 50 },
      { lcp: 3400, cls: 0, fcp: 500, ttfb: 100, inp: 50 },
      { ...DEFAULT_THRESHOLDS, lcp: 1.6 },
    );
    // Fails under the defaults, so the pass is the custom ratio's doing.
    expect(
      diffVitals(
        { lcp: 2200, cls: 0, fcp: 500, ttfb: 100, inp: 50 },
        { lcp: 3400, cls: 0, fcp: 500, ttfb: 100, inp: 50 },
      ).lcp.passed,
    ).toBe(false);
    expect(d.lcp.passed).toBe(true);
  });

  // Same-deployment noise measured on oficina.com vs oficina-reserva.deco.site
  // (see the comment on DEFAULT_THRESHOLDS): ratio breaches, none a regression.
  const base = { lcp: 1000, cls: 0, fcp: 500, ttfb: 100, inp: 50 };
  const noise: Array<[string, Partial<typeof base>, Partial<typeof base>]> = [
    ["TTFB 17.8 → 22.3ms (+25%, under the 100ms floor)", { ttfb: 17.8 }, { ttfb: 22.3 }],
    ["TTFB 47 → 53ms (+13%, under the 100ms floor)", { ttfb: 47 }, { ttfb: 53 }],
    ["FCP 616 → 1600ms (2.6x, still good)", { fcp: 616 }, { fcp: 1600 }],
    ["LCP 612 → 1536ms (2.5x, still good)", { lcp: 612 }, { lcp: 1536 }],
    ["CLS 0.02 → 0.04 (under 0.05)", { cls: 0.02 }, { cls: 0.04 }],
    ["CLS 0 → 0.067 (over 0.05, still good)", { cls: 0 }, { cls: 0.067 }],
    ["INP 40 → 80ms (2x, under the 50ms floor)", { inp: 40 }, { inp: 80 }],
  ];

  it("has noise fixtures to check", () => {
    expect(noise.length).toBeGreaterThan(0);
  });

  it.each(noise)("não acusa regressão em ruído: %s", (_label, prod, cand) => {
    const d = diffVitals({ ...base, ...prod }, { ...base, ...cand });
    expect(d.anyFailed).toBe(false);
  });

  it("acusa TTFB que sai da faixa good com delta acima do piso", () => {
    const d = diffVitals({ ...base, ttfb: 400 }, { ...base, ttfb: 1200 });
    expect(d.ttfb.passed).toBe(false);
  });
});

describe("diffVitals ttfbCached (#190)", () => {
  const v = (ttfb: number, ttfbCached?: boolean) => ({
    lcp: 1000,
    cls: 0,
    fcp: 800,
    ttfb,
    inp: null,
    ...(ttfbCached ? { ttfbCached } : {}),
  });

  it("a cache-served prod TTFB does not flag a healthy cand (false positive)", () => {
    const d = diffVitals(v(1, true), v(900));
    expect(d.ttfb.passed).toBe(true);
    expect(d.ttfb.inconclusive).toBe(true);
    expect(d.ttfb.reason).toMatch(/prod/);
    expect(d.anyFailed).toBe(false);
  });

  it("a cache-served cand TTFB is said to be not compared, not silently a pass", () => {
    const d = diffVitals(v(150), v(1, true));
    expect(d.ttfb.inconclusive).toBe(true);
    expect(d.ttfb.reason).toMatch(/cand/);
  });

  it("uncached TTFBs are still judged: a real regression still fails", () => {
    const d = diffVitals(v(150), v(3000));
    expect(d.ttfb.inconclusive).toBeUndefined();
    expect(d.ttfb.passed).toBe(false);
  });
});
