import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs, no types
import { launchReap } from "../../../../hooks/lib/reap.mjs";
import { stubParity } from "../helpers/stub-parity.ts";
import { lineWritten, waitFor } from "../helpers/wait-for.ts";

const root = resolve(__dirname, "..", "..", "..", "..");
const lifecycle = resolve(root, "hooks", "emit-agent-lifecycle.mjs");
const stopHook = resolve(root, "hooks", "queue-sync-stop.mjs");

// `parity capacity --reap` removes worktrees, which takes seconds. The hooks must start it and move
// on: run inline it blocked the hook and the hook's timeout could kill it mid-removal. The spy
// records its argv at once, then runs for 2 s and leaves a marker, so "did not wait" is observable.
function setup() {
  const dir = mkdtempSync(join(tmpdir(), "reap-launch-"));
  mkdirSync(join(dir, ".parity"));
  writeFileSync(
    join(dir, ".parity", "migration.json"),
    JSON.stringify({ phase: "fix", target: { repo: "o/r" }, queue: [] }),
  );
  const bin = join(dir, "bin");
  mkdirSync(bin);
  const log = join(dir, "argv");
  const done = join(dir, "done");
  stubParity(bin, `echo "$@" >> ${log}\ncase "$1" in capacity) sleep 2; touch ${done};; esac`);
  return { dir, log, done, env: { ...process.env, PATH: `${bin}:${process.env.PATH}` } };
}

describe("the reaper is started by the hooks, detached", () => {
  it("SubagentStop starts `parity capacity --reap --emit --dir <target>` and does not wait for it", async () => {
    const s = setup();
    execFileSync("node", [lifecycle], {
      input: JSON.stringify({
        hook_event_name: "SubagentStop",
        agent_id: "a1",
        agent_type: "fixer",
        cwd: s.dir,
      }),
      cwd: s.dir,
      env: s.env,
    });
    expect(existsSync(s.done)).toBe(false); // the hook returned while the 2 s run was still going
    expect(await waitFor(() => lineWritten(s.log))).toBe(true);
    expect(readFileSync(s.log, "utf8")).toContain(`capacity --reap --emit --dir ${s.dir}`);
  });

  it("a foreground agent's PostToolUse starts it too", async () => {
    const s = setup();
    execFileSync("node", [lifecycle], {
      input: JSON.stringify({
        hook_event_name: "PostToolUse",
        tool_name: "Agent",
        tool_use_id: "t1",
        cwd: s.dir,
        tool_input: { subagent_type: "fixer" },
        tool_response: {
          status: "completed",
          agentId: "a2",
          totalDurationMs: 5,
          content: [{ type: "text", text: "ok" }],
        },
      }),
      cwd: s.dir,
      env: s.env,
    });
    expect(await waitFor(() => lineWritten(s.log))).toBe(true);
    expect(readFileSync(s.log, "utf8")).toContain("capacity --reap --emit");
  });

  it("the Stop hook starts it, so a paused run is cleaned at its last turn and not at the next agent stop", async () => {
    const s = setup();
    execFileSync("node", [stopHook], {
      input: JSON.stringify({ cwd: s.dir }),
      cwd: s.dir,
      env: s.env,
    });
    expect(
      await waitFor(
        () => existsSync(s.log) && readFileSync(s.log, "utf8").includes("capacity --reap --emit"),
      ),
    ).toBe(true);
  });

  it("is silent and false when `parity` is not on PATH (no extra event in a log the timeline reads by position)", () => {
    const s = setup();
    expect(launchReap(join(s.dir, ".parity"), "definitely-not-a-parity-binary")).toBe(false);
    expect(existsSync(join(s.dir, ".parity", "events.jsonl"))).toBe(false);
  });
});
