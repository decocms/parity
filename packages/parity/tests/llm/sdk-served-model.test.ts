import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type UsageLine, recordUsage } from "../../src/llm/usage.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

// The SDK itself is faked; the provider under test is the real one (tests/setup.ts mocks it).
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: async function* () {
    yield {
      type: "result",
      subtype: "success",
      is_error: false,
      result: "ok",
      usage: { input_tokens: 10, output_tokens: 5 },
      total_cost_usd: 0.001,
      // Claude Code resolved the alias; a small side call on another model must not win.
      modelUsage: {
        "claude-haiku-5-5": { outputTokens: 1 },
        "claude-sonnet-5-5": { outputTokens: 5 },
      },
    };
  },
}));

describe("Agent SDK usage line", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  beforeEach(() => {
    tmp = makeTmpDir();
    process.env.PARITY_USAGE_LOG = join(tmp.path, "llm-usage.jsonl");
  });
  afterEach(() => {
    delete process.env.PARITY_USAGE_LOG;
    tmp.cleanup();
  });

  it("records the concrete model that served an alias, and the alias as requestedModel", async () => {
    const { callMessageSdk } = await vi.importActual<
      typeof import("../../src/llm/providers/claude-agent-sdk.ts")
    >("../../src/llm/providers/claude-agent-sdk.ts");
    const meta = {
      kind: "message" as const,
      feature: "explain",
      provider: "claude-agent-sdk",
      model: "sonnet",
    };
    const out = await recordUsage(meta, () =>
      callMessageSdk({
        feature: "explain",
        systemPrompt: "s",
        userText: "u",
        model: "sonnet",
        timeoutMs: 5000,
      } as never),
    );
    expect(out).toBe("ok");
    const lines: UsageLine[] = readFileSync(process.env.PARITY_USAGE_LOG as string, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      model: "claude-sonnet-5-5",
      requestedModel: "sonnet",
      input: 10,
      output: 5,
    });
  });
});
