import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { emitEvent } from "../../src/events.ts";
import { loadRunInput } from "../../src/hub/run-router-input.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let cleanup = () => {};
afterEach(() => cleanup());

/** A `.parity/` with only its state: the verification is read from the event log alone. */
function dirWith(state: object) {
  const t = makeTmpDir();
  cleanup = t.cleanup;
  writeFileSync(join(t.path, "migration.json"), JSON.stringify(state));
  return t.path;
}
const verifyEnd = (dir: string, key: string, round: number, status: string, extra = {}) =>
  emitEvent(dir, "verify-end", {
    ...{ key, round, status, milestone: null, pages: ["/"], fell: [], failing: [] },
    ...{ cards: [], cardPages: [], unfiled: [], unmeasured: [], excluded: [] },
    ...{ budget: { fixRounds: 3, left: true } },
    ...extra,
  });
const ended = (dir: string, key: string, round: number, status: string, extra = {}) => {
  emitEvent(dir, "verify-round-start", { key });
  verifyEnd(dir, key, round, status, extra);
  emitEvent(dir, "hunt-end", { key: `r${round}`, round, status: "ran", cards: [], cardPages: [] });
  emitEvent(dir, "round-summary", { round });
};

describe("the verification in the run's input", () => {
  it("is the current round's: an older round's never answers for it", () => {
    const dir = dirWith({ round: 1 });
    ended(dir, "r0:site", 0, "passed");
    expect(loadRunInput(dir, { now: Date.now() }).verification).toBeNull();
    ended(dir, "r1:site", 1, "passed");
    expect(loadRunInput(dir, { now: Date.now() }).verification?.next).toMatchObject({
      do: "advance",
    });
  });

  it("is not ended when its hunt or its summary is missing, and each unfinished try is said", () => {
    const dir = dirWith({ round: 0 });
    emitEvent(dir, "verify-round-start", { key: "r0:site" });
    verifyEnd(dir, "r0:site", 0, "inconclusive", {
      unmeasured: [{ what: "measure", reason: "no report" }],
    });
    emitEvent(dir, "verify-round-start", { key: "r0:site" });
    // Passed, and killed during the hunt: no summary, so no next.
    verifyEnd(dir, "r0:site", 0, "passed");
    const v = loadRunInput(dir, { now: Date.now() }).verification;
    expect(v?.next).toBeNull();
    expect(v?.tries.map((t) => [t.end, t.reason])).toEqual([
      ["inconclusive", "measure (no report)"],
      ["killed", "it ended with no record of its own"],
    ]);
  });

  it("says a hunt whose findings could not be filed as the try's end, never as an ended round", () => {
    const dir = dirWith({ round: 0 });
    emitEvent(dir, "verify-round-start", { key: "r0:site" });
    verifyEnd(dir, "r0:site", 0, "passed");
    emitEvent(dir, "hunt-start", { key: "r0", round: 0 });
    emitEvent(dir, "hunt-unfiled", { key: "r0", round: 0, reason: "qa file exit 1" });
    emitEvent(dir, "verify-round-start", { key: "r0:site" });
    emitEvent(dir, "hunt-unfiled", { key: "r0", round: 0, reason: "qa file exit 2" });
    const v = loadRunInput(dir, { now: Date.now() }).verification;
    expect(v?.next).toBeNull();
    expect(v?.tries.map((t) => t.reason)).toEqual(["qa file exit 1", "qa file exit 2"]);
  });

  it("carries the hunt's cards with its own, and the pages they send back", () => {
    const dir = dirWith({ round: 0 });
    emitEvent(dir, "verify-round-start", { key: "r0:site" });
    verifyEnd(dir, "r0:site", 0, "passed");
    emitEvent(dir, "hunt-end", {
      ...{ key: "r0", round: 0, status: "ran" },
      ...{ cards: ["h-1"], cardPages: ["/"] },
    });
    emitEvent(dir, "round-summary", { round: 0 });
    const v = loadRunInput(dir, { now: Date.now() }).verification;
    expect(v?.cards).toEqual(["h-1"]);
    expect(v?.next).toMatchObject({ do: "round", round: 1, pages: ["/"] });
  });

  it("reads the round the run opened last", () => {
    const dir = dirWith({ round: 1 });
    emitEvent(dir, "round-start", { round: 1, pages: ["/", "/b"] });
    expect(loadRunInput(dir, { now: Date.now() }).roundStart).toMatchObject({
      round: 1,
      pages: ["/", "/b"],
    });
  });
});

describe("the spending ceiling in the run's input (run-ceiling.ts)", () => {
  const usage = (dir: string, costUsd: number) =>
    writeFileSync(
      join(dir, "llm-usage.jsonl"),
      `${JSON.stringify({ ts: new Date().toISOString(), kind: "agent", dispatchId: "d-1", model: "m", costUsd })}\n`,
    );
  it("absent, or under it, is no ceiling; reached, it carries the question", () => {
    const none = dirWith({ round: 0 });
    usage(none, 50);
    expect(loadRunInput(none, { now: Date.now() }).ceiling).toBeUndefined();
    const under = dirWith({ round: 0, budget: { maxUsd: 100 } });
    usage(under, 50);
    expect(loadRunInput(under, { now: Date.now() }).ceiling).toBeUndefined();
    const at = dirWith({ round: 0, budget: { maxUsd: 40 } });
    usage(at, 50);
    expect(loadRunInput(at, { now: Date.now() }).ceiling?.question).toMatch(
      /spending ceiling of \$40\.00: \$50\.00 spent at list price/,
    );
  });
});

describe("where an optimize run's page stands", () => {
  const score = (performance: number) => ({ performance });
  const baseline = (dir: string, readings: object) =>
    emitEvent(dir, "baseline-end", { status: "measured", pages: ["/", "/p/shoe"], readings });
  const keep = (dir: string, pages: object) =>
    emitEvent(dir, "perf-opt-end", {
      ...{ status: "improved", kept: true, round: 0, reason: "faster" },
      after: { runId: "v-1", pages },
    });
  const lowest = (dir: string) => loadRunInput(dir, { now: Date.now() }).optimize?.lowest;

  it("counts a page a kept round left out, because the baseline never measured it", () => {
    const dir = dirWith({ kind: "optimize", round: 0 });
    baseline(dir, {
      "/": { mobile: score(70), desktop: score(80) },
      "/p/shoe": { mobile: null, desktop: null },
    });
    const never = ["/p/shoe (mobile)", "/p/shoe (desktop)"];
    expect(lowest(dir)).toMatchObject({
      score: 70,
      measured: 2,
      notMeasured: 2,
      neverMeasured: never,
    });
    keep(dir, {
      "/ (mobile)": { before: 70, after: 95 },
      "/ (desktop)": { before: 80, after: 97 },
    });
    expect(lowest(dir)).toMatchObject({
      score: 95,
      from: "round 0",
      notMeasured: 2,
      neverMeasured: never,
    });
  });

  it("counts a reading the last kept round lost, which a next round can still take", () => {
    const dir = dirWith({ kind: "optimize", round: 0 });
    const both = { mobile: score(70), desktop: score(80) };
    baseline(dir, { "/": both, "/p/shoe": both });
    expect(lowest(dir)).toMatchObject({ measured: 4, notMeasured: 0, neverMeasured: [] });
    const up = { before: 70, after: 95 };
    keep(dir, {
      "/ (mobile)": up,
      "/ (desktop)": up,
      "/p/shoe (mobile)": { before: 70, after: null },
      "/p/shoe (desktop)": up,
    });
    expect(lowest(dir)).toMatchObject({
      score: 95,
      measured: 3,
      notMeasured: 1,
      neverMeasured: [],
    });
  });
});

describe("tries the run's stop ended", () => {
  it("are read by step, from the run loop's marker after the step's own end", () => {
    const dir = dirWith({});
    emitEvent(dir, "run-step-start", { id: "r1", step: "golden", attempt: 1 });
    emitEvent(dir, "golden-end", {
      status: "failed",
      reason: "parity run left no recording (exit null)",
    });
    emitEvent(dir, "run-step-paused", { id: "r1", step: "golden", attempt: 1 });
    emitEvent(dir, "run-step-paused", { id: "r1" });
    const s = loadRunInput(dir, { now: Date.now() });
    expect(s.steps.golden).toHaveLength(1);
    expect(s.steps.golden?.[0]?.status).toBe("failed");
    expect(s.paused?.golden).toHaveLength(1);
    expect(s.paused?.golden?.[0]).toBeGreaterThanOrEqual(s.steps.golden?.[0]?.atMs ?? Number.NaN);
    // A marker with no step names nothing.
    expect(Object.keys(s.paused ?? {})).toEqual(["golden"]);
  });
});
