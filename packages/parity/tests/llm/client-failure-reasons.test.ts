import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockCreate = vi.fn();
vi.mock("@anthropic-ai/sdk", () => ({
  default: vi.fn().mockImplementation(() => ({ messages: { create: mockCreate } })),
}));
vi.mock("../../src/llm/providers/claude-agent-sdk.ts", () => ({
  isClaudeAgentSdkAvailable: () => false,
  callToolSdk: vi.fn(),
  callMessageSdk: vi.fn(),
}));

import { callMessage, callTool, resetLlmState } from "../../src/llm/client.ts";
import type { UsageLine } from "../../src/llm/usage.ts";
import { mockFetch } from "../helpers/mock-fetch.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

// The direct-API and OpenRouter paths used to leave a call that answered nothing as `empty`, with no
// reason: the shape of the 73 silent lines. Each one is now an `error` that says why.
describe("direct providers: a call that answered nothing is `error` with the reason", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let restore: (() => void) | undefined;
  let spy: ReturnType<typeof vi.spyOn> | undefined;
  const tool = { name: "t", description: "d", inputSchema: { type: "object" } };
  const ask = () => callTool({ feature: "step-recovery", systemPrompt: "s", userText: "u", tool });
  const line = (): UsageLine =>
    JSON.parse(
      readFileSync(process.env.PARITY_USAGE_LOG as string, "utf8")
        .trim()
        .split("\n")[0] as string,
    );

  beforeEach(() => {
    tmp = makeTmpDir();
    process.env.PARITY_USAGE_LOG = join(tmp.path, "llm-usage.jsonl");
    process.env.ANTHROPIC_API_KEY = "";
    process.env.OPENROUTER_API_KEY = "";
    mockCreate.mockReset();
    spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => {
    restore?.();
    restore = undefined;
    delete process.env.PARITY_USAGE_LOG;
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.OPENROUTER_API_KEY;
    resetLlmState();
    spy?.mockRestore();
    tmp.cleanup();
  });

  it("anthropic: a response with no tool_use block", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-test";
    mockCreate.mockResolvedValue({
      content: [{ type: "text", text: "no" }],
      stop_reason: "max_tokens",
      usage: {},
    });
    expect(await ask()).toBeNull();
    expect(line()).toMatchObject({ outcome: "error" });
    expect(line().error).toMatch(/no t tool_use block.*max_tokens/);
  });

  it("anthropic: an API error (an unserved model id, say) keeps its message", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-test";
    mockCreate.mockRejectedValue(new Error("404 model: claude-sonnet-x not found"));
    expect(await ask()).toBeNull();
    expect(line()).toMatchObject({ outcome: "error" });
    expect(line().error).toMatch(/not found/);
  });

  it("anthropic message: no text block", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-test";
    mockCreate.mockResolvedValue({ content: [], stop_reason: "refusal", usage: {} });
    expect(await callMessage({ feature: "explain", systemPrompt: "s", userText: "u" })).toBe("");
    expect(line().error).toMatch(/no text block.*refusal/);
  });

  it("openrouter: an HTTP 401", async () => {
    process.env.OPENROUTER_API_KEY = "or-test";
    ({ restore } = mockFetch({ "/api/v1/chat/completions": { status: 401, body: "bad key" } }));
    expect(await ask()).toBeNull();
    expect(line()).toMatchObject({ outcome: "error" });
    expect(line().error).toMatch(/HTTP 401/);
  });

  it("openrouter: an answer with no tool call", async () => {
    process.env.OPENROUTER_API_KEY = "or-test";
    ({ restore } = mockFetch({
      "/api/v1/chat/completions": {
        status: 200,
        body: JSON.stringify({ choices: [{ message: { content: "hm" } }] }),
      },
    }));
    expect(await ask()).toBeNull();
    expect(line().error).toMatch(/no t tool call/);
  });

  it("false positive: an answered call stays `ok` with no error", async () => {
    process.env.ANTHROPIC_API_KEY = "sk-test";
    mockCreate.mockResolvedValue({
      content: [{ type: "tool_use", name: "t", input: { x: 1 } }],
      stop_reason: "tool_use",
      usage: { input_tokens: 3, output_tokens: 4 },
    });
    expect(await ask()).toEqual({ x: 1 });
    expect(line().outcome).toBe("ok");
    expect(line().error).toBeUndefined();
  });
});
