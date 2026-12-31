import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type MigrationEvent, emitEvent } from "../../src/events.ts";
import { readFeedback } from "../../src/feedback.ts";
import { readEvents } from "../../src/hub/data.ts";
import {
  REPEATED_DECISIONS,
  type SignalInput,
  feedbackSignals,
  recordFeedbackSignals,
} from "../../src/hub/feedback-signals.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const CONFIRMED = "2026-01-01T00:00:00.000Z";
const LEAK = "https://shop.example.com/p/private-product .price-box";

/** A log written in order; `seq` as `readEvents` sets it. */
function log() {
  const events: MigrationEvent[] = [];
  let n = 0;
  const add = (type: string, data: Record<string, unknown> = {}) => {
    events.push({
      ts: `2026-01-02T00:00:${String(n).padStart(2, "0")}.000Z`,
      type,
      ...data,
      seq: ++n,
    });
  };
  const fix = (card = "C-1") =>
    add("agent-start", { agent: "parity:fixer", id: `d-${n}`, card, source: "dispatch" });
  const step = (
    step: string,
    outcome: string,
    o: { sha?: string; reason?: string; cards?: string[]; command?: string } = {},
  ) => {
    const id = `c-${n}`;
    add("step-start", {
      id,
      step,
      cards: o.cards ?? ["C-1"],
      page: "/",
      round: 0,
      sha: o.sha,
      command: o.command ?? "parity",
    });
    add("step-stop", { id, step, page: "/", outcome, reason: o.reason });
  };
  return { events, add, fix, step };
}
const signals = (events: MigrationEvent[], o: Partial<SignalInput> = {}) =>
  feedbackSignals({ events, confirmedAt: CONFIRMED, delegated: true, ...o });
const triggers = (events: MigrationEvent[], o: Partial<SignalInput> = {}) =>
  signals(events, o).map((s) => s.trigger);

describe("a card the gate refused every time, for the same reason", () => {
  it("is a suspected false positive of the gate, pointing at its events and commits", () => {
    const l = log();
    l.fix();
    l.step("gate", "changes", { sha: "a".repeat(40), reason: `height 812px vs 640px on ${LEAK}` });
    l.fix();
    l.step("gate", "changes", { sha: "b".repeat(40), reason: `height 799px vs 640px on ${LEAK}` });
    const got = signals(l.events);
    expect(got).toHaveLength(1);
    expect(got[0]).toMatchObject({ trigger: "false-positive" });
    expect(got[0]?.evidence).toContain("card C-1");
    expect(got[0]?.evidence).toContain("#3,#6");
    expect(got[0]?.evidence).toContain("aaaaaaaaaaaa,bbbbbbbbbbbb");
    expect(JSON.stringify(got)).not.toContain("shop.example.com");
  });

  it("false positive: refused, fixed, passed is the loop working, and says nothing", () => {
    const l = log();
    l.fix();
    l.step("gate", "changes", { sha: "a".repeat(40), reason: "height 812px" });
    l.fix();
    l.step("gate", "ok", { sha: "b".repeat(40) });
    expect(l.events.filter((e) => e.type === "step-stop")).toHaveLength(2);
    expect(signals(l.events)).toEqual([]);
  });

  it("not when the reasons differ, nor when no new commit was judged", () => {
    const differ = log();
    differ.fix();
    differ.step("gate", "changes", { sha: "a".repeat(40), reason: "height 812px" });
    differ.fix();
    differ.step("gate", "changes", { sha: "b".repeat(40), reason: "a control is missing" });
    expect(differ.events.filter((e) => e.type === "step-stop")).toHaveLength(2);
    expect(triggers(differ.events)).toEqual([]);

    // The fixer pushed nothing: that is the fixer's failure, not the gate's.
    const unchanged = log();
    unchanged.fix();
    unchanged.step("gate", "changes", { sha: "a".repeat(40), reason: "height 812px" });
    unchanged.fix();
    unchanged.step("gate", "changes", { sha: "a".repeat(40), reason: "height 812px" });
    expect(unchanged.events.filter((e) => e.type === "step-stop")).toHaveLength(2);
    expect(triggers(unchanged.events)).toEqual([]);
  });
});

describe("the other signals", () => {
  it("one command, one commit, two verdicts: non-determinism; two commits are not", () => {
    const l = log();
    l.step("deterministic", "ok", { sha: "a".repeat(40) });
    l.step("deterministic", "changes", { sha: "a".repeat(40), reason: "x" });
    expect(triggers(l.events)).toEqual(["nondeterminism"]);

    const moved = log();
    moved.step("deterministic", "ok", { sha: "a".repeat(40) });
    moved.fix();
    moved.step("deterministic", "changes", { sha: "b".repeat(40), reason: "x" });
    expect(moved.events.filter((e) => e.type === "step-stop")).toHaveLength(2);
    expect(triggers(moved.events)).toEqual([]);
  });

  it("a parity command that failed is a broken command; GitHub failing before it ran is not", () => {
    const l = log();
    l.step("route-check", "failed", { reason: "exit 1 with no result" });
    l.step("gate", "failed", { reason: "PR 7 could not be read", command: "" });
    l.step("build", "failed", { reason: "did not start", command: "target" });
    expect(l.events.filter((e) => e.type === "step-stop")).toHaveLength(3);
    expect(triggers(l.events)).toEqual(["broken-command"]);
    expect(signals(l.events)[0]?.evidence).toContain("route-check");
  });

  it("qa refusing what the gate and the deterministic step passed is a missed defect", () => {
    const l = log();
    l.fix();
    l.step("gate", "ok", { sha: "a".repeat(40) });
    l.step("deterministic", "ok", { sha: "a".repeat(40) });
    l.add("review-verdict", { by: "qa", verdict: "changes", card: "C-1", id: "d-qa" });
    const got = signals(l.events);
    expect(got.map((s) => s.trigger)).toEqual(["missed-defect"]);
    expect(got[0]?.reason).toBe("qa refused a change that gate and deterministic passed");
    expect(got[0]?.evidence).toContain("review-verdict #6");
  });

  it("false positive: qa agreeing with a gate that refused, or judging what no gate judged, says nothing", () => {
    const agreed = log();
    agreed.fix();
    agreed.step("gate", "changes", { sha: "a".repeat(40), reason: "x" });
    agreed.add("review-verdict", { by: "qa", verdict: "changes", card: "C-1", id: "d-qa" });
    // An older pass, before the rework this verdict is about, does not count either.
    const older = log();
    older.step("gate", "ok", { sha: "a".repeat(40) });
    older.fix();
    older.add("review-verdict", { by: "reviewer", verdict: "changes", card: "C-1", id: "d-r" });
    const unsure = log();
    unsure.fix();
    unsure.step("gate", "ok", { sha: "a".repeat(40) });
    unsure.add("review-verdict", {
      by: "qa",
      verdict: "changes",
      detail: "inconclusive",
      card: "C-1",
    });
    for (const l of [agreed, older, unsure]) {
      expect(l.events.some((e) => e.type === "review-verdict")).toBe(true);
      expect(triggers(l.events)).toEqual([]);
    }
  });

  it("an agent's probe gap is a missing command, in its own words", () => {
    const l = log();
    l.add("agent-stop", {
      agent: "parity:fixer",
      id: "d-1",
      probeGap: "a way to read the cart drawer state",
    });
    l.add("agent-stop", { agent: "parity:fixer", id: "d-2" });
    const got = signals(l.events);
    expect(got.map((s) => s.trigger)).toEqual(["missing-command"]);
    expect(got[0]?.reason).toContain("cart drawer state");
  });

  it("a judgement call parked after the contract delegated them is a wait for a person", () => {
    const l = log();
    l.add("question-parked", { id: "q-router-1", kind: "judgement", phase: "router" });
    l.add("question-parked", { id: "q-router-2", kind: "hard-stop", phase: "router" });
    l.add("question-parked", { id: "q-approval-abc-1", kind: "judgement", phase: "dispatch" });
    l.add("question-parked", { id: "q-client-notes-1", kind: "judgement", phase: "client-notes" });
    expect(triggers(l.events)).toEqual(["waited-for-human"]);
    // Nothing delegated, or not confirmed yet: asking was right.
    expect(triggers(l.events, { delegated: false })).toEqual([]);
    expect(triggers(l.events, { confirmedAt: "2026-02-01T00:00:00.000Z" })).toEqual([]);
  });

  it(`the same delegated decision ${REPEATED_DECISIONS} times is one missing policy; fewer is not`, () => {
    const l = log();
    for (const c of ["Footer", "Header", "Shelf"].slice(0, REPEATED_DECISIONS - 1))
      l.add("decision", {
        delegated: true,
        surface: c,
        decision: "as-is",
        why: "third-party script",
      });
    l.add("decision", { delegated: true, surface: "X", decision: "upgrade", why: "other" });
    expect(triggers(l.events)).toEqual([]);
    l.add("decision", {
      delegated: true,
      surface: "Nav",
      decision: "as-is",
      why: "Third-party  script",
    });
    const got = signals(l.events);
    expect(got.map((s) => s.trigger)).toEqual(["repeated-decision"]);
  });
});

describe("recordFeedbackSignals", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  beforeEach(() => {
    tmp = makeTmpDir("parity-signals-");
  });
  afterEach(() => tmp.cleanup());

  it("records each cause once, however often the record is read again, and files nothing", () => {
    const l = log();
    l.fix();
    l.step("gate", "changes", { sha: "a".repeat(40), reason: `812px on ${LEAK}` });
    l.fix();
    l.step("gate", "changes", { sha: "b".repeat(40), reason: `799px on ${LEAK}` });
    l.add("agent-stop", { agent: "parity:qa", id: "d-9", probeGap: "a probe of the drawer" });
    const lines = l.events.map(({ seq, ...e }) => JSON.stringify(e)).join("\n");
    writeFileSync(join(tmp.path, "events.jsonl"), `${lines}\n`);
    writeFileSync(
      join(tmp.path, "migration.json"),
      JSON.stringify({ autonomy: { confirmedAt: CONFIRMED, decisions: "delegated" } }),
    );
    expect(readEvents(tmp.path)).toHaveLength(l.events.length);

    expect(recordFeedbackSignals(tmp.path)).toBe(2);
    expect(recordFeedbackSignals(tmp.path)).toBe(0);
    const fb = readFeedback(tmp.path);
    expect(fb.map((f) => f.trigger).sort()).toEqual(["false-positive", "missing-command"]);
    expect(fb.every((f) => f.agent === "hub" && f.evidence.startsWith("hub-signal:"))).toBe(true);
    expect(readFileSync(join(tmp.path, "feedback.jsonl"), "utf8")).not.toContain("example.com");
    // Recorded, not filed: `parity feedback file` is still somebody's explicit act.
    expect(() => readFileSync(join(tmp.path, "feedback-filed.json"))).toThrow();
  });

  const thrice = () => {
    for (let i = 0; i < REPEATED_DECISIONS; i++)
      emitEvent(tmp.path, "decision", {
        ...{ delegated: true, surface: "content", decision: "acmeBanner → hero", why: "renamed" },
      });
  };

  it("a repeated mapping is recorded without the store's field name", () => {
    thrice();
    expect(recordFeedbackSignals(tmp.path)).toBe(1);
    expect(readFileSync(join(tmp.path, "feedback.jsonl"), "utf8")).not.toContain("acmeBanner");
  });

  it("never throws: a signal that cannot be written is not recorded, and the loop goes on", () => {
    thrice();
    mkdirSync(join(tmp.path, "feedback.jsonl"));
    expect(recordFeedbackSignals(tmp.path)).toBe(0);
  });
});
