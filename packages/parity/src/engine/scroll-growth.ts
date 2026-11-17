import { TOLERANCES } from "../checks/tolerances.ts";
import type { ScrollGrowth } from "../types/schema.ts";

const T = TOLERANCES.scrollGrowth;

/** One autoscroll tick: the document height read, and whether the tick scrolled to the bottom of the previous tick's document. */
export type ScrollRead = readonly [height: number, atBottom: boolean];

/**
 * Growth events across the ticks, in order. The first read is the baseline. A later tick is an
 * event when it scrolled to the bottom of the document as last measured AND the height rose by at
 * least `minGrowthViewportShare` of the viewport: content the scroll itself asked for, in whole
 * rows. A rise elsewhere (a shelf landing mid-page, an image settling) is not one. `scrollFullPage`
 * applies the same rule inline in the browser (it cannot import this) to decide when to stop, so
 * keep the two in step.
 */
export function countGrowthEvents(reads: readonly ScrollRead[], viewportPx: number): number {
  const min = viewportPx * T.minGrowthViewportShare.value;
  let events = 0;
  for (let i = 1; i < reads.length; i++) {
    const [h, atBottom] = reads[i] as ScrollRead;
    if (atBottom && h - (reads[i - 1] as ScrollRead)[0] >= min) events++;
  }
  return events;
}

/**
 * What a capture records about a page that may append content as it is scrolled. `stoppedBy`:
 * `cap` = the growth-event budget ended the scroll; `end` = the height stopped rising; `budget` =
 * the time budget ended it (timing-dependent, so never "the same point" as another capture).
 */
export function summarizeScrollGrowth(a: {
  reads: readonly ScrollRead[];
  viewportPx: number;
  initialHeight: number;
  finalHeight: number;
  steps: number;
  interactiveAtStop?: number;
  stoppedBy: ScrollGrowth["stoppedBy"];
  depthViewports?: number;
}): ScrollGrowth {
  const growthEvents = countGrowthEvents(a.reads, a.viewportPx);
  return {
    grew: growthEvents >= T.flagAfterEvents.value,
    initialHeight: a.initialHeight,
    finalHeight: a.finalHeight,
    steps: a.steps,
    growthEvents,
    ...(a.interactiveAtStop !== undefined ? { interactiveAtStop: a.interactiveAtStop } : {}),
    stoppedBy: a.stoppedBy,
    ...(a.depthViewports ? { depthViewports: a.depthViewports } : {}),
  };
}
