import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Repo root: tests/plugin -> packages/parity -> packages -> <root>
const root = resolve(__dirname, "..", "..", "..", "..");
const guard = resolve(root, "hooks", "delegation-guard.mjs");
const requireRunner = resolve(root, "hooks", "require-runner.mjs");

const agentNames = readdirSync(resolve(root, "agents"))
  .filter((f) => f.endsWith(".md"))
  .map((f) => f.slice(0, -3));
const toolsOf = (name: string): string[] => {
  const m = readFileSync(resolve(root, "agents", `${name}.md`), "utf8").match(/^tools: \[(.*)\]$/m);
  return (m?.[1] ?? "").split(",").map((t) => t.trim());
};

function dispatch(input: Record<string, unknown>) {
  const stdout = execFileSync("node", [guard], { input: JSON.stringify(input), encoding: "utf8" });
  return { stdout, denied: stdout.includes('"permissionDecision":"deny"') };
}
const from = (agent_type: string | undefined, subagent_type: string | undefined, agent_id = "agent-1") => ({
  hook_event_name: "PreToolUse",
  tool_name: "Agent",
  ...(agent_type ? { agent_type, agent_id } : {}),
  tool_input: { description: "x", prompt: "y", ...(subagent_type ? { subagent_type } : {}) },
});

describe("every agent but the runner can open the runner", () => {
  it("the agent list is not empty (floor)", () => {
    expect(agentNames.length).toBeGreaterThan(15);
    expect(agentNames).toContain("runner");
  });

  it("lists Agent in tools: for every agent except the runner", () => {
    const without = agentNames.filter((n) => n !== "runner" && !toolsOf(n).includes("Agent"));
    expect(without).toEqual([]);
  });

  it("the runner has no Agent: it never opens anyone", () => {
    expect(toolsOf("runner")).not.toContain("Agent");
  });

  // The agents that run heavy commands carry the instruction; without it `Agent` in tools: is a
  // permission nobody is told to use, and the log still lands in the porter's context.
  const heavy = ["porter", "fixer", "perf-optimizer", "reconciler", "builder", "cms-writer", "fallbacker", "hunter", "qa", "security"];
  it.each(heavy)("%s is told to send long-output commands to parity:runner", (name) => {
    expect(readFileSync(resolve(root, "agents", `${name}.md`), "utf8")).toMatch(
      /## Commands with long output[\s\S]*parity:runner/,
    );
  });
});

describe("delegation-guard PreToolUse(Agent|Task) hook", () => {
  it("is wired into hooks.json under PreToolUse Agent|Task", () => {
    const pre = JSON.parse(readFileSync(resolve(root, "hooks", "hooks.json"), "utf8")).hooks.PreToolUse;
    const group = pre.find(
      (g: { matcher: string; hooks: { command: string }[] }) =>
        g.matcher === "Agent|Task" && g.hooks.some((h) => h.command.includes("delegation-guard.mjs")),
    );
    expect(group).toBeTruthy();
  });

  it.each(["parity:runner", "runner"])("lets a parity agent open %s", (target) => {
    expect(agentNames.length).toBeGreaterThan(15); // the loop below must not be vacuous
    for (const caller of agentNames.filter((n) => n !== "runner")) {
      expect(dispatch(from(`parity:${caller}`, target)).denied, caller).toBe(false);
      expect(dispatch(from(caller, target)).denied, caller).toBe(false);
    }
  });

  it.each(["general-purpose", "parity:porter", "porter", "Explore", "other:runner"])(
    "denies a parity subagent opening %s",
    (target) => {
      const r = dispatch(from("parity:porter", target));
      expect(r.denied).toBe(true);
      expect(r.stdout).toContain("parity:runner");
    },
  );

  it("denies a missing subagent_type (a default or a fork of the caller)", () => {
    expect(dispatch(from("parity:fixer", undefined)).denied).toBe(true);
  });

  it("the runner never opens anyone, not even itself", () => {
    expect(dispatch(from("parity:runner", "parity:runner")).denied).toBe(true);
    expect(dispatch(from("runner", "general-purpose")).denied).toBe(true);
  });

  // False-positive guards: this hook has no opinion outside parity subagents.
  it("does not touch the main thread", () => {
    expect(dispatch(from(undefined, "general-purpose")).denied).toBe(false);
  });
  it("does not touch a --agent main thread (agent_type without agent_id)", () => {
    const input = from(undefined, "general-purpose");
    expect(dispatch({ ...input, agent_type: "porter" }).denied).toBe(false);
  });
  it("does not touch a subagent that is not ours", () => {
    expect(dispatch(from("Explore", "general-purpose")).denied).toBe(false);
  });

  it("fails open on garbage input", () => {
    const out = execFileSync("node", [guard], { input: "not json", encoding: "utf8" });
    expect(out).toBe("");
  });
});

describe("require-runner reads through `parity exec`", () => {
  function runBash(command: string) {
    const dir = mkdtempSync(join(tmpdir(), "parity-exec-guard-"));
    mkdirSync(join(dir, ".parity"));
    writeFileSync(join(dir, ".parity", "migration.json"), JSON.stringify({ phase: "fix" }));
    const out = execFileSync("node", [requireRunner], {
      input: JSON.stringify({ hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command }, cwd: dir, agent_type: "runner" }),
      cwd: dir,
      encoding: "utf8",
    });
    return out.includes('"permissionDecision":"deny"');
  }
  // The caller of these is always `agent_type: runner`, whoever dispatched it: a deployer (which has no
  // Bash of its own) that asks the runner for a deploy gets the same veto as the orchestrator would.
  it("still denies a foreground server and a deploy wrapped by it", () => {
    expect(runBash("parity exec -- bun run dev")).toBe(true);
    expect(runBash("parity exec -- wrangler deploy")).toBe(true);
  });
  it("still allows an ordinary build wrapped by it", () => {
    expect(runBash("parity exec -- bun run build")).toBe(false);
  });

  // The form agents/runner.md actually uses: the command is bare lines inside a quoted heredoc.
  const heredoc = (cmd: string) => `parity exec <<'PARITY_CMD'\n${cmd}\nPARITY_CMD`;
  it("heredoc form: denies a deploy, a foreground server and an unbounded wait", () => {
    expect(runBash(heredoc("cd app && wrangler deploy"))).toBe(true);
    expect(runBash(heredoc("bun run preview"))).toBe(true);
    expect(runBash(heredoc("until curl -sf localhost:3000; do sleep 2; done"))).toBe(true);
  });
  it("heredoc form: allows a build, a dry-run deploy and a bounded wait", () => {
    expect(runBash(heredoc("cd app && bun run build"))).toBe(false);
    expect(runBash(heredoc("wrangler deploy --dry-run"))).toBe(false);
    expect(runBash(heredoc("timeout 60 bash -c 'until curl -sf localhost:3000; do sleep 2; done'"))).toBe(false);
  });
});

describe("runner.md and an older parity CLI", () => {
  const runner = readFileSync(resolve(root, "agents", "runner.md"), "utf8");
  // The plugin and the CLI install separately: every runner call would fail on a CLI without `exec`.
  it("falls back to the plain command and says so, instead of failing", () => {
    expect(runner).toContain("unknown command 'exec'");
    expect(runner).toContain("exec: unavailable");
    expect(runner).toMatch(/Do not retry `parity exec`/);
  });
  it("still runs every command through parity exec first", () => {
    expect(runner).toContain("parity exec <<'PARITY_CMD'");
  });
});
