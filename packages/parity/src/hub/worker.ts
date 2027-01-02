/**
 * Who does the work of a loop, and where (#905). The loop hands over a task and a lease; it does not
 * know whether the worker is this machine or a remote one. So the protocol holds only what both can do:
 *
 *   - Git is the transport. A task names a branch, never a path: the worker makes its own checkout of what
 *     the remote has, and what it did counts once it is on the remote.
 *   - The lease is a heartbeat one way (`beat`) and a stop the other (`signal`). A worker that stops
 *     beating is given up on, whatever it is still doing.
 *   - The result is data. `run` never throws: a task that could not start is `failed`, never skipped.
 *
 * `localWorker` is the first of them: one git worktree per isolation key, and `dispatch()` for an agent.
 */
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, hostname, tmpdir, totalmem } from "node:os";
import { basename, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { CLAIM_RENEW_MS, CLAIM_TTL_MS } from "../migrate/plan.ts";
import { progressFile, progressTo } from "../step-progress.ts";
import { type SpanAbout, TASK, openSpan, spanLine, timed } from "../timeline/spans.ts";
import { readJson } from "./data.ts";
import { claimLock, newRec, releaseLock } from "./dir-lock.ts";
import {
  commitAll,
  git,
  githubEnv,
  pushableTo,
  remoteDefault,
  repoFacts,
  saveWip,
  sweepBoxFiles,
  targetBranch,
} from "./dispatch-git.ts";
import {
  type DispatchInput,
  type DispatchResult,
  INHERITED,
  UNSHARED_INSTALL,
  cacheEnv,
  dispatch,
} from "./dispatch.ts";

import type { Elsewhere } from "./machines.ts";

/** A name for a file or a branch. Two keys may read the same once they are one; the hash keeps them apart. */
export const slugOf = (key: string) =>
  `${
    key
      .replace(/[^\w-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40)
      .toLowerCase() || "x"
  }-${createHash("sha1").update(key).digest("hex").slice(0, 8)}`;

/** A component's own port branch, off its batch's: where its code is before it lands (porting.ts, component-live.ts). */
export const componentBranch = (b: { branch: string }, name: string) =>
  `${b.branch}-${slugOf(name)}`;

export interface WorkerTask {
  /** The task's name in the event log; for an agent, its dispatch id. */
  id: string;
  /** Tasks with the same key share a checkout and never run at the same time. */
  isolation: string;
  /** The branch it works on; null = the target's base branch, which nothing is ever pushed to. */
  branch: string | null;
  /** false = it only reads `branch` as the remote has it: whatever it leaves behind is not the task's work. */
  write: boolean;
  /**
   * It waits for no computer to have room: with the joined ones at work it runs on the hub's own. The checks of a
   * finished component, one at a time: agents that start meanwhile would take every room there is, and it would never land.
   */
  now?: true;
  /**
   * For its spans only (#1072): what a command task is (`build`, `gate`) when no page-loop step already says it, and
   * the commit it judges, so the same build twice on one commit reads as work done again.
   */
  step?: string;
  sha?: string;
  job:
    | Pick<
        DispatchInput,
        "agent" | "prompt" | "maxTurns" | "maxBudgetUsd" | "task" | "shares" | "agentTools"
      >
    /**
     * The target's own code, which an agent may have written: it gets `commandEnv` and never a credential.
     * The hub's own commands (`parity`, `gh`) are not tasks: the hub runs them with `runProcess`.
     * `setup` makes `argv` possible (an install): when it fails, `argv` judged nothing.
     */
    | { argv: string[]; setup?: string[] };
}

export interface TaskLease {
  signal: AbortSignal;
  /** "Still on it." */
  beat(): void;
}

export interface TaskResult extends Partial<Omit<DispatchResult, "status">> {
  /** For a command, `done` = it ran; `exit` is what it said. */
  status: DispatchResult["status"];
  exit?: number;
  output?: string;
}

/** Who ran a task, and how big it is: what its seconds are priced by (`timeline/cost.ts`). */
export interface WorkerInfo {
  worker: string;
  /** `local`, `container`, later a remote one: the key of the price per kind of worker. */
  workerKind: string;
  memoryGB?: number;
  cpus?: number;
}

/**
 * What a task's spans say about it. `name` is what the task is for the `--by step` grouping: the step it was given,
 * else `agent` or `command`.
 */
export function taskAbout(t: WorkerTask, w: Partial<WorkerInfo>): SpanAbout {
  const job = t.job;
  const agent = "argv" in job ? undefined : job;
  return {
    task: t.id,
    ...w,
    card: agent?.task?.card,
    page: agent?.task?.page,
    phase: agent?.task?.phase,
    round: agent?.task?.round,
    attempt: agent?.task?.attempt,
    role: agent?.agent,
    name: t.step ?? (agent ? "agent" : "command"),
    sha: t.sha,
  };
}

/** A task's result on its span: a command that ran and exited non-zero says its exit, anything else its status. */
export const spanResult = (out: TaskResult) =>
  out.status === "done" && out.exit !== undefined && out.exit !== 0
    ? `exit ${out.exit}`
    : out.status;

/** This machine, named by a hash of its host name: the log may travel with the repo, the host name need not. */
export function localInfo(): WorkerInfo {
  return {
    worker: `local-${createHash("sha1").update(hostname()).digest("hex").slice(0, 8)}`,
    workerKind: "local",
    memoryGB: Math.round((totalmem() / 2 ** 30) * 10) / 10,
    cpus: availableParallelism(),
  };
}

export interface Worker {
  run(task: WorkerTask, lease: TaskLease): Promise<TaskResult>;
  /**
   * What the computers joined to this migration are to one more `agent` (`joined-workers.ts`). Null or absent: none is
   * joined, and the hub's own limits are all there is.
   */
  elsewhere?(agent: string): Elsewhere | null;
  /** Give the checkouts back. Returns the ones it kept, because they hold something that is nowhere else. */
  close(): Promise<Array<{ path: string; why: string }>>;
}

/** Hand a task to the worker and stop believing in it when it stops beating. */
export async function lendTo(
  worker: Worker,
  task: WorkerTask,
  signal: AbortSignal,
  renewMs = CLAIM_RENEW_MS,
): Promise<TaskResult> {
  const own = new AbortController();
  // Counted in our own ticks and not in time: after the machine slept, both of us were away.
  let missed = 0;
  let timer: NodeJS.Timeout | undefined;
  const silent = new Promise<TaskResult>((done) => {
    timer = setInterval(() => {
      if (++missed < CLAIM_TTL_MS / CLAIM_RENEW_MS) return;
      own.abort(new Error("the worker stopped answering"));
      done({ status: "lost", reason: "the worker stopped answering" });
    }, renewMs);
  });
  try {
    const lease = {
      signal: AbortSignal.any([signal, own.signal]),
      beat: () => {
        missed = 0;
      },
    };
    return await Promise.race([worker.run(task, lease), silent]);
  } finally {
    clearInterval(timer);
  }
}

// ---- processes ------------------------------------------------------------------------------------

const OUTPUT_CAP = 8 << 20;

/**
 * One command in its own process group, so that stopping it stops what it started. `exit: null` = it did not run to an end.
 * `env` has no default: `process.env` holds the hub's credentials, so a caller that hands them over has to write it.
 */
export function runProcess(
  argv: string[],
  o: { cwd: string; signal: AbortSignal; env: NodeJS.ProcessEnv; timeoutMs?: number },
): Promise<{ exit: number | null; out: string; err: string }> {
  return new Promise((done) => {
    const [bin = "", ...args] = argv;
    if (o.signal.aborted) return done({ exit: null, out: "", err: "aborted before it started" });
    const child = spawn(bin, args, {
      cwd: o.cwd,
      env: o.env,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    const got = { out: "", err: "" };
    const add = (k: "out" | "err") => (b: string) => {
      got[k] = (got[k] + b).slice(-OUTPUT_CAP);
    };
    child.stdout.setEncoding("utf8").on("data", add("out"));
    child.stderr.setEncoding("utf8").on("data", add("err"));
    const kill = (s: NodeJS.Signals) => {
      try {
        if (child.pid) process.kill(-child.pid, s);
      } catch {
        /* the group is already gone */
      }
    };
    let stopped = "";
    let hard: NodeJS.Timeout | undefined;
    const stop = (why: string) => {
      stopped ||= why;
      kill("SIGTERM");
      hard ??= setTimeout(() => kill("SIGKILL"), 5_000);
    };
    const onAbort = () => stop("aborted");
    const onExit = () => kill("SIGKILL");
    o.signal.addEventListener("abort", onAbort, { once: true });
    process.once("exit", onExit);
    const limit = setTimeout(() => stop("it took too long"), o.timeoutMs ?? 30 * 60_000);
    const end = (exit: number | null, err = "") => {
      clearTimeout(limit);
      clearTimeout(hard);
      o.signal.removeEventListener("abort", onAbort);
      process.off("exit", onExit);
      done({
        exit: stopped ? null : exit,
        out: got.out,
        err: [stopped, err || got.err].join("\n").trim(),
      });
    };
    child.once("error", (e) => end(null, e.message));
    // `exit` and not `close`: a server it left in the background holds the pipes open for ever.
    child.once("exit", (code) => {
      kill("SIGKILL");
      child.once("close", () => end(code));
      // One that left the group keeps the pipes: what was read so far is the output.
      setTimeout(() => end(code), 2_000).unref();
    });
  });
}

/**
 * What code that an agent wrote runs with. `HOME` is an empty directory of the task, because the hub's machine
 * token, the Claude login, `~/.npmrc`, `~/.ssh` and `gh`'s login are all found through it. The XDG directories
 * then follow `HOME`. This hides them, it does not lock them: the same OS user can still open an absolute path.
 *
 * ponytail: one package cache per migration, so a build can poison what a later one installs, but not the
 * user's own cache. A cache per task is the way out, at the price of a full download each time. What the build
 * changes in its own `node_modules` does not reach that cache (`UNSHARED_INSTALL`).
 *
 * It does not keep two yarn 1 installs on one cache apart: see `command`. Not with yarn's own `--mutex` in
 * `~/.yarnrc`: a yarn that a script of the holder starts reads it too, and waits for its own parent for ever.
 */
export function commandEnv(home: string, cache: string): NodeJS.ProcessEnv {
  for (const d of [home, cache]) mkdirSync(d, { recursive: true });
  const env = Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) => INHERITED.test(k) && !/^(SSH_AUTH_SOCK|CLAUDE_CONFIG_DIR|XDG_\w+)$/.test(k),
    ),
  );
  return { ...env, HOME: home, ...cacheEnv(cache), ...UNSHARED_INSTALL };
}

// ---- the local worker -----------------------------------------------------------------------------

/**
 * Where an install starts from, for its span: the checkout already holds its packages (`tree`), the migration's
 * download cache holds some (`shared`), or neither (`cold`). Read before it runs; a guess about speed, not a promise
 * that the package manager used them.
 */
export function cacheState(path: string, cache: string): "tree" | "shared" | "cold" {
  if (existsSync(join(path, "node_modules"))) return "tree";
  try {
    return readdirSync(cache).some((n) => !n.endsWith(".lock")) ? "shared" : "cold";
  } catch {
    return "cold";
  }
}

export interface LocalWorkerOptions {
  /** The migration's `.parity/`. */
  dir: string;
  /** The clone of the target repo the worktrees belong to. */
  repoDir: string;
  /** Whose Claude credential the agents run on (`DispatchInput.credential`). */
  credential?: DispatchInput["credential"];
  /** Its credential is a model relay token (`DispatchInput.modelRelay`): a container worker's entry only. */
  modelRelay?: true;
  /** Whose GitHub, CMS and commerce credentials (`DispatchInput.tools`). Absent = this process's `GH_TOKEN`, or the machine's logins. */
  tools?: DispatchInput["tools"];
  /** Who may say yes to its agents' approvals (`DispatchInput.approvals`). */
  approvals?: DispatchInput["approvals"];
  /** Injected by tests. */
  dispatch?: (input: DispatchInput) => Promise<DispatchResult>;
  beatMs?: number;
  pollMs?: number;
  /** Who its spans say ran the task; this machine unless given (a container's entry is not the hub's machine). */
  info?: WorkerInfo;
}

/** A session can only be resumed where it ran, so what is needed to resume it stays beside its worktree. */
interface Session {
  host: string;
  /** The same agent on the same work: another one must not wake up in its memory. */
  work: string;
  id: string;
}

const RESUMABLE = new Set(["limited", "aborted", "parked"]);

export function localWorker(o: LocalWorkerOptions): Worker {
  const dir = resolve(o.dir);
  const repoDir = resolve(o.repoDir);
  const root = join(dir, "worktrees");
  const used = new Set<string>();

  const must = async (cwd: string, args: string[], timeout?: number) => {
    const r = await git(cwd, args, timeout);
    if (!r.ok) throw new Error(`git ${args[0]}: ${r.err}`);
    return r.out;
  };
  const has = async (ref: string) => (await git(repoDir, ["rev-parse", "-q", "--verify", ref])).ok;

  /**
   * The file lock says who works in a worktree: another process of this machine counts, and a dead one does not.
   * `waited` is told how long, when it was not free at once.
   */
  async function locked<T>(
    lock: string,
    signal: AbortSignal,
    f: () => Promise<T>,
    waited?: (ms: number) => void,
  ): Promise<T> {
    const rec = newRec();
    const t0 = performance.now();
    let busy = false;
    // No age limit: a task may take hours, and the holder's pid and start time tell whether it lives.
    while (!claimLock(lock, Number.POSITIVE_INFINITY, rec)) {
      busy = true;
      signal.throwIfAborted();
      await delay(o.pollMs ?? 500);
    }
    if (busy) waited?.(performance.now() - t0);
    try {
      return await f();
    } finally {
      releaseLock(lock, rec.token);
    }
  }

  const head = async (path: string) =>
    (await git(path, ["symbolic-ref", "--short", "-q", "HEAD"])).out || null;
  /** What this checkout has that no remote has. An answer git did not give counts as "something". */
  const unsaved = async (path: string): Promise<string | null> => {
    const [status, ahead] = await Promise.all([
      git(path, ["status", "--porcelain"]),
      git(path, ["rev-list", "--count", "HEAD", "--not", "--remotes"]),
    ]);
    if (!status.ok || !ahead.ok) return "its state cannot be read";
    if (status.out) return "uncommitted changes";
    return ahead.out === "0" ? null : "commits that are on no remote";
  };

  /**
   * What a reading task left (a build rewrites generated files) is nobody's work, and still not ours to
   * delete: it goes to a local ref and the checkout is free again.
   */
  async function setAside(path: string): Promise<void> {
    if (!(await unsaved(path))) return;
    const failed = await commitAll(path, "left behind by a task that only reads");
    if (failed) throw new Error(`${path}: ${failed}`);
    const sha = await must(path, ["rev-parse", "HEAD"]);
    await must(path, ["update-ref", `refs/parity/left/${sha.slice(0, 12)}`, sha]);
  }

  /** The worktree, holding what the task has to see. Throws rather than lose what is in it. */
  async function prepare(path: string, t: WorkerTask): Promise<void> {
    await must(repoDir, ["fetch", "-q", "origin"], 120_000);
    const target = targetBranch(dir);
    const base = target ?? (await remoteDefault(repoDir, "origin"));
    if (!base) throw new Error("origin's default branch cannot be read, so there is no base");
    // Asked before it works, with the answer that decides its push at the end.
    if (t.write && !(t.branch && (await pushableTo(repoDir, t.branch, target)).length))
      throw new Error(
        `a task may not write to ${t.branch ?? "the base branch"}: it is a default branch, or no remote's default is known`,
      );
    const remote =
      t.branch && (await has(`refs/remotes/origin/${t.branch}`)) ? `origin/${t.branch}` : null;
    if (!existsSync(path)) {
      await must(repoDir, ["worktree", "prune"]);
      await must(repoDir, ["worktree", "add", "-q", "--detach", path, `origin/${base}`], 120_000);
    }
    // A hub that was killed left them: `dispatch` takes them away at every end it sees.
    await sweepBoxFiles(path);
    const on = await head(path);
    // Its own unfinished work, uncommitted files included: the killed dispatch never got to push it.
    if (!(t.write && on === t.branch)) {
      if (on === null) await setAside(path);
      else if (await unsaved(path)) {
        const wip = await saveWip(
          await repoFacts(path, target),
          "wip: left in the worktree by an earlier task",
        );
        if (wip.problem) throw new Error(`${path} holds work that is on no remote: ${wip.problem}`);
      }
      if (!t.write) {
        if (t.branch && !remote)
          throw new Error(`${t.branch} is not on the remote, so there is nothing to read`);
        await must(path, ["checkout", "-q", "--detach", remote ?? `origin/${base}`], 60_000);
        return;
      }
      const branch = t.branch as string;
      await must(
        path,
        (await has(`refs/heads/${branch}`))
          ? ["switch", "-q", branch]
          : ["switch", "-q", "--no-track", "-c", branch, remote ?? `origin/${base}`],
        60_000,
      );
    }
    if (remote && !(await git(path, ["merge-base", "--is-ancestor", remote, "HEAD"])).ok)
      await must(path, ["merge", "-q", "--ff-only", remote], 60_000);
  }

  const sessionFile = (path: string) => `${path}.session.json`;

  async function agent(
    path: string,
    t: WorkerTask,
    job: Exclude<WorkerTask["job"], { argv: string[] }>,
    signal: AbortSignal,
  ): Promise<TaskResult> {
    const { card, page, round } = job.task ?? {};
    const work = JSON.stringify([job.agent, t.branch, card, page, round]);
    if (t.write) await dependencies(path, signal, taskAbout(t, info));
    const last = readJson<Session>(sessionFile(path));
    const resume = last?.host === hostname() && last.work === work ? last.id : undefined;
    // Spent by trying: a session that cannot be resumed must not fail every later attempt too.
    rmSync(sessionFile(path), { force: true });
    const out = await (o.dispatch ?? dispatch)({
      ...job,
      dir,
      id: t.id,
      cwd: path,
      credential: o.credential,
      ...(o.modelRelay ? { modelRelay: true as const } : {}),
      tools: o.tools,
      // With sign-in on, `dispatch` gives the agent the migration's package cache (`agentEnv`).
      env: o.tools ? undefined : githubEnv(),
      approvals: o.approvals,
      resume,
      signal,
    });
    if (RESUMABLE.has(out.status) && out.sessionId)
      writeFileSync(
        sessionFile(path),
        JSON.stringify({ host: hostname(), work, id: out.sessionId } satisfies Session),
      );
    return out;
  }

  /**
   * The store's packages, before an agent that writes opens its shell: on Linux that shell cannot write
   * `node_modules/.bin` (`preview-ask.ts`), so its own install left it empty, for good, and no gate ran there.
   * A failure is the task's to see (its span says it): the agent may be there to repair the install.
   */
  async function dependencies(path: string, signal: AbortSignal, about: SpanAbout) {
    const pm = readJson<{ conventions?: { packageManager?: unknown } }>(join(dir, "migration.json"))
      ?.conventions?.packageManager;
    if (typeof pm !== "string" || !/^(bun|npm|pnpm|yarn)$/.test(pm)) return;
    if (!existsSync(join(path, "package.json"))) return;
    const modules = join(path, "node_modules");
    // Yarn 1 calls a tree with an empty `.bin` up to date, and bun and npm only add to it.
    if (existsSync(join(modules, ".bin")) && !readdirSync(join(modules, ".bin")).length)
      rmSync(modules, { recursive: true, force: true });
    await command(path, { setup: [pm, "install"], argv: [] }, signal, about);
  }

  /** `argv` empty = the setup is all there is. */
  async function command(
    path: string,
    { argv, setup }: { argv: string[]; setup?: string[] },
    signal: AbortSignal,
    about: SpanAbout,
  ): Promise<TaskResult> {
    const home = mkdtempSync(join(tmpdir(), "parity-home-"));
    // No worktree's name begins with a dot.
    const cache = join(root, ".cache");
    const env = commandEnv(home, cache);
    try {
      for (const c of setup ? [setup, argv] : [argv]) {
        // A page-loop step's command is `command`: the step's own span already says `build` (`readSpans`).
        const kind = c === setup ? "install" : (about.name ?? "command");
        const from = c === setup ? cacheState(path, cache) : undefined;
        const exec = () =>
          timed(
            dir,
            kind,
            { ...about, name: kind === "command" ? basename(c[0] ?? "") : about.name, cache: from },
            () => runProcess(c, { cwd: path, signal, env }),
            {
              resultOf: (r) =>
                r.exit === null ? "aborted" : r.exit === 0 ? "ok" : `exit ${r.exit}`,
            },
          );
        // Two yarn 1 installs on one cache, both downloading, fail each other ("Integrity check failed", ENOENT in
        // the cache), so they take turns, in this process or another hub's. A setup is one when it says `yarn`
        // anywhere, shell lines included: a yarn 2+ install then waits without need, the others stay parallel.
        // ponytail: a yarn install inside `argv` is not seen, nor one that outlives a hub killed with SIGKILL.
        const yarn = c === setup && /\byarn\b/.test(c.join(" "));
        // ponytail: one file for all the checkouts; of two commands at once the last said shows, until either ends.
        const now = progressTo(progressFile(dir, "build"));
        now.say({ what: "command", label: c[0] === "sh" ? (about.name ?? "sh") : c.join(" ") });
        const r = await (yarn
          ? locked(join(cache, "yarn-install.lock"), signal, exec, (ms) =>
              spanLine(dir, "wait:install-lock", ms, about),
            )
          : exec()
        ).finally(now.clear);
        const output = `${r.out}\n${r.err}`.trim();
        if (r.exit === null || (c === setup && r.exit !== 0))
          return {
            status: signal.aborted ? "aborted" : "failed",
            reason: `\`${c.join(" ")}\` ${r.exit === null ? "did not finish" : `exited ${r.exit}`}: ${output.slice(-300)}`,
          };
        if (c === argv || !argv.length) return { status: "done", exit: r.exit, output };
      }
      return { status: "failed", reason: "no command to run" };
    } finally {
      try {
        rmSync(home, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        /* a process that left the group still writes in it: the command's answer stands */
      }
    }
  }

  const info = o.info ?? localInfo();
  return {
    async run(t, { signal, beat }) {
      const timer = setInterval(beat, o.beatMs ?? CLAIM_RENEW_MS);
      const path = join(root, slugOf(t.isolation));
      const about = taskAbout(t, info);
      try {
        beat();
        mkdirSync(root, { recursive: true });
        return await locked(
          `${path}.lock`,
          signal,
          async () => {
            signal.throwIfAborted();
            used.add(path);
            // The task's machine time starts with its checkout: a wait for the lock holds no checkout of its own.
            const close = openSpan(dir, TASK, about);
            let out: TaskResult = { status: "failed", reason: "it ended without a result" };
            try {
              // Two worktrees of one clone share its refs: git fails when both fetch or add at once.
              await timed(
                dir,
                "checkout",
                about,
                () =>
                  locked(
                    join(root, "git.lock"),
                    signal,
                    () => prepare(path, t),
                    (ms) => spanLine(dir, "wait:git-lock", ms, about),
                  ),
                { signal },
              );
              out = await ("argv" in t.job
                ? command(path, t.job, signal, about)
                : agent(path, t, t.job, signal));
              return out;
            } catch (e) {
              out = { status: signal.aborted ? "aborted" : "failed", reason: (e as Error).message };
              throw e;
            } finally {
              close(spanResult(out));
            }
          },
          (ms) => spanLine(dir, "wait:slot", ms, about),
        );
      } catch (e) {
        return { status: signal.aborted ? "aborted" : "failed", reason: (e as Error).message };
      } finally {
        clearInterval(timer);
      }
    },

    async close() {
      const kept: Array<{ path: string; why: string }> = [];
      const give = async (path: string): Promise<string | null> => {
        if (!existsSync(path)) return null;
        if (existsSync(sessionFile(path))) return "a paused session resumes in it";
        const detached = (await head(path)) === null;
        // On a branch nothing is committed here: its PR may already be approved as it is.
        if (detached) await setAside(path);
        const left = await unsaved(path);
        // What was set aside is a commit no remote has, and a local ref holds it.
        if (left && !(detached && left.startsWith("commits"))) return left;
        // No --force: git's own refusal is the last guard.
        const gone = await git(repoDir, ["worktree", "remove", path], 120_000);
        return gone.ok ? null : gone.err;
      };
      for (const path of used) {
        // Asked once: another loop at work in it is a reason to leave it, not to wait for hours.
        const rec = newRec();
        const why = claimLock(`${path}.lock`, Number.POSITIVE_INFINITY, rec)
          ? await give(path).catch((e) => (e as Error).message)
          : "another task is using it";
        releaseLock(`${path}.lock`, rec.token);
        if (why) kept.push({ path: join("worktrees", basename(path)), why });
      }
      used.clear();
      return kept;
    },
  };
}
