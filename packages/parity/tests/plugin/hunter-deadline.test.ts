import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const root = resolve(__dirname, "..", "..", "..", "..");
const script = resolve(root, "hooks", "hunter-deadline.mjs");

function run(input: Record<string, unknown>, cwd: string) {
  const out = execFileSync("node", [script], {
    input: JSON.stringify({ cwd, ...input }),
    cwd,
    encoding: "utf8",
  });
  return { out, denied: out.includes('"permissionDecision":"deny"') };
}
function mig(phase = "parity") {
  const dir = mkdtempSync(join(tmpdir(), "parity-hunt-"));
  mkdirSync(join(dir, ".parity"));
  writeFileSync(join(dir, ".parity", "migration.json"), JSON.stringify({ phase }));
  return dir;
}
const iso = (offsetMs: number) => new Date(Date.now() + offsetMs).toISOString();
const dispatch = (id: string, prompt: string, type = "parity:hunter") => ({
  tool_name: "Agent",
  tool_use_id: id,
  tool_input: { subagent_type: type, prompt },
});
const call = (
  agent_id: string,
  tool_name = "Bash",
  tool_input: Record<string, unknown> = { command: "ls" },
) => ({
  tool_name,
  tool_input,
  agent_type: "parity:hunter",
  agent_id,
});
const MIN = 60_000;

/** The hunter claims its deadline on its first call while it is still live; time then passes. */
function claimThenExpire(d: string, agent: string, tool: string, offsetMs: number) {
  run(dispatch(tool, `deadline: ${iso(30 * MIN)}`), d);
  expect(run(call(agent), d).denied).toBe(false);
  const f = join(d, ".parity", "hunt", "deadlines", `agent-${agent}.json`);
  writeFileSync(
    f,
    JSON.stringify({ ...JSON.parse(readFileSync(f, "utf8")), deadline: Date.now() + offsetMs }),
  );
}

describe("hunter-deadline hook", () => {
  it("allows before the deadline and denies after deadline + grace", () => {
    const d = mig();
    claimThenExpire(d, "a1", "t1", -10 * MIN);
    expect(run(call("a1"), d).denied).toBe(true);
    const d2 = mig();
    run(dispatch("t2", `deadline: ${iso(20 * MIN)}`), d2);
    expect(run(call("a2"), d2).denied).toBe(false);
  });
  it("inside the grace window it still allows", () => {
    const d = mig();
    claimThenExpire(d, "a1", "t1", -30_000); // 30 s late, grace is 120 s
    expect(run(call("a1"), d).denied).toBe(false);
  });
  it("after the deadline only Write under .parity/hunt/ passes, and the reason asks for `deferred`", () => {
    const d = mig();
    claimThenExpire(d, "a1", "t1", -10 * MIN);
    const r = run(call("a1", "Read", { file_path: join(d, "x") }), d);
    expect(r.denied).toBe(true);
    expect(r.out).toContain("deferred");
    expect(
      run(call("a1", "Write", { file_path: join(d, ".parity", "hunt", "draft-1.md") }), d).denied,
    ).toBe(false);
    expect(run(call("a1", "Write", { file_path: join(d, "src", "x.ts") }), d).denied).toBe(true);
  });
  it("two parallel hunters keep their own deadlines", () => {
    const d = mig();
    run(dispatch("tA", `deadline: ${iso(10 * MIN)}`), d);
    run(dispatch("tB", `deadline: ${iso(25 * MIN)}`), d);
    // claims go by dispatch order: A's agent gets the early entry, B's the later one
    expect(run(call("agent-A"), d).denied).toBe(false);
    expect(run(call("agent-B"), d).denied).toBe(false);
    // time passes for A only
    const fa = join(d, ".parity", "hunt", "deadlines", "agent-agent-A.json");
    writeFileSync(
      fa,
      JSON.stringify({ ...JSON.parse(readFileSync(fa, "utf8")), deadline: Date.now() - 10 * MIN }),
    );
    expect(run(call("agent-A"), d).denied).toBe(true);
    expect(run(call("agent-B"), d).denied).toBe(false);
    // Each stays on its own entry afterwards.
    expect(run(call("agent-A"), d).denied).toBe(true);
    expect(run(call("agent-B"), d).denied).toBe(false);
    const files = readdirSync(join(d, ".parity", "hunt", "deadlines"));
    expect(files.sort()).toEqual(["agent-agent-A.json", "agent-agent-B.json"]);
  });
  it("derives the deadline from `budget` minutes when no deadline is given", () => {
    const d = mig();
    run(dispatch("t1", "budget: 30"), d);
    expect(run(call("a1"), d).denied).toBe(false);
  });
  it("ignores other agents, other dispatches, no deadline, no active migration", () => {
    const d = mig();
    run(dispatch("t1", `deadline: ${iso(-10 * MIN)}`, "parity:porter"), d);
    expect(existsSync(join(d, ".parity", "hunt"))).toBe(false);
    run(dispatch("t2", "no budget here"), d);
    expect(existsSync(join(d, ".parity", "hunt"))).toBe(false);
    expect(run({ ...call("a1"), agent_type: "parity:porter" }, d).denied).toBe(false);
    expect(run(call("a1"), d).denied).toBe(false); // hunter with nothing pending
    const done = mig("done");
    run(dispatch("t3", `deadline: ${iso(-10 * MIN)}`), done);
    expect(run(call("a1"), done).denied).toBe(false);
  });

  it("never hands a hunter a dead pending left by a dispatch that did not start", () => {
    const d = mig();
    // an old dispatch (round 1) that was cancelled: its deadline passed an hour ago and nobody claimed it
    run(dispatch("old", `deadline: ${iso(-60 * MIN)}`), d);
    run(dispatch("new", `deadline: ${iso(30 * MIN)}`), d);
    expect(run(call("a-round2"), d).denied).toBe(false);
    const files = readdirSync(join(d, ".parity", "hunt", "deadlines"));
    expect(files).toEqual(["agent-a-round2.json"]); // the stale one was dropped, the live one claimed
    // and a hunter with ONLY a dead pending available is simply not timed (no wrong deadline)
    const d2 = mig();
    run(dispatch("old", `deadline: ${iso(-60 * MIN)}`), d2);
    expect(run(call("a-late"), d2).denied).toBe(false);
  });
  it("a late hunter can still write its findings file under qa/", () => {
    const d = mig();
    claimThenExpire(d, "a1", "t1", -10 * MIN);
    // the hunter's own deadline file is not writable: rewriting it would hand the tools back
    expect(
      run(
        call("a1", "Write", {
          file_path: join(d, ".parity", "hunt", "deadlines", "agent-a1.json"),
        }),
        d,
      ).denied,
    ).toBe(true);
    expect(
      run(call("a1", "Write", { file_path: join(d, ".parity", "hunt", "draft-1.md") }), d).denied,
    ).toBe(false);
    expect(
      run(call("a1", "Write", { file_path: join(d, ".parity", "qa", "hunt-round-3.json") }), d)
        .denied,
    ).toBe(false);
    expect(
      run(call("a1", "Write", { file_path: join(d, ".parity", "qa", "other.json") }), d).denied,
    ).toBe(true);
    expect(
      run(call("a1", "Write", { file_path: join(d, ".parity", "migration.json") }), d).denied,
    ).toBe(true);
  });
});
