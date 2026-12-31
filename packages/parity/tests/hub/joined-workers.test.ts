/**
 * The joined `Worker` (#1071) in this process: which tasks leave for a joined worker and which stay with the hub's
 * own, what a task carries out (never a token of the hub's), and how its commits come back.
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type JoinBoard,
  createJoinBoard,
  joinedWorker,
  landCommits,
  needsOf,
} from "../../src/hub/joined-workers.ts";
import { type TaskInput, runWorkerTask } from "../../src/hub/worker-task.ts";
import type { Worker, WorkerTask } from "../../src/hub/worker.ts";
import { git, rig } from "./dispatch.rig.ts";

const KEY = `sk-ant-api03-${"k".repeat(24)}`;
const HUB_GH = `ghp_${"H".repeat(36)}`;

const fixer = (id: string): WorkerTask => ({
  id,
  isolation: id,
  branch: `fix/${id}`,
  write: true,
  job: { agent: "fixer", prompt: `Fix ${id}`, maxTurns: 5, maxBudgetUsd: 1 },
});
const command = (id: string, argv = ["bun", "run", "build"]): WorkerTask => ({
  id,
  isolation: id,
  branch: null,
  write: false,
  job: { argv },
});

describe("the joined worker", () => {
  const boards: JoinBoard[] = [];
  const rigs: Array<ReturnType<typeof rig>> = [];
  afterEach(() => {
    for (const b of boards.splice(0)) b.close();
    for (const r of rigs.splice(0)) r.cleanup();
  });
  const setup = (env: Record<string, string> = { ANTHROPIC_API_KEY: KEY }) => {
    const r = rig("trunk", "trunk");
    rigs.push(r);
    // Long: a joined worker that never polls stays joined for the whole test, so a task queued for it waits.
    const board = createJoinBoard({ leaseMs: 60_000 });
    boards.push(board);
    const own: string[] = [];
    const ownWorker: Worker = {
      run: async (t) => {
        own.push(t.id);
        return { status: "done", output: "own" };
      },
      close: async () => [],
    };
    const w = joinedWorker({
      dir: r.dir,
      repoDir: r.work,
      credential: () => ({ label: "acme", env }),
      own: ownWorker,
      board,
      beatMs: 50,
    });
    const lease = { signal: new AbortController().signal, beat: () => {} };
    return { r, board, own, w, lease };
  };
  /** A task kept here comes back at once: one queued for a worker that never asks would wait for it. */
  const soon = <T>(p: Promise<T>) =>
    Promise.race([
      p,
      new Promise<never>((_, fail) =>
        setTimeout(() => fail(new Error("it was queued for a joined worker")), 2_000),
      ),
    ]);
  const take = async (board: JoinBoard, machine: string, worker: string) => {
    for (let i = 0; i < 100; i++) {
      const got = await board.poll(machine, worker, 100);
      if (got && "offer" in got) return got.offer;
    }
    throw new Error("no offer");
  };

  it("keeps a task with the hub's own worker when none is joined, none takes its role, or none has a browser", async () => {
    const { r, board, own, w, lease } = setup();
    expect(await w.run(fixer("a"), lease)).toEqual({ status: "done", output: "own" });
    board.join({ id: "m1" }, r.dir, { name: "no-browser", browser: false, roles: [], parallel: 1 });
    board.join({ id: "m2" }, r.dir, {
      name: "porter-only",
      browser: true,
      roles: ["porter"],
      parallel: 1,
    });
    expect(await soon(w.run(fixer("b"), lease))).toEqual({ status: "done", output: "own" });
    // A worker of another migration takes nothing of this one.
    board.join({ id: "m3" }, `${r.dir}-elsewhere`, {
      name: "other",
      browser: true,
      roles: [],
      parallel: 1,
    });
    expect(await soon(w.run(fixer("c"), lease))).toEqual({ status: "done", output: "own" });
    expect(own).toEqual(["a", "b", "c"]);
  });

  it("keeps an agent here when its credential cannot go through the relay", async () => {
    const { r, board, own, w, lease } = setup({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-x" });
    board.join({ id: "m1" }, r.dir, { name: "any", browser: true, roles: [], parallel: 1 });
    expect(await soon(w.run(fixer("a"), lease))).toMatchObject({ output: "own" });
    expect(own).toEqual(["a"]);
  });

  const caps = { name: "own", browser: true, roles: [], parallel: 1, ownAccount: true };

  it("keeps a worker's own account only for a migration with no organization, said as none", async () => {
    const { r, board, own, w, lease } = setup({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-x" });
    // An organization's, and a caller that did not say whose: both refused, in words.
    for (const org of ["org_example", undefined]) {
      const got = board.join({ id: "m1", org }, r.dir, caps);
      expect(got.ownAccount).toEqual({
        accepted: false,
        reason: expect.stringContaining("organization"),
      });
    }
    expect(board.view(r.dir).workers.map((x) => x.account)).toEqual(["hub", "hub"]);
    expect(await soon(w.run(fixer("a"), lease))).toMatchObject({ output: "own" });
    expect(own).toEqual(["a"]);
    expect(board.join({ id: "m2", org: null }, r.dir, caps).ownAccount).toEqual({ accepted: true });
    expect(board.view(r.dir).workers.map((x) => x.account)).toEqual(["hub", "hub", "own"]);
  });

  it("sends an agent the relay cannot carry to a worker's own account, with no login of the hub's", async () => {
    const hubLogin = `sk-ant-oat01-${"h".repeat(30)}`;
    const { r, board, own, w, lease } = setup({ CLAUDE_CODE_OAUTH_TOKEN: hubLogin });
    const { worker } = board.join({ id: "m1", org: null }, r.dir, caps);
    const run = w.run(fixer("a"), lease);
    const offer = await take(board, "m1", worker);
    expect(offer.body.toString("latin1")).not.toContain(hubLogin);
    const input = JSON.parse(
      offer.body.subarray(0, offer.body.indexOf(10)).toString(),
    ) as TaskInput;
    expect(input.ownAccount).toBe(true);
    expect(input.claude).toBeUndefined();
    expect(board.relayOf(offer.lease)).toBeNull();
    await board.deliver(
      "m1",
      worker,
      offer.lease,
      { result: { status: "done" }, files: {} },
      r.dir,
    );
    expect(await run).toMatchObject({ status: "done" });
    expect(own).toEqual([]);
  });

  it("goes through the relay when it can, even to a worker that brought its own account", async () => {
    const { r, board, w, lease } = setup();
    const { worker } = board.join({ id: "m1", org: null }, r.dir, caps);
    const run = w.run(fixer("a"), lease);
    const offer = await take(board, "m1", worker);
    const input = JSON.parse(
      offer.body.subarray(0, offer.body.indexOf(10)).toString(),
    ) as TaskInput;
    expect(input.ownAccount).toBeUndefined();
    expect(input.claude?.ANTHROPIC_BASE_URL).toBe(`/api/worker/relay/${offer.lease}`);
    await board.deliver(
      "m1",
      worker,
      offer.lease,
      { result: { status: "done" }, files: {} },
      r.dir,
    );
    expect(await run).toMatchObject({ status: "done" });
  });

  it("rests a worker whose own account hit its limit, and hands its task on instead of ending it `limited`", async () => {
    const { r, board, own, w, lease } = setup({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-x" });
    const { worker } = board.join({ id: "m1", org: null }, r.dir, caps);
    const run = w.run(fixer("a"), lease);
    const offer = await take(board, "m1", worker);
    const resetAt = new Date(Date.now() + 3_600_000).toISOString();
    await board.deliver(
      "m1",
      worker,
      offer.lease,
      { result: { status: "limited", limit: "usage", resetAt }, files: {} },
      r.dir,
    );
    // The loops pause a whole run on `limited`: the hub's own does it instead.
    expect(await run).toEqual({ status: "done", output: "own" });
    expect(board.view(r.dir).workers[0]?.limitedUntil).toBe(resetAt);
    // Resting, it is not offered the next one; commands still go to it.
    expect(await soon(w.run(fixer("b"), lease))).toMatchObject({ output: "own" });
    expect(own).toEqual(["a", "b"]);
    expect(board.canServe(r.dir, { browser: false, role: "command" })).toBe(true);
    // Its per-task budget is not its account: that one ends as it did.
    const { worker: w2 } = board.join({ id: "m2", org: null }, r.dir, caps);
    const run2 = w.run(fixer("c"), lease);
    const offer2 = await take(board, "m2", w2);
    await board.deliver(
      "m2",
      w2,
      offer2.lease,
      { result: { status: "limited", limit: "budget" }, files: {} },
      r.dir,
    );
    expect(await run2).toMatchObject({ status: "limited", limit: "budget" });
    expect(board.view(r.dir).workers.find((x) => x.id === w2)?.limitedUntil).toBeUndefined();
  });

  it("knows what needs a browser: an agent with a shell or Playwright, a command that names one", () => {
    expect(needsOf(fixer("a"))).toEqual({ browser: true, role: "fixer" });
    expect(needsOf(command("b", ["bun", "run", "build"]))).toEqual({
      browser: false,
      role: "command",
    });
    expect(needsOf(command("c", ["bunx", "playwright", "test"])).browser).toBe(true);
    expect(needsOf(command("d", ["parity", "gate"])).browser).toBe(true);
    // An agent this build does not know needs everything: it is never sent to a worker that lacks something.
    expect(
      needsOf({ ...fixer("e"), job: { ...fixer("e").job, agent: "nobody" } as WorkerTask["job"] })
        .browser,
    ).toBe(true);
  });

  it("sends an agent's code as a bundle with a relay token: no GitHub token and no key of the hub's", async () => {
    const before = process.env.GH_TOKEN;
    process.env.GH_TOKEN = HUB_GH;
    try {
      const { r, board, own, w, lease } = setup();
      const { worker } = board.join({ id: "m1" }, r.dir, {
        name: "any",
        browser: true,
        roles: [],
        parallel: 1,
      });
      const run = w.run(fixer("a"), lease);
      const offer = await take(board, "m1", worker);
      const text = offer.body.toString("latin1");
      expect(text).not.toContain(HUB_GH);
      expect(text).not.toContain(KEY);
      const input = JSON.parse(
        offer.body.subarray(0, offer.body.indexOf(10)).toString(),
      ) as TaskInput;
      expect(input.git).toBeUndefined();
      expect(input.remote).toBeUndefined();
      expect(input.code).toBeGreaterThan(0);
      expect(input.claude?.ANTHROPIC_BASE_URL).toBe(`/api/worker/relay/${offer.lease}`);
      expect(board.relayOf(offer.lease)).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      // The answer, and then the grant is gone.
      expect(
        await board.deliver(
          "m1",
          worker,
          offer.lease,
          { result: { status: "done" }, files: {} },
          r.dir,
        ),
      ).toEqual({ accepted: true });
      expect(await run).toMatchObject({ status: "done" });
      expect(board.relayOf(offer.lease)).toBeNull();
      expect(own).toEqual([]);
    } finally {
      if (before === undefined) delete process.env.GH_TOKEN;
      else process.env.GH_TOKEN = before;
    }
  });

  it("gives a command that writes a remote it can push to, and lands what it committed", async () => {
    const { r, board, own, w, lease } = setup();
    const { worker } = board.join({ id: "m1" }, r.dir, {
      name: "any",
      browser: false,
      roles: [],
      parallel: 1,
    });
    const script =
      "echo c > c.txt && git add -A && git commit -qm 'the command' && git push -q origin HEAD:refs/heads/fix/c";
    const run = w.run(
      { ...command("c", ["sh", "-c", script]), branch: "fix/c", write: true },
      lease,
    );
    const offer = await take(board, "m1", worker);
    // What `parity worker join` does with the bytes it got, in a folder of its own.
    const out = await runWorkerTask(offer.body, {
      root: r.path,
      signal: new AbortController().signal,
      say: () => {},
    });
    expect(out.result, JSON.stringify(out.result)).toMatchObject({ status: "done", exit: 0 });
    expect(out.commits).toBeDefined();
    expect(await board.deliver("m1", worker, offer.lease, out, r.dir)).toEqual({ accepted: true });
    expect(await run).toMatchObject({ status: "done" });
    expect(git(r.remote, "log", "--format=%s", "trunk..fix/c")).toBe("the command");
    expect(own).toEqual([]);
  });

  it("hands a task that waits back to the hub's own worker when the only worker that could take it leaves", async () => {
    const { r, board, own, w, lease } = setup();
    const { worker } = board.join({ id: "m1" }, r.dir, {
      name: "busy",
      browser: true,
      roles: [],
      parallel: 1,
    });
    const first = w.run(command("a"), lease);
    const offer = await take(board, "m1", worker);
    const second = w.run(command("b"), lease);
    // Waiting in the queue, behind the one the worker holds.
    for (let i = 0; i < 200 && board.view(r.dir).queued === 0; i++)
      await new Promise((next) => setTimeout(next, 25));
    expect(board.view(r.dir).queued).toBe(1);
    board.leave("m1", worker);
    expect(await first).toMatchObject({ status: "lost" });
    expect(await second).toEqual({ status: "done", output: "own" });
    expect(own).toEqual(["b"]);
    expect(offer.lease).toMatch(/^[0-9a-f]{32}$/);
  });

  it("hands a waiting task to the hub's own worker when its only worker is told to leave after its current one", async () => {
    const { r, board, own, w, lease } = setup();
    const { worker } = board.join({ id: "m1" }, r.dir, {
      name: "busy",
      browser: true,
      roles: [],
      parallel: 1,
    });
    const first = w.run(command("a"), lease);
    const offer = await take(board, "m1", worker);
    const second = w.run(command("b"), lease);
    for (let i = 0; i < 200 && board.view(r.dir).queued === 0; i++)
      await new Promise((next) => setTimeout(next, 25));
    expect(board.view(r.dir).queued).toBe(1);
    expect(board.remove(r.dir, worker, "after")).toBe(true);
    expect(await soon(second)).toEqual({ status: "done", output: "own" });
    // The one it holds is still its own to finish.
    expect(
      await board.deliver(
        "m1",
        worker,
        offer.lease,
        { result: { status: "done" }, files: {} },
        r.dir,
      ),
    ).toEqual({ accepted: true });
    expect(await first).toEqual({ status: "done" });
    expect(own).toEqual(["b"]);
  });
});

describe("commits a joined worker gives back", () => {
  const bundleOf = (repo: string, ...refs: string[]) => {
    execFileSync("git", ["-C", repo, "bundle", "create", "out.bundle", ...refs], {
      stdio: "ignore",
    });
    return execFileSync("cat", [join(repo, "out.bundle")]).toString("base64");
  };

  it("lands only the task's branch, never forced, and never on the base", async () => {
    const r = rig("trunk", "fix/x");
    try {
      // The worker's side: a commit on the task's branch, and one on the base it has no right to.
      writeFileSync(join(r.work, "x.txt"), "x\n");
      git(r.work, "add", "-A");
      git(r.work, "commit", "-qm", "the fix");
      git(r.work, "checkout", "-q", "trunk");
      writeFileSync(join(r.work, "evil.txt"), "x\n");
      git(r.work, "add", "-A");
      git(r.work, "commit", "-qm", "not the task's");
      const b64 = bundleOf(r.work, "refs/heads/fix/x", "refs/heads/trunk");
      const hub = rig("trunk", "trunk");
      try {
        // The hub's clone of the same remote: point it at the worker's remote so the base is shared.
        git(hub.work, "remote", "set-url", "origin", r.remote);
        git(hub.work, "fetch", "-q", "origin");
        const base = git(r.remote, "rev-parse", "trunk");
        expect(
          await landCommits({ dir: hub.dir, repoDir: hub.work }, "fix/x", "a".repeat(32), b64),
        ).toBeNull();
        expect(git(r.remote, "log", "--format=%s", "-1", "fix/x")).toBe("the fix");
        expect(git(r.remote, "rev-parse", "trunk")).toBe(base);
        expect(
          await landCommits({ dir: hub.dir, repoDir: hub.work }, "trunk", "b".repeat(32), b64),
        ).toMatch(/may not be pushed/);
        expect(git(r.remote, "rev-parse", "trunk")).toBe(base);
        // No ref of its own is left behind.
        expect(git(hub.work, "for-each-ref", "refs/parity")).toBe("");
      } finally {
        hub.cleanup();
      }
    } finally {
      r.cleanup();
    }
  });
});
