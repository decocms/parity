import { afterEach, describe, expect, it, vi } from "vitest";
import {
  applyModelOverrides,
  DEFAULT_FEATURE_TIER,
  PROVIDER_MODELS,
  resetModelOverrides,
  resolveModel,
} from "../../src/llm/models.ts";

afterEach(() => resetModelOverrides());

describe("model tiers (#256)", () => {
  it("explain defaults to sonnet, not opus", () => {
    expect(DEFAULT_FEATURE_TIER.explain).toBe("sonnet");
    expect(resolveModel("explain", "anthropic")).toBe(PROVIDER_MODELS.anthropic.sonnet);
  });

  it("--llm-premium bumps reasoning-heavy features to opus, leaves mechanical ones cheap", () => {
    applyModelOverrides({ premium: true });
    expect(resolveModel("explain", "anthropic")).toBe(PROVIDER_MODELS.anthropic.opus);
    expect(resolveModel("visual-diff", "anthropic")).toBe(PROVIDER_MODELS.anthropic.opus);
    // mechanical features stay on their cheaper default
    expect(resolveModel("selector-discovery", "anthropic")).toBe(PROVIDER_MODELS.anthropic.sonnet);
    expect(resolveModel("search-terms", "anthropic")).toBe(PROVIDER_MODELS.anthropic.haiku);
  });

  it("explicit --llm-tier-default wins over premium", () => {
    applyModelOverrides({ premium: true, defaultTier: "haiku" });
    expect(resolveModel("explain", "anthropic")).toBe(PROVIDER_MODELS.anthropic.haiku);
  });

  it("resetModelOverrides clears premium", () => {
    applyModelOverrides({ premium: true });
    resetModelOverrides();
    expect(resolveModel("explain", "anthropic")).toBe(PROVIDER_MODELS.anthropic.sonnet);
  });
});

describe("PARITY_LLM_MODEL per-feature override (#800)", () => {
  afterEach(() => {
    delete process.env.PARITY_LLM_MODEL;
  });

  it("moves only the named role; the CLI flag still wins", () => {
    process.env.PARITY_LLM_MODEL = "step-recovery=claude-haiku-4-5";
    expect(resolveModel("step-recovery", "anthropic")).toBe("claude-haiku-4-5");
    expect(resolveModel("selector-discovery", "anthropic")).toBe(PROVIDER_MODELS.anthropic.sonnet);
    applyModelOverrides({ perFeature: { "step-recovery": "claude-opus-5" } });
    expect(resolveModel("step-recovery", "anthropic")).toBe("claude-opus-5");
  });

  it("says a malformed entry out loud instead of silently running the default", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    process.env.PARITY_LLM_MODEL = "step-recovry=claude-haiku-4-5";
    expect(resolveModel("step-recovery", "anthropic")).toBe(PROVIDER_MODELS.anthropic.sonnet);
    expect(spy).toHaveBeenCalledWith(expect.stringContaining('unknown feature "step-recovry"'));
    spy.mockRestore();
  });
});
