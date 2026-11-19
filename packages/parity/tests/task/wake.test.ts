import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { taskAddCommand } from "../../src/commands/task.ts";
import { paneState as cliPaneState } from "../../src/task/wake.ts";

const root = resolve(__dirname, "..", "..", "..", "..");
const { paneState } = await import(resolve(root, "hooks", "lib", "pane.mjs"));
const fixture = (n: string) => readFileSync(resolve(__dirname, "..", "plugin", "fixtures", "panes", `${n}.txt`), "utf8");

// the cursors the real-screen suite in plugin/context-restart.test.ts uses
const SCREENS: [string, { x: number; y: number } | undefined][] = [
  ["idle-after-turn", undefined],
  ["idle-placeholder", undefined],
  ["idle-ghost", { x: 2, y: 47 }],
  ["busy", undefined],
  ["typed", { x: 12, y: 47 }],
  ["slash-menu", { x: 7, y: 47 }],
  ["help-dialog", { x: 9, y: 30 }],
  ["usage-dialog", { x: 31, y: 3 }],
  ["trust-dialog", undefined],
  ["theme-dialog", undefined],
];

describe("the CLI's paneState copy", () => {
  it("agrees with hooks/lib/pane.mjs on every real screen (floor: the fixtures exist)", () => {
    expect(SCREENS.length).toBeGreaterThanOrEqual(9);
    for (const [n, cursor] of SCREENS) {
      expect(cliPaneState(fixture(n), cursor), n).toBe(paneState(fixture(n), cursor));
    }
    // and at least one screen is idle, or the comparison above proves nothing about the nudge path
    const idle = (t: string) => paneState(t, { x: 2, y: 3 });
    expect(idle("\n\n────────────────\n❯ \n────────────────\n  ⏵⏵ accept edits on")).toBe("idle");
  });
});

describe("parity task add — the tmux nudge", () => {
  let dir: string;
  let log: string;
  const prev = { bin: process.env.PARITY_TMUX_BIN };
  const IDLE = "'' '' '────────────────' '❯ ' '────────────────' '  ⏵⏵ accept edits on (shift+tab to cycle)'";
  const fake = (screen: string, cursor: string) => {
    const f = join(dir, "tmux-fake");
    // `-S <socket>` precedes the verb; skip it
    writeFileSync(
      f,
      `#!/bin/sh\n[ "$1" = -S ] && shift 2\nif [ "$1" = capture-pane ]; then printf '%s\\n' ${screen}; elif [ "$1" = display-message ]; then echo "${cursor}"; else echo "$@" >> "${log}"; fi\n`,
    );
    chmodSync(f, 0o755);
    process.env.PARITY_TMUX_BIN = f;
  };
  const record = () => writeFileSync(join(dir, "pane.json"), JSON.stringify({ pane: "%7", socket: "/tmp/x" }));
  const sent = () => {
    try {
      return readFileSync(log, "utf8").trim().split("\n");
    } catch {
      return [];
    }
  };

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "parity-task-"));
    mkdirSync(dir, { recursive: true });
    log = join(dir, "tmux.log");
  });
  afterEach(() => {
    if (prev.bin === undefined) {
      Reflect.deleteProperty(process.env, "PARITY_TMUX_BIN");
    } else process.env.PARITY_TMUX_BIN = prev.bin;
  });

  it("types /parity:resume literally, then Enter, into an idle pane", () => {
    record();
    fake(IDLE, "2 3");
    expect(taskAddCommand("fix the header", { dir })).toBe(0);
    expect(sent()).toEqual(["send-keys -t %7 -l /parity:resume", "send-keys -t %7 Enter"]);
  });

  it.each([
    ["busy", "'x' '────────────────' '❯ ' '────────────────' '  esc to interrupt'", "2 2"],
    ["dialog", "'Do you want to proceed?' '❯ 1. Yes' '  2. No'", "2 1"],
    ["typed", "'' '' '────────────────' '❯ half a message' '────────────────'", "17 3"],
  ])("never types into a %s pane", (_n, screen, cursor) => {
    record();
    fake(screen, cursor);
    expect(taskAddCommand("fix the header", { dir })).toBe(0);
    expect(sent()).toEqual([]);
  });

  it("--no-wake and a missing pane record type nothing", () => {
    fake(IDLE, "2 3");
    record();
    taskAddCommand("a", { dir, wake: false });
    expect(sent()).toEqual([]);
    writeFileSync(join(dir, "pane.json"), "{}");
    taskAddCommand("b", { dir });
    expect(sent()).toEqual([]);
  });
});
