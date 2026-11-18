import { spawn } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(__dirname, "..", "..", "..", "..");
const script = resolve(root, "hooks", "resume-when-ready.mjs");
const screen = (n: string) => resolve(__dirname, "fixtures", "panes", `${n}.txt`);

// Spies: `claude` and `tmux` only log argv. The fake tmux answers capture-pane
// with a fixture and the cursor with the one calibrated for it.
function setup(opts: { pane?: string; screenFile?: string; events?: object[]; atMs?: number }) {
  const dir = mkdtempSync(join(tmpdir(), "parity-rwr-"));
  const parity = join(dir, ".parity");
  mkdirSync(parity, { recursive: true });
  const spy = (name: string, body: string) => {
    const bin = join(dir, name);
    writeFileSync(bin, `#!/bin/sh\necho "$*" >> "${join(dir, `${name}.log`)}"\n${body}\n`);
    chmodSync(bin, 0o755);
    return bin;
  };
  const claude = spy("claude", "");
  const tmux = spy(
    "tmux",
    `case "$1" in capture-pane) cat "${opts.screenFile ?? screen("idle-after-turn")}";; display-message) echo "2 47";; esac`,
  );
  const pausedFile = join(parity, "paused.json");
  writeFileSync(
    pausedFile,
    JSON.stringify({
      at: new Date(opts.atMs ?? Date.now() - 60_000).toISOString(),
      sessionId: "s1",
      cwd: dir,
      ...(opts.pane ? { pane: opts.pane } : {}),
    }),
  );
  writeFileSync(
    join(parity, "events.jsonl"),
    (opts.events ?? []).map((e) => `${JSON.stringify(e)}\n`).join(""),
  );
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !k.startsWith("CONDUCTOR_")),
  );
  const child = spawn(process.execPath, [script, pausedFile], {
    env: {
      ...env,
      PARITY_CLAUDE_BIN: claude,
      PARITY_TMUX_BIN: tmux,
      PARITY_PROBE_INTERVAL_MS: "150",
      PARITY_CLAUDE_TOKEN_DIR: join(dir, "no-pool"),
    },
    stdio: "ignore",
  });
  const exited = new Promise<number | null>((r) => child.on("exit", r));
  const log = (n: string) =>
    existsSync(join(dir, `${n}.log`)) ? readFileSync(join(dir, `${n}.log`), "utf8") : "";
  const events = () =>
    readFileSync(join(parity, "events.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  return { dir, pausedFile, child, exited, log, events };
}

describe("resume-when-ready never starts a copy of a live session", () => {
  it("control: no pane, no activity → resumes headless (the spy is reached)", async () => {
    const t = setup({});
    await t.exited;
    expect(t.log("claude")).toContain("--resume s1");
    expect(t.events().map((e) => e.type)).toContain("resumed");
  });

  it("an orchestrator event after the pause → stands down, no claude --resume", async () => {
    const t = setup({ events: [{ ts: new Date().toISOString(), type: "phase-change" }] });
    await t.exited;
    expect(t.log("claude")).not.toContain("--resume");
    expect(t.events().find((e) => e.type === "resume-skipped")?.reason).toBe("session-active");
  });

  it("an agent-stop alone is not proof of a live session", async () => {
    const t = setup({ events: [{ ts: new Date().toISOString(), type: "agent-stop" }] });
    await t.exited;
    expect(t.events().map((e) => e.type)).toContain("resumed");
  });

  it("deleting paused.json stands the resumer down", async () => {
    const t = setup({});
    await new Promise((r) => setTimeout(r, 60)); // already waiting, not just starting
    rmSync(t.pausedFile);
    expect(await t.exited).toBe(0);
    expect(t.log("claude")).not.toContain("--resume");
    expect(t.events().find((e) => e.type === "resume-skipped")?.reason).toBe("paused-removed");
  });

  it("pane idle → types /parity:resume into that pane, no claude copy", async () => {
    const t = setup({ pane: "%7" });
    await t.exited;
    expect(t.log("tmux")).toMatch(/send-keys -t %7 -l \/parity:resume/);
    expect(t.log("claude")).not.toContain("--resume");
    expect(t.events().find((e) => e.type === "resumed")?.via).toBe("tmux");
  });

  it("pane still on a dialog → types nothing and starts no copy", async () => {
    const t = setup({ pane: "%7", screenFile: screen("usage-dialog") });
    // Wait for two looks at the pane, not a fixed time: under a loaded test run the first probe
    // can take longer than any sleep, and two looks prove it went back to waiting, not typing.
    const deadline = Date.now() + 15_000;
    while ((t.log("tmux").match(/capture-pane/g) ?? []).length < 2 && Date.now() < deadline)
      await new Promise((r) => setTimeout(r, 100));
    t.child.kill();
    expect((t.log("tmux").match(/capture-pane/g) ?? []).length).toBeGreaterThanOrEqual(2);
    expect(t.log("tmux")).not.toContain("send-keys");
    expect(t.log("claude")).not.toContain("--resume");
  });
});
