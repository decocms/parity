import { afterEach, expect, it, vi } from "vitest";
import { isClaudeAgentSdkAvailable } from "../../src/llm/providers/claude-agent-sdk.ts";

vi.mock("node:os", async (orig) => ({
  ...(await orig<typeof import("node:os")>()),
  homedir: () => "/nonexistent-home",
}));
afterEach(() => vi.unstubAllEnvs());

it("a handed subscription token is a login, on a machine with none; no token is not", () => {
  vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
  expect(isClaudeAgentSdkAvailable()).toBe(false);
  vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "sk-ant-oat-example");
  expect(isClaudeAgentSdkAvailable()).toBe(true);
});
