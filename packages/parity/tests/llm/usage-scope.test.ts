import { describe, expect, it } from "vitest";
import { priceFor } from "../../src/llm/prices.ts";
import {
  isFloor,
  llmFeatureHealth,
  priceLines,
  summarizeUsage,
  usageByRole,
} from "../../src/llm/usage.ts";

const cli = (o: object) => ({
  ts: "2026-01-01T10:00:00Z",
  kind: "tool" as const,
  feature: "plp-matching",
  model: "claude-sonnet-5-5",
  outcome: "ok" as const,
  ms: 100,
  input: 10,
  output: 5,
  cacheRead: 0,
  cacheWrite: 0,
  costUsd: null,
  ...o,
});
const agent = (o: object = {}) => ({
  ts: "2026-01-01T10:05:00Z",
  kind: "agent" as const,
  feature: "agent:porter",
  agent: "porter",
  model: "claude-sonnet-5-5",
  outcome: "ok" as const,
  ms: 60_000,
  input: 1_000_000,
  output: 500_000,
  cacheRead: 0,
  cacheWrite: 0,
  costUsd: null,
  dispatchId: "d1",
  models: {
    "claude-sonnet-5-5": { input: 1_000_000, output: 500_000, cacheRead: 0, cacheWrite: 0 },
  },
  ...o,
});

describe("agent dispatches stay out of the CLI's own numbers", () => {
  const lines = [cli({}), cli({}), agent()];

  it("usageByRole: total and byModel are the CLI's calls only", () => {
    const r = usageByRole(lines);
    expect(r.total?.calls).toBe(2);
    expect(r.byModel).toHaveLength(1);
    expect(r.byModel[0]).toMatchObject({
      key: "claude-sonnet-5-5",
      calls: 2,
      input: 20,
      output: 10,
    });
  });

  it("summarizeUsage: tokens, days and counts exclude agents, which have their own bucket", () => {
    const s = summarizeUsage(lines);
    expect(s).toMatchObject({ calls: 2, ok: 2, tokens: 30 });
    expect(s.days.map((d) => d.calls)).toEqual([2]);
    expect(s.agents.calls).toBe(1);
    expect(s.byAgent[0]?.agent).toBe("porter");
  });

  it("false positive: a ledger of agents only does not make the CLI look like it spent nothing silently", () => {
    const s = summarizeUsage([agent()]);
    expect(s.calls).toBe(0);
    expect(s.tokens).toBeNull();
    expect(s.agents.calls).toBe(1);
  });
});

describe("default prices", () => {
  it("prices an agent line with no --prices, and a dated model id resolves to its model", () => {
    const { lines } = priceLines([
      agent({
        models: {
          "claude-sonnet-5-5-20261101": { input: 1e6, output: 5e5, cacheRead: 0, cacheWrite: 0 },
        },
      }),
    ]);
    expect(lines[0]?.costUsd).toBeCloseTo(2 + 5); // 1M in at $2 + 0.5M out at $10
    expect(lines[0]?.costPartial).toBeUndefined();
    expect(priceFor({ a: 1 }, "a-20260101")).toBe(1);
  });

  const only = (model: string, t: Record<string, number>) => ({
    models: { [model]: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, ...t } },
  });

  it("a transcript that split the writes prices 5-minute and 1-hour apart, and is exact", () => {
    const { lines } = priceLines([
      agent(only("claude-sonnet-5-5", { cacheWrite: 3e6, cacheWrite1h: 1e6, cacheRead: 1e6 })),
    ]);
    // 2M x $2.50 (5m) + 1M x $4 (1h) + 1M x $0.10 (read)
    expect(lines[0]?.costUsd).toBeCloseTo(5 + 4 + 0.1);
    expect(lines[0]?.costPartial).toBeUndefined();
  });

  it("a total-only write is priced at the 5-minute rate and the cost is a floor", () => {
    const { lines } = priceLines([agent(only("claude-sonnet-5-5", { cacheWrite: 1e6 }))]);
    expect(lines[0]?.costUsd).toBeCloseTo(2.5);
    expect(lines[0]?.costPartial).toBe(true);
  });

  it("Haiku 5.5: cache read is $0.01; a dispatch that may have crossed 100K tokens of prompt is a floor", () => {
    const small = priceLines([agent(only("claude-haiku-5-5", { cacheRead: 1e6 }))]).lines[0];
    // 1M of reads is over 100K in total, so even this is a floor — but the rate is the listed one.
    expect(small?.costUsd).toBeCloseTo(0.01);
    expect(small?.costPartial).toBe(true);
    const tiny = priceLines([
      agent(only("claude-haiku-5-5", { input: 50_000, output: 1_000, cacheRead: 40_000 })),
    ]).lines[0];
    expect(tiny?.costPartial).toBeUndefined(); // 90K in total: no request can have been over 100K
  });

  it("a --prices table with no cache-write rate leaves those tokens out and says floor", () => {
    const { lines } = priceLines(
      [agent(only("m", { input: 1e6, cacheWrite: 1e6, cacheWrite1h: 0 }))],
      { m: { input: 3, output: 15, cacheRead: 0.3 } },
    );
    expect(lines[0]?.costUsd).toBeCloseTo(3);
    expect(lines[0]?.costPartial).toBe(true);
    expect(usageByRole([cli({})]).total?.costPartial).toBe(false);
  });

  it("the hub's by-agent and by-round buckets carry the floor, and an unpriced run makes the rest a floor too", () => {
    const priced = agent({ dispatchId: "a", round: 1 });
    const floor = agent({
      dispatchId: "b",
      round: 2,
      models: { "claude-sonnet-5-5": { input: 0, output: 0, cacheRead: 0, cacheWrite: 1e6 } },
    });
    const unknown = agent({
      dispatchId: "c",
      round: 3,
      models: { "some-future-model": { input: 5, output: 5, cacheRead: 0, cacheWrite: 0 } },
    });
    const s = summarizeUsage([priced, floor, unknown, agent({ dispatchId: "d", round: 1 })]);
    const round = (r: string) => s.byRound.find((x) => x.round === r);
    expect(round("1")).toMatchObject({ costPartial: false, unpricedRuns: 0 }); // exact: false-positive fixture
    expect(round("2")?.costPartial).toBe(true);
    expect(round("3")).toMatchObject({ costUsd: null, unpricedRuns: 1 });
    expect(s.agents).toMatchObject({ costPartial: true, unpricedRuns: 1 });
    expect(isFloor(round("1") as never)).toBe(false);
    expect(isFloor(s.agents)).toBe(true);
  });

  it("an unknown model stays unpriced and is listed", () => {
    const r = priceLines([
      agent({
        models: { "some-future-model": { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 } },
      }),
    ]);
    expect(r.lines[0]?.costUsd).toBeNull();
    expect(r.unpriced).toEqual(["some-future-model"]);
  });
});

describe("llmFeatureHealth", () => {
  it("scales linearly and still finds the silent run", () => {
    const many = Array.from({ length: 20_000 }, (_, i) =>
      cli({ ts: new Date(i * 1000).toISOString(), outcome: "empty" }),
    );
    const t = Date.now();
    expect(llmFeatureHealth(many)[0]?.run).toBe(20_000);
    expect(Date.now() - t).toBeLessThan(2000);
  });
});
