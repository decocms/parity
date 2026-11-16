import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import type { CheckResult, Issue, Verdict } from "../types/schema.ts";

export const EXPECTED_FILE = "expected.json";

/**
 * The part of a replay worth pinning. What is compared is deliberately small:
 *  - every check's status (and the SET of check names — a check that stopped running is a change),
 *  - the set of issue ids,
 *  - the verdict status.
 * Not compared: `score` (a pure function of the two above plus page-pair count, so it adds no
 * information, and it moves legitimately whenever the formula is retuned — shown, never failed on),
 * `generatedAt` / `parityVersion` (provenance), `notes` (a human's), and everything else a
 * CheckResult carries (durations, summaries, evidence: free text and timings that vary).
 */
export const ReplayOutcome = z.object({
  formatVersion: z.literal(1),
  parityVersion: z.string(),
  generatedAt: z.string(),
  checks: z.record(z.string(), z.string()),
  issues: z.array(z.string()),
  verdict: z.object({ status: z.string(), score: z.number() }),
  notes: z.string().optional(),
});
export type ReplayOutcome = z.infer<typeof ReplayOutcome>;

export function buildOutcome(
  checks: CheckResult[],
  issues: Issue[],
  verdict: Verdict,
  parityVersion: string,
): ReplayOutcome {
  // Sorted on both axes: runAllChecks pushes results in completion order, which is not stable.
  const byName = Object.fromEntries(
    [...checks].sort((a, b) => a.name.localeCompare(b.name)).map((c) => [c.name, c.status]),
  );
  return {
    formatVersion: 1,
    parityVersion,
    generatedAt: new Date().toISOString(),
    checks: byName,
    issues: [...new Set(issues.map((i) => i.id))].sort(),
    verdict: { status: verdict.status, score: verdict.score },
  };
}

/** Throws on a missing or unreadable file: the caller turns that into "nothing could be judged". */
export function readExpected(dir: string): ReplayOutcome {
  const file = join(dir, EXPECTED_FILE);
  if (!existsSync(file))
    throw new Error(`${file} not found (record the expectation with --update-expected)`);
  return ReplayOutcome.parse(JSON.parse(readFileSync(file, "utf8")));
}

/** Writes `expected.json`, keeping the `notes` of the one it replaces. */
export function writeExpected(dir: string, outcome: ReplayOutcome): void {
  const file = join(dir, EXPECTED_FILE);
  // An unreadable existing file is an error, not a fresh start: overwriting it would silently
  // drop the reviewer's notes.
  const notes = existsSync(file) ? readExpected(dir).notes : undefined;
  const { notes: _drop, ...rest } = outcome;
  writeFileSync(
    file,
    `${JSON.stringify({ ...rest, ...(notes !== undefined ? { notes } : {}) }, null, 2)}\n`,
    "utf8",
  );
}

export interface OutcomeDiff {
  statusChanged: { check: string; expected: string; actual: string }[];
  issuesAdded: string[];
  issuesRemoved: string[];
  verdictChanged?: { expected: string; actual: string };
  /** Informational only. */
  scoreChanged?: { expected: number; actual: number };
}

export function diffOutcome(expected: ReplayOutcome, actual: ReplayOutcome): OutcomeDiff {
  const names = [
    ...new Set([...Object.keys(expected.checks), ...Object.keys(actual.checks)]),
  ].sort();
  const statusChanged = names
    .filter((n) => expected.checks[n] !== actual.checks[n])
    .map((check) => ({
      check,
      expected: expected.checks[check] ?? "(absent)",
      actual: actual.checks[check] ?? "(absent)",
    }));
  const exp = new Set(expected.issues);
  const act = new Set(actual.issues);
  return {
    statusChanged,
    issuesAdded: [...act].filter((i) => !exp.has(i)).sort(),
    issuesRemoved: [...exp].filter((i) => !act.has(i)).sort(),
    ...(expected.verdict.status !== actual.verdict.status
      ? { verdictChanged: { expected: expected.verdict.status, actual: actual.verdict.status } }
      : {}),
    ...(expected.verdict.score !== actual.verdict.score
      ? { scoreChanged: { expected: expected.verdict.score, actual: actual.verdict.score } }
      : {}),
  };
}

export function outcomeMatches(d: OutcomeDiff): boolean {
  return (
    d.statusChanged.length === 0 &&
    d.issuesAdded.length === 0 &&
    d.issuesRemoved.length === 0 &&
    !d.verdictChanged
  );
}

export function formatDiff(d: OutcomeDiff): string[] {
  return [
    ...d.statusChanged.map((s) => `check ${s.check}: ${s.expected} -> ${s.actual}`),
    ...d.issuesAdded.map((i) => `issue added: ${i}`),
    ...d.issuesRemoved.map((i) => `issue removed: ${i}`),
    ...(d.verdictChanged
      ? [`verdict: ${d.verdictChanged.expected} -> ${d.verdictChanged.actual}`]
      : []),
    ...(d.scoreChanged
      ? [`score (informational): ${d.scoreChanged.expected} -> ${d.scoreChanged.actual}`]
      : []),
  ];
}
