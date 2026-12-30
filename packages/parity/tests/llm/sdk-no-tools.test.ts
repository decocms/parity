import { expect, it, vi } from "vitest";

const calls: Array<{ options: Record<string, unknown> }> = [];
// The SDK itself is faked; the provider under test is the real one (tests/setup.ts mocks it).
vi.mock("@anthropic-ai/claude-agent-sdk", () => ({
  query: async function* (q: { options: Record<string, unknown> }) {
    calls.push(q);
    yield {
      type: "result",
      subtype: "success",
      is_error: false,
      result: "ok",
      structured_output: { a: 1 },
    };
  },
}));

// The prompt carries third-party page text. `allowedTools: []` alone leaves the tools in place and
// lets a read through; `tools: []` is what removes them.
it("gives the model no built-in tool, in both kinds of call", async () => {
  const { callMessageSdk, callToolSdk } = await vi.importActual<
    typeof import("../../src/llm/providers/claude-agent-sdk.ts")
  >("../../src/llm/providers/claude-agent-sdk.ts");
  const base = {
    feature: "explain",
    systemPrompt: "s",
    userText: "u",
    model: "sonnet",
    timeoutMs: 5000,
  };
  await callMessageSdk(base as never);
  await callToolSdk({ ...base, tool: { name: "t", inputSchema: { type: "object" } } } as never);
  expect(calls).toHaveLength(2);
  for (const { options } of calls) expect(options.tools).toEqual([]);
});
