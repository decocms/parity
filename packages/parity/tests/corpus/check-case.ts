import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect } from "vitest";
import { normalizeReplay } from "../determinism/normalize.ts";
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

  // A second replay of the same frozen input must equal the first in full (order included), not
  // just in the outcome summary that expected.json holds. Separate outDirs: paths are normalized.
  const [a, b] = [
    mkdtempSync(join(tmpdir(), "corpus-a-")),
    mkdtempSync(join(tmpdir(), "corpus-b-")),
  ];
  try {
    const one = await replayRecording(c.dir, { outDir: a });
    const two = await replayRecording(c.dir, { outDir: b });
    expect(
      normalizeReplay(two, { rec: c.dir, out: b }),
      `${c.name}: replay is not deterministic`,
    ).toEqual(normalizeReplay(one, { rec: c.dir, out: a }));
  } finally {
    rmSync(a, { recursive: true, force: true });
    rmSync(b, { recursive: true, force: true });
  }
}
