import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { INHERITED } from "../src/hub/dispatch.ts";
import { generalChat } from "../src/hub/general-chat.ts";
import { pluginRefusal } from "../src/plugin-handshake.ts";
import { makeTmpDir } from "./helpers/tmp-dir.ts";

let tmp: ReturnType<typeof makeTmpDir>;
beforeEach(() => {
  tmp = makeTmpDir("parity-handshake-");
});
afterEach(() => tmp.cleanup());

/** A plugin install on disk, as Claude Code lays it out. */
function plugin(name: string, version: string, dir = join(tmp.path, `${name}-${version}`)) {
  mkdirSync(join(dir, ".claude-plugin"), { recursive: true });
  writeFileSync(join(dir, ".claude-plugin", "plugin.json"), JSON.stringify({ name, version }));
  return dir;
}

describe("pluginRefusal (#907)", () => {
  it("refuses a 1.x CLI called from a 0.x plugin's agents (Bash tool) and hooks, in one sentence", () => {
    const root = plugin("parity", "0.36.7");
    for (const env of [{ PARITY_PLUGIN_ROOT: root }, { CLAUDE_PLUGIN_ROOT: root }]) {
      const why = pluginRefusal({ cliVersion: "1.0.0", env });
      expect(why).toContain("parity 1.0.0");
      expect(why).toContain("0.36.7");
      expect(why).toContain("@decocms/parity@0");
      expect(why).toContain("parity hub");
      // The guide it links is a file of this repository.
      const guide = /github\.com\/decocms\/parity\/blob\/main\/(\S+)$/.exec(why ?? "")?.[1];
      expect(guide).toBe("packages/parity/docs/moving-to-1.0.md");
      expect(existsSync(resolve(__dirname, "../../..", guide as string)), guide).toBe(true);
      expect(why?.split(/\.\s/).length, "one sentence").toBe(1);
    }
  });

  it("lets a 1.x CLI run from a hub dispatch, even when the hub was started from a plugin session", () => {
    const root = plugin("parity", "0.36.7");
    const hubEnv = {
      PATH: "/usr/bin",
      HOME: "/home/x",
      CLAUDE_PLUGIN_ROOT: root,
      PARITY_PLUGIN_ROOT: root,
    };
    // What a dispatched agent inherits: the allow-list in hub/dispatch.ts, plus what the dispatch sets.
    const agentEnv = {
      ...Object.fromEntries(Object.entries(hubEnv).filter(([k]) => INHERITED.test(k))),
      PARITY_AGENT: "porter",
    };
    expect(Object.keys(agentEnv).sort()).toEqual(["HOME", "PARITY_AGENT", "PATH"]);
    expect(pluginRefusal({ cliVersion: "1.0.0", env: agentEnv })).toBeNull();
  });

  it("lets a 1.x CLI run in the hub's own Claude sessions, which load the plugin of this very checkout", () => {
    const own = plugin("parity", "0.36.7", join(tmp.path, "checkout"));
    const env = { CLAUDE_PLUGIN_ROOT: `${own}/`, PARITY_PLUGIN_ROOT: own };
    expect(pluginRefusal({ cliVersion: "1.0.0", env, ownRoot: own })).toBeNull();
    // The same plugin from anywhere else is an old install.
    expect(pluginRefusal({ cliVersion: "1.0.0", env, ownRoot: tmp.path })).not.toBeNull();
  });

  it("lets the hub's own sessions run with an old plugin installed, which is what they load from an npm install", () => {
    const env = { PARITY_PLUGIN_ROOT: plugin("parity", "0.40.0") };
    expect(pluginRefusal({ cliVersion: "1.0.0", env })).toContain("/plugin");
    expect(pluginRefusal({ cliVersion: "1.0.0", env: { ...env, PARITY_HUB_SESSION: "1" } })).toBeNull();
  });

  it("is told by the hub's chat that the session is the hub's", async () => {
    const claude = join(tmp.path, "claude.sh");
    const seen = join(tmp.path, "seen");
    writeFileSync(claude, `#!/bin/sh\necho "[$PARITY_HUB_SESSION]" > ${seen}\n`, { mode: 0o755 });
    process.env.PARITY_CLAUDE_BIN = claude;
    try {
      // `turn` is the owner line's id, how a question from Sessões finds its answer (session-ask.ts).
      expect(generalChat(join(tmp.path, "chat")).send("hi", [])).toMatchObject({ ok: true, turn: expect.any(String) });
      await vi.waitFor(() => expect(readFileSync(seen, "utf8")).toBe("[1]\n"), { timeout: 5000 });
    } finally {
      delete process.env.PARITY_CLAUDE_BIN;
    }
  });

  it("lets a 1.x CLI run from a terminal", () => {
    expect(
      pluginRefusal({ cliVersion: "1.0.0", env: { PATH: "/usr/bin", TERM: "xterm" } }),
    ).toBeNull();
  });

  it("changes nothing for a 0.x CLI called from the 0.x plugin", () => {
    const root = plugin("parity", "0.36.7");
    const env = { PARITY_PLUGIN_ROOT: root, CLAUDE_PLUGIN_ROOT: root };
    for (const cliVersion of ["0.36.0", "0.99.1", "0.0.0"])
      expect(pluginRefusal({ cliVersion, env })).toBeNull();
  });

  it("does not refuse another plugin's hook, a 1.x plugin, or a root it cannot read", () => {
    const cases = [
      { CLAUDE_PLUGIN_ROOT: plugin("other", "0.2.0") },
      { PARITY_PLUGIN_ROOT: plugin("parity", "1.0.0") },
      { PARITY_PLUGIN_ROOT: join(tmp.path, "gone") },
    ];
    expect(cases).toHaveLength(3);
    for (const env of cases) expect(pluginRefusal({ cliVersion: "1.2.0", env })).toBeNull();
  });
});

describe("hooks/plugin-env.mjs", () => {
  const hook = resolve(__dirname, "../../../hooks/plugin-env.mjs");

  it("exports the plugin's root to the session's Bash commands, which the CLI then reads", () => {
    const root = plugin("parity", "0.36.7", join(tmp.path, "it's here"));
    const envFile = join(tmp.path, "env.sh");
    writeFileSync(envFile, "export EARLIER=1\n");
    execFileSync(process.execPath, [hook], {
      env: { PATH: process.env.PATH, CLAUDE_ENV_FILE: envFile, CLAUDE_PLUGIN_ROOT: root },
    });
    expect(readFileSync(envFile, "utf8")).toMatch(/^export EARLIER=1\n/);
    // What Claude Code does before each Bash command: run the file in the command's shell.
    const seen = execFileSync(
      "bash",
      ["-c", `. "$1"; printf %s "$PARITY_PLUGIN_ROOT"`, "_", envFile],
      {
        encoding: "utf8",
      },
    );
    expect(seen).toBe(root);
    expect(
      pluginRefusal({ cliVersion: "1.0.0", env: { PARITY_PLUGIN_ROOT: seen } }),
    ).not.toBeNull();
  });

  it("writes nothing and exits 0 outside a session that offers an env file", () => {
    expect(() =>
      execFileSync(process.execPath, [hook], {
        env: { PATH: process.env.PATH, CLAUDE_PLUGIN_ROOT: tmp.path },
      }),
    ).not.toThrow();
  });
});
