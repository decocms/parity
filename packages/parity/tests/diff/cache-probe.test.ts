import { describe, expect, it } from "vitest";
import {
  classifyCacheHeaders,
  entriesUntilEviction,
  estimateWarmFraction,
  hitRate,
  verdictForDecoration,
  verdictForSegmentation,
} from "../../src/diff/cache-probe.ts";

const headers = (map: Record<string, string>) => ({
  get: (name: string) => map[name.toLowerCase()] ?? null,
});

describe("classifyCacheHeaders", () => {
  it("reads the worker's own verdict", () => {
    expect(classifyCacheHeaders(headers({ "x-cache": "HIT" })).state).toBe("hit");
    expect(classifyCacheHeaders(headers({ "x-cache": "STALE-HIT" })).state).toBe("stale-hit");
    expect(classifyCacheHeaders(headers({ "x-cache": "MISS" })).state).toBe("miss");
  });

  // The distinction that matters: the page rendered fine, the worker chose not
  // to store it. Counting it as a miss sends someone tuning TTLs for nothing.
  it("separates a degraded bypass from an ordinary miss", () => {
    const o = classifyCacheHeaders(
      headers({ "x-cache": "BYPASS", "x-cache-reason": "degraded" }),
    );
    expect(o.state).toBe("bypass-degraded");
    expect(o.reason).toBe("degraded");
  });

  it("files other bypass reasons separately", () => {
    for (const reason of ["logged-in", "draft-preview", "matchers-override"]) {
      const o = classifyCacheHeaders(headers({ "x-cache": "BYPASS", "x-cache-reason": reason }));
      expect(o.state).toBe("bypass-other");
    }
  });

  it("does not guess when the header is absent", () => {
    expect(classifyCacheHeaders(headers({})).state).toBe("unknown");
  });

  it("carries the fields that identify the entry", () => {
    const o = classifyCacheHeaders(
      headers({
        "x-cache": "HIT",
        "x-cache-profile": "listing",
        "x-cache-segment": "desktop|r=SP",
        "x-cache-version": "24a0faa41125",
        age: "77",
        "x-deco-stored-at": "1788878272600",
      }),
    );
    expect(o).toMatchObject({
      profile: "listing",
      segment: "desktop|r=SP",
      version: "24a0faa41125",
      ageSec: 77,
      storedAt: 1788878272600,
    });
  });
});

describe("hitRate", () => {
  it("counts stale-hit as a hit", () => {
    expect(hitRate(["hit", "stale-hit", "miss", "miss"])).toBe(0.5);
  });

  it("keeps bypass out of the denominator", () => {
    // 1 hit / 1 miss = 50%. The three bypasses must not drag it to 20%.
    expect(hitRate(["hit", "miss", "bypass-degraded", "bypass-other", "bypass-degraded"])).toBe(0.5);
  });

  it("returns null rather than a confident zero when nothing was measurable", () => {
    expect(hitRate(["bypass-degraded", "unknown"])).toBeNull();
    expect(hitRate([])).toBeNull();
  });
});

describe("verdictForDecoration", () => {
  const solid = { baselineHitRate: 1, samples: 5, routesAffected: 3 };

  it("calls a real collapse a leak", () => {
    const r = verdictForDecoration({ ...solid, decoratedHitRate: 0 });
    expect(r.verdict).toBe("leak");
  });

  it("calls a shared entry ok", () => {
    expect(verdictForDecoration({ ...solid, decoratedHitRate: 1 }).verdict).toBe("ok");
  });

  // The false positive this whole command exists to avoid: during the manual
  // investigation, one cold-isolate sample looked exactly like a key leak.
  it("refuses to call a leak on a single route", () => {
    const r = verdictForDecoration({ ...solid, routesAffected: 1, decoratedHitRate: 0 });
    expect(r.verdict).toBe("inconclusive");
    expect(r.why).toMatch(/flaky route/);
  });

  it("refuses to read decorations when the baseline itself is unreliable", () => {
    const r = verdictForDecoration({ ...solid, baselineHitRate: 0.4, decoratedHitRate: 0 });
    expect(r.verdict).toBe("inconclusive");
    expect(r.why).toMatch(/baseline/);
  });

  it("voids the pass when the undecorated control also regressed", () => {
    const r = verdictForDecoration({ ...solid, decoratedHitRate: 0, baselineRepeatHitRate: 0.2 });
    expect(r.verdict).toBe("inconclusive");
    expect(r.why).toMatch(/control regressed/);
  });

  it("needs enough samples", () => {
    expect(verdictForDecoration({ ...solid, samples: 2, decoratedHitRate: 0 }).verdict).toBe(
      "inconclusive",
    );
  });

  it("does not force a verdict in the middle band", () => {
    expect(verdictForDecoration({ ...solid, decoratedHitRate: 0.5 }).verdict).toBe("inconclusive");
  });
});

describe("estimateWarmFraction", () => {
  it("splits a bimodal distribution", () => {
    // three memory reads, two upstream calls
    expect(estimateWarmFraction([100, 105, 95, 2100, 4500])).toBeCloseTo(0.6, 5);
  });

  it("treats a flat distribution as all warm", () => {
    expect(estimateWarmFraction([101, 98, 105, 92])).toBe(1);
  });

  it("returns null with no usable samples", () => {
    expect(estimateWarmFraction([])).toBeNull();
  });
});

describe("entriesUntilEviction", () => {
  it("divides the cap by the entry size", () => {
    expect(entriesUntilEviction(1024 * 1024, 32 * 1024 * 1024)).toBe(32);
  });

  it("guards nonsense input", () => {
    expect(entriesUntilEviction(0, 32)).toBeNull();
    expect(entriesUntilEviction(10, 0)).toBeNull();
  });
});

describe("verdictForSegmentation", () => {
  // Inverted expectation vs a query param: a separate mobile entry is CORRECT.
  it("accepts a separate mobile entry as correct", () => {
    const r = verdictForSegmentation({
      desktopSegment: "desktop",
      mobileSegment: "mobile",
      mobileHitRate: 1,
    });
    expect(r.verdict).toBe("segmented");
  });

  it("flags devices sharing one entry", () => {
    const r = verdictForSegmentation({
      desktopSegment: "desktop",
      mobileSegment: "desktop",
      mobileHitRate: 1,
    });
    expect(r.verdict).toBe("not-segmented");
    expect(r.why).toMatch(/share one entry/);
  });

  it("distinguishes segmented-but-not-surviving from not-segmented", () => {
    const r = verdictForSegmentation({
      desktopSegment: "desktop",
      mobileSegment: "mobile",
      mobileHitRate: 0.1,
    });
    expect(r.verdict).toBe("segmented-but-cold");
  });
});
