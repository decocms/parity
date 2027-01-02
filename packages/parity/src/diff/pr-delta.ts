import type { HeatmapVerdict, HeatmapViewportResult } from "../commands/heatmap.ts";
import type { BoxDelta } from "./box-tree.ts";
import { type HotspotFinding, SUBPIXEL_PX } from "./hotspot-findings.ts";

/**
 * What a PR introduced, as opposed to what main already differs on (#533).
 *
 * The QA gate measured the PR's preview against prod, so a correct PR failed on a theme colour and
 * mirrored `space-x` margins that were already on the base branch. `--base <url>` also measures the
 * base branch's preview against prod, and a finding counts against the PR only when the base does
 * not already carry it. Prod stays the reference for "is the page right" (the absolute verdict,
 * kept next to the delta); the delta only answers "whose is this difference".
 */
export interface ViewportDelta {
  verdict: HeatmapVerdict;
  reason: string;
  introduced: HotspotFinding[];
  /** Cand findings the base already had: reported as a count, never blamed on the PR. */
  preExisting: number;
}

/**
 * Identity of a finding across two captures. Hotspot boxes shift when the layout moves, so the
 * element and the property decide it; a finding with no node falls back to its type and a coarse
 * grid cell of its box, so a 3px drift is the same finding and a different region is not.
 */
export function findingKey(f: HotspotFinding): string {
  const n = f.nodes[0];
  if (n)
    return `${f.type}|${n.key}|${n.deltas
      .map((d) => d.prop)
      .sort()
      .join(",")}`;
  const b = f.hotspot;
  return `${f.type}|@${Math.round(b.x / 50)},${Math.round(b.y / 50)}`;
}

const placeOf = (d: BoxDelta) => `${d.key}|${d.prop}`;
const claimsOf = (f: HotspotFinding): BoxDelta[] => [
  ...(f.nodes[0]?.deltas ?? []),
  ...(f.because ? [f.because] : []),
];

/**
 * Did the base already have this difference? By `findingKey`, or when the base had every property it names on that
 * element, among others: a block put back in its place keeps the 1px edge that a bigger difference held before, and
 * that edge is not the PR's. A length now further from prod than it was on the base is the PR's, whatever its key.
 */
function carriedBy(base: readonly HotspotFinding[]): (f: HotspotFinding) => boolean {
  const keys = new Set(base.map(findingKey));
  const was = new Map<string, number>();
  for (const d of base.flatMap((f) => [...f.nodes.flatMap((n) => n.deltas), ...claimsOf(f)]))
    was.set(placeOf(d), Math.max(was.get(placeOf(d)) ?? 0, Math.abs(d.deltaPx ?? 0)));
  return (f) => {
    const claims = claimsOf(f);
    const further = claims.some((d) => {
      const before = was.get(placeOf(d));
      return before !== undefined && Math.abs(d.deltaPx ?? 0) - before >= SUBPIXEL_PX;
    });
    if (further) return false;
    return keys.has(findingKey(f)) || (claims.length > 0 && claims.every((d) => was.has(placeOf(d))));
  };
}

/** Does the component start, or end, further from prod's place than it did on the base? */
function pushed(base: HeatmapViewportResult, cand: HeatmapViewportResult): boolean {
  const [b, c] = [base.placement, cand.placement];
  if (!b || !c?.judged.length) return false;
  return (["x", "width"] as const).some(
    (k) => Math.abs(c.cand[k] - c.prod[k]) - Math.abs(b.cand[k] - b.prod[k]) >= SUBPIXEL_PX,
  );
}

/** The one `identical` that means the page matches production; any other means the PR introduced nothing. */
export const MATCHES_PROD = "cand matches prod";

/** Why an `identical` viewport is not a match with prod; null = it is one. Whoever merges must be able to read it. */
export const notHeldToProd = (v: { verdict: string; reason?: string | null }): string | null =>
  v.verdict === "identical" && v.reason && v.reason !== MATCHES_PROD ? v.reason : null;

export function viewportDelta(
  base: HeatmapViewportResult,
  cand: HeatmapViewportResult,
  /** Base and cand were both read, have a size prod does not, and are the same picture (`samePicture`). */
  same = false,
): ViewportDelta {
  const none = { introduced: [], preExisting: 0 };
  // A page that was already taller than prod cannot be compared with it, but a PR that left every pixel of it
  // alone introduced nothing: refusing it for the base's height sent a fix of the page's title back twice.
  if (same)
    return {
      verdict: "identical",
      reason: `cand and base are the same picture, and neither could be compared with prod: ${cand.reason ?? "no reason given"} (already on base, not blamed on the PR)`,
      ...none,
    };
  if (cand.verdict === "inconclusive")
    return {
      verdict: "inconclusive",
      reason: `cand: ${cand.reason ?? "could not be compared"}`,
      ...none,
    };
  if (cand.verdict === "identical")
    return { verdict: "identical", reason: MATCHES_PROD, ...none };
  // cand differs from prod. Without a readable base there is nothing to subtract: say so, never
  // guess either way.
  if (base.verdict === "inconclusive")
    return {
      verdict: "inconclusive",
      reason: `cannot tell what the PR introduced, base was not comparable: ${base.reason ?? "no reason given"}`,
      ...none,
    };
  if (base.verdict === "identical")
    return {
      verdict: "differs",
      reason: "base matches prod, cand does not: introduced by the PR",
      introduced: cand.findings,
      preExisting: 0,
    };
  const carried = carriedBy(base.findings);
  const introduced = cand.findings.filter((f) => !carried(f));
  const preExisting = cand.findings.length - introduced.length;
  // The crops alone cannot show it, so no finding does either.
  if (pushed(base, cand))
    return {
      verdict: "differs",
      reason: `the component is further from prod's place than on base: ${cand.placement?.judged.join("; ")}`,
      introduced,
      preExisting,
    };
  // Both differ. A pixel diff that yielded no findings cannot be attributed to anything, so it
  // cannot be called pre-existing either.
  if (cand.findings.length === 0)
    return {
      verdict: "inconclusive",
      reason: "cand differs but no finding names it, so it cannot be compared with base's",
      ...none,
    };
  return introduced.length > 0
    ? {
        verdict: "differs",
        reason: `${introduced.length} new finding(s) vs base (${preExisting} already on base)`,
        introduced,
        preExisting,
      }
    : {
        verdict: "identical",
        reason: `no new finding vs base (${preExisting} already on base, not blamed on the PR)`,
        introduced,
        preExisting,
      };
}
