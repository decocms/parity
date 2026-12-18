import { describe, expect, it } from "vitest";
import { priceFor } from "../../src/llm/prices.ts";
import { llmFeatureHealth, priceLines, summarizeUsage, usageByRole } from "../../src/llm/usage.ts";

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

  it("an unconfirmed cache-write rate leaves those tokens out and marks the cost a floor", () => {
    const { lines } = priceLines([
      agent({
        models: { "claude-sonnet-5-5": { input: 0, output: 0, cacheRead: 1e6, cacheWrite: 1e6 } },
      }),
    ]);
    expect(lines[0]?.costUsd).toBeCloseTo(0.1);
    expect(lines[0]?.costPartial).toBe(true);
    expect(usageByRole([cli({})]).total?.costPartial).toBe(false);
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
