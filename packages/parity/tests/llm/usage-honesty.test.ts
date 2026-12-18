import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  type UsageLine,
  llmFeatureHealth,
  noteFailure,
  noteUsage,
  priceLines,
  recordUsage,
  summarizeUsage,
  usageByAgentKey,
} from "../../src/llm/usage.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const meta = {
  kind: "tool" as const,
  feature: "component-detection",
  provider: "claude-agent-sdk",
  model: "sonnet",
};

describe("a call that measured nothing never reads as a measured zero", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let file: string;
  const last = (): UsageLine =>
    JSON.parse(readFileSync(file, "utf8").trim().split("\n").at(-1) as string);
  beforeEach(() => {
    tmp = makeTmpDir();
    file = join(tmp.path, "llm-usage.jsonl");
    process.env.PARITY_USAGE_LOG = file;
  });
  afterEach(() => {
    process.env.PARITY_USAGE_LOG = undefined;
    delete process.env.PARITY_USAGE_LOG;
    tmp.cleanup();
  });

  it("an empty answer with the SDK's zero-filled usage is `empty`, counts null, `usage: unreported`", async () => {
    await recordUsage(meta, async () => {
      // What the Agent SDK's result message carries when nothing ran.
      noteUsage({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 });
      return null;
    });
    expect(last()).toMatchObject({
      outcome: "empty",
      input: null,
      output: null,
      cacheRead: null,
      cacheWrite: null,
      costUsd: null,
      usage: "unreported",
    });
  });

  it("a blank string is not an answer", async () => {
    await recordUsage({ ...meta, kind: "message" }, async () => {
      noteUsage({ input: 0, output: 0 });
      return "  \n";
    });
    expect(last().outcome).toBe("empty");
  });

  it("an `ok` whose provider reported only zeros keeps `ok` but not the zeros", async () => {
    await recordUsage(meta, async () => {
      noteUsage({ input: 0, output: 0, costUsd: 0 });
      return { components: ["Header"] };
    });
    expect(last()).toMatchObject({
      outcome: "ok",
      input: null,
      output: null,
      costUsd: null,
      usage: "unreported",
    });
  });

  it("false-positive fixture: real counts are kept, with no `usage` flag", async () => {
    await recordUsage(meta, async () => {
      noteUsage({ input: 120, output: 30, cacheRead: 0, costUsd: 0.004 });
      return { components: ["Header"] };
    });
    const l = last();
    expect(l).toMatchObject({
      outcome: "ok",
      input: 120,
      output: 30,
      cacheRead: 0,
      costUsd: 0.004,
    });
    expect(l.usage).toBeUndefined();
  });

  it("a failure that did spend tokens keeps them, with its reason", async () => {
    await recordUsage(meta, async () => {
      noteUsage({ input: 50, output: 9 });
      noteFailure("error_max_turns");
      return null;
    });
    expect(last()).toMatchObject({
      outcome: "error",
      error: "error_max_turns",
      input: 50,
      output: 9,
    });
    expect(last().usage).toBeUndefined();
  });
});

const call = (
  feature: string,
  outcome: UsageLine["outcome"],
  n: number,
  extra: Partial<UsageLine> = {},
) =>
  ({
    ts: `2026-01-01T00:00:${String(n).padStart(2, "0")}Z`,
    kind: "tool",
    feature,
    outcome,
    ...extra,
  }) as Partial<UsageLine>;

describe("llmFeatureHealth", () => {
  it("names a feature whose newest calls are an unbroken run of empty or failed, and ignores one that recovered", () => {
    const lines = [
      ...[0, 1, 2, 3].map((i) => call("component-detection", "empty", i)),
      call("search-terms", "error", 0, { error: "Not logged in" }),
      call("search-terms", "empty", 1),
      call("search-terms", "empty", 2),
      call("selector-discovery", "empty", 0),
      call("selector-discovery", "empty", 1),
      call("selector-discovery", "empty", 2),
      call("selector-discovery", "ok", 3),
      call("plp-matching", "empty", 0),
      call("plp-matching", "empty", 1),
    ];
    const quiet = llmFeatureHealth(lines);
    // Floor: the scan found something, so "[]" below can never be an empty scan passing.
    expect(quiet.map((q) => q.feature)).toEqual(["component-detection", "search-terms"]);
    expect(quiet[0]).toMatchObject({ run: 4, empty: 4, errors: 0 });
    expect(quiet[1]).toMatchObject({ run: 3, empty: 2, errors: 1, lastError: "Not logged in" });
  });

  it("a healthy ledger reports nothing, and agent dispatches are never judged as LLM features", () => {
    const agents = [0, 1, 2, 3].map((i) => call("agent:porter", "error", i, { kind: "agent" }));
    expect(llmFeatureHealth([call("triage", "ok", 0), call("triage", "ok", 1), ...agents])).toEqual(
      [],
    );
  });

  it("the hub summary carries it", () => {
    const s = summarizeUsage([0, 1, 2].map((i) => call("step-recovery", "empty", i)));
    expect(s.silent.map((q) => q.feature)).toEqual(["step-recovery"]);
  });
});

describe("agent dispatch lines", () => {
  const tok = { input: 10, output: 5, cacheRead: 100, cacheWrite: 20 };
  const agent = (id: string, a: string, round: number | undefined, over: Partial<UsageLine> = {}) =>
    ({
      ts: "2026-01-01T00:00:00Z",
      kind: "agent",
      feature: `agent:${a}`,
      outcome: "ok",
      ms: 1000,
      agent: a,
      round,
      phase: "porting",
      dispatchId: id,
      model: "m1",
      ...tok,
      costUsd: null,
      models: { m1: tok },
      ...over,
    }) as Partial<UsageLine>;

  it("groups by agent, phase and round; a dispatch recorded twice counts once; a missing round is `unknown`", () => {
    const lines = [
      agent("a", "porter", 1),
      agent("a", "porter", 1),
      agent("b", "fixer", 2),
      agent("c", "porter", undefined),
      call("triage", "ok", 0),
    ];
    const byAgent = usageByAgentKey(lines, "agent");
    expect(byAgent.rows.map((r) => [r.key, r.calls, r.input])).toEqual([
      ["porter", 2, 20],
      ["fixer", 1, 10],
    ]);
    expect(usageByAgentKey(lines, "round").rows.map((r) => r.key)).toEqual(["1", "2", "unknown"]);
    expect(usageByAgentKey(lines, "phase").rows).toHaveLength(1);
    // The CLI's own call is not an agent dispatch.
    expect(byAgent.total?.calls).toBe(3);
  });

  it("applies cost at read time from a price table, and leaves an unpriced model's line unpriced", () => {
    const prices = { m1: { input: 3, output: 15, cacheRead: 0.3, cacheCreation: 3.75 } };
    const { lines, unpriced } = priceLines(
      [agent("a", "porter", 1), agent("b", "porter", 1, { models: { other: tok } })],
      prices,
    );
    expect(lines[0]?.costUsd).toBeCloseTo((10 * 3 + 5 * 15 + 100 * 0.3 + 20 * 3.75) / 1e6, 10);
    expect(lines[1]?.costUsd).toBeNull();
    expect(unpriced).toEqual(["other"]);
    expect(priceLines([agent("a", "porter", 1)]).lines[0]?.costUsd).toBeNull();
  });

  it("the hub summary splits agents and rounds out of the CLI's feature table", () => {
    const s = summarizeUsage([
      agent("a", "porter", 1),
      agent("b", "fixer", 2),
      call("triage", "ok", 0, { input: 1, output: 1 }),
    ]);
    expect(s.byAgent.map((a) => a.agent).sort()).toEqual(["fixer", "porter"]);
    expect(s.byRound.map((r) => r.round)).toEqual(["1", "2"]);
    expect(s.byFeature.map((f) => f.feature)).toEqual(["triage"]);
  });
});
