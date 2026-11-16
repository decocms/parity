import { expect } from "vitest";
import { diffOutcome, formatDiff, outcomeMatches, readExpected } from "../../src/replay/outcome.ts";
import { replayRecording } from "../../src/replay/replay.ts";
import type { CorpusCase } from "./discover.ts";

/** One corpus case: replay and compare. Kept out of the suite file so its failure modes are testable. */
export async function checkCase(c: CorpusCase): Promise<void> {
  expect(c.hasExpected, `${c.name} has no expected.json`).toBe(true);
  const { outcome, unrecordedFetches } = await replayRecording(c.dir);
  // Before comparing: a check can swallow the failed fetch and pass on data it never got, so a
  // matching outcome from an incomplete replay proves nothing.
  expect(
    unrecordedFetches,
    `${c.name}: the recording predates a request the checks now make; re-record it`,
  ).toEqual([]);
  const d = diffOutcome(readExpected(c.dir), outcome);
  expect(outcomeMatches(d), formatDiff(d).join("\n")).toBe(true);
}
