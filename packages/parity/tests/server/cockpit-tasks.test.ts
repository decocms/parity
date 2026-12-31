import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  listTasks,
  locateSource,
  prepareWorktree,
  previewPort,
  readTask,
  retryTask,
  sizesMarkdown,
  stopTask,
  sweepShell,
  taskProcesses,
} from "../../src/server/cockpit-tasks.js";
import { makeTmpDir } from "../helpers/tmp-dir.js";

const line = (o: unknown) => JSON.stringify(o);
const dispatch = (id: string, type: string) =>
  line({
    type: "assistant",
    parent_tool_use_id: null,
    message: {
      content: [
        { type: "tool_use", id, name: "Agent", input: { subagent_type: type, description: type } },
      ],
    },
  });
const reply = (id: string, text: string) =>
  line({
    type: "user",
    parent_tool_use_id: null,
    message: { content: [{ type: "tool_result", tool_use_id: id, content: text }] },
  });
// A finished run states its verdict in a final PARITY_RESULT line; a process
// that merely exited is not one (the first real run exited 0 mid-QA).
const result = (ok: boolean, verdict = true) =>
  line({
    type: "result",
    subtype: ok ? "success" : "error",
    is_error: !ok,
    result: verdict
      ? `done\nPARITY_RESULT: {"ok":${ok},"qa":"pass"}`
      : "QA dispatched, will report back",
  });

describe("cockpit tasks — status is what the stream says, never assumed", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  afterEach(() => tmp.cleanup());

  function seed(id: string, stream: string[], exit?: number) {
    const dir = join(tmp.path, "tasks", id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "task.json"),
      line({ id, createdAt: new Date().toISOString(), pid: 1, shots: { prod: null, cand: null } }),
    );
    writeFileSync(join(dir, "stream.jsonl"), `${stream.join("\n")}\n`);
    if (exit !== undefined) writeFileSync(join(dir, "exit"), `${exit}\n`);
  }

  it("folds dispatches into agents and reads each PARITY_RESULT", () => {
    tmp = makeTmpDir();
    seed(
      "task-ok-1",
      [
        dispatch("a1", "parity:fixer"),
        reply("a1", 'done\nPARITY_RESULT: {"ok":true}'),
        dispatch("a2", "parity:qa"),
        reply("a2", 'PARITY_RESULT: {"approved":true}'),
        result(true),
      ],
      0,
    );
    const t = readTask(tmp.path, "task-ok-1");
    expect(t?.agents).toHaveLength(2);
    expect(t?.agents.map((a) => [a.type, a.status])).toEqual([
      ["fixer", "done"],
      ["qa", "done"],
    ]);
    expect(t?.status).toBe("done");
  });

  it("a background agent is running on launch, done on its notification", () => {
    tmp = makeTmpDir();
    const launched = reply("a1", "Async agent launched successfully.\nagentId: abc123");
    const notify = (summary: string) =>
      line({
        type: "system",
        subtype: "task_notification",
        tool_use_id: "a1",
        status: "completed",
        summary,
      });
    seed("task-bg-run", [dispatch("a1", "parity:fixer"), launched]);
    expect(readTask(tmp.path, "task-bg-run")?.agents[0]?.status).toBe("running");
    seed("task-bg-done", [
      dispatch("a1", "parity:fixer"),
      launched,
      notify('ok\nPARITY_RESULT: {"ok":true}'),
    ]);
    expect(readTask(tmp.path, "task-bg-done")?.agents[0]?.status).toBe("done");
    seed("task-bg-silent", [
      dispatch("a1", "parity:fixer"),
      launched,
      notify("finished, trust me"),
    ]);
    expect(readTask(tmp.path, "task-bg-silent")?.agents[0]?.status).toBe("failed");
  });

  it("exit 0 on an interim turn (no final PARITY_RESULT) is failed", () => {
    tmp = makeTmpDir();
    seed("task-interim", [result(true, false)], 0);
    const t = readTask(tmp.path, "task-interim");
    expect(t?.status).toBe("failed");
    expect(t?.reason).toMatch(/without a final PARITY_RESULT/);
  });

  it("an agent that returns without PARITY_RESULT is failed, not done", () => {
    tmp = makeTmpDir();
    seed("task-noresult", [dispatch("a1", "parity:fixer"), reply("a1", "I changed some files.")]);
    expect(readTask(tmp.path, "task-noresult")?.agents[0]?.status).toBe("failed");
  });

  it("exit 0 with no result line is failed — the run never said it passed", () => {
    tmp = makeTmpDir();
    seed("task-silent", [dispatch("a1", "parity:fixer")], 0);
    expect(readTask(tmp.path, "task-silent")?.status).toBe("failed");
  });

  it("lists only real task dirs, newest first", () => {
    tmp = makeTmpDir();
    seed("20260101000000-aaaaaa", [result(true)], 0);
    seed("20260102000000-bbbbbb", [result(false)], 1);
    mkdirSync(join(tmp.path, "tasks", "not a task"), { recursive: true });
    const list = listTasks(tmp.path);
    expect(list).toHaveLength(2);
    expect(list.map((t) => [t.id, t.status])).toEqual([
      ["20260102000000-bbbbbb", "failed"],
      ["20260101000000-aaaaaa", "done"],
    ]);
  });
});

describe("cockpit tasks — sizes.md and source lookup", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  afterEach(() => tmp.cleanup());

  it("finds the module and the rule line from a CSS-module class name", () => {
    tmp = makeTmpDir();
    const dir = join(tmp.path, "src", "components", "Blocks");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "Blocks.module.scss"), ".x {}\n.blocks__grid {\n  gap: 12px;\n}\n");
    writeFileSync(join(dir, "Blocks.tsx"), "export {}");
    mkdirSync(join(tmp.path, "node_modules", "Blocks"), { recursive: true });
    writeFileSync(join(tmp.path, "node_modules", "Blocks", "Blocks.tsx"), "decoy");
    const hits = locateSource('<div class="Blocks_blocks__grid__aB3dE">', tmp.path);
    expect(hits.length).toBeGreaterThan(0);
    expect(hits.some((h) => h.file.includes("node_modules"))).toBe(false);
    expect(hits.find((h) => h.rule === "blocks__grid")?.line).toBe(2);
  });

  it("no CSS-module class → no guessed file", () => {
    tmp = makeTmpDir();
    mkdirSync(join(tmp.path, "src"), { recursive: true });
    writeFileSync(join(tmp.path, "src", "Card.tsx"), "export {}");
    expect(locateSource('<div class="card grid">', tmp.path)).toEqual([]);
  });

  it("counts rows from child offsets and marks a one-sided measurement", () => {
    const kid = (x: number, y: number) => ({ tag: "a", x, y, width: 160, height: 160 });
    const cand = {
      selector: "s",
      url: "u",
      viewport: { width: 1280, height: 800, dpr: 1, scale: 1 },
      scrollY: 0,
      rect: { x: 0, y: 0, width: 1248, height: 332 },
      styles: {},
      children: [kid(0, 0), kid(172, 0), kid(0, 172)],
      childCount: 3,
      text: "",
      html: "",
    };
    const md = sizesMarkdown(
      {
        page: "/",
        side: "cand",
        text: "n",
        device: "desktop",
        selector: "s",
        counterpart: null,
        matchedBy: null,
        prodUrl: "p",
        candUrl: "c",
        context: { cand },
      },
      [],
    );
    expect(md).toContain("2 rows (2 + 1)");
    expect(md).toContain("**Missing side:** prod");
  });
});

describe("cockpit tasks — each run gets its own worktree, cut from origin", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  afterEach(() => tmp.cleanup());

  const sh = (cwd: string, ...args: string[]) =>
    execFileSync("git", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();

  function setup() {
    tmp = makeTmpDir();
    const origin = join(tmp.path, "origin.git");
    const repo = join(tmp.path, "repo");
    execFileSync("git", ["init", "-q", "--bare", "-b", "main", origin]);
    execFileSync("git", ["clone", "-q", origin, repo], { stdio: "ignore" });
    for (const [k, v] of [
      ["user.email", "t@t"],
      ["user.name", "t"],
    ])
      sh(repo, "config", k as string, v as string);
    writeFileSync(join(repo, "package.json"), "{}\n");
    sh(repo, "add", ".");
    sh(repo, "commit", "-qm", "one");
    sh(repo, "push", "-q", "origin", "main");
    const stale = sh(repo, "rev-parse", "HEAD");
    // origin moves on; the reviewer's checkout stays on an old local branch
    writeFileSync(join(repo, "app.txt"), "new\n");
    sh(repo, "add", ".");
    sh(repo, "commit", "-qm", "two");
    sh(repo, "push", "-q", "origin", "main");
    sh(repo, "checkout", "-q", "-b", "old", stale);
    mkdirSync(join(repo, ".parity", "tasks", "t1"), { recursive: true });
    mkdirSync(join(repo, "node_modules"));
    writeFileSync(
      join(repo, ".parity", "migration.json"),
      JSON.stringify({ target: { dir: repo } }),
    );
    return { repo, stale, head: sh(origin, "rev-parse", "main") };
  }

  it("a retry resumes the session in a fresh worktree and says what changed", async () => {
    const { repo, head } = setup();
    const planDir = join(repo, ".parity");
    const dir = join(planDir, "tasks", "t1");
    // a pre-worktree run: fixer finished, QA was killed, no final verdict
    writeFileSync(
      join(dir, "task.json"),
      line({
        id: "t1",
        createdAt: new Date().toISOString(),
        pid: 1,
        sessionId: "s-1",
        side: "cand",
        selector: "a",
        counterpart: "b",
        shots: { prod: null, cand: null },
      }),
    );
    writeFileSync(
      join(dir, "stream.jsonl"),
      `${[
        line({ type: "system", subtype: "init", model: "m" }),
        dispatch("a1", "parity:fixer"),
        reply("a1", 'PARITY_RESULT: {"ok":true,"branch":"cockpit/t1"}'),
        dispatch("a2", "parity:qa"),
        result(true, false),
      ].join("\n")}\n`,
    );
    writeFileSync(
      join(dir, "stderr.log"),
      "Background tasks still running after 600s; terminating.\n",
    );
    writeFileSync(join(dir, "exit"), "0\n");
    // Why a claude that never exits: retryTask launches attempt 2 for real, and
    // the launch shell writes `exit` the moment claude ends. With `true` that
    // was a few ms after the spawn, so the "stale exit was cleared" assertion
    // below raced the *new* attempt's own marker and failed whenever the test
    // thread was descheduled. A live attempt 2 has no `exit` yet — which is
    // exactly what the assertion means.
    const fake = join(tmp.path, "fake-claude.sh");
    const said = join(tmp.path, "hub-session");
    writeFileSync(fake, `#!/bin/sh\necho "[$PARITY_HUB_SESSION]" > ${said}\nexec sleep 60\n`);
    chmodSync(fake, 0o755);
    const prev = process.env.PARITY_CLAUDE_BIN;
    process.env.PARITY_CLAUDE_BIN = fake;
    let pid: number | undefined;
    try {
      const t = retryTask(planDir, "t1", "check at 1280");
      pid = t.pid;
      expect(t.branch).toBe("cockpit/t1-r2");
      expect(t.base?.sha).toBe(head);
      expect(t.cwd).toBe(repo); // the session was born there; --resume must run there
      expect(t.attempts).toHaveLength(1);
      const p2 = readFileSync(join(dir, "prompt-2.md"), "utf8");
      expect(p2).toMatch(/attempt 2/);
      expect(p2).toMatch(/fixer \(done\)/);
      expect(p2).toMatch(/qa \(running, stopped mid-run\)/);
      expect(p2).toMatch(/NOT in it/);
      expect(p2).toMatch(/check at 1280/);
      // the rules that stop every agent building its own server, and fixing
      // something nobody showed reproduces
      expect(p2).toContain(`http://localhost:${previewPort("t1")}`);
      expect(p2).toMatch(/never a second one/);
      expect(p2).toMatch(/reproduce it first/);
      expect(existsSync(join(dir, "stderr-1.log"))).toBe(true);
      expect(existsSync(join(dir, "exit"))).toBe(false);
      // attempt 2 is counted from our marker, and the fixer from attempt 1 does
      // not make attempt 2 "unfinished"
      const after = readTask(planDir, "t1");
      expect(after?.attempt).toBe(2);
      expect(after?.agents.find((a) => a.type === "fixer")?.attempt).toBe(1);
      // An old plugin on this machine must not refuse the hub's own session (plugin-handshake.ts).
      await vi.waitFor(() => expect(readFileSync(said, "utf8")).toBe("[1]\n"), { timeout: 5000 });
    } finally {
      if (pid) process.kill(-pid, "SIGKILL"); // the launch is detached: its own group
      if (prev === undefined) delete process.env.PARITY_CLAUDE_BIN;
      else process.env.PARITY_CLAUDE_BIN = prev;
    }
  });

  it("cuts from origin's default branch, not the reviewer's checkout", () => {
    const { repo, stale, head } = setup();
    const planDir = join(repo, ".parity");
    const dir = join(planDir, "tasks", "t1");
    const r = prepareWorktree({ id: "t1" } as never, planDir, dir);
    expect(r.worktreeError).toBeUndefined();
    expect(r.base?.sha).toBe(head);
    expect(r.base?.sha).not.toBe(stale);
    expect(sh(r.worktree as string, "branch", "--show-current")).toBe("cockpit/t1");
    // the reviewer's checkout is untouched
    expect(sh(repo, "branch", "--show-current")).toBe("old");
    // same lockfiles → dependencies shared
    expect(existsSync(join(r.worktree as string, "node_modules"))).toBe(true);
  });
});

describe("cockpit tasks — preview port", () => {
  it("is stable per task and inside its range", () => {
    expect(previewPort("20260928204928-3ee9e1")).toBe(previewPort("20260928204928-3ee9e1"));
    for (const id of ["a", "t1", "20260928204015-b6c5a2", "zzzzzzzz"]) {
      const p = previewPort(id);
      expect(p).toBeGreaterThanOrEqual(4100);
      expect(p).toBeLessThan(4900);
    }
  });
});

describe("cockpit tasks — a run leaves nothing running", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  afterEach(() => tmp.cleanup());

  it("stops what runs inside the task's worktree, and only that", async () => {
    tmp = makeTmpDir();
    const dir = join(tmp.path, "tasks", "t-stop");
    const wt = join(dir, "wt");
    const outside = join(tmp.path, "reviewer-checkout");
    mkdirSync(wt, { recursive: true });
    mkdirSync(outside, { recursive: true });
    const { spawn } = await import("node:child_process");
    const left = spawn("sleep", ["300"], { cwd: wt, detached: true, stdio: "ignore" });
    const mine = spawn("sleep", ["300"], { cwd: outside, detached: true, stdio: "ignore" });
    left.unref();
    mine.unref();
    try {
      writeFileSync(
        join(dir, "task.json"),
        line({ id: "t-stop", worktree: wt, shots: { prod: null, cand: null } }),
      );
      await new Promise((r) => setTimeout(r, 300));
      const before = taskProcesses(wt).map((p) => p.pid);
      expect(before).toContain(left.pid);
      expect(before).not.toContain(mine.pid);
      expect(stopTask(tmp.path, "t-stop").stopped).toBeGreaterThanOrEqual(1);
      await new Promise((r) => setTimeout(r, 300));
      const alive = (pid?: number) => {
        try {
          process.kill(pid as number, 0);
          return true;
        } catch {
          return false;
        }
      };
      expect(alive(left.pid)).toBe(false);
      expect(alive(mine.pid)).toBe(true); // the reviewer's own process is not ours to kill
    } finally {
      for (const c of [left, mine]) {
        try {
          process.kill(c.pid as number, "SIGKILL");
        } catch {
          /* already gone */
        }
      }
    }
  });
});

describe("cockpit tasks — the end-of-run sweep kills only its own worktree", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  afterEach(() => tmp.cleanup());
  const alive = (pid?: number) => {
    try {
      process.kill(pid as number, 0);
      return true;
    } catch {
      return false;
    }
  };

  it("a missing worktree sweeps nothing (an empty prefix matches every process)", async () => {
    tmp = makeTmpDir();
    const wt = join(tmp.path, "wt");
    const wt2 = join(tmp.path, "wt2");
    mkdirSync(wt, { recursive: true });
    mkdirSync(wt2, { recursive: true });
    const { spawn, execFileSync: run } = await import("node:child_process");
    const inside = spawn("sleep", ["300"], { cwd: wt, detached: true, stdio: "ignore" });
    const sibling = spawn("sleep", ["300"], { cwd: wt2, detached: true, stdio: "ignore" });
    inside.unref();
    sibling.unref();
    try {
      await new Promise((r) => setTimeout(r, 300));
      run("bash", ["-c", sweepShell(join(tmp.path, "gone"))]);
      await new Promise((r) => setTimeout(r, 200));
      expect(alive(inside.pid)).toBe(true);
      expect(alive(sibling.pid)).toBe(true);
      expect(alive(process.pid)).toBe(true);

      run("bash", ["-c", sweepShell(wt)]);
      await new Promise((r) => setTimeout(r, 300));
      expect(alive(inside.pid)).toBe(false);
      expect(alive(sibling.pid)).toBe(true); // `wt` is not a prefix of `wt2`
    } finally {
      for (const c of [inside, sibling]) {
        try {
          process.kill(c.pid as number, "SIGKILL");
        } catch {
          /* gone */
        }
      }
    }
  });
});
