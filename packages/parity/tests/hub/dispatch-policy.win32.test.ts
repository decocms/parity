/** The same policy with Windows path rules (`path.win32`), on any machine. Not a Windows run: no real file is touched. */
import { expect, it, vi } from "vitest";
import { type Policy, judge } from "../../src/hub/dispatch-policy.ts";

vi.mock("node:path", async (load) => {
  const { win32 } = await load<typeof import("node:path")>();
  return { ...win32, default: win32 };
});
vi.mock("node:os", async (load) => ({
  ...(await load<typeof import("node:os")>()),
  homedir: () => "C:\\Users\\u",
}));

const worktree = "C:\\work\\.parity\\worktrees\\7";
const p: Policy = {
  agent: "fixer",
  tools: { fixer: ["Bash", "Write"] },
  worktree,
  scratch: "C:\\Users\\u\\AppData\\Local\\Temp\\parity-dispatch-x",
  dir: "C:\\work\\.parity",
  branch: "fix/7-menu",
  pushTo: ["origin"],
  aliases: {},
  routes: { state: "none" },
};
const write = (file_path: string) => judge("Write", { file_path }, p)?.action ?? null;
const bash = (command: string) => judge("Bash", { command }, p)?.action ?? null;

it.each([
  "C:\\Users\\u\\.bashrc",
  "D:\\x",
  "\\\\server\\share\\x",
  "..\\..\\x",
  "../../state.json",
  "~\\.bashrc",
  `${worktree}\\.git\\config`,
  `${worktree}/.git/hooks/pre-push`,
  `${worktree}\\.GIT\\config`,
  `${worktree}\\GIT~1\\config`,
  `${worktree}\\.git.\\config`,
  `${worktree}-evil\\a.ts`,
  "C:\\work\\.parity\\questions.jsonl",
])("refuses a write to %s", (file) => {
  expect(write(file)).toBe("outside-worktree");
});
it.each([
  `${worktree}\\src\\a.ts`,
  "src\\a.ts",
  "src/a.ts",
  "..foo\\a.ts",
  ".gitignore",
  ".github\\workflows\\ci.yml",
  `${p.scratch}\\x.log`,
  "C:\\work\\.parity\\qa\\x.json",
])("lets a write to %s through", (file) => {
  expect(write(file)).toBeNull();
});
it("reads a shell command the same way", () => {
  expect(bash("echo x > ../../state.json")).toBe("outside-worktree");
  expect(bash("rm -rf 'C:\\Users\\u'")).toBe("outside-worktree");
  expect(bash("'C:\\Program Files\\Git\\cmd\\git.exe' push origin main")).toBe("push");
  expect(bash("echo x > src/a.ts && rm -rf dist > /dev/null")).toBeNull();
});
