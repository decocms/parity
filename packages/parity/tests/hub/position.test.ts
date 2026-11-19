import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { MigrationEvent } from "../../src/events.ts";
import { hubOverview, phaseSteps, roundSteps, roundSummaries } from "../../src/hub/data.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const ev = (type: string, rest: Record<string, unknown> = {}, ts = "2026-01-01T00:00:00Z") =>
  ({ ts, type, ...rest }) as MigrationEvent;
const state = (steps: ReturnType<typeof phaseSteps>) => Object.fromEntries(steps.map((s) => [s.id, s.state]));

describe("phase stepper", () => {
  it("marks the current phase, entered ones done, passed-over ones skipped, the rest upcoming", () => {
    const s = state(
      phaseSteps([ev("phase-change", { phase: "triage" }), ev("phase-change", { phase: "fix" })], "parity"),
    );
    expect(s.parity).toBe("current");
    expect(s.triage).toBe("done");
    expect(s.fix).toBe("done");
    expect(s.discovery).toBe("skipped"); // behind the run, but no event ever entered it
    expect(s["go-live"]).toBe("upcoming");
    expect(s["source-drift"]).toBeUndefined(); // a source of parity now, not a step
  });

  it("folds sibling phases into one step and keeps a phase it does not know", () => {
    expect(state(phaseSteps([], "transpile")).porting).toBe("current");
    expect(state(phaseSteps([], "framework-upgrade")).porting).toBe("current");
    const odd = phaseSteps([], "brand-new-phase");
    expect(odd[odd.length - 1]).toMatchObject({ id: "brand-new-phase", state: "current" });
  });

  it("folds the retired source phases of an older run into the parity step", () => {
    for (const old of ["performance", "benchmark", "qa-sweep", "source-drift"])
      expect(state(phaseSteps([], old)).parity).toBe("current");
  });

  it("an empty log with no phase has no current step", () => {
    const s = phaseSteps([], undefined);
    expect(s.filter((x) => x.state === "current")).toEqual([]);
    expect(s.length).toBeGreaterThan(10); // a floor: the spine is not empty
  });
});

describe("round stepper", () => {
  it("is null outside the fix loop", () => {
    expect(roundSteps("porting", [], false)).toBeNull();
    expect(roundSteps(undefined, [], false)).toBeNull();
  });
  it("follows the phase, and a live hunter agent moves it to hunt", () => {
    expect(roundSteps("fix", [], false)?.current).toBe("fix");
    expect(roundSteps("parity", [], false)?.current).toBe("measure");
    expect(roundSteps("parity", [{ agent: "parity:hunter" }], false)?.current).toBe("hunt");
  });
  it("a round with no agents on the hunt stays at the measurement", () => {
    expect(roundSteps("parity", [{ agent: "parity:qa" }], false)?.current).toBe("measure");
  });
});

describe("round summaries", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  beforeEach(() => {
    tmp = makeTmpDir("hub-pos-");
    dir = join(tmp.path, ".parity");
    mkdirSync(join(dir, "rounds"), { recursive: true });
    writeFileSync(join(dir, "rounds", "1.md"), "# Round 1 — closed\nPRs merged: #1 and #2\n");
    writeFileSync(join(dir, "rounds", "2.md"), "# Round 2\nfull text");
    writeFileSync(join(dir, "rounds", "2-triage.md"), "not a round summary");
  });
  afterEach(() => tmp.cleanup());

  it("prefers the event, falls back to rounds/<n>.md, newest first", () => {
    const events = [
      ev("round-summary", {
        round: 2,
        score: 94,
        scoreDelta: 6,
        prs: [{ n: 41, title: "x" }, { title: "no number" }],
        hunt: { tested: 17, found: 4, filed: 4 },
        deferred: [{ item: "mobile menu", reason: "needs a fixture" }],
        next: ["a", "b", "c"],
        text: "did things",
      }),
    ];
    const r = roundSummaries(dir, events);
    expect(r.map((x) => [x.round, x.from])).toEqual([
      [2, "event"],
      [1, "file"],
    ]);
    expect(r[0]).toMatchObject({ score: 94, scoreDelta: 6, file: "2.md", next: ["a", "b", "c"] });
    expect(r[0]?.prs).toEqual([{ n: 41, title: "x" }]); // a PR with no number is dropped, not rendered as #undefined
    expect(r[1]?.text).toContain("PRs merged");
    expect(r[1]?.text).not.toContain("# Round");
  });

  it("an event without a round number is ignored", () => {
    expect(roundSummaries(dir, [ev("round-summary", { score: 90 })]).every((x) => x.from === "file")).toBe(true);
  });

  it("hubOverview carries the steppers and the feed in one read", () => {
    writeFileSync(join(dir, "migration.json"), JSON.stringify({ phase: "fix", round: 2 }));
    writeFileSync(join(dir, "events.jsonl"), `${JSON.stringify(ev("phase-change", { phase: "fix" }))}\n`);
    const o = hubOverview(dir);
    expect(o.phases.find((p) => p.state === "current")?.id).toBe("fix");
    expect(o.round?.current).toBe("fix");
    expect(o.summaries.length).toBe(2);
  });
});
