import { describe, expect, it } from "vitest";
import { DEFAULT_PRICES, priceFor } from "../../src/llm/prices.ts";
import { priceLines } from "../../src/llm/usage.ts";

describe("DEFAULT_PRICES", () => {
  it("prices the current Opus and Sonnet, cache tiers included", () => {
    expect(priceFor(DEFAULT_PRICES, "claude-opus-5-6")).toEqual({
      input: 4,
      output: 20,
      cacheRead: 0.2,
      cacheCreation: 5,
      cacheCreation1h: 8,
    });
    expect(priceFor(DEFAULT_PRICES, "claude-sonnet-5-6-20261201")).toEqual({
      input: 2,
      output: 10,
      cacheRead: 0.1,
      cacheCreation: 2.5,
      cacheCreation1h: 4,
    });
  });

  it("a dispatch on them is no longer unpriced", () => {
    const { lines, unpriced } = priceLines([
      {
        kind: "agent",
        models: { "claude-opus-5-6": { input: 1e6, output: 0, cacheRead: 0, cacheWrite: 0 } },
      },
    ]);
    expect(unpriced).toEqual([]);
    expect(lines[0]?.costUsd).toBeCloseTo(4);
  });
});
