import type { PageCapture } from "../../types/schema.ts";
import type { PagePair } from "./pairing.ts";

/**
 * A page that appends content as it is scrolled has no total to compare: its height, element
 * counts and request volume are the number of batches that landed, and the capture stopped it at a
 * budget (`engine/scroll-growth.ts`). A capture without `scrollGrowth` (older recording, not
 * scrolled) is treated as bounded: absence is "not measured", and judging it as before is the
 * behaviour it was recorded under.
 */
export function appendsOnScroll(cap: PageCapture): boolean {
  return cap.scrollGrowth?.grew === true;
}

export function pairIsUnbounded(pair: Pick<PagePair, "prod" | "cand">): boolean {
  return appendsOnScroll(pair.prod) || appendsOnScroll(pair.cand);
}

export const UNBOUNDED_NOTE =
  "the page appends content as it is scrolled (the capture stops at a fixed number of batches), so counts and heights measure how many batches landed, not the migration";
