/**
 * The second `Worker` (#780, #967 d): the same task and the same result as `localWorker`, run in a container
 * of the worker image (`Dockerfile.worker`) instead of in this process's worktrees. The container is the wall
 * the local worker's comments ask for: the agent and the target's code no longer share the hub's OS user,
 * home, logins or state, only what is handed to that one container.
 *
 * What a container gets, and nothing else:
 *   - the task, on stdin (`worker-task.ts`); an agent's own credentials in the same line, never in argv, an
 *     image layer, a file on this disk, a `-e` value `docker inspect` would print, or a log;
 *   - for an `argv` task (the target's own code) no credential at all: the commits it reads come as a git
 *     bundle made here, so it never needs to reach GitHub;
 *   - no mount: not the home, not the docker socket, not the migration's `.parity/`; a read-only root with
 *     empty `/app`, `/tmp` and home, as a sandbox runs it; a memory, CPU and process limit; no capability;
 *   - a name and labels that say whose it is, so that a hub that restarts removes its own orphans and only them.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { CLAIM_RENEW_MS } from "../migrate/plan.ts";
import { getPackageVersion } from "../util/version.ts";
import { GOLDEN_AT, type Shipment, shipBrief } from "./container-brief.ts";
import { readJson } from "./data.ts";
import { alive, claimLock, newRec, releaseLock, startOf } from "./dir-lock.ts";
import { git, remoteDefault, targetBranch } from "./dispatch-git.ts";
import { NoGitAccess, gitChildEnv } from "./org-git.ts";
import { LINE, type TaskInput, type TaskOutput, takeBack } from "./worker-task.ts";
import {
  type LocalWorkerOptions,
  type TaskResult,
  type Worker,
  type WorkerTask,
  localWorker,
  slugOf,
} from "./worker.ts";

export interface ContainerWorkerOptions extends Pick<LocalWorkerOptions, "credential" | "tools"> {
  /** The migration's `.parity/`. */
  dir: string;
  /** The hub's clone of the target: where its remote is read and an `argv` task's bundle is made. */
  repoDir: string;
  /** An exact tag or digest of the worker image. */
  image: string;
  /** The docker CLI (or a compatible one). */
  docker?: string;
  memory?: string;
  cpus?: string;
  /** How long a stopped container has to push its WIP before it is killed. */
  stopSeconds?: number;
  beatMs?: number;
  pollMs?: number;
  /** What the container runs; the image's own command unless a test runs the entry with a fake agent. */
  entry?: string[];
}

/** The labels. `owner` is the migration on this machine; the pid and its start time say whether its hub lives. */
const OWNER = "parity.worker.owner";
const PID = "parity.worker.pid";
const STARTED = "parity.worker.started";
/** The label of `agentPreflight`'s container: it runs a probe, not a task. */
const PROBE = "parity.worker.probe=1";
/** The Claude credential of this process, given when the organization gave none (`dispatch.ts`'s own fallback). */
const CREDENTIAL = /^(ANTHROPIC_(API_KEY|AUTH_TOKEN|BASE_URL)|CLAUDE_CODE_OAUTH_TOKEN)$/;
/** What the docker CLI needs to find its daemon. The hub's tokens stay out of its environment. */
const DOCKER_ENV = /^(PATH|HOME|USER|LANG|LC_\w+|TZ|TMPDIR|DOCKER_\w+|XDG_RUNTIME_DIR)$/;
/**
 * The longest line read from a container. Its result line carries two given-back files of `GIVEN_CAP` each, and
 * the code in there can print a line as long as its memory: held whole, that blocks the hub and every loop in it.
 */
export const MAX_LINE = 32 << 20;

export const ownerOf = (dir: string) =>
  createHash("sha256")
    .update(`${hostname()}\0${resolve(dir)}`)
    .digest("hex")
    .slice(0, 12);

function run(
  bin: string,
  args: string[],
  o: { input?: Buffer; onLine?: (line: string) => void; signal?: AbortSignal } = {},
): Promise<{ code: number | null; out: string; err: string; over?: boolean }> {
  return new Promise((done) => {
    const env = Object.fromEntries(Object.entries(process.env).filter(([k]) => DOCKER_ENV.test(k)));
    const child = spawn(bin, args, { env, stdio: ["pipe", "pipe", "pipe"] });
    let out = "";
    let err = "";
    let rest = "";
    // Past the cap, what is left of the line is dropped up to its newline, and the run says so.
    let skip = false;
    let over = false;
    child.stdout.setEncoding("utf8").on("data", (b: string) => {
      if (!o.onLine) {
        out = (out + b).slice(-(1 << 20));
        return;
      }
      // Only the new chunk is searched: a long line is not split again on every chunk.
      let from = 0;
      for (let nl = b.indexOf("\n"); nl >= 0; nl = b.indexOf("\n", from)) {
        if (!skip && rest.length + nl - from <= MAX_LINE) o.onLine(rest + b.slice(from, nl));
        else over = true;
        rest = "";
        skip = false;
        from = nl + 1;
      }
      if (skip) return;
      rest += b.slice(from);
      if (rest.length > MAX_LINE) {
        rest = "";
        skip = over = true;
      }
    });
    child.stderr.setEncoding("utf8").on("data", (b: string) => {
      err = (err + b).slice(-4000);
    });
    child.stdin.on("error", () => {
      /* it ended before reading it all: its exit says why */
    });
    child.stdin.end(o.input);
    child.once("error", (e) => done({ code: null, out, err: e.message }));
    child.once("close", (code) => {
      if (rest && !skip && o.onLine) o.onLine(rest);
      done({ code, out: out.trim(), err: err.trim(), over });
    });
  });
}

/** Why the container worker cannot run here, or null. Asked before anything is dispatched, never by falling back. */
export async function containerPreflight(
  image: string | undefined,
  docker = "docker",
): Promise<string | null> {
  if (!image)
    return "PARITY_WORKER=container needs PARITY_WORKER_IMAGE, the exact tag or digest of the worker image (packages/parity/Dockerfile.worker)";
  const v = await run(docker, ["version", "--format", "{{.Server.Version}}"]);
  if (v.code !== 0)
    return `the container worker needs Docker, and \`${docker} version\` failed: ${v.err || v.out}`;
  const i = await run(docker, ["image", "inspect", "--format", "{{.Id}}", image]);
  if (i.code !== 0)
    return `the worker image ${image} is not on this machine: docker build -t ${image} -f packages/parity/Dockerfile.worker .`;
  return null;
}

/** How every container of the worker runs: no capability, a read-only root, empty `/app`, `/tmp` and home. */
const WALL = [
  ...["--cap-drop", "ALL", "--security-opt", "no-new-privileges", "--read-only"],
  ...["--tmpfs", "/app:exec,mode=1777", "--tmpfs", "/tmp:exec,mode=1777"],
  ...["--tmpfs", "/home/sandbox:exec,mode=1777"],
];

/**
 * Why no agent can start in this image's container, or null. Every dispatch sets `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB`
 * (the agent reads pages nobody vetted, so its shell must not hold the model credential), and on Linux Claude Code
 * then refuses to start without bubblewrap, which needs a user namespace. Behind `WALL` Docker gives none: every
 * agent task would fail two seconds in, each retried and then parked, before anyone read why. Asked once, in a
 * container with the same wall. The scrub is never turned off as a fallback: the credential would be in reach.
 */
export async function agentPreflight(image: string, docker = "docker"): Promise<string | null> {
  const probe =
    "command -v bwrap >/dev/null || { echo 'the image has no bubblewrap (bwrap)'; exit 3; }; bwrap --ro-bind / / --unshare-pid true 2>&1";
  const r = await run(docker, [
    "run",
    "--rm",
    "--log-driver",
    "none",
    "--label",
    PROBE,
    ...WALL,
    image,
    "sh",
    "-c",
    probe,
  ]);
  if (r.code === 0) return null;
  return `no agent can start in a container of ${image}: Claude Code's env scrub (CLAUDE_CODE_SUBPROCESS_ENV_SCRUB, set by every dispatch) needs bubblewrap with a user namespace, and here ${(r.out || r.err).split("\n").at(-1) || `exit ${r.code}`}`;
}

/** Removes the containers of this migration whose hub is gone. Another migration's, a live hub's and anybody else's stay. */
export async function removeOrphans(dir: string, docker = "docker"): Promise<string[]> {
  const fmt = `{{.Names}}\t{{.Label "${PID}"}}\t{{.Label "${STARTED}"}}`;
  const ps = await run(docker, [
    "ps",
    "-a",
    "--filter",
    `label=${OWNER}=${ownerOf(dir)}`,
    "--format",
    fmt,
  ]);
  const gone = ps.out
    .split("\n")
    .filter(Boolean)
    .map((l) => l.split("\t"))
    .filter(([, pid, started]) => !alive(Number(pid), started))
    .map(([name]) => name as string);
  for (const name of gone) await run(docker, ["rm", "-f", name]);
  return gone;
}

export function containerWorker(o: ContainerWorkerOptions): Worker {
  const dir = resolve(o.dir);
  const repoDir = resolve(o.repoDir);
  const docker = o.docker ?? "docker";
  const live = new Set<string>();
  const me = { pid: String(process.pid), started: startOf(process.pid) };

  /** A file lock: another process of this machine counts, and a dead one does not. */
  async function locked<T>(lock: string, signal: AbortSignal, f: () => Promise<T>): Promise<T> {
    mkdirSync(dirname(lock), { recursive: true });
    const rec = newRec();
    while (!claimLock(lock, Number.POSITIVE_INFINITY, rec)) {
      signal.throwIfAborted();
      await delay(o.pollMs ?? 500);
    }
    try {
      return await f();
    } finally {
      releaseLock(lock, rec.token);
    }
  }

  const must = async (args: string[], timeout?: number) => {
    const r = await git(repoDir, args, timeout);
    if (!r.ok) throw new Error(`git ${args[0]}: ${r.err}`);
    return r.out;
  };

  /** The line on stdin, and the bytes after it. Throws with the reason a task cannot start. */
  async function inputOf(
    t: WorkerTask,
  ): Promise<{ input: TaskInput; bundle?: Buffer; ship?: Shipment }> {
    const base = targetBranch(dir) ?? (await remoteDefault(repoDir, "origin"));
    if (!base) throw new Error("origin's default branch cannot be read, so there is no base");
    const ident = async (k: string) => (await git(repoDir, ["config", k])).out;
    const author = {
      name: (await ident("user.name")) || "parity",
      email: (await ident("user.email")) || "parity@localhost",
    };
    const common = {
      v: 1 as const,
      version: getPackageVersion(),
      task: t,
      base,
      author,
      beatMs: o.beatMs,
    };
    if ("argv" in t.job) {
      // The local worker's lock: two fetches into one clone fail on its refs, whichever worker asks.
      await locked(join(dir, "worktrees", "git.lock"), new AbortController().signal, () =>
        must(["fetch", "-q", "origin"], 120_000),
      );
      const refs = [base, t.branch]
        .filter((b): b is string => !!b)
        .map((b) => `refs/remotes/origin/${b}`);
      const have = (await must(["for-each-ref", "--format=%(refname)", ...refs]))
        .split("\n")
        .filter(Boolean);
      const state = JSON.stringify({ target: { branch: base } });
      return {
        input: { ...common, files: { "migration.json": state } },
        bundle: await gitBytes(repoDir, ["bundle", "create", "-", ...have]),
      };
    }
    // An ssh remote needs a key the container does not have; the token works over https.
    const remote = (await must(["remote", "get-url", "origin"])).replace(
      /^(?:ssh:\/\/)?git@github\.com[:/]/,
      "https://github.com/",
    );
    let token: string | undefined;
    try {
      token = gitChildEnv({}).GH_TOKEN ?? process.env.GH_TOKEN;
    } catch (e) {
      if (e instanceof NoGitAccess)
        throw new Error(`no GitHub access for the container: ${e.message}`);
      throw e;
    }
    const own = o.credential?.();
    if (own && "error" in own) throw new Error(own.error);
    const claude =
      own?.env ??
      Object.fromEntries(Object.entries(process.env).filter(([k]) => CREDENTIAL.test(k)));
    if (!Object.keys(claude).length)
      throw new Error(
        "no Claude credential to give the container: the machine's own login stays on the machine",
      );
    // Before any credential is read: a brief the container cannot follow is refused, not sent half-blind.
    const ship = shipBrief(t.job.prompt, t.job.agent, dir);
    if ("refused" in ship) throw new Error(`not sent to a container: ${ship.refused}`);
    const golden = ship.golden
      ? await bytesOf("tar", ["-c", "-C", join(dir, GOLDEN_AT), "."])
      : undefined;
    const tools = o.tools?.(t.job.agent);
    if (tools && "error" in tools) throw new Error(tools.error);
    // `gate-baseline.json` (`BASELINE_FILE` of commands/gate.ts, which this module does not load) though no brief
    // names it: a fixer runs `parity gate` on its plan_dir before every commit, and without the hub's baseline it
    // stops with `needs: gate-baseline` and pushes nothing.
    const files = Object.fromEntries(
      [
        ...["migration.json", "intake.json", "capabilities.json", "routes.json"],
        "gate-baseline.json",
      ].flatMap((f) => {
        const j = readJson(join(dir, f));
        return j == null ? [] : [[f, JSON.stringify(j)]];
      }),
    );
    return {
      input: {
        ...common,
        task: { ...t, job: { ...t.job, prompt: ship.prompt } },
        remote,
        files,
        git: token,
        claude: claude as Record<string, string>,
        tools: tools ?? undefined,
        ship: ship.files,
        back: ship.back,
        golden: golden?.length,
        source: ship.source?.sha,
      },
      // The cut, not the working tree (someone's uncommitted edits), and never an `.env*` (`transpile.ts`).
      bundle: Buffer.concat([
        ...(golden ? [golden] : []),
        ...(ship.source
          ? [
              await gitBytes(ship.source.repo, [
                ...["archive", "--format=tar", ship.source.sha, "--", "."],
                ":(exclude,glob)**/.env*",
              ]),
            ]
          : []),
      ]),
      ship,
    };
  }

  async function inContainer(
    t: WorkerTask,
    signal: AbortSignal,
    beat: () => void,
    started: () => void,
  ): Promise<TaskResult> {
    const { input, bundle, ship } = await inputOf(t);
    const name = `parity-worker-${ownerOf(dir)}-${randomBytes(4).toString("hex")}`;
    const args = [
      // No log driver: docker would keep on this disk all a container prints while it runs.
      ...["run", "--rm", "-i", "--init", "--log-driver", "none", "--name", name],
      ...[
        "--label",
        `${OWNER}=${ownerOf(dir)}`,
        "--label",
        `${PID}=${me.pid}`,
        "--label",
        `${STARTED}=${me.started}`,
      ],
      ...["--memory", o.memory ?? "8g", "--cpus", o.cpus ?? "2", "--pids-limit", "4096"],
      ...WALL,
      ...["--env", "PARITY_WORKER_ROOT=/app", o.image, ...(o.entry ?? ["parity", "worker-task"])],
    ];
    const line = Buffer.from(`${JSON.stringify(input)}\n`);
    let got: TaskOutput | undefined;
    let results = 0;
    // Asked again while the CLI lives: a stop that came before the container existed found nothing to stop.
    const stop = async () => {
      for (let i = 0; i < 60 && live.has(name); i++) {
        if ((await run(docker, ["stop", "--time", String(o.stopSeconds ?? 30), name])).code === 0)
          return;
        await delay(1000);
      }
    };
    live.add(name);
    const onAbort = () => void stop();
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    // From here on only the container beats: this process beating for it would hide one that hangs.
    started();
    try {
      const r = await run(docker, args, {
        input: bundle ? Buffer.concat([line, bundle]) : line,
        onLine: (l) => {
          if (!l.startsWith(LINE)) return;
          try {
            const said = JSON.parse(l.slice(LINE.length));
            if (said?.beat) beat();
            else if (said?.result) {
              results++;
              got = said;
            }
          } catch {
            /* the target's code can print this prefix too: a line that does not parse is not the entry's */
          }
        },
      });
      if (r.over)
        return { status: "failed", reason: `a line of its output was over ${MAX_LINE >> 20} MB` };
      // The entry prints one: another is the code in there, and which of them is the entry's cannot be told.
      if (results > 1)
        return {
          status: "failed",
          reason: `the container printed ${results} results for one task`,
        };
      if (!got)
        return {
          status: signal.aborted ? "aborted" : "failed",
          reason: `the container ended without a result (exit ${r.code}): ${hide(r.err, input).slice(-300)}`,
        };
      // The entry prints its result and exits 0: after any other end, that line is not known to be the entry's.
      if (r.code !== 0)
        return {
          status: signal.aborted ? "aborted" : "failed",
          reason: `the container exited ${r.code} after its result: the result is not believed`,
        };
      const forged = takeBack(dir, t, got, ship?.back, ship?.unmap);
      return forged ? { status: "failed", reason: forged } : got.result;
    } finally {
      signal.removeEventListener("abort", onAbort);
      live.delete(name);
      // `--rm` removes it when it ends; this is for one the CLI lost track of.
      await run(docker, ["rm", "-f", name]);
    }
  }

  return {
    async run(t, { signal, beat }) {
      const timer = setInterval(beat, o.beatMs ?? CLAIM_RENEW_MS);
      try {
        beat();
        // The protocol's promise: one isolation key at a time, across this machine's processes too.
        return await locked(join(dir, "containers", `${slugOf(t.isolation)}.lock`), signal, () => {
          signal.throwIfAborted();
          return inContainer(t, signal, beat, () => clearInterval(timer));
        });
      } catch (e) {
        return { status: signal.aborted ? "aborted" : "failed", reason: (e as Error).message };
      } finally {
        clearInterval(timer);
      }
    },
    async close() {
      for (const name of live) await run(docker, ["rm", "-f", name]);
      // A container keeps nothing: what it did is on the remote, or it is not the task's work.
      return [];
    },
  };
}

/** A local git's output as bytes (a bundle, an archive): no remote, no filter. */
const gitBytes = (repoDir: string, cmd: string[]) =>
  bytesOf("git", ["-c", "core.hooksPath=/dev/null", "-C", repoDir, ...cmd]);

/** What a local command prints, with none of the hub's variables. */
function bytesOf(bin: string, args: string[]): Promise<Buffer> {
  return new Promise((done, fail) => {
    // COPYFILE_DISABLE: a Mac's tar adds a `._` file beside each one that has attributes.
    const env = { PATH: process.env.PATH, HOME: process.env.HOME, COPYFILE_DISABLE: "1" };
    const child = spawn(bin, args, { env, stdio: ["ignore", "pipe", "ignore"] });
    const chunks: Buffer[] = [];
    child.stdout.on("data", (c: Buffer) => chunks.push(c));
    child.once("error", fail);
    child.once("close", (code) =>
      code === 0
        ? done(Buffer.concat(chunks))
        : fail(new Error(`${bin} exited ${code}: ${args.slice(-3).join(" ").slice(0, 200)}`)),
    );
  });
}

/** A failure's text carries none of what was handed over. */
const hide = (text: string, i: TaskInput) =>
  [i.git, ...Object.values(i.claude ?? {}), ...Object.values(i.tools?.secrets ?? {})]
    .filter((s): s is string => !!s && s.length > 3)
    .reduce((t, s) => t.split(s).join("***"), text);

/**
 * Where a loop's tasks run, read where both loops bind their worker. A setting of the machine and not of the
 * migration: whether Docker and the image are here is the operator's fact, and the run contract travels with a
 * migration that another hub may conduct. An option of one command would miss the hub's own loops.
 */
const kind = () => process.env.PARITY_WORKER?.trim() || "local";
const dockerBin = () => process.env.PARITY_WORKER_DOCKER?.trim() || "docker";

/** Why the configured worker cannot run here, or null. */
export async function workerRefusal(): Promise<string | null> {
  if (kind() === "local") return null;
  if (kind() !== "container")
    return `PARITY_WORKER=${kind()}: it is local (the default) or container`;
  const image = process.env.PARITY_WORKER_IMAGE?.trim();
  return (
    (await containerPreflight(image, dockerBin())) ??
    (await agentPreflight(image as string, dockerBin()))
  );
}

/** The worker of a loop. Throws the refusal, before anything is dispatched: never a fallback to local. */
export async function bindWorker(o: LocalWorkerOptions): Promise<Worker> {
  if (kind() === "local") return localWorker(o);
  const why = await workerRefusal();
  if (why) throw new Error(why);
  await removeOrphans(o.dir, dockerBin());
  return containerWorker({
    ...o,
    image: process.env.PARITY_WORKER_IMAGE?.trim() as string,
    docker: dockerBin(),
    memory: process.env.PARITY_WORKER_MEMORY?.trim() || undefined,
    cpus: process.env.PARITY_WORKER_CPUS?.trim() || undefined,
  });
}
