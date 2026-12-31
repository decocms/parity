/**
 * Cache-gap probing: classification and verdicts.
 *
 * Distinct from `diff/cache.ts`, which asks "is this asset cacheable by the
 * browser/CDN" from a rendered page's network log. This module asks a different
 * question — "does the worker's own cache actually HIT, and what breaks its
 * key" — from repeated direct requests and the deco worker's diagnostic headers.
 *
 * Everything here is pure so it can be unit-tested without network.
 */

import { TOLERANCES } from "../checks/tolerances.ts";
import { decoCacheStoredAtHeader } from "../engine/platforms/deco.ts";

/**
 * Outcome of one request against the worker's edge cache.
 *
 * `bypass-degraded` is deliberately NOT a miss: the worker rendered the page
 * fine and then refused to store it (a null PLP marks the page degraded). Those
 * routes need a different fix than a cold cache, so they are excluded from the
 * hit-rate denominator and reported on their own.
 */
export type CacheState =
  | "hit"
  | "stale-hit"
  | "miss"
  | "bypass-degraded"
  | "bypass-other"
  | "unknown";

export interface CacheObservation {
  state: CacheState;
  /** `x-cache-profile` — the worker's own view of the route kind. Ground truth. */
  profile: string | null;
  /** `x-cache-reason` — only set on BYPASS (degraded, logged-in, draft-preview…). */
  reason: string | null;
  /** `x-cache-segment` — device/salesChannel/region that keyed this entry. */
  segment: string | null;
  /** `x-cache-version` — per-deploy build hash. A change mid-run voids the run. */
  version: string | null;
  ageSec: number | null;
  /** `x-deco-stored-at`, epoch ms — proves whose entry we are reading. */
  storedAt: number | null;
}

/** Minimal shape shared by `Headers` and a plain lookup, so tests need no DOM. */
export interface HeaderLike {
  get(name: string): string | null | undefined;
}

function num(raw: string | null | undefined): number | null {
  if (raw == null) return null;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) ? n : null;
}

function lower(raw: string | null | undefined): string | null {
  return raw == null ? null : raw.trim().toLowerCase();
}

export function classifyCacheHeaders(h: HeaderLike): CacheObservation {
  const xCache = lower(h.get("x-cache"));
  const reason = lower(h.get("x-cache-reason"));

  let state: CacheState;
  if (xCache === "hit") state = "hit";
  else if (xCache === "stale-hit") state = "stale-hit";
  else if (xCache === "miss") state = "miss";
  else if (xCache === "bypass") {
    state = reason === "degraded" ? "bypass-degraded" : "bypass-other";
  } else state = "unknown";

  return {
    state,
    profile: h.get("x-cache-profile")?.trim() || null,
    reason: reason || null,
    segment: h.get("x-cache-segment")?.trim() || null,
    version: h.get("x-cache-version")?.trim() || null,
    ageSec: num(h.get("age")),
    storedAt: num(h.get(decoCacheStoredAtHeader)),
  };
}

/**
 * Share of requests served from cache.
 *
 * Only `hit`/`stale-hit`/`miss` are counted. BYPASS states are a policy
 * decision by the worker, not a cache failure, and `unknown` means we could not
 * read the headers at all — folding either into the rate would quietly move the
 * number for reasons that have nothing to do with the cache key.
 *
 * Returns null when nothing was measurable, so callers can say "no data"
 * instead of reporting a confident 0%.
 */
export function hitRate(states: readonly CacheState[]): number | null {
  let hits = 0;
  let counted = 0;
  for (const s of states) {
    if (s === "hit" || s === "stale-hit") {
      hits++;
      counted++;
    } else if (s === "miss") counted++;
  }
  return counted === 0 ? null : hits / counted;
}

type DecorationVerdict = "leak" | "ok" | "inconclusive";

export interface DecorationInput {
  /** Hit rate of the undecorated URL, measured in the same pass. */
  baselineHitRate: number | null;
  decoratedHitRate: number | null;
  /** Measuring requests behind `decoratedHitRate` (priming excluded). */
  samples: number;
  /** Distinct routes showing the same collapse. One route is never enough. */
  routesAffected: number;
  /**
   * The undecorated URL re-measured DURING the differential pass. If this also
   * dropped, the worker was simply cold/noisy and no decoration verdict from
   * this pass can be trusted.
   */
  baselineRepeatHitRate?: number | null;
}

export interface DecorationResult {
  verdict: DecorationVerdict;
  why: string;
}

/** Baseline must be this reliable before a collapse means anything. */
const BASELINE_FLOOR = TOLERANCES.cache.probeBaselineFloor.value;
/** Below this, the decorated variant is considered collapsed. */
const COLLAPSE_CEILING = TOLERANCES.cache.probeCollapseCeiling.value;
/** At or above this, the decoration demonstrably shares the baseline entry. */
const OK_FLOOR = TOLERANCES.cache.probeOkFloor.value;
const MIN_SAMPLES = TOLERANCES.cache.probeMinSamples.value;
const MIN_ROUTES = TOLERANCES.cache.probeMinRoutes.value;

/**
 * Decide whether a decoration (a query param, a header) breaks the cache key.
 *
 * Biased hard toward `inconclusive`. A false "leak" sends someone hunting a bug
 * that does not exist — which is exactly what a single-sample probe produced
 * during the manual investigation this command automates.
 */
export function verdictForDecoration(input: DecorationInput): DecorationResult {
  const { baselineHitRate, decoratedHitRate, samples, routesAffected } = input;

  if (baselineHitRate == null || decoratedHitRate == null) {
    return { verdict: "inconclusive", why: "no measurable requests on one side" };
  }
  if (samples < MIN_SAMPLES) {
    return { verdict: "inconclusive", why: `only ${samples} samples (need ${MIN_SAMPLES})` };
  }
  if (baselineHitRate < BASELINE_FLOOR) {
    return {
      verdict: "inconclusive",
      why: `baseline itself only hits ${pct(baselineHitRate)} — fix the baseline before reading decorations`,
    };
  }
  const repeat = input.baselineRepeatHitRate;
  if (repeat != null && repeat < BASELINE_FLOOR) {
    return {
      verdict: "inconclusive",
      why: `undecorated control regressed to ${pct(repeat)} during the pass — run was noisy`,
    };
  }
  if (decoratedHitRate >= OK_FLOOR) {
    return { verdict: "ok", why: `shares the baseline entry (${pct(decoratedHitRate)})` };
  }
  if (decoratedHitRate <= COLLAPSE_CEILING) {
    if (routesAffected < MIN_ROUTES) {
      return {
        verdict: "inconclusive",
        why: `collapsed on only ${routesAffected} route (need ${MIN_ROUTES} to rule out a flaky route)`,
      };
    }
    return {
      verdict: "leak",
      why: `hit rate falls ${pct(baselineHitRate)} → ${pct(decoratedHitRate)} across ${routesAffected} routes`,
    };
  }
  return {
    verdict: "inconclusive",
    why: `hit rate ${pct(decoratedHitRate)} sits between the collapse and share thresholds`,
  };
}

function pct(v: number): string {
  return `${Math.round(v * 100)}%`;
}

/**
 * Fraction of samples that look served-from-memory.
 *
 * The loader cache exposes no header, so warmth has to be inferred from the
 * latency distribution: a warm read is bounded by the fastest observed sample,
 * a cold one pays the upstream round trip. The `+50ms` floor keeps sub-100ms
 * jitter from splitting an all-warm set.
 *
 * ponytail: fixed 2× + 50ms band, not a clustering algorithm. Good enough to
 * separate a ~100ms memory read from a ~2s VTEX call; swap for k-means only if
 * a real distribution turns out to be trimodal.
 */
export function estimateWarmFraction(durationsMs: readonly number[]): number | null {
  const valid = durationsMs.filter((d) => Number.isFinite(d) && d >= 0);
  if (valid.length === 0) return null;
  const min = Math.min(...valid);
  const threshold =
    min * TOLERANCES.cache.warmBandFactor.value + TOLERANCES.cache.warmBandOffsetMs.value;
  return valid.filter((d) => d <= threshold).length / valid.length;
}

/**
 * How many entries of this size fit before the byte-capped loader cache starts
 * evicting. The framework default is 32 MB (`DEFAULT_MAX_CACHE_BYTES` in
 * @decocms/blocks), overridable via `DECO_LOADER_CACHE_MAX_BYTES`.
 */
export function entriesUntilEviction(entryBytes: number, capBytes: number): number | null {
  if (!Number.isFinite(entryBytes) || entryBytes <= 0) return null;
  if (!Number.isFinite(capBytes) || capBytes <= 0) return null;
  return Math.floor(capBytes / entryBytes);
}

/**
 * Device segmentation check — inverted expectation relative to a query param.
 *
 * A mobile UA SHOULD produce its own cache entry; that is correct segmentation,
 * not a leak. The failure mode is the opposite one: identical segments across
 * devices means device is missing from the key and the two audiences are
 * contaminating each other's cache.
 */
export type SegmentationVerdict = "segmented" | "not-segmented" | "segmented-but-cold" | "unknown";

export function verdictForSegmentation(args: {
  desktopSegment: string | null;
  mobileSegment: string | null;
  mobileHitRate: number | null;
}): { verdict: SegmentationVerdict; why: string } {
  const { desktopSegment, mobileSegment, mobileHitRate } = args;
  if (!desktopSegment || !mobileSegment) {
    return { verdict: "unknown", why: "worker did not report x-cache-segment" };
  }
  if (desktopSegment === mobileSegment) {
    return {
      verdict: "not-segmented",
      why: `both devices key on "${desktopSegment}" — mobile and desktop share one entry`,
    };
  }
  if (mobileHitRate != null && mobileHitRate < OK_FLOOR) {
    return {
      verdict: "segmented-but-cold",
      why: `mobile keys separately ("${mobileSegment}") but only hits ${pct(mobileHitRate)} — its entries are not surviving`,
    };
  }
  return { verdict: "segmented", why: `mobile keys separately ("${mobileSegment}")` };
}
