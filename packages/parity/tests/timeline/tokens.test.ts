import { describe, expect, it } from "vitest";
import { renderTimeline } from "../../src/commands/timeline.ts";
import { computeTimeline, parseEvents } from "../../src/timeline/compute.ts";
import { mergeUsage, parseTranscript, readTranscript } from "../../src/timeline/transcript.ts";
import { ev, fixtureLog, toJsonl } from "./helpers.ts";

// Synthetic transcript lines in the shape real ones have; no real content.
const asst = (
  id: string | null,
  ts: string,
  usage: object | null,
  blocks: object[] = [{ type: "text", text: "x" }],
  model = "m-1",
) =>
  JSON.stringify({
    type: "assistant",
    timestamp: ts,
    message: { ...(id ? { id } : {}), model, ...(usage ? { usage } : {}), content: blocks },
  });
const u = (i: number, o: number, cr: number, cc: number) => ({
  input_tokens: i,
  output_tokens: o,
  cache_read_input_tokens: cr,
  cache_creation_input_tokens: cc,
});
const result = (id: string, content: unknown) =>
  JSON.stringify({
    type: "user",
    message: { content: [{ type: "tool_result", tool_use_id: id, content }] },
  });

describe("parseTranscript", () => {
  const text = [
    asst("m1", "2026-03-01T10:00:00Z", u(2, 100, 0, 1000), [{ type: "thinking" }]),
    asst("m1", "2026-03-01T10:00:00Z", u(2, 100, 0, 1000), [
      { type: "tool_use", id: "tu1", name: "Read" },
    ]), // same message, second block
    result("tu1", "a".repeat(400)),
    asst("m2", "2026-03-01T10:01:00Z", u(3, 50, 1000, 200), [
      { type: "tool_use", id: "tu2", name: "Bash" },
    ]),
    result("tu2", [{ type: "text", text: "b".repeat(80) }]),
    asst("m3", "2026-03-01T10:02:00Z", null), // no usage: skipped, not zero
    "garbage line",
  ].join("\n");

  it("counts each message id once", () => {
    const r = parseTranscript(text);
    expect(r?.turns).toBe(2);
    expect(r?.tokens).toEqual({
      input: 5,
      output: 150,
      cacheRead: 1000,
      cacheCreation: 1200,
      total: 2355,
    });
  });
  it("reports first and last input-side context and tool result sizes", () => {
    const r = parseTranscript(text);
    expect(r).toMatchObject({ firstInput: 1002, lastInput: 1203 });
    expect(r?.tools).toEqual({
      Read: { calls: 1, resultBytes: 400 },
      Bash: { calls: 1, resultBytes: 80 },
    });
  });
  it("is null, not zero, without any usage, or for a missing file", () => {
    expect(parseTranscript(asst("m", "2026-03-01T10:00:00Z", null))).toBeNull();
    expect(parseTranscript("")).toBeNull();
    expect(readTranscript("/nonexistent/agent-x.jsonl")).toBeNull();
  });
  it("keeps the later usage of a streamed id", () => {
    const r = parseTranscript(
      [
        asst("m", "2026-03-01T10:00:00Z", u(1, 5, 0, 0)),
        asst("m", "2026-03-01T10:00:01Z", u(1, 90, 0, 0)),
      ].join("\n"),
    );
    expect(r?.tokens.output).toBe(90);
  });
  it("merges sessions inside a window only", () => {
    const a = parseTranscript(text);
    const m = mergeUsage(
      [a as NonNullable<typeof a>],
      Date.parse("2026-03-01T10:00:30Z"),
      Date.parse("2026-03-01T11:00:00Z"),
    );
    expect(m?.turns).toBe(1);
    expect(mergeUsage([a as NonNullable<typeof a>], 0, 1)).toBeNull();
  });
});

describe("token breakdowns", () => {
  const events = parseEvents(toJsonl(fixtureLog())).events;
  const mk = (turns: Array<[string, number[]]>, tool?: [string, number]) =>
    parseTranscript(
      turns
        .map(([ts, v], i) =>
          asst(
            `m${i}${ts}`,
            ts,
            u(v[0] as number, v[1] as number, v[2] as number, v[3] as number),
            tool ? [{ type: "tool_use", id: `t${i}${ts}`, name: tool[0] }] : undefined,
          ),
        )
        .join("\n"),
    );
  const usage = {
    runs: new Map([
      [
        "t1",
        mk(
          [
            ["2026-03-01T10:06:00Z", [1, 100, 0, 5000]],
            ["2026-03-01T10:14:00Z", [1, 200, 5000, 100]],
          ],
          ["Read", 1],
        ),
      ],
      ["t2", null], // transcript unreadable
      ["t4", mk([["2026-03-01T10:31:00Z", [1, 10, 0, 100000]]])],
    ]),
    orchestrator: mk([
      ["2026-03-01T10:01:00Z", [1, 10, 0, 300]],
      ["2026-03-01T10:40:00Z", [1, 10, 90000, 10]],
    ]),
  };
  const t = computeTimeline(events, {}, usage);
  const k = t.tokens;

  it("floor: the fixture produced a token section", () => {
    expect(k).not.toBeNull();
    expect(k?.byAgent.length).toBeGreaterThan(0);
  });
  it("states coverage and lists unreadable runs as not measured, never as 0", () => {
    expect(k?.coverage).toEqual({ runsMeasured: 2, runsTotal: 4, orchestratorMeasured: true });
    expect(t.notes.join()).toMatch(/not measured for 2 of 4 agent run/);
    expect(k?.byAgent.find((a) => a.agent === "porter")).toMatchObject({ runs: 2, measured: 1 });
  });
  it("splits by kind with cache read separate, agents vs orchestrator", () => {
    expect(k?.byKind.cacheRead.tokens).toBe(95000);
    expect(k?.total.total).toBe((k?.agents.total ?? 0) + (k?.orchestrator?.total ?? 0));
  });
  it("attributes spend to the phase it happened in", () => {
    const p = Object.fromEntries((k?.byPhase ?? []).map((r) => [r.key, r]));
    expect(p.fixing?.orchestrator).toBe(90021);
    expect(p.porting?.orchestrator).toBe(311);
  });
  it("exposes context growth and the tool estimate", () => {
    expect(k?.contextGrowth[0]).toMatchObject({ agent: "fixer", lastInput: 100001 });
    expect(k?.tools[0]).toMatchObject({ tool: "Read", calls: 2 });
  });
  it("derives tokens per score point and says findings are not derivable", () => {
    expect(k?.perOutcome.perScorePoint[0]?.points).toBe(20);
    expect(k?.perOutcome.findingsClosed).toMatch(/not derivable/);
  });
  it("prints cost only with prices, and flags unpriced models", () => {
    expect(k?.cost).toBeUndefined();
    const priced = computeTimeline(events, { prices: {} }, usage).tokens;
    expect(priced?.cost).toEqual({ total: 0, unpriced: ["m-1"] });
    const ok = computeTimeline(
      events,
      { prices: { "m-1": { input: 1, output: 1, cacheRead: 1, cacheCreation: 1 } } },
      usage,
    ).tokens;
    expect(ok?.cost?.unpriced).toEqual([]);
    expect(ok?.cost?.total).toBeCloseTo((k?.total.total ?? 0) / 1e6);
  });
  it("prints each agent type's wall time next to its tokens (#800)", () => {
    const wall = Object.fromEntries(t.agents.byType.map((b) => [b.agent, b]));
    expect(wall.fixer?.finished).toBeGreaterThan(0);
    const line = renderTimeline(t)
      .split("\n")
      .find((l) => /^ {4}fixer /.test(l) && l.includes("runs measured"));
    expect(line).toMatch(/\d+%\s+\d+m\d{2}s\s+\(/);
  });
  it("no transcripts located: tokens null with a note, not zeros", () => {
    const n = computeTimeline(events, {}, { runs: new Map() });
    expect(n.tokens).toBeNull();
    expect(n.notes.join()).toMatch(/tokens not measured/);
  });
});

describe("scripts and declared gaps", () => {
  const bash = (id: string, command: string) =>
    asst(`m-${id}`, "2026-03-01T10:00:00Z", u(1, 1, 0, 0), [
      { type: "tool_use", id, name: "Bash", input: { command } },
    ]);
  it("counts script runs, not parity commands, inline one-liners or package scripts", () => {
    const t = parseTranscript(
      [
        bash("a", "node /tmp/probe.mjs --viewport 390"),
        bash("b", "cd x && python3 - <<'EOF'\nprint(1)\nEOF"),
        bash("c", "bun run /tmp/scroll.ts"),
        // false positives: none of these is a hand-written script
        bash("d", "parity probe --cand http://localhost:3000 --page /"),
        bash("e", "node -e 'console.log(1)'"),
        bash("f", "bun run check"),
        bash("g", "bun test tests/a.test.ts"),
        bash("h", "git commit -m 'run node script.js later'"),
      ].join("\n"),
    );
    expect(t?.scripts).toBe(3);
  });

  it("lists declared gaps per type and flags a script with no declared gap", () => {
    const tr = (n: number) =>
      parseTranscript(
        Array.from({ length: n }, (_, i) =>
          bash(`s${i}`, `node /tmp/p${i}.mjs`),
        ).join("\n") || "",
      );
    const log = [
      ev(0, "agent-start", { agent: "fixer", id: "t1", task: "fix a" }),
      ev(5, "agent-stop", { agent: "fixer", id: "t1", ok: true, probeGap: "per-section scroll" }),
      ev(6, "agent-start", { agent: "fixer", id: "t2", task: "fix b" }),
      ev(9, "agent-stop", { agent: "fixer", id: "t2", ok: true }),
      ev(10, "agent-start", { agent: "qa", id: "t3", task: "qa c" }),
      ev(11, "agent-stop", { agent: "qa", id: "t3", ok: true }),
    ];
    const t = computeTimeline(log, {}, {
      runs: new Map([
        ["t1", tr(2)],
        ["t2", tr(3)],
        ["t3", null], // transcript unreadable: not measured, not zero
      ]),
    });
    expect(t.gaps).toEqual([
      {
        agent: "fixer",
        runs: 2,
        measured: 2,
        scripts: 5,
        withoutGap: 1,
        declared: [{ task: "fix a", gap: "per-section scroll" }],
      },
    ]);
  });

  it("reports nothing when no script ran and no gap was declared", () => {
    const t = computeTimeline([ev(0, "agent-start", { agent: "qa", id: "t", task: "x" })]);
    expect(t.gaps).toEqual([]);
  });
});
