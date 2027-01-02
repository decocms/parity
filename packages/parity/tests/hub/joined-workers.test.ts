/**
 * The joined `Worker` (#1071) in this process: which tasks leave for a joined worker and which stay with the hub's
 * own, what a task carries out (never a token of the hub's), and how its commits come back.
 */
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type JoinBoard,
  createJoinBoard,
  joinedWorker,
  landCommits,
  needsOf,
} from "../../src/hub/joined-workers.ts";
import { withGitAccess } from "../../src/hub/org-git.ts";
import { readPreviews, reservePreview } from "../../src/hub/preview-run.ts";
import { type TaskInput, type TaskOutput, runWorkerTask } from "../../src/hub/worker-task.ts";
import type { Worker, WorkerTask } from "../../src/hub/worker.ts";
import type { OrgCredential } from "../../src/server/hub-accounts.ts";
import { git, rig } from "./dispatch.rig.ts";
import { reading } from "./two-machines.porter.ts";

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
  const setup = (
    env: Record<string, string> = { ANTHROPIC_API_KEY: KEY },
    room?: () => { slots: number; max: number },
    leaseMs = 60_000,
    credential: () => OrgCredential = () => ({ label: "acme", env }),
  ) => {
    const r = rig("trunk", "trunk");
    rigs.push(r);
    // Long: a joined worker that never polls stays joined for the whole test, so a task queued for it waits.
    const board = createJoinBoard({ leaseMs });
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
      credential,
      own: ownWorker,
      board,
      beatMs: 50,
      room,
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

  const pc = (slots?: number, parallel = 4) => ({
    ...{ name: "pc", browser: true, roles: [], parallel },
    ...(slots === undefined ? {} : { room: reading(slots) }),
  });

  it("gives a task to the computer with more room, and to a joined one on a tie", async () => {
    let hub = 3;
    const { r, board, own, w, lease } = setup(undefined, () => ({ slots: hub, max: 3 }));
    const { worker } = board.join({ id: "m1" }, r.dir, pc(2));
    expect(await soon(w.run(fixer("hub-has-more"), lease))).toMatchObject({ output: "own" });
    hub = 2;
    void w.run(fixer("tie"), lease);
    expect((await take(board, "m1", worker)).task).toBe("tie");
    // One of its two places is taken, by its own count since it last said: the hub has more again.
    expect(w.elsewhere?.("fixer")).toMatchObject({ free: 1, placed: { hub: 0, joined: 1 } });
    expect(await soon(w.run(command("c"), lease))).toMatchObject({ output: "own" });
    expect(own).toEqual(["hub-has-more", "c"]);
  });

  it("counts a task on its way against the room, none for one whose room is unknown, and nothing when none is joined", async () => {
    const { r, board, w, lease } = setup(undefined, () => ({ slots: 0, max: 3 }));
    expect(w.elsewhere?.("fixer")).toBeNull();
    board.join({ id: "m1" }, r.dir, pc(2, 2));
    board.join({ id: "m2" }, r.dir, { ...pc(undefined, 2), name: "said-nothing" });
    const half = { ...reading(4), load1: null };
    board.join({ id: "m3" }, r.dir, { ...pc(4, 2), name: "half-read", room: half });
    expect(w.elsewhere?.("fixer")).toMatchObject({ ceiling: 6, free: 2 });
    const stop = new AbortController();
    const runs = ["a", "b"].map((id) => w.run(fixer(id), { ...lease, signal: stop.signal }));
    // At once, before either has a payload, or a burst would start more than fit.
    expect(w.elsewhere?.("fixer")).toMatchObject({ free: 0, placed: { joined: 2 } });
    await new Promise((next) => setTimeout(next, 500));
    stop.abort();
    expect((await Promise.all(runs)).map((x) => x.status)).toEqual(["aborted", "aborted"]);
    expect(w.elsewhere?.("fixer")).toMatchObject({ free: 2, placed: { hub: 0, joined: 0 } });
  });

  it("takes a waiting task back when the hub's machine frees up before any joined one does", async () => {
    let hub = 0;
    const { r, board, own, w, lease } = setup(undefined, () => ({ slots: hub, max: 3 }));
    const { worker } = board.join({ id: "m1" }, r.dir, pc(1, 1));
    void w.run(fixer("long"), lease);
    await take(board, "m1", worker);
    const waits = w.run(command("quick"), lease);
    await new Promise((next) => setTimeout(next, 400));
    expect(own).toEqual([]);
    // The checks of a finished component wait for nobody: the same full computers, and the hub's own runs them.
    expect(await soon(w.run({ ...command("landing"), now: true }, lease))).toMatchObject({
      output: "own",
    });
    expect(own).toEqual(["landing"]);
    hub = 1;
    expect(await soon(waits)).toMatchObject({ output: "own" });
  });

  it("hands a queued task to the joined computer with room, not to a full one that asks first", async () => {
    const { r, board, w, lease } = setup(undefined, () => ({ slots: 0, max: 3 }));
    const full = board.join({ id: "m1" }, r.dir, pc(0)).worker;
    const free = board.join({ id: "m2" }, r.dir, pc(3)).worker;
    void w.run(fixer("a"), lease);
    expect(await board.poll("m1", full, 700, undefined, reading(0))).toBeNull();
    expect((await take(board, "m2", free)).task).toBe("a");
  });

  it("keeps the hub's own ceiling for what comes back to it", async () => {
    const { r, board, w, lease } = setup(undefined, () => ({ slots: 0, max: 1 }));
    const { worker } = board.join({ id: "m1" }, r.dir, pc(3));
    let now = 0;
    let most = 0;
    const slow: Worker = {
      run: async (t) => {
        most = Math.max(most, ++now);
        await new Promise((next) => setTimeout(next, 150));
        now--;
        return { status: "done", output: t.id };
      },
      close: async () => [],
    };
    const w2 = joinedWorker({
      ...{ dir: r.dir, repoDir: r.work, own: slow, board, beatMs: 30 },
      credential: () => ({ label: "acme", env: { ANTHROPIC_API_KEY: KEY } }),
      room: () => ({ slots: 0, max: 1 }),
    });
    const three = ["a", "b", "c"].map((id) => w2.run(fixer(id), lease));
    await new Promise((next) => setTimeout(next, 500));
    board.leave("m1", worker);
    expect((await Promise.all(three)).map((x) => x.output).sort()).toEqual(["a", "b", "c"]);
    expect(most).toBe(1);
    expect(w.elsewhere?.("fixer")).toBeNull();
  });

  it("keeps a judge of a page the hub serves on its own loopback here, and sends one of a deployed page", async () => {
    const { r, board, own, w, lease } = setup();
    const { worker } = board.join({ id: "m1" }, r.dir, pc(3));
    const qa = (id: string, url: string): WorkerTask => ({
      ...{ id, isolation: id, branch: "trunk", write: false },
      job: { agent: "qa", prompt: `cand_url: ${url}`, maxTurns: 5, maxBudgetUsd: 1 },
    });
    expect(await soon(w.run(qa("local", "http://127.0.0.1:4100"), lease))).toMatchObject({
      output: "own",
    });
    expect(own).toEqual(["local"]);
    void w.run(qa("deployed", "https://preview.example.com"), lease);
    expect((await take(board, "m1", worker)).task).toBe("deployed");
  });

  it("lets a writer build its own preview where it runs, on the URL its brief names, and stops it after", async () => {
    const { r, board, w, lease } = setup();
    writeFileSync(
      join(r.dir, "migration.json"),
      JSON.stringify({
        target: { platform: "faststore-deco-file", branch: "trunk" },
        conventions: { packageManager: "bun" },
      }),
    );
    writeFileSync(
      join(r.work, "package.json"),
      JSON.stringify({ name: "s", scripts: { build: "next build", start: "next start" } }),
    );
    const next = join(r.work, "node_modules", ".bin", "next");
    mkdirSync(dirname(next), { recursive: true });
    writeFileSync(
      next,
      '#!/usr/bin/env node\nconst a = process.argv;\nif (a[2] === "start") require("node:http").createServer((_, s) => s.end("up")).listen(Number(a[a.indexOf("--port") + 1]), "127.0.0.1");\n',
      { mode: 0o755 },
    );
    git(r.work, "add", "-Af");
    git(r.work, "commit", "-qm", "app");
    git(r.work, "push", "-q", "origin", "trunk");
    const rec = await reservePreview(r.dir, { key: "task:fix/p", kind: "task", branch: "fix/p" });
    const { worker } = board.join({ id: "m1" }, r.dir, pc(1));
    const t = fixer("p");
    if (!("argv" in t.job)) t.job.prompt = `cand_url: ${rec.url}\npreview_key: ${rec.key}`;
    void w.run(t, lease);
    const offer = await take(board, "m1", worker);
    let served = "";
    let said = "";
    const out = await runWorkerTask(offer.body, {
      ...{ root: r.path, signal: lease.signal, say: () => {} },
      dispatch: async (i) => {
        const cli = join(import.meta.dirname, "..", "..", "src", "cli.ts");
        said = await new Promise((done) =>
          execFile(
            "bun",
            [cli, "preview", "up", "--dir", i.dir, "--key", rec.key],
            { cwd: i.cwd },
            (_, a, b) => done(`${a}${b}`),
          ),
        );
        served = await fetch(rec.url)
          .then((x) => x.text())
          .catch((e) => String(e));
        return {
          ...{ status: "done", dispatchId: "p", sessionId: null, costUsd: null, stepsLost: 0 },
        };
      },
    });
    expect(served, said).toBe("up");
    expect(out.result.status).toBe("done");
    await expect(fetch(rec.url)).rejects.toThrow();
    // The hub's own record is as it was: reserved, and served by nobody here.
    expect(readPreviews(r.dir)).toEqual([rec]);
  }, 60_000);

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

  it("lends the hub's account to a machine of the operator's organization, and the next one when it meets its limit", async () => {
    const login = (x: string) => `sk-ant-oat01-${x.repeat(30)}`;
    const accounts = ["a", "b"];
    const limited = vi.fn((_at?: string) => void accounts.shift());
    const { r, board, own, w, lease } = setup({}, undefined, undefined, () =>
      accounts[0]
        ? {
            label: accounts[0],
            env: { CLAUDE_CODE_OAUTH_TOKEN: login(accounts[0]), ANTHROPIC_API_KEY: undefined },
            limited,
          }
        : { error: "all resting", earliestAt: "2027-01-01T00:00:00.000Z" },
    );
    const org = { id: "m1", org: "org_example", subscription: true };
    // Its own login too: the hub's comes first, it is the one the migration was set up on.
    const { worker } = board.join(org, r.dir, { ...caps, takesLent: true });
    expect(board.view(r.dir).workers[0]?.account).toBe("hub");
    const run = w.run(fixer("x"), lease);
    const answer = async (result: TaskOutput["result"]) => {
      const offer = await take(board, "m1", worker);
      const input = JSON.parse(offer.body.subarray(0, offer.body.indexOf(10)).toString());
      await board.deliver("m1", worker, offer.lease, { result, files: {} }, r.dir);
      return input as TaskInput;
    };
    const resetAt = new Date(Date.now() + 3_600_000).toISOString();
    const first = await answer({ status: "limited", limit: "usage", resetAt } as never);
    expect(first.lent).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: login("a") });
    expect([first.ownAccount, first.claude]).toEqual([undefined, undefined]);
    const second = await answer({ status: "done" });
    expect(second.lent).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: login("b") });
    expect(limited.mock.calls).toEqual([[resetAt]]);
    expect(await run).toMatchObject({ status: "done" });
    expect(own).toEqual([]);
    // Nothing of a login in what the run records.
    expect(readFileSync(join(r.dir, "events.jsonl"), "utf8")).not.toContain("sk-ant-oat01");
  });

  it("lends it to no other: another organization's machine, one that did not say whose, or one of an older version", async () => {
    const { r, board, own, w, lease } = setup({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-x" });
    const plain = { ...caps, ownAccount: false, takesLent: true };
    board.join({ id: "m1", org: "org_example" }, r.dir, plain);
    board.join({ id: "m2" }, r.dir, { ...plain, name: "b" });
    board.join({ id: "m3", org: "org_example", subscription: true }, r.dir, {
      ...plain,
      ...{ name: "c", takesLent: undefined },
    });
    expect(await soon(w.run(fixer("a"), lease))).toMatchObject({ output: "own" });
    expect(own).toEqual(["a"]);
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

  it("sends a task only to a computer that has its package manager, and an agent on a login only where the sandbox starts", async () => {
    const { r, board, own, w, lease } = setup({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-x" });
    writeFileSync(
      join(r.dir, "migration.json"),
      JSON.stringify({ conventions: { packageManager: "pnpm" } }),
    );
    const mine = { ...caps, name: "no-pnpm", packageManagers: ["npm"], sandbox: true };
    board.join({ id: "m1", org: null }, r.dir, mine);
    const two = board.join({ id: "m2", org: null }, r.dir, {
      ...caps,
      name: "no-sandbox",
      packageManagers: ["pnpm"],
      sandbox: false,
    });
    expect(await soon(w.run(fixer("a"), lease))).toMatchObject({ output: "own" });
    expect(own).toEqual(["a"]);
    // A person is told why, once per task: it ran on the hub's, not where it would have failed.
    const kept = r.events("worker-kept-here");
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ id: "a", needs: { packageManager: "pnpm", sandbox: true } });
    // The screen says what each one lacks for this migration's tasks.
    const views = board.view(r.dir).workers;
    expect(views).toHaveLength(2);
    expect(views.map((x) => x.lacks)).toEqual([{ packageManager: "pnpm" }, { sandbox: true }]);
    // A command that does not name the package manager goes to the one without it.
    const { worker } = board.join({ id: "m3" }, r.dir, {
      ...{ name: "cmd", browser: false, roles: ["command"], parallel: 1 },
      packageManagers: [],
      sandbox: false,
    });
    void w.run(command("git", ["git", "status"]), lease);
    expect((await take(board, "m3", worker)).task).toBe("git");
    // One that runs pnpm goes to the one that has it, sandbox or not: a command holds no login.
    void w.run(command("build", ["pnpm", "run", "build"]), lease);
    expect((await take(board, "m2", two.worker)).task).toBe("build");
  });

  it("false positive: an older worker that said nothing of its tools is sent what it was sent before", async () => {
    const { r, board, own, w, lease } = setup({ CLAUDE_CODE_OAUTH_TOKEN: "sk-ant-oat01-x" });
    writeFileSync(
      join(r.dir, "migration.json"),
      JSON.stringify({ conventions: { packageManager: "pnpm" } }),
    );
    const { worker } = board.join({ id: "m1", org: null }, r.dir, caps);
    void w.run(fixer("a"), lease);
    expect((await take(board, "m1", worker)).task).toBe("a");
    expect(own).toEqual([]);
    expect(board.view(r.dir).workers.map((x) => x.lacks)).toEqual([undefined]);
    expect(r.events("worker-kept-here")).toEqual([]);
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
    // As the hub's door calls it: the worker's own request is of no organization, and the work is the run's.
    const noOrg = Object.assign(() => ({ error: "no organization" }), { org: () => undefined });
    expect(
      await withGitAccess(noOrg, () => board.deliver("m1", worker, offer.lease, out, r.dir)),
    ).toEqual({ accepted: true });
    expect(await run).toMatchObject({ status: "done" });
    expect(git(r.remote, "log", "--format=%s", "trunk..fix/c")).toBe("the command");
    expect(own).toEqual([]);
  });

  it("lands a task once when its lease ends while its worker still works on it", async () => {
    const { r, board, own, w, lease } = setup(undefined, undefined, 1_000);
    const join1 = (id: string) =>
      board.join({ id }, r.dir, { name: id, browser: false, roles: [], parallel: 1 }).worker;
    const run = (says: string) => {
      const script = `echo ${says} > ${says}.txt && git add -A && git commit -qm ${says} && git push -q origin HEAD:refs/heads/fix/c`;
      return w.run({ ...command("c", ["sh", "-c", script]), branch: "fix/c", write: true }, lease);
    };
    const work = (body: Buffer) =>
      runWorkerTask(body, { root: r.path, signal: new AbortController().signal, say: () => {} });
    const refused = { accepted: false, reason: expect.stringContaining("has ended") };

    const slow = join1("slow");
    // Alive all along: its calls get through, only the ones for that lease come too late.
    const heard = setInterval(() => board.renew("slow", slow, "0".repeat(32)), 100);
    const first = run("first");
    const a = await take(board, "slow", slow);
    const late = await work(a.body);
    expect(late.commits).toBeDefined();
    // It never renewed: the hub gives the task up, and the loop runs it again, here on another computer.
    expect(await first).toMatchObject({ status: "lost" });
    expect(board.renew("slow", slow, a.lease)).toBe("gone");
    expect(board.view(r.dir).workers.map((x) => x.name)).toEqual(["slow"]);
    const second = join1("second");
    const again = run("second");
    const b = await take(board, "second", second);
    const alive = setInterval(() => board.renew("second", second, b.lease), 100);
    try {
      // The first one's answer, with its commits, while the second still works: nothing of it lands.
      expect(await board.deliver("slow", slow, a.lease, late, r.dir)).toEqual(refused);
      expect(git(r.remote, "branch", "--list", "fix/c")).toBe("");
      const out = await work(b.body);
      // The same answer twice at once, as a worker that retries after a broken connection sends it.
      const twice = await Promise.all(
        [0, 1].map(() => board.deliver("second", second, b.lease, out, r.dir)),
      );
      expect(twice).toEqual([{ accepted: true }, refused]);
    } finally {
      clearInterval(alive);
    }
    expect(await again).toMatchObject({ status: "done" });
    expect(await board.deliver("slow", slow, a.lease, late, r.dir)).toEqual(refused);
    clearInterval(heard);
    expect(git(r.remote, "log", "--format=%s", "trunk..fix/c")).toBe("second");
    expect(own).toEqual([]);
  }, 30_000);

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
