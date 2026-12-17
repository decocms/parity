import type { WebVitals } from "../types/schema.ts";
import { TOLERANCES } from "../checks/tolerances.ts";

export interface VitalsThresholds {
  /** Multiplicative tolerance over prod value, e.g. 1.20 = cand may be 20% worse */
  lcp: number;
  fcp: number;
  ttfb: number;
  inp: number;
  /** Absolute tolerance for CLS */
  clsAbsolute: number;
  /**
   * Smallest absolute increase (ms) that can count as a regression. A ratio
   * breach under this floor passes — the ratio and the floor must both trip.
   */
  minDeltaMs: { lcp: number; fcp: number; ttfb: number; inp: number };
  /** Upper bound of the web.dev "good" band — a cand at or under it never regresses. */
  good: { lcp: number; fcp: number; ttfb: number; inp: number; cls: number };
}

/**
 * Why a regression needs more than the ratio. Measured on www.oficina.com vs
 * oficina-reserva.deco.site — the SAME deployment — over 43 mobile page pairs
 * from 13 runs (warmed, single-sample): the ratio-only check flagged 24/43
 * pairs as "cand regressed" and, re-scored with prod and cand swapped, 26/43
 * as "prod regressed". A detector that fires about equally both ways is
 * measuring noise. `scripts/vitals-swap.ts` reproduces that on any report.
 *
 * Two guards, both required to call a regression on top of the ratio:
 *
 * 1. An absolute floor per metric. A pure ratio scales the tolerance with the
 *    baseline, so a fast page gets less tolerance than one sample's jitter:
 *    TTFB 17.8 → 22.3ms is +25% and 4.5ms of network noise. The floors are a
 *    fraction of each web.dev "good" budget — TTFB 100ms (~1/8 of 800ms),
 *    FCP/LCP 200ms (~1/10 of 1.8s/2.5s), INP 50ms (1/4 of 200ms) — the
 *    smallest change a user could plausibly feel. On the data above they
 *    alone only took the swap test to 18/22 of 43: same-page jitter there is
 *    FCP |Δ| p50 276ms / p90 2.4s and LCP p50 560ms / p90 2.8s.
 *
 * 2. cand must leave the web.dev "good" band. Same-deployment pairs swung
 *    2–2.6× *inside* the band (FCP 616 → 1600ms, LCP 612 → 1536ms; CLS flips
 *    between 0 and 0.067 on the same page), so with single samples — flow
 *    pages are never repeated by `--runs` — an in-band delta is
 *    indistinguishable from noise, and a page that stays "good" is not one a
 *    user or Core Web Vitals would call regressed. With both guards the swap
 *    test reads 7/43 vs 8/43; what remains are multi-second single-sample
 *    swings (TTFB 249 → 12179ms) that only repeat sampling can separate.
 */
const MIN_DELTA_MS = {
  lcp: TOLERANCES.vitals.minDeltaLcpMs.value,
  fcp: TOLERANCES.vitals.minDeltaFcpMs.value,
  ttfb: TOLERANCES.vitals.minDeltaTtfbMs.value,
  inp: TOLERANCES.vitals.minDeltaInpMs.value,
} as const;

export const DEFAULT_THRESHOLDS: VitalsThresholds = {
  lcp: TOLERANCES.vitals.lcpRatio.value,
  fcp: TOLERANCES.vitals.fcpRatio.value,
  ttfb: TOLERANCES.vitals.ttfbRatio.value,
  inp: TOLERANCES.vitals.inpRatio.value,
  clsAbsolute: TOLERANCES.vitals.clsAbsolute.value,
  minDeltaMs: MIN_DELTA_MS,
  good: {
    lcp: TOLERANCES.vitals.goodLcpMs.value,
    fcp: TOLERANCES.vitals.goodFcpMs.value,
    ttfb: TOLERANCES.vitals.goodTtfbMs.value,
    inp: TOLERANCES.vitals.goodInpMs.value,
    cls: TOLERANCES.vitals.goodCls.value,
  },
};

export interface VitalDelta {
  prod: number | null;
  cand: number | null;
  delta: number | null;
  deltaPct: number | null;
  passed: boolean;
  reason?: string;
  /**
   * The metric could not be judged (additive). `passed: true` here means "nothing to report", not
   * "compared and fine" — consumers that count judged units must not count it.
   */
  inconclusive?: boolean;
}

export interface VitalsDiff {
  lcp: VitalDelta;
  cls: VitalDelta;
  fcp: VitalDelta;
  ttfb: VitalDelta;
  inp: VitalDelta;
  anyFailed: boolean;
}

/**
 * `prod`/`cand` are `PageCapture.vitals` — a single sample by default, or
 * the per-metric median across `--runs` repeats when the capture opted
 * into repeat sampling (issue #179). Comparing against the median instead
 * of one navigation's raw numbers shrinks the run-to-run jitter false
 * positives documented as the "prod-vs-prod noise floor".
 */
export function diffVitals(
  prod: WebVitals,
  cand: WebVitals,
  thresholds: VitalsThresholds = DEFAULT_THRESHOLDS,
): VitalsDiff {
  const ratio = (k: "lcp" | "fcp" | "ttfb" | "inp") =>
    compareRatio(prod[k], cand[k], thresholds[k], thresholds.minDeltaMs[k], thresholds.good[k], k);
  const lcp = ratio("lcp");
  const fcp = ratio("fcp");
  // A cache-served document reads ~1ms (#498 labels it `ttfbCached`): on either side it is not a
  // server time, so prod-cached would flag a healthy cand and cand-cached would hide a slow one.
  // Not comparable is said out loud, never a pass.
  const ttfb: VitalDelta =
    prod.ttfbCached || cand.ttfbCached
      ? {
          prod: prod.ttfb,
          cand: cand.ttfb,
          delta: null,
          deltaPct: null,
          passed: true,
          inconclusive: true,
          reason: `ttfb: served from the browser cache on ${prod.ttfbCached && cand.ttfbCached ? "both sides" : prod.ttfbCached ? "prod" : "cand"}; not a server time, not compared`,
        }
      : ratio("ttfb");
  const inp = ratio("inp");
  const cls = compareAbsolute(
    prod.cls,
    cand.cls,
    thresholds.clsAbsolute,
    thresholds.good.cls,
    "cls",
  );
  const anyFailed = [lcp, fcp, ttfb, inp, cls].some((d) => !d.passed);
  return { lcp, fcp, ttfb, inp, cls, anyFailed };
}

function compareRatio(
  prod: number | null,
  cand: number | null,
  maxRatio: number,
  minDelta: number,
  good: number,
  name: string,
): VitalDelta {
  if (prod == null || cand == null) {
    return {
      prod,
      cand,
      delta: null,
      deltaPct: null,
      passed: true,
      reason: `${name}: missing measurement`,
    };
  }
  const delta = cand - prod;
  const ratio = prod > 0 ? cand / prod : 1;
  const deltaPct = prod > 0 ? (delta / prod) * 100 : 0;
  const passed = ratio <= maxRatio || delta < minDelta || cand <= good;
  return {
    prod,
    cand,
    delta,
    deltaPct,
    passed,
    reason: passed
      ? undefined
      : `${name} ratio ${ratio.toFixed(2)} > ${maxRatio}, +${delta.toFixed(0)}ms ≥ ${minDelta}ms, above good ${good}ms`,
  };
}

function compareAbsolute(
  prod: number | null,
  cand: number | null,
  maxAbsoluteIncrease: number,
  good: number,
  name: string,
): VitalDelta {
  if (prod == null || cand == null) {
    return {
      prod,
      cand,
      delta: null,
      deltaPct: null,
      passed: true,
      reason: `${name}: missing measurement`,
    };
  }
  const delta = cand - prod;
  const passed = delta <= maxAbsoluteIncrease || cand <= good;
  return {
    prod,
    cand,
    delta,
    deltaPct: prod > 0 ? (delta / prod) * 100 : null,
    passed,
    reason: passed
      ? undefined
      : `${name} delta ${delta.toFixed(3)} > ${maxAbsoluteIncrease}, above good ${good}`,
  };
}
