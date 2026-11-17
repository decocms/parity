import { describe, expect, it } from "vitest";
import { renderTimeline } from "../../src/commands/timeline.ts";
import { computeTimeline } from "../../src/timeline/compute.ts";
import { parseTranscript } from "../../src/timeline/transcript.ts";
import { ev } from "./helpers.ts";

const asst = (id: string, ts: string, input: number, cacheRead: number, cacheCreation: number) =>
  JSON.stringify({
    type: "assistant",
    timestamp: ts,
    message: {
      id,
      model: "m-1",
      content: [{ type: "text", text: "x" }],
      usage: {
        input_tokens: input,
        output_tokens: 10,
        cache_read_input_tokens: cacheRead,
        cache_creation_input_tokens: cacheCreation,
      },
    },
  });
const min = (m: number) => new Date(Date.parse("2026-03-01T10:00:00Z") + m * 60_000).toISOString();

// Round 1 spans minutes 0-9, round 2 starts at 10.
const log = [
  ev(0, "phase-change", { phase: "triage", round: 1 }),
  ev(10, "phase-change", { phase: "triage", round: 2 }),
  ev(11, "context-restart", { round: 2, contextTokens: 90_000, via: "tmux", sessionBefore: "s1" }),
  ev(12, "context-restart-skipped", { round: 2, reason: "handover-stale" }),
];

describe("orchestrator context block", () => {
  it("per round and overall: first, last, max, turns; a repeated message id counts once", () => {
    const orch = parseTranscript(
      [
        asst("m1", min(1), 2, 0, 1000),
        asst("m1", min(1), 2, 0, 1000), // the same message, a second content block
        asst("m2", min(5), 3, 1000, 4000), // 5003
        asst("m3", min(11), 1, 0, 800), // new round after a restart: small again
      ].join("\n"),
    );
    const t = computeTimeline(log, {}, { runs: new Map(), orchestrator: orch });
    const oc = t.orchestratorContext;
    expect(oc.measured).toBe(true);
    if (!oc.measured) return;
    expect(oc.overall).toEqual({ first: 1002, last: 801, max: 5003, turns: 3 });
    expect(oc.byRound).toEqual([
      { round: "1", first: 1002, last: 5003, max: 5003, turns: 2 },
      { round: "2", first: 801, last: 801, max: 801, turns: 1 },
    ]);
    expect(oc.restarts).toEqual([
      expect.objectContaining({
        round: 2,
        contextTokens: 90_000,
        via: "tmux",
        sessionBefore: "s1",
      }),
    ]);
    expect(oc.restartsSkipped).toEqual([expect.objectContaining({ reason: "handover-stale" })]);
    const text = renderTimeline(t);
    expect(text).toContain("Orchestrator context");
    expect(text).toContain("round 1");
    expect(text).toContain("context restarts: 1");
  });

  it("compactions: marked ones are counted with their size; none marked is 'not derivable', not 0", () => {
    const marker = JSON.stringify({
      type: "system",
      subtype: "compact_boundary",
      timestamp: min(3),
      compactMetadata: { trigger: "auto", preTokens: 160_000 },
    });
    const withMarker = parseTranscript([asst("m1", min(1), 1, 0, 100), marker].join("\n"));
    const a = computeTimeline(
      log,
      {},
      { runs: new Map(), orchestrator: withMarker },
    ).orchestratorContext;
    if (!a.measured) throw new Error("expected measured");
    expect(a.compactions).toMatchObject({
      derivable: true,
      count: 1,
      list: [{ contextTokens: 160_000 }],
    });

    const without = parseTranscript(asst("m1", min(1), 1, 0, 100));
    const b = computeTimeline(
      log,
      {},
      { runs: new Map(), orchestrator: without },
    ).orchestratorContext;
    if (!b.measured) throw new Error("expected measured");
    expect(b.compactions).toMatchObject({ derivable: false, count: null });
    expect(
      renderTimeline(computeTimeline(log, {}, { runs: new Map(), orchestrator: without })),
    ).toContain("compactions: not derivable");
  });

  it("no main transcript: says so explicitly, carries no numbers", () => {
    for (const orchestrator of [undefined, null]) {
      const t = computeTimeline(log, {}, { runs: new Map(), orchestrator });
      const oc = t.orchestratorContext;
      expect(oc.measured).toBe(false);
      expect(oc).not.toHaveProperty("overall");
      expect(renderTimeline(t)).toContain("not measured:");
    }
  });
});
