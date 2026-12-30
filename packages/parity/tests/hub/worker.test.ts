import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type DispatchInput, type DispatchResult, dispatch } from "../../src/hub/dispatch.ts";
import { type WorkerTask, localWorker, runProcess } from "../../src/hub/worker.ts";
import { waitFor } from "../helpers/wait-for.ts";
import { INIT, SESSION, failure, fakeSdk, git, rig, success } from "./dispatch.rig.ts";

vi.unmock("../../src/llm/providers/claude-agent-sdk.ts");

let r: ReturnType<typeof rig>;
beforeEach(() => {
  vi.stubEnv("PARITY_HUB_URL", "");
  r = rig("trunk", "trunk");
});
afterEach(() => {
  vi.unstubAllEnvs();
  r.cleanup();
});

const lease = (signal = new AbortController().signal) => ({ signal, beat: () => {} });
const task = (over: Partial<WorkerTask> = {}): WorkerTask => ({
  id: "d-1",
  isolation: "component:hero",
  branch: "parity/hero",
  write: true,
  job: {
    agent: "fixer",
    prompt: "Fix it",
    maxTurns: 5,
    maxBudgetUsd: 1,
    task: { card: "C-1", page: "/" },
  },
  ...over,
});
const done = (over: Partial<DispatchResult> = {}): DispatchResult => ({
  status: "done",
  dispatchId: "d-1",
  sessionId: SESSION,
  costUsd: null,
  stepsLost: 0,
  ...over,
});
const make = (fake: (i: DispatchInput) => Promise<DispatchResult>) =>
  localWorker({ dir: r.dir, repoDir: r.work, dispatch: fake, pollMs: 5 });
const commit = (cwd: string, file: string, text = "x\n") => {
  writeFileSync(join(cwd, file), text);
  git(cwd, "add", "-A");
  git(cwd, "commit", "-qm", file);
};
const push = (cwd: string, branch: string) =>
  git(cwd, "push", "-q", "origin", `HEAD:refs/heads/${branch}`);

describe("the local worker", () => {
  it("works on the task's branch, and gives the worktree back once the work is on the remote", async () => {
    let at = "";
    const w = make(async (i) => {
      at = i.cwd;
      expect(git(at, "symbolic-ref", "--short", "HEAD")).toBe("parity/hero");
      commit(at, "fix.txt");
      push(at, "parity/hero");
      return done();
    });
    expect((await w.run(task(), lease())).status).toBe("done");
    expect(existsSync(at)).toBe(true);
    expect(await w.close()).toEqual([]);
    expect(existsSync(at)).toBe(false);
    expect(git(r.remote, "show", "parity/hero:fix.txt")).toBe("x");
  });

  it("keeps a worktree with work that is nowhere else, and says why", async () => {
    for (const [leave, why] of [
      [(cwd: string) => commit(cwd, "only-here.txt"), /on no remote/],
      [(cwd: string) => writeFileSync(join(cwd, "loose.txt"), "x"), /uncommitted/],
    ] as const) {
      let at = "";
      const w = make(async (i) => {
        at = i.cwd;
        leave(at);
        return done();
      });
      await w.run(task(), lease());
      const kept = await w.close();
      expect(kept).toHaveLength(1);
      expect(kept[0]?.why).toMatch(why);
      expect(existsSync(at)).toBe(true);
    }
  });

  it("starts from the pushed work when the worktree is gone (another machine)", async () => {
    git(r.work, "switch", "-qc", "elsewhere");
    commit(r.work, "wip.txt", "half\n");
    push(r.work, "parity/hero");
    git(r.work, "switch", "-q", "trunk");
    git(r.work, "branch", "-qD", "elsewhere");
    let seen = "";
    await make(async (i) => {
      seen = readFileSync(join(i.cwd, "wip.txt"), "utf8");
      return done();
    }).run(task(), lease());
    expect(seen).toBe("half\n");
  });

  it("saves one branch's loose work before another branch takes the same worktree", async () => {
    await make(async (i) => {
      writeFileSync(join(i.cwd, "loose.txt"), "keep me\n");
      return done();
    }).run(task(), lease());
    let files: string[] = [];
    const out = await make(async (i) => {
      files = readdirSync(i.cwd);
      return done();
    }).run(task({ branch: "parity/other" }), lease());
    expect(out.status).toBe("done");
    expect(files).toContain("a.txt");
    expect(files).not.toContain("loose.txt");
    expect(git(r.remote, "show", "parity/hero:loose.txt")).toBe("keep me");
  });

  it("refuses to move on when that work cannot be pushed", async () => {
    await make(async (i) => {
      writeFileSync(join(i.cwd, "loose.txt"), "keep me\n");
      return done();
    }).run(task(), lease());
    writeFileSync(join(r.remote, "hooks", "pre-receive"), "#!/bin/sh\nexit 1\n", { mode: 0o755 });
    let ran = false;
    const out = await make(async () => {
      ran = true;
      return done();
    }).run(task({ branch: "parity/other" }), lease());
    expect(out).toMatchObject({ status: "failed", reason: expect.stringMatching(/on no remote/) });
    expect(ran).toBe(false);
  });

  it("lets a gate read the pushed branch without a branch to push, and keeps what it changed", async () => {
    git(r.work, "switch", "-qc", "parity/hero");
    commit(r.work, "fix.txt");
    push(r.work, "parity/hero");
    git(r.work, "switch", "-q", "trunk");
    const w = make(async () => done());
    const out = await w.run(
      task({
        write: false,
        job: { argv: ["sh", "-c", "cat fix.txt; git symbolic-ref -q HEAD; echo gen > a.txt"] },
      }),
      lease(),
    );
    expect(out).toMatchObject({ status: "done", exit: 0, output: "x" });
    expect(await w.close()).toEqual([]);
    const ref = git(r.work, "for-each-ref", "--format=%(refname)", "refs/parity/left");
    expect(git(r.work, "show", `${ref}:a.txt`)).toBe("gen");
    expect(git(r.remote, "show", "parity/hero:a.txt")).toBe("a");
  });

  it("never reads a command that could not run as a verdict", async () => {
    const run = (job: WorkerTask["job"]) =>
      make(async () => done()).run(task({ branch: null, write: false, job }), lease());
    expect(await run({ argv: ["/no/such/program"] })).toMatchObject({ status: "failed" });
    expect(await run({ setup: ["false"], argv: ["true"] })).toMatchObject({ status: "failed" });
    expect(await run({ argv: ["sh", "-c", "exit 3"] })).toMatchObject({ status: "done", exit: 3 });
    expect(await make(async () => done()).run(task({ write: false }), lease())).toMatchObject({
      status: "failed",
      reason: expect.stringMatching(/not on the remote/),
    });
    expect(await make(async () => done()).run(task({ branch: "trunk" }), lease())).toMatchObject({
      status: "failed",
    });
  });

  it("does not hand the hub's secrets to the code an agent wrote", async () => {
    vi.stubEnv("PARITY_FAKE_SECRET", "hidden");
    const out = await make(async () => done()).run(
      task({ branch: null, write: false, job: { argv: ["env"] } }),
      lease(),
    );
    expect(out.output).toContain("PATH=");
    expect(out.output).not.toContain("PARITY_FAKE_SECRET");
  });

  it("does not lead that code to the credentials in the user's home", async () => {
    const home = join(r.path, "home");
    const token = join(home, ".config", "parity", "machine-token");
    const files = [token, join(home, ".claude", ".credentials.json"), join(home, ".npmrc")];
    for (const f of files) {
      mkdirSync(dirname(f), { recursive: true });
      writeFileSync(f, "TOKEN\n");
    }
    vi.stubEnv("HOME", home);
    vi.stubEnv("XDG_CONFIG_HOME", join(home, ".config"));
    vi.stubEnv("XDG_DATA_HOME", join(home, ".config"));
    vi.stubEnv("CLAUDE_CONFIG_DIR", join(home, ".claude"));
    vi.stubEnv("SSH_AUTH_SOCK", join(home, "agent.sock"));
    const read = [
      "sh",
      "-c",
      `cat ~/.config/parity/machine-token ~/.npmrc "$XDG_CONFIG_HOME/parity/machine-token" \
        "$XDG_DATA_HOME/parity/machine-token" "$CLAUDE_CONFIG_DIR/.credentials.json" 2>/dev/null
      env; echo "home=$HOME"; touch "$HOME/writable" && echo wrote`,
    ];
    // The same command with the hub's own environment finds all five, so it does look in the right places.
    const signal = new AbortController().signal;
    const open = await runProcess(read, { cwd: r.dir, env: process.env, signal });
    expect(open.out.match(/^TOKEN$/gm)).toHaveLength(5);

    const out = await make(async () => done()).run(
      task({ branch: null, write: false, job: { argv: read } }),
      lease(),
    );
    expect(out).toMatchObject({ status: "done", exit: 0, output: expect.stringMatching(/wrote$/) });
    expect(out.output).not.toContain("TOKEN");
    expect(out.output).not.toContain(home);
    const scratch = /^home=(.+)$/m.exec(out.output ?? "")?.[1] as string;
    expect(scratch).toContain("parity-home-");
    expect(existsSync(scratch)).toBe(false);
  });

  it("refuses a writer on every branch dispatch would not push", async () => {
    writeFileSync(join(r.dir, "migration.json"), JSON.stringify({ target: { branch: "release" } }));
    push(r.work, "release");
    let ran = 0;
    const w = make(async () => {
      ran++;
      return done();
    });
    for (const branch of ["main", "master", "release", "trunk"])
      expect(await w.run(task({ branch }), lease())).toMatchObject({
        status: "failed",
        reason: expect.stringContaining(`may not write to ${branch}`),
      });
    expect(ran).toBe(0);
    expect((await w.run(task(), lease())).status).toBe("done");
  });

  it("goes on from a clean worktree whose branch may not be pushed any more", async () => {
    let at = "";
    const w = make(async (i) => {
      at = i.cwd;
      return done();
    });
    expect((await w.run(task(), lease())).status).toBe("done");
    // The migration takes the branch as its base afterwards.
    push(r.work, "parity/hero");
    writeFileSync(
      join(r.dir, "migration.json"),
      JSON.stringify({ target: { branch: "parity/hero" } }),
    );
    expect((await w.run(task({ branch: "parity/other" }), lease())).status).toBe("done");
    expect(git(at, "symbolic-ref", "--short", "HEAD")).toBe("parity/other");
  });

  it("runs work with one isolation key one at a time, whoever asks", async () => {
    const busy = new Map<string, number>();
    let most = 0;
    const slow = async (i: DispatchInput) => {
      const n = (busy.get(i.cwd) ?? 0) + 1;
      busy.set(i.cwd, n);
      most = Math.max(most, n);
      await new Promise((f) => setTimeout(f, 40));
      busy.set(i.cwd, n - 1);
      return done();
    };
    const [a, b] = [make(slow), make(slow)];
    const out = await Promise.all([
      a.run(task(), lease()),
      b.run(task(), lease()),
      a.run(task({ isolation: "component:hero ", branch: "parity/two" }), lease()),
    ]);
    expect(out.map((x) => x.status)).toEqual(["done", "done", "done"]);
    expect(busy.size).toBe(2);
    expect(most).toBe(1);
  });

  it("resumes a session only for the same work, in its own worktree, on this machine", async () => {
    const resumes: Array<string | undefined> = [];
    const w = make(async (i) => {
      resumes.push(i.resume);
      return done({ status: "limited", limit: "turns" });
    });
    await w.run(task(), lease());
    await w.run(task(), lease());
    await w.run(
      task({ job: { ...(task().job as object), agent: "reviewer" } as WorkerTask["job"] }),
      lease(),
    );
    expect(await w.close()).toEqual([
      { path: expect.any(String), why: "a paused session resumes in it" },
    ]);
    const file = readdirSync(join(r.dir, "worktrees")).find((f) =>
      f.endsWith(".session.json"),
    ) as string;
    const at = join(r.dir, "worktrees", file);
    writeFileSync(
      at,
      JSON.stringify({ ...JSON.parse(readFileSync(at, "utf8")), host: "another-machine" }),
    );
    await w.run(
      task({ job: { ...(task().job as object), agent: "reviewer" } as WorkerTask["job"] }),
      lease(),
    );
    expect(resumes).toEqual([undefined, SESSION, undefined, undefined]);
  });

  it("drives the real dispatch: a limit pushes the work, and the next run resumes it", async () => {
    const first = fakeSdk(async function* (o) {
      yield INIT;
      writeFileSync(join(String(o.cwd), "half.txt"), "half\n");
      yield failure("error_max_turns");
    });
    const sdk = (f: ReturnType<typeof fakeSdk>) => make((i) => dispatch(i, f.deps));
    const out = await sdk(first).run(task({ id: "d-one" }), lease());
    expect(out).toMatchObject({
      status: "limited",
      limit: "turns",
      dispatchId: "d-one",
      wip: { pushed: true },
    });
    expect(git(r.remote, "show", "parity/hero:half.txt")).toBe("half");
    const second = fakeSdk([INIT, success()]);
    await sdk(second).run(task({ id: "d-two" }), lease());
    expect(second.seen[0]?.options.resume).toBe(SESSION);
    expect(r.events("agent-stop").map((e) => e.id)).toEqual(["d-one", "d-two"]);
  });

  it("beats while it waits and works, and an abort ends both", async () => {
    let beats = 0;
    const stop = new AbortController();
    const w = localWorker({ dir: r.dir, repoDir: r.work, beatMs: 5, pollMs: 5 });
    const run = w.run(task({ branch: null, write: false, job: { argv: ["sleep", "60"] } }), {
      signal: stop.signal,
      beat: () => beats++,
    });
    const queued = w.run(
      task({ branch: null, write: false, job: { argv: ["true"] } }),
      lease(stop.signal),
    );
    await waitFor(() => beats > 5);
    stop.abort();
    expect((await run).status).toBe("aborted");
    expect((await queued).status).toBe("aborted");
  });
});

describe("runProcess", () => {
  it("leaves nothing running: not on an abort, not after a normal end", async () => {
    const file = join(r.dir, "pid");
    const gone = (pid: number) => {
      try {
        process.kill(pid, 0);
        return false;
      } catch {
        return true;
      }
    };
    const stop = new AbortController();
    const run = runProcess(["sh", "-c", `sleep 60 & echo $! > ${file}; wait`], {
      cwd: r.dir,
      env: process.env,
      signal: stop.signal,
    });
    await waitFor(() => existsSync(file) && readFileSync(file, "utf8").endsWith("\n"));
    const aborted = Number(readFileSync(file, "utf8"));
    expect(gone(aborted)).toBe(false);
    stop.abort();
    expect((await run).exit).toBeNull();
    expect(await waitFor(() => gone(aborted), 5_000)).toBe(true);
    rmSync(file);
    const out = await runProcess(["sh", "-c", `sleep 60 & echo $! > ${file}; echo hi`], {
      cwd: r.dir,
      env: process.env,
      signal: new AbortController().signal,
    });
    expect(out).toMatchObject({ exit: 0, out: "hi\n" });
    expect(await waitFor(() => gone(Number(readFileSync(file, "utf8"))), 5_000)).toBe(true);
  });
});
