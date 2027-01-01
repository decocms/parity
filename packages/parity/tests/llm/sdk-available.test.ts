import { afterEach, expect, it, vi } from "vitest";
import { isClaudeAgentSdkAvailable } from "../../src/llm/providers/claude-agent-sdk.ts";

// The setup file mocks it for every other test; its empty HOME is a machine with no login.
vi.unmock("../../src/llm/providers/claude-agent-sdk.ts");
afterEach(() => vi.unstubAllEnvs());

it("a handed subscription token is a login, on a machine with none; no token is not", () => {
  vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "");
  expect(isClaudeAgentSdkAvailable()).toBe(false);
  vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "sk-ant-oat-example");
  expect(isClaudeAgentSdkAvailable()).toBe(true);
});
