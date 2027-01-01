import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startOf } from "../../src/hub/dir-lock.ts";
import {
  type DispatchInput,
  type DispatchResult,
  cacheEnv,
  dispatch,
} from "../../src/hub/dispatch.ts";
import { type WorkerTask, commandEnv, localWorker, runProcess } from "../../src/hub/worker.ts";
import { waitFor } from "../helpers/wait-for.ts";
import { INIT, SESSION, failure, fakeSdk, git, rig, success } from "./dispatch.rig.ts";

vi.unmock("../../src/llm/providers/claude-agent-sdk.ts");

const hasBun = spawnSync("bun", ["--version"]).status === 0;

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

  it.runIf(hasBun)(
    "installs the store's packages before an agent that writes, and repairs a tree an install left without its commands",
    async () => {
      mkdirSync(join(r.work, "tool"));
      writeFileSync(
        join(r.work, "tool", "package.json"),
        '{"name":"tool","version":"1.0.0","bin":{"tool":"./tool.js"}}',
      );
      writeFileSync(join(r.work, "tool", "tool.js"), "#!/usr/bin/env node\n");
      writeFileSync(join(r.work, ".gitignore"), "node_modules\n");
      commit(r.work, "package.json", JSON.stringify({ dependencies: { tool: "file:./tool" } }));
      push(r.work, "trunk");
      const seen: string[][] = [];
      const w = make(async ({ cwd }) => {
        const bin = join(cwd, "node_modules", ".bin");
        seen.push(existsSync(bin) ? readdirSync(bin) : []);
        // What a shell that cannot write `.bin` leaves of its own install.
        rmSync(bin, { recursive: true, force: true });
        mkdirSync(bin, { recursive: true });
        return done({ status: "limited" });
      });
      // No package manager on record: nothing to install with, and the agent still starts.
      await w.run(task(), lease());
      writeFileSync(
        join(r.dir, "migration.json"),
        JSON.stringify({ conventions: { packageManager: "bun" } }),
      );
      await w.run(task(), lease());
      await w.run(task(), lease());
      // One that only reads installs nothing.
      await w.run(task({ isolation: "read", branch: null, write: false }), lease());
      expect(seen).toEqual([[], ["tool"], ["tool"], []]);
    },
  );
  it("takes away the empty files the agent's sandbox left, and nothing that says something", async () => {
    let left: string[] = [];
    const w = make(async ({ cwd }) => {
      for (const f of ["package-lock.json", ".yarnrc", ".env.local", ".nojekyll"])
        writeFileSync(join(cwd, f), "");
      writeFileSync(join(cwd, "bunfig.toml"), "[install]\n");
      mkdirSync(join(cwd, "sub"), { recursive: true });
      writeFileSync(join(cwd, "sub", ".yarnrc"), "");
      left = readdirSync(cwd);
      return done({ status: "limited" }); // the worker's own end: a fake dispatch sweeps nothing
    });
    await w.run(task(), lease());
    expect(left).toContain("package-lock.json");
    let now: string[] = [];
    await make(async ({ cwd }) => {
      now = [...readdirSync(cwd), ...readdirSync(join(cwd, "sub")).map((f) => `sub/${f}`)];
      return done();
    }).run(task(), lease());
    expect(now).toEqual(expect.arrayContaining([".nojekyll", "bunfig.toml", "sub/.yarnrc"]));
    expect(now.filter((f) => /^(package-lock\.json|\.yarnrc|\.env\.local)$/.test(f))).toEqual([]);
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

  // bun on Linux hardlinks every file from its cache by default: this test is red without UNSHARED_INSTALL.
  it.skipIf(!hasBun)(
    "keeps what one worktree's code writes into node_modules out of every other worktree and the cache",
    async () => {
      const pkg = join(r.path, "dep", "package");
      mkdirSync(pkg, { recursive: true });
      writeFileSync(join(pkg, "package.json"), '{"name":"dep","version":"1.0.0"}');
      writeFileSync(join(pkg, "index.js"), "clean\n");
      execFileSync("tar", ["czf", "dep.tgz", "package"], { cwd: dirname(pkg) });
      const tgz = join(dirname(pkg), "dep.tgz");
      commit(r.work, ".gitignore", "node_modules\nbun.lock\n");
      commit(r.work, "package.json", JSON.stringify({ dependencies: { dep: `file:${tgz}` } }));
      push(r.work, "trunk");
      const w = make(async () => done());
      const sh = (isolation: string, script: string, install = true) =>
        w.run(
          task({
            isolation,
            branch: null,
            write: false,
            job: { ...(install ? { setup: ["bun", "install"] } : {}), argv: ["sh", "-c", script] },
          }),
          lease(),
        );
      const read = "cat node_modules/dep/index.js";

      expect(await sh("b", read)).toMatchObject({ status: "done", exit: 0, output: "clean" });
      // `>>` writes into the file's own inode, as an editor or a patching build does; `sed -i` would not.
      expect(await sh("a", `echo poisoned >> node_modules/dep/index.js; ${read}`)).toMatchObject({
        status: "done",
        output: "clean\npoisoned",
      });
      expect(await sh("b", read, false)).toMatchObject({ status: "done", output: "clean" });
      expect(await sh("c", read)).toMatchObject({ status: "done", output: "clean" });
      await w.close();
    },
    60_000,
  );

  it("says the command that runs now, and nothing once it ended", async () => {
    const w = make(async () => done());
    const argv = ["sh", "-c", `cat "${join(r.dir, "step-progress", "build.json")}"`];
    const job = { setup: ["true", "install"], argv };
    const ran = await w.run(
      task({ isolation: "b", branch: null, write: false, step: "build", job }),
      lease(),
    );
    // The command reads the file about itself: its step's name, never the script.
    expect(JSON.parse(ran.output ?? "")).toMatchObject({ what: "command", label: "build" });
    expect(readdirSync(join(r.dir, "step-progress"))).toEqual([]);
    await w.close();
  });

  /** A command on the base branch. Its time limit turns a wait without end into an `aborted` result. */
  const run = (isolation: string, setup: string[], argv: string[], signal?: AbortSignal) =>
    make(async () => done()).run(
      task({ isolation, branch: null, write: false, job: { setup, argv } }),
      lease(signal ?? AbortSignal.timeout(15_000)),
    );
  const yarnLock = () => join(r.dir, "worktrees", ".cache", "yarn-install.lock");

  describe.skipIf(
    !/^1\./.test(spawnSync("yarn", ["--version"], { encoding: "utf8" }).stdout ?? ""),
  )("with a real yarn 1 (skipped without one on PATH)", () => {
    beforeEach(() => {
      // The yarn itself and not corepack's shim, which would download it into the task's empty COREPACK_HOME.
      const real = execFileSync(
        "yarn",
        ["-s", "exec", "--", "node", "-p", "process.env.npm_execpath"],
        {
          encoding: "utf8",
          stdio: ["ignore", "pipe", "ignore"],
          // The runner of this test (`bunx`, `bun run`) sets its own, and yarn would keep it.
          env: { ...process.env, npm_execpath: undefined },
        },
      ).trim();
      const bin = join(r.path, "bin");
      mkdirSync(bin);
      writeFileSync(join(bin, "yarn"), `#!/bin/sh\nexec node "${real}" "$@"\n`, { mode: 0o755 });
      vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    });
    const project = (scripts: Record<string, string>) => {
      mkdirSync(join(r.work, "sub"));
      writeFileSync(join(r.work, "sub", "package.json"), '{"name":"sub","version":"1.0.0"}');
      commit(r.work, "package.json", JSON.stringify({ name: "app", version: "1.0.0", scripts }));
      push(r.work, "trunk");
    };

    it("an install or a build that calls yarn again does not wait for its own parent", async () => {
      project({
        postinstall: "cd sub && yarn install",
        build: "yarn inner",
        inner: "echo went-through",
      });
      expect(await run("a", ["yarn", "install"], ["yarn", "run", "build"])).toMatchObject({
        status: "done",
        exit: 0,
        output: expect.stringContaining("went-through"),
      });
      // The inner install ran.
      const [tree] = readdirSync(join(r.dir, "worktrees")).filter((f) => /^a-\w+$/.test(f));
      expect(existsSync(join(r.dir, "worktrees", tree as string, "sub", "yarn.lock"))).toBe(true);
    }, 20_000);

    it("two installs on the migration's cache take turns", async () => {
      const log = join(r.path, "log");
      project({ postinstall: `echo start >> "${log}"; sleep 1; echo end >> "${log}"` });
      const both = await Promise.all([
        run("a", ["yarn", "install"], ["true"]),
        run("b", ["sh", "-c", "true && yarn install"], ["true"]),
      ]);
      expect(both.map((x) => x.status)).toEqual(["done", "done"]);
      expect(readFileSync(log, "utf8")).toBe("start\nend\nstart\nend\n");
    }, 20_000);
  });

  it("a yarn setup waits for another process's, until it is aborted or that process is dead", async () => {
    const ran = join(r.path, "ran");
    const setup = ["sh", "-c", `echo x >> "${ran}"; : yarn install`];
    const holder = spawn("sleep", ["60"]);
    try {
      mkdirSync(dirname(yarnLock()), { recursive: true });
      const pid = holder.pid as number;
      // Taken an hour ago: a long install is not a stale one.
      const rec = { pid, start: Date.now() - 3_600_000, pst: startOf(pid), token: "other" };
      writeFileSync(yarnLock(), JSON.stringify(rec));
      const stop = new AbortController();
      const waiting = run("a", setup, ["true"], stop.signal);
      const trees = join(r.dir, "worktrees");
      await waitFor(() => readdirSync(trees).some((f) => /^a-\w+$/.test(f)));
      await new Promise((ok) => setTimeout(ok, 500));
      expect(existsSync(ran)).toBe(false);
      stop.abort();
      expect((await waiting).status).toBe("aborted");
      expect(existsSync(ran)).toBe(false);
      expect(readFileSync(yarnLock(), "utf8")).toContain("other");
    } finally {
      const gone = once(holder, "exit");
      holder.kill("SIGKILL");
      await gone;
    }
    // Free again before the task's own command, and after a setup that failed.
    const free = ["test", "!", "-e", yarnLock()];
    expect(await run("a", setup, free)).toMatchObject({ status: "done", exit: 0 });
    expect((await run("a", ["sh", "-c", "exit 3 # yarn"], free)).status).toBe("failed");
    expect(existsSync(yarnLock())).toBe(false);
  }, 20_000);

  it("setups of the other package managers still run at the same time", async () => {
    const meet = (me: string, other: string) =>
      run(
        me,
        [
          "sh",
          "-c",
          `touch "${r.path}/${me}"; until [ -e "${r.path}/${other}" ]; do sleep 0.05; done`,
        ],
        ["true"],
      );
    const both = await Promise.all([meet("npm-a", "npm-b"), meet("npm-b", "npm-a")]);
    expect(both.map((x) => x.status)).toEqual(["done", "done"]);
  }, 20_000);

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

  // `refs/remotes/origin/HEAD` is git's copy from the clone: older git writes none when the remote was
  // empty, newer git writes it on a fetch only when it is missing. `never` makes both behave the same.
  it("starts from the default the remote has now, not the clone's copy of it", async () => {
    git(r.work, "config", "remote.origin.followRemoteHEAD", "never");
    git(r.work, "update-ref", "-d", "--no-deref", "refs/remotes/origin/HEAD");
    let files: string[] = [];
    const see = make(async (i) => {
      files = readdirSync(i.cwd);
      return done();
    });
    expect((await see.run(task(), lease())).status).toBe("done");
    expect(files).toContain("a.txt");

    git(r.work, "switch", "-qc", "next");
    commit(r.work, "next.txt");
    push(r.work, "next");
    git(r.remote, "symbolic-ref", "HEAD", "refs/heads/next");
    git(r.work, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/trunk");
    expect((await see.run(task({ branch: "parity/other" }), lease())).status).toBe("done");
    expect(files).toContain("next.txt");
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

  it("lends an agent the loop's GitHub token, for gh and for git, and writes it nowhere", async () => {
    // A machine where git would use somebody else's login, and a `gh` that says which token it was given.
    const home = join(r.path, "home");
    const bin = join(r.path, "bin");
    for (const d of [home, bin]) mkdirSync(d);
    writeFileSync(
      join(home, ".gitconfig"),
      "[credential]\n\thelper = \"!printf 'username=x\\\\npassword=another-person\\\\n' #\"\n",
    );
    const fake = '#!/bin/sh\n[ "$1" = auth ] && printf "username=x\\npassword=$GH_TOKEN\\n"\n';
    writeFileSync(join(bin, "gh"), fake, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    const x = "Ab1".repeat(12);
    const tokens = [`ghp_${x}`, `gho_${x}`, `github_pat_11AB_${x}`, `ghs_123_eyJ${x}.eyJ${x}.${x}`];
    /** What the agent's own `git push` to github.com would log in with, and all it was given. */
    const seen: Array<{ login?: string; env: Record<string, string | undefined> }> = [];
    const agent = fakeSdk(async function* (o) {
      yield INIT;
      const env = { ...o.env, HOME: home, GIT_CONFIG_NOSYSTEM: "1", GIT_TERMINAL_PROMPT: "0" };
      const said = execFileSync("git", ["-C", String(o.cwd), "credential", "fill"], {
        env: env as NodeJS.ProcessEnv,
        input: "protocol=https\nhost=github.com\n\n",
        encoding: "utf8",
      });
      seen.push({ login: /^password=(.*)$/m.exec(said)?.[1], env: o.env ?? {} });
      // It prints what it has, in every place an agent can: a tool's output and its own last message.
      const leak = `GH_TOKEN=${o.env?.GH_TOKEN} and ${o.env?.GH_TOKEN}`;
      yield {
        ...{ type: "user", parent_tool_use_id: null, session_id: SESSION },
        message: {
          role: "user",
          content: [{ type: "tool_result", tool_use_id: "toolu_1", content: leak }],
        },
      } as unknown as SDKMessage;
      yield success({ result: `${leak}\nPARITY_RESULT: {"ok": true, "signal": "${leak}"}` });
    });
    const w = make((i) => dispatch(i, agent.deps));
    for (const token of tokens) {
      vi.stubEnv("GH_TOKEN", token);
      expect(await w.run(task(), lease())).toMatchObject({ status: "done" });
      expect(seen.at(-1)).toMatchObject({ login: token, env: { GH_TOKEN: token } });
      expect(agent.seen.at(-1)?.prompt).not.toContain(token);
      // The target's own code never gets it.
      const cmd = task({ branch: null, write: false, job: { argv: ["env"] } });
      expect((await w.run(cmd, lease())).output).not.toContain(token);
    }
    const files = readdirSync(r.path, { recursive: true, withFileTypes: true }).filter((f) =>
      f.isFile(),
    );
    const text = files.map((f) => readFileSync(join(f.parentPath, f.name), "utf8")).join("\n");
    expect(files.some((f) => f.parentPath.endsWith("steps"))).toBe(true);
    expect(text).toContain("[redacted]");
    for (const token of tokens) expect(text.includes(token)).toBe(false);
    expect(text).not.toContain(x);

    // With none to lend, an agent is started as before.
    vi.stubEnv("GH_TOKEN", undefined);
    await w.run(task(), lease());
    expect(seen.at(-1)?.login).toBe("another-person");
    expect(Object.keys(seen.at(-1)?.env ?? {}).filter((k) => /^GH_|^GIT_/.test(k))).toEqual([]);
    // Many real git runs: 5 s alone, past the default 10 s on a loaded machine.
  }, 30_000);

  it("gives each organization's agents its migration's package cache, and the user's own without sign-in (#909)", async () => {
    vi.stubEnv("GH_TOKEN", undefined);
    const keys = Object.keys(cacheEnv("/x"));
    expect(keys.length).toBe(8);
    const seen: Array<Record<string, string | undefined>> = [];
    const agent = fakeSdk(async function* (o) {
      seen.push(o.env ?? {});
      yield INIT;
      yield success();
    });
    const tools = (token: string) => () => ({
      env: { GH_TOKEN: token },
      secrets: { GH_TOKEN: token },
    });
    const b = rig("trunk", "trunk");
    try {
      for (const [at, token] of [
        [r, "ghp_a"],
        [b, "ghp_b"],
      ] as const) {
        const w = localWorker({
          ...{ dir: at.dir, repoDir: at.work, tools: tools(token), pollMs: 5 },
          dispatch: (i) => dispatch(i, agent.deps),
        });
        await w.run(task(), lease());
        await w.close();
      }
      expect(seen.length).toBe(2);
      for (const [env, at] of [
        [seen[0], r],
        [seen[1], b],
      ] as const) {
        const own = `${join(at.dir, "worktrees", ".cache")}/`;
        expect(keys.map((k) => env?.[k]?.startsWith(own))).toEqual(keys.map(() => true));
        // Claude Code's login and sessions are still found through the hub's HOME.
        expect(env?.HOME).toBe(process.env.HOME);
      }
      expect(seen[0]?.npm_config_cache).not.toBe(seen[1]?.npm_config_cache);

      // Sign-in off: the user's own cache, as before, so nothing is downloaded again.
      await make((i) => dispatch(i, agent.deps)).run(task(), lease());
      expect(seen.length).toBe(3);
      expect(keys.filter((k) => seen[2]?.[k] !== undefined)).toEqual([]);
    } finally {
      b.cleanup();
    }
  }, 30_000);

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
