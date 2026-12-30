/**
 * Global test setup. We force the Claude Agent SDK provider to report
 * unavailable so tests don't accidentally try to invoke the real `claude`
 * CLI on a developer machine that happens to have `~/.claude/`. Tests that
 * specifically exercise the SDK provider can unmock locally.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, vi } from "vitest";

/**
 * Every test file gets an empty HOME of its own. The hub's defaults (`~/.config/parity/hub.json`,
 * `hub-settings.json` with its admin token, drafts, chat state, `~/.parity/config.json`,
 * `~/.claude/.credentials.json`…) all resolve through `homedir()`, several of them in a constant
 * computed at import: a test that passed no path read, and wrote, this machine's real files, and its
 * verdict depended on what they held. Set here, before any test file imports `src/`, so no test has
 * to remember a path option, and child processes inherit it. Playwright keeps its real browsers
 * directory (a download, not a credential); the env vars that move a default elsewhere are dropped.
 */
const home = mkdtempSync(join(tmpdir(), "parity-test-home-"));
// On Windows that directory is under %LOCALAPPDATA%, which does not move with the home.
if (process.platform !== "win32")
  process.env.PLAYWRIGHT_BROWSERS_PATH ||= join(
    homedir(),
    process.platform === "darwin" ? "Library/Caches" : ".cache",
    "ms-playwright",
  );
process.env.HOME = home;
process.env.USERPROFILE = home; // what `homedir()` reads on Windows
for (const k of [
  "PARITY_HOME",
  "PARITY_ACCOUNTS_DIR",
  "PARITY_LESSONS_HOME",
  "CLAUDE_CONFIG_DIR",
  "DECOCMS_HOME",
  "XDG_CONFIG_HOME", // where the `git` and `gh` a test starts look before the home
])
  delete process.env[k];
afterAll(() => rmSync(home, { recursive: true, force: true }));

vi.mock("../src/llm/providers/claude-agent-sdk.ts", () => ({
  isClaudeAgentSdkAvailable: () => false,
  callToolSdk: vi.fn(async () => null),
  callMessageSdk: vi.fn(async () => null),
}));
