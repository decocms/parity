import type { VisualDiffSummary } from "../types/schema.ts";

/**
 * Why the visual module did not pixel-compare a page. One word per reason so the summary can say
 * "6 not compared (height differs: 4, not captured: 1, other: 1)" instead of leaving the reader to
 * guess whether those pages loaded. Reports from before `notComparedKind` count as `other`.
 */
export function notComparedSplit(vd: Pick<VisualDiffSummary, "results">): {
  heightDiffers: number;
  notCaptured: number;
  other: number;
} {
  const out = { heightDiffers: 0, notCaptured: 0, other: 0 };
  for (const r of vd.results) {
    if (r.verdict !== "failed") continue;
    if (r.notComparedKind === "height-differs") out.heightDiffers++;
    else if (r.notComparedKind === "not-captured") out.notCaptured++;
    else out.other++;
  }
  return out;
}

/** " (height differs: 4, not captured: 1, other: 1)", or "" when nothing is split. */
export function notComparedBreakdown(vd: Pick<VisualDiffSummary, "results">): string {
  const s = notComparedSplit(vd);
  const parts = [
    s.heightDiffers ? `height differs: ${s.heightDiffers}` : "",
    s.notCaptured ? `not captured: ${s.notCaptured}` : "",
    s.other ? `other: ${s.other}` : "",
  ].filter(Boolean);
  return parts.length ? ` (${parts.join(", ")})` : "";
}

/** "6 not compared (height differs: 4, not captured: 1, other: 1)" — empty when every page was compared. */
export function notComparedText(vd: Pick<VisualDiffSummary, "results" | "pagesFailed">): string {
  return vd.pagesFailed === 0 ? "" : `${vd.pagesFailed} not compared${notComparedBreakdown(vd)}`;
}
