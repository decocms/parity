import { describe, expect, it } from "vitest";
import {
  type StepTiming,
  aggregatePaginationSteps,
  aggregatePaginationTotal,
  aggregatePhase,
  labelGotoFallback,
  median,
  noiseWarning,
  prefetchVerdict,
  sawSpeculativePrefetch,
} from "../../src/engine/benchmark.ts";
import { deltaTone, pctChange, speedup, speedupHeadline } from "../../src/report/benchmark-html.ts";

// The benchmark's number-crunching is what the client-facing headline rests on
// ("X× mais rápido", the per-step deltas and their good/bad colour). If any of
// this drifts the report lies, so it gets a runnable check.

describe("median", () => {
  it("returns 0 for empty / all-non-finite", () => {
    expect(median([])).toBe(0);
    expect(median([Number.NaN, Number.POSITIVE_INFINITY])).toBe(0);
  });
  it("picks the middle of an odd-length set (unsorted input)", () => {
    expect(median([300, 100, 200])).toBe(200);
  });
  it("averages the two middles of an even-length set", () => {
    expect(median([100, 200, 300, 400])).toBe(250);
  });
  it("ignores non-finite samples", () => {
    expect(median([100, Number.NaN, 300])).toBe(200);
  });
});

describe("speedup", () => {
  it("is prod/cand", () => {
    expect(speedup(3000, 1000)).toBe(3);
  });
  it("is 0 when cand time is unknown (avoids divide-by-zero)", () => {
    expect(speedup(3000, 0)).toBe(0);
  });
});

describe("pctChange", () => {
  it("is negative when cand is faster", () => {
    expect(pctChange(1000, 600)).toBe("-40%");
  });
  it("is positive (with sign) when cand is slower", () => {
    expect(pctChange(1000, 1500)).toBe("+50%");
  });
  it("is a dash when a side is missing", () => {
    expect(pctChange(0, 500)).toBe("—");
  });
  it("keeps a decimal below 1% so a green cell never reads -0%", () => {
    expect(pctChange(1000, 997)).toBe("-0.3%");
    expect(pctChange(1000, 1003)).toBe("+0.3%");
  });
});

// #408 — a step that hit the cap must not be reported as a passing measurement,
// and one lucky sample among several timeouts must not launder the whole phase
// to `ok: true`. See engine/benchmark.ts aggregatePhase / waitReady / navigateWithHover.

function sample(ms: number, ok: boolean, note?: string): StepTiming {
  return { step: "pdp-entry", ms, ok, note };
}

describe("aggregatePhase", () => {
  it("is ok when every sample is ok", () => {
    const agg = aggregatePhase("pdp-entry", [sample(200, true), sample(210, true)]);
    expect(agg.ok).toBe(true);
  });

  it("is NOT ok when only one of three samples passed — `some` used to launder this to ok:true", () => {
    const agg = aggregatePhase("pdp-entry", [
      sample(180, true),
      sample(12_000, false, "cap"),
      sample(12_000, false, "cap"),
    ]);
    expect(agg.ok).toBe(false);
    // The median is still dominated by the two capped samples — the report
    // must not present that number as trustworthy.
    expect(agg.ms).toBe(12_000);
  });

  it("surfaces a failing sample's note over an unrelated ok sample's note", () => {
    const agg = aggregatePhase("pdp-entry", [
      sample(180, true, "produto sem variante de cor — etapa não aplicável"),
      sample(12_000, false, "atingiu o cap de espera"),
    ]);
    expect(agg.note).toBe("atingiu o cap de espera");
  });

  it("an empty sample set is not ok (nothing was measured)", () => {
    expect(aggregatePhase("pdp-entry", []).ok).toBe(false);
  });

  it("is prefetched only when EVERY hop was — the median may be a cold sample (#259)", () => {
    const warm = { ...sample(150, true), prefetched: true };
    const cold = { ...sample(1_400, true), prefetched: false };
    expect(aggregatePhase("pdp-entry", [warm, warm]).prefetched).toBe(true);
    expect(aggregatePhase("pdp-entry", [warm, cold, cold]).prefetched).toBe(false);
  });

  it("an unobserved pass makes the phase unknown — never a 'no prefetch' claim", () => {
    const cold = { ...sample(1_400, true), prefetched: false };
    const unseen = { ...sample(1_400, true), prefetched: "unknown" as const };
    const warm = { ...sample(150, true), prefetched: true };
    expect(aggregatePhase("pdp-entry", [cold, unseen]).prefetched).toBe("unknown");
    expect(aggregatePhase("pdp-entry", [warm, unseen]).prefetched).toBe("unknown");
    expect(aggregatePhase("pdp-entry", [cold, cold]).prefetched).toBe(false);
  });

  it("leaves prefetched absent on steps that are not link-click hops", () => {
    expect("prefetched" in aggregatePhase("home-load", [sample(900, true)])).toBe(false);
  });
});

describe("sawSpeculativePrefetch", () => {
  const target = "https://site.example/blog";

  it("sees a speculation-rules prefetch of the target", () => {
    expect(
      sawSpeculativePrefetch(
        [{ url: "https://site.example/blog", headers: { "sec-purpose": "prefetch" } }],
        target,
      ),
    ).toBe(true);
  });

  it("sees a prerender (Sec-Purpose: prefetch;prerender), any header case", () => {
    expect(
      sawSpeculativePrefetch(
        [{ url: "https://site.example/blog", headers: { "Sec-Purpose": "prefetch;prerender" } }],
        target,
      ),
    ).toBe(true);
  });

  it("false positive guard: ordinary requests to the target carry no Sec-Purpose", () => {
    expect(
      sawSpeculativePrefetch(
        [
          { url: "https://site.example/blog", headers: { accept: "text/html" } },
          { url: "https://site.example/blog?_data=1", headers: {} },
        ],
        target,
      ),
    ).toBe(false);
  });

  it("a prefetch of ANOTHER page does not count for this hop", () => {
    expect(
      sawSpeculativePrefetch(
        [{ url: "https://site.example/sobre", headers: { "sec-purpose": "prefetch" } }],
        target,
      ),
    ).toBe(false);
  });

  it("no requests at all is not a prefetch", () => {
    expect(sawSpeculativePrefetch([], target)).toBe(false);
  });
});

describe("prefetchVerdict", () => {
  const target = "https://site.example/blog";
  const docStart = 10_000;
  const clickAt = 15_000;
  const hit = (at: number, url = target) => ({ url, headers: { "sec-purpose": "prefetch" }, at });

  it("counts a prefetch fired at page load, long BEFORE the hover (eager/immediate rule)", () => {
    const tracker = { since: 0, hits: [hit(docStart + 50)] };
    expect(prefetchVerdict(tracker, target, docStart, clickAt)).toBe(true);
  });

  it("is false only when the whole window was observed and nothing prefetched the target", () => {
    const tracker = { since: 0, hits: [hit(docStart + 50, "https://site.example/sobre")] };
    expect(prefetchVerdict(tracker, target, docStart, clickAt)).toBe(false);
  });

  it("ignores a prefetch from a previous document and one issued after the click", () => {
    const tracker = { since: 0, hits: [hit(docStart - 5_000), hit(clickAt + 10)] };
    expect(prefetchVerdict(tracker, target, docStart, clickAt)).toBe(false);
  });

  it("is unknown with no listener, an unreadable document start, or a late listener", () => {
    expect(prefetchVerdict(undefined, target, docStart, clickAt)).toBe("unknown");
    expect(prefetchVerdict({ since: 0, hits: [] }, target, undefined, clickAt)).toBe("unknown");
    expect(prefetchVerdict({ since: docStart + 1, hits: [] }, target, docStart, clickAt)).toBe(
      "unknown",
    );
  });
});

describe("labelGotoFallback", () => {
  it("labels a goto-measured hop, keeping the existing note", () => {
    expect(labelGotoFallback("/blog", true)).toMatch(/^\/blog — medido via goto/);
    expect(labelGotoFallback(undefined, true)).toMatch(/^medido via goto/);
  });

  it("leaves a real click hop untouched", () => {
    expect(labelGotoFallback("/blog", false)).toBe("/blog");
    expect(labelGotoFallback(undefined, false)).toBeUndefined();
  });
});

describe("aggregatePaginationTotal / aggregatePaginationSteps", () => {
  const pass = (scrolls: StepTiming[]) => ({
    home: sample(0, true),
    homeToPlp: sample(0, true),
    pagination: scrolls,
    pdp: sample(0, true),
    shelf: sample(0, true),
    variant: sample(0, true),
    screenshots: {},
  });

  it("total is not ok when one of several passes capped on a scroll", () => {
    const measured = [
      pass([{ step: "pagination-1", ms: 800, ok: true }]),
      pass([{ step: "pagination-1", ms: 5_000, ok: false, note: "cap" }]),
    ];
    expect(aggregatePaginationTotal(measured).ok).toBe(false);
  });

  it("per-index step is not ok when any pass's sample at that index failed", () => {
    const measured = [
      pass([{ step: "pagination-1", ms: 800, ok: true }]),
      pass([{ step: "pagination-1", ms: 5_000, ok: false, note: "cap" }]),
    ];
    expect(aggregatePaginationSteps(measured)[0]?.ok).toBe(false);
  });
});

describe("speedupHeadline", () => {
  it("is reliable and matches speedup() when both sides measured cleanly", () => {
    const prod = { totalMs: 3000, inconclusive: false };
    const cand = { totalMs: 1000, inconclusive: false };
    const head = speedupHeadline(prod, cand);
    expect(head.reliable).toBe(true);
    expect(head.value).toBe(speedup(prod.totalMs, cand.totalMs));
  });

  it("is NOT reliable when the prod side hit a cap — a bare multiplier would be a lie", () => {
    // Mirrors the farmrio.com.br incident: prod's total is inflated by two
    // 12s timeouts, which is exactly what made 7.8x print instead of ~1x.
    const prod = { totalMs: 48_056, inconclusive: true };
    const cand = { totalMs: 6_162, inconclusive: false };
    const head = speedupHeadline(prod, cand);
    expect(head.reliable).toBe(false);
  });

  it("is NOT reliable when the cand side is inconclusive, even if prod is clean", () => {
    const head = speedupHeadline(
      { totalMs: 3000, inconclusive: false },
      { totalMs: 1000, inconclusive: true },
    );
    expect(head.reliable).toBe(false);
  });
});

describe("deltaTone", () => {
  const GREEN = "#8caa25";
  const RED = "#d43d3d";
  it("greens a meaningfully faster candidate", () => {
    expect(deltaTone(1000, 500)).toBe(GREEN);
  });
  it("reds a meaningfully slower candidate", () => {
    expect(deltaTone(1000, 1200)).toBe(RED);
  });
  it("greens a win however small — a win is never yellow", () => {
    expect(deltaTone(1000, 999)).toBe(GREEN);
    expect(deltaTone(1000, 980)).toBe(GREEN);
  });
  it("yellows a small loss, reds a meaningful one", () => {
    expect(deltaTone(1000, 1020)).not.toBe(GREEN);
    expect(deltaTone(1000, 1020)).not.toBe(RED);
  });
  it("stays neutral for a roughly-even result", () => {
    expect(deltaTone(1000, 1000)).not.toBe(GREEN);
    expect(deltaTone(1000, 1000)).not.toBe(RED);
  });
});

describe("spread (#274)", () => {
  it("aggregatePhase carries min/max/sample count next to the median", () => {
    const agg = aggregatePhase("home-to-plp", [
      sample(7_140, true),
      sample(11_960, true),
      sample(7_300, true),
    ]);
    expect(agg.ms).toBe(7_300);
    expect(agg.spread).toEqual({ minMs: 7_140, maxMs: 11_960, samples: 3 });
  });

  it("pagination total spreads over per-pass sums, per-index over that index", () => {
    const pass = (a: number, b: number) => ({
      home: sample(0, true),
      homeToPlp: sample(0, true),
      pagination: [
        { step: "pagination-1", ms: a, ok: true },
        { step: "pagination-2", ms: b, ok: true },
      ],
      pdp: sample(0, true),
      shelf: sample(0, true),
      variant: sample(0, true),
      screenshots: {},
    });
    const measured = [pass(1_000, 2_000), pass(3_000, 500)];
    expect(aggregatePaginationTotal(measured).spread).toEqual({
      minMs: 3_000,
      maxMs: 3_500,
      samples: 2,
    });
    expect(aggregatePaginationSteps(measured)[0]?.spread).toEqual({
      minMs: 1_000,
      maxMs: 3_000,
      samples: 2,
    });
  });

  it("no samples → no spread (never a zero-width 'clean' range)", () => {
    expect(aggregatePhase("pdp-entry", []).spread).toBeUndefined();
  });
});

describe("noiseWarning (#274)", () => {
  const step = (ms: number, min: number, max: number, samples = 3, ok = true): StepTiming => ({
    step: "home-to-plp",
    ms,
    ok,
    spread: { minMs: min, maxMs: max, samples },
  });

  it("warns when prod's own spread is wider than the prod↔cand delta (the farmrio case)", () => {
    // prod 7.1s–12s across passes, median 7.3s; cand 6.8s → a 0.5s "win" inside ~4.8s of noise.
    const w = noiseWarning(step(7_300, 7_140, 11_960), step(6_780, 6_700, 6_900));
    expect(w).toEqual({ side: "prod", noiseMs: 4_820, deltaMs: 520 });
  });

  it("names cand when cand is the noisier side", () => {
    expect(noiseWarning(step(2_000, 1_950, 2_050), step(2_300, 1_500, 4_100))?.side).toBe("cand");
  });

  it("false positive: tight spread on both sides + big delta → no warning", () => {
    expect(noiseWarning(step(7_300, 7_200, 7_400), step(2_000, 1_950, 2_100))).toBeNull();
  });

  it("refuses to judge with fewer than 2 passes (min === max says nothing about noise)", () => {
    expect(noiseWarning(step(7_300, 7_300, 7_300, 1), step(7_250, 7_250, 7_250, 1))).toBeNull();
  });

  it("stays out of failed steps (already flagged as errors) and missing sides", () => {
    expect(
      noiseWarning(step(7_300, 5_000, 12_000, 3, false), step(7_000, 6_900, 7_100)),
    ).toBeNull();
    expect(noiseWarning(undefined, step(7_000, 6_900, 7_100))).toBeNull();
  });
});
