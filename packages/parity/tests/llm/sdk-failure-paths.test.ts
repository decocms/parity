import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type UsageLine, recordUsage } from "../../src/llm/usage.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

// What the faked SDK stream yields for the next call; the provider under test is the real one.
let stream: unknown[] = [];
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: async function* () {
    for (const m of stream) {
      if (m instanceof Error) throw m;
      yield m;
    }
  },
}));

const ZERO = {
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
};
const result = (over: Record<string, unknown>) => ({
  type: "result",
  subtype: "success",
  is_error: false,
  usage: ZERO,
  total_cost_usd: 0,
  ...over,
});

describe("Agent SDK failure paths are `error` with a reason, never a silent `empty`", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  beforeEach(() => {
    tmp = makeTmpDir();
    process.env.PARITY_USAGE_LOG = join(tmp.path, "llm-usage.jsonl");
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    delete process.env.PARITY_USAGE_LOG;
    vi.restoreAllMocks();
    tmp.cleanup();
  });

  async function run(messages: unknown[], kind: "tool" | "message" = "tool", model = "sonnet") {
    stream = messages;
    const sdk = await vi.importActual<typeof import("../../src/llm/providers/claude-agent-sdk.ts")>(
      "../../src/llm/providers/claude-agent-sdk.ts",
    );
    const meta = {
      kind,
      feature: "component-detection",
      provider: "claude-agent-sdk",
      model,
    };
    const base = {
      feature: "component-detection",
      systemPrompt: "s",
      userText: "u",
      model,
      timeoutMs: 5000,
    };
    const out = await recordUsage(meta as never, () =>
      kind === "tool"
        ? sdk.callToolSdk({
            ...base,
            tool: { name: "t", description: "d", inputSchema: { type: "object" } },
          } as never)
        : sdk.callMessageSdk(base as never),
    );
    const lines: UsageLine[] = readFileSync(process.env.PARITY_USAGE_LOG as string, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
    return { out, line: lines[0] as UsageLine };
  }

  it("is_error with zeroed usage", async () => {
    const { out, line } = await run([
      result({ is_error: true, result: "Not logged in · Please run /login" }),
    ]);
    expect(out).toBeNull();
    expect(line.outcome).toBe("error");
    expect(line.error).toMatch(/not logged in/i);
    expect(line.input).toBeNull(); // unreported, not a measured 0
  });

  // The ledger's 73 silent `empty` lines: a pinned id (`claude-sonnet-5`) through the Agent SDK,
  // ~0.8 s, no tokens, no reason. What Claude Code says to a model it will not serve is simulated
  // here (the exact wording is not asserted); the point is that either shape is an `error` that
  // names the model problem and keeps the id that was asked for.
  it("a model the CLI will not serve: an is_error result becomes `error` with the reason, and the pinned id is kept", async () => {
    const { out, line } = await run(
      [
        result({
          is_error: true,
          result:
            "There's an issue with the selected model (claude-sonnet-5). It may not exist or you may not have access to it.",
        }),
      ],
      "tool",
      "claude-sonnet-5",
    );
    expect(out).toBeNull();
    expect(line).toMatchObject({ outcome: "error", model: "claude-sonnet-5" });
    expect(line.error).toMatch(/selected model/);
  });

  it("a model the CLI will not serve: the process exiting before any API call is an `error` with its message", async () => {
    const { out, line } = await run(
      [new Error("Claude Code process exited with code 1")],
      "tool",
      "claude-sonnet-5",
    );
    expect(out).toBeNull();
    expect(line).toMatchObject({ outcome: "error", model: "claude-sonnet-5" });
    expect(line.error).toMatch(/exited with code 1/);
  });

  it("an error subtype with zeroed usage", async () => {
    const { line } = await run([result({ subtype: "error_during_execution", is_error: true })]);
    expect(line.outcome).toBe("error");
    expect(line.error).toBe("error_during_execution");
  });

  it("a stream that ends without a result message", async () => {
    const { out, line } = await run([{ type: "assistant", message: {} }]);
    expect(out).toBeNull();
    expect(line.outcome).toBe("error");
    expect(line.error).toMatch(/without a result/);
  });

  it("success without structured_output and no text", async () => {
    const { out, line } = await run([result({})]);
    expect(out).toBeNull();
    expect(line.outcome).toBe("error");
    expect(line.error).toMatch(/without a structured output/);
  });

  it.each(['"null"', "null", "[]", "3"])(
    "success whose reply parses to a non-object (%s)",
    async (text) => {
      const { out, line } = await run([result({ result: text.replaceAll('"', "") })]);
      expect(out).toBeNull();
      expect(line.outcome).toBe("error");
      expect(line.error).toMatch(/not a JSON object/);
    },
  );

  it("a message call that succeeds without text", async () => {
    const { out, line } = await run([result({})], "message");
    expect(out).toBeNull();
    expect(line.outcome).toBe("error");
  });

  it("false-positive fixture: a real structured answer stays ok", async () => {
    const { out, line } = await run([
      result({
        structured_output: { labels: ["a"] },
        usage: { ...ZERO, input_tokens: 9, output_tokens: 4 },
      }),
    ]);
    expect(out).toEqual({ labels: ["a"] });
    expect(line.outcome).toBe("ok");
    expect(line.output).toBe(4);
  });
});
