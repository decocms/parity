/**
 * The second `Worker` (#780, #967 d): the same task and the same result as `localWorker`, run in a container
 * of the worker image (`Dockerfile.worker`) instead of in this process's worktrees. The container is the wall
 * the local worker's comments ask for: the agent and the target's code no longer share the hub's OS user,
 * home, logins or state, only what is handed to that one container.
 *
 * What a container gets, and nothing else:
 *   - the task, on stdin (`worker-task.ts`); an agent's GitHub and tool credentials in the same line, never in
 *     argv, an image layer, a file on this disk, a `-e` value `docker inspect` would print, or a log;
 *   - never the model's key: an agent gets the address of this hub's model relay (`model-relay.ts`) and a token
 *     that dies with its task. The relay listens on the gateway of the task's own network, which no other
 *     container is on: one network per task, so tasks do not reach each other either;
 *   - a deadline (`TASK_MAX_MS`) it keeps by itself: a killed hub cannot stop it, and its relay died with it;
 *   - for an `argv` task (the target's own code) no credential at all: the commits it reads come as a git
 *     bundle made here, so it never needs to reach GitHub;
 *   - no mount: not the home, not the docker socket, not the migration's `.parity/`; a read-only root with
 *     empty `/app`, `/tmp` and home, as a sandbox runs it; a memory, CPU and process limit; no capability;
 *   - a name and labels that say whose it is, so that a hub that restarts removes its own orphans and only them.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomInt } from "node:crypto";
import { mkdirSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { capacityExitCode } from "../commands/capacity.ts";
import { emitEvent } from "../events.ts";
import { CLAIM_RENEW_MS } from "../migrate/plan.ts";
import { TASK, openSpan, spanLine } from "../timeline/spans.ts";
import { getPackageVersion } from "../util/version.ts";
import { GOLDEN_AT, HERE, PARITY_AT, type Shipment, shipBrief } from "./container-brief.ts";
import { readJson } from "./data.ts";
import { alive, claimLock, newRec, releaseLock, startOf } from "./dir-lock.ts";
import { git, remoteDefault, targetBranch } from "./dispatch-git.ts";
import { loadAgent } from "./dispatch.ts";
import { goldenId } from "./golden-copy.ts";
import {
  ANTHROPIC_API,
  type GrantLimits,
  type Relay,
  inSubnet,
  startRelay,
  subnetAt,
} from "./model-relay.ts";
import { NoGitAccess, gitChildEnv } from "./org-git.ts";
import { LINE, type TaskInput, type TaskOutput, takeBack } from "./worker-task.ts";
import {
  type LocalWorkerOptions,
  type TaskResult,
  type Worker,
  type WorkerTask,
  localWorker,
  slugOf,
  spanResult,
  taskAbout,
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
  /** When a task's container stops by itself, and its relay token dies. */
  maxTaskMs?: number;
}

/**
 * The longest a task lives: its container stops by itself past it, and its relay token dies. A backstop for a hub
 * that was killed and cannot stop what it started; a live hub stops a task on its lease long before.
 */
export const TASK_MAX_MS = 4 * 3600_000;

/** The labels. `owner` is the migration on this machine; the pid and its start time say whether its hub lives. */
const OWNER = "parity.worker.owner";
const PID = "parity.worker.pid";
const STARTED = "parity.worker.started";
/** The label of `relayPreflight`'s container and network: a probe, not a task. */
const PROBE = "parity.worker.probe=1";
/** The Claude credential of this process, used when the organization gave none (`dispatch.ts`'s own fallback). */
const CREDENTIAL = /^(ANTHROPIC_(API_KEY|AUTH_TOKEN|BASE_URL)|CLAUDE_CODE_OAUTH_TOKEN)$/;
/** Each task's network is a /28 of `PARITY_WORKER_SUBNETS` when that is set: the container and the gateway. */
const TASK_SUBNET_BITS = 28;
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
  o: { input?: Buffer | Buffer[]; onLine?: (line: string) => void; signal?: AbortSignal } = {},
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
    // A list is written part by part and emptied as it goes: a golden recording can be hundreds of MB, and one copy
    // concatenated, or a part still referenced, is held for the container's whole run, once per container.
    const parts = Array.isArray(o.input) ? o.input : o.input ? [o.input] : [];
    const pump = () => {
      for (let b = parts.shift(); b; b = parts.shift())
        if (!child.stdin.write(b)) return void child.stdin.once("drain", pump);
      child.stdin.end();
    };
    pump();
    child.once("error", (e) => done({ code: null, out, err: e.message }));
    child.once("close", (code) => {
      parts.length = 0;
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

export const API_KEY_ONLY =
  "an agent in a container reaches the model through the hub's relay, which holds an API key (ANTHROPIC_API_KEY): a subscription login or a bearer token works through a gateway only when the client itself holds it, and the container must not";

/** The key the relay sends upstream and the host it sends it to, or why an agent in a container cannot have one. */
export function modelKey(
  credential?: LocalWorkerOptions["credential"],
): { apiKey: string; upstream: string } | { error: string; kind?: "not-a-key" } {
  const own = credential?.();
  if (own && "error" in own) return { error: own.error };
  const env =
    own?.env ?? Object.fromEntries(Object.entries(process.env).filter(([k]) => CREDENTIAL.test(k)));
  if (env.ANTHROPIC_API_KEY)
    return { apiKey: env.ANTHROPIC_API_KEY, upstream: env.ANTHROPIC_BASE_URL || ANTHROPIC_API };
  if (env.CLAUDE_CODE_OAUTH_TOKEN || env.ANTHROPIC_AUTH_TOKEN)
    return { error: API_KEY_ONLY, kind: "not-a-key" };
  return {
    error:
      "no Claude credential to give the container: the machine's own login stays on the machine",
  };
}

const labelArgs = (labels: string[]) => labels.flatMap((l) => ["--label", l]);

/**
 * A network for one task, labelled as its container is. Docker hands each network a /16 or a /20 of its default
 * pools, and a busy machine runs out of them: with `PARITY_WORKER_SUBNETS` each takes a /28 of that range instead,
 * a free one found by asking (docker refuses a subnet that overlaps one of its networks).
 */
async function createNetwork(
  docker: string,
  name: string,
  labels: string[],
): Promise<{ subnet: string; gateway: string } | { error: string }> {
  const pool = process.env.PARITY_WORKER_SUBNETS?.trim();
  const base = ["network", "create", "--driver", "bridge", ...labelArgs(labels)];
  let made: Awaited<ReturnType<typeof run>> | undefined;
  if (pool && !subnetAt(pool, TASK_SUBNET_BITS, 0))
    return { error: `PARITY_WORKER_SUBNETS=${pool} is not an IPv4 range of /28 or wider` };
  const room = 2 ** (TASK_SUBNET_BITS - Number(pool?.split("/")[1]));
  for (let i = 0; i < (pool ? 16 : 1); i++) {
    const subnet = pool ? subnetAt(pool, TASK_SUBNET_BITS, randomInt(room)) : null;
    made = await run(docker, [...base, ...(subnet ? ["--subnet", subnet] : []), name]);
    if (made.code === 0 || !/overlap/i.test(made.err)) break;
  }
  if (made?.code !== 0)
    return {
      error: `docker could not create the task's network: ${made?.err || made?.out}${pool ? "" : ". Docker's address pools run out on a busy machine: set PARITY_WORKER_SUBNETS to a range this machine does not use, and each task takes a /28 of it"}`,
    };
  const fmt = "{{range .IPAM.Config}}{{.Subnet}} {{.Gateway}};{{end}}";
  const got = await run(docker, ["network", "inspect", "--format", fmt, name]);
  const [subnet, gateway] =
    got.out
      .split(";")
      .map((p) => p.trim().split(" "))
      .find(([sn, gw]) => sn && gw && /^\d+\.\d+\.\d+\.\d+$/.test(gw)) ?? [];
  if (!subnet || !gateway) {
    await run(docker, ["network", "rm", name]);
    return { error: `the task's network ${name} has no IPv4 gateway: ${got.err || got.out}` };
  }
  return { subnet, gateway };
}

/**
 * What an agent's relay grant may do (#1025's review): the token is in every process of its container, so the
 * relay, not only the dispatch inside, holds the task to its models and its money.
 *
 * Models: the agent's `model:`, its runner's when it has the `Agent` tool (the dispatch's only subagent), and
 * `haiku`, which Claude Code itself calls for its background work, session titles among it, on the first-party
 * API (code.claude.com/docs/en/env-vars, `ANTHROPIC_DEFAULT_HAIKU_MODEL`). An alias stands for its family, as
 * Claude Code resolves it to an id the hub cannot know in advance. An agent with no `model:` runs on Claude Code's
 * default, which the hub cannot name either: refused, not let through on any model.
 *
 * Spend: twice the dispatch's own `maxBudgetUsd`, and $2 over. Claude Code checks its budget after each call, so it
 * overshoots by the last one (or a few, with its runner's in parallel), and the relay charges an unread call its
 * bound and an unknown price the dearest. The dispatch's limit ends a normal run first; this one ends the rest.
 */
export function grantLimits(job: { agent: string; maxBudgetUsd: number }): GrantLimits {
  const def = loadAgent(job.agent);
  const runner = def.tools.includes("Agent") ? loadAgent("runner") : null;
  const own = [def, ...(runner ? [runner] : [])].map((a, i) => {
    if (!a.model)
      throw new Error(
        `the agent ${i ? "runner" : job.agent} names no model, so its relay cannot tell which models its task may call`,
      );
    return a.model.replace(/\[.*\]$/, "");
  });
  return {
    models: [...new Set([...own, "haiku"])],
    maxUsd: 2 * job.maxBudgetUsd + 2,
  };
}

/**
 * The relay of one network: it listens on the network's gateway, which is this machine's address on it, and takes a
 * connection only from inside its subnet. The hub never listens on every address.
 */
async function relayOn(
  net: { subnet: string; gateway: string },
  key: { apiKey: string; upstream: string },
): Promise<Relay> {
  try {
    return await startRelay({
      host: net.gateway,
      allow: (from) => inSubnet(from, net.subnet),
      ...key,
    });
  } catch (e) {
    // Docker Desktop's networks live in its VM: their gateway is not an address of this machine.
    throw new Error(
      `the hub cannot listen on its task network's gateway ${net.gateway} (${(e as NodeJS.ErrnoException).code ?? (e as Error).message}): the model relay needs Docker Engine, whose networks are this machine's; Docker Desktop's are in a VM`,
    );
  }
}

/**
 * Why an agent in this image's container cannot reach the hub's model relay, or null. Asked once, before anything
 * is dispatched, in a network and behind a wall like a task's: a firewall that drops what comes from a Docker
 * network, a Docker whose networks are not this machine's, or a pool with no subnet left would otherwise fail every
 * agent task a few seconds in, each retried and then parked, before anyone read why.
 */
export async function relayPreflight(image: string, docker = "docker"): Promise<string | null> {
  const name = `parity-worker-probe-${randomBytes(4).toString("hex")}`;
  const me = [`${PID}=${process.pid}`, `${STARTED}=${startOf(process.pid)}`];
  const net = await createNetwork(docker, name, [PROBE, ...me]);
  if ("error" in net) return `no agent can run in a container: ${net.error}`;
  let relay: Relay | undefined;
  try {
    relay = await relayOn(net, { apiKey: "probe", upstream: "http://127.0.0.1:9" });
    // A probe's grant: it calls `/api/hello`, which spends nothing; no model passes.
    const { token } = relay.issue(60_000, { models: [], maxUsd: 0 });
    const probe = `fetch(process.argv[1],{method:"HEAD",headers:{authorization:"Bearer "+process.argv[2]}}).then(r=>{console.log("relay answered "+r.status);process.exit(r.status===200?0:4)},e=>{console.log(String(e.cause?.code||e.message));process.exit(5)})`;
    const r = await run(docker, [
      ...["run", "--rm", "--log-driver", "none", "--network", name],
      ...labelArgs([PROBE, ...me]),
      ...WALL,
      ...[image, "node", "-e", probe, `${relay.url}/api/hello`, token],
    ]);
    if (r.code === 0) return null;
    return `no agent can run in a container of ${image}: it does not reach the hub's model relay at ${relay.url} on its own network (${(r.out || r.err).split("\n").at(-1) || `exit ${r.code}`}). A firewall that drops what comes from Docker's networks stops it`;
  } catch (e) {
    return `no agent can run in a container: ${(e as Error).message}`;
  } finally {
    await relay?.close();
    await run(docker, ["network", "rm", name]);
  }
}

/**
 * Removes the containers and networks of this migration whose hub is gone, and the probe networks of a hub that
 * died probing. Another migration's, a live hub's and anybody else's stay. Containers first: a network with a
 * container on it cannot be removed.
 */
export async function removeOrphans(dir: string, docker = "docker"): Promise<string[]> {
  const fmt = (name: string) => `{{.${name}}}\t{{.Label "${PID}"}}\t{{.Label "${STARTED}"}}`;
  const dead = (out: string) =>
    out
      .split("\n")
      .filter(Boolean)
      .map((l) => l.split("\t"))
      .filter(([, pid, started]) => !alive(Number(pid), started))
      .map(([name]) => name as string);
  const mine = `label=${OWNER}=${ownerOf(dir)}`;
  const ps = await run(docker, ["ps", "-a", "--filter", mine, "--format", fmt("Names")]);
  const gone = dead(ps.out);
  for (const name of gone) await run(docker, ["rm", "-f", name]);
  const nets = [mine, `label=${PROBE}`].map((f) =>
    run(docker, ["network", "ls", "--filter", f, "--format", fmt("Name")]),
  );
  const netsGone = (await Promise.all(nets)).flatMap((n) => dead(n.out));
  for (const name of netsGone) await run(docker, ["network", "rm", name]);
  return [...gone, ...netsGone];
}

/** A file lock: another process of this machine counts, and a dead one does not. `waited`: how long, if not at once. */
export async function fileLocked<T>(
  lock: string,
  signal: AbortSignal,
  f: () => Promise<T>,
  pollMs = 500,
  waited?: (ms: number) => void,
): Promise<T> {
  mkdirSync(dirname(lock), { recursive: true });
  const rec = newRec();
  const t0 = performance.now();
  let busy = false;
  while (!claimLock(lock, Number.POSITIVE_INFINITY, rec)) {
    busy = true;
    signal.throwIfAborted();
    await delay(pollMs);
  }
  if (busy) waited?.(performance.now() - t0);
  try {
    return await f();
  } finally {
    releaseLock(lock, rec.token);
  }
}

/** What a task's worker is handed: the line, and the bytes after it. */
export interface TaskPayload {
  input: TaskInput;
  /** In stdin's order; whoever sends it empties it as it writes. */
  bundle?: Buffer[];
  ship?: Shipment;
  key?: { apiKey: string; upstream: string };
  limits?: GrantLimits;
}

/**
 * The line a worker task starts from, and the bytes after it. Throws with the reason a task cannot start.
 *
 * `joined` (a worker on another machine, `joined-workers.ts`): an agent's code comes as a bundle as an `argv` task's
 * does, and no GitHub token goes with it, the hub's own least of all: the hub pushes what comes back. The
 * organization's tools still go, as to a container.
 *
 * `ownAccount` (a joined worker that brought its own, `--own-account`): no model key is read, and none goes; the
 * worker runs the agent on its machine's login, which never leaves it.
 */
export async function taskInput(
  o: Pick<ContainerWorkerOptions, "dir" | "repoDir" | "credential" | "tools" | "beatMs" | "pollMs">,
  t: WorkerTask,
  joined = false,
  ownAccount = false,
): Promise<TaskPayload> {
  const dir = resolve(o.dir);
  const repoDir = resolve(o.repoDir);
  const must = async (args: string[], timeout?: number) => {
    const r = await git(repoDir, args, timeout);
    if (!r.ok) throw new Error(`git ${args[0]}: ${r.err}`);
    return r.out;
  };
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
  /** The base and the task's branch as the remote has them, in a bundle of `refs/remotes/origin/*`. */
  const codeBundle = async () => {
    // The local worker's lock: two fetches into one clone fail on its refs, whichever worker asks.
    await fileLocked(
      join(dir, "worktrees", "git.lock"),
      new AbortController().signal,
      () => must(["fetch", "-q", "origin"], 120_000),
      o.pollMs,
    );
    const refs = [base, t.branch]
      .filter((b): b is string => !!b)
      .map((b) => `refs/remotes/origin/${b}`);
    const have = (await must(["for-each-ref", "--format=%(refname)", ...refs]))
      .split("\n")
      .filter(Boolean);
    return gitBytes(repoDir, ["bundle", "create", "-", ...have]);
  };
  if ("argv" in t.job) {
    const state = JSON.stringify({ target: { branch: base } });
    const bundle = await codeBundle();
    // A joined worker's command is given the bundle as a repository it can push to, as an agent is: with the bundle
    // file itself as its remote it can read no default branch, so a task that writes fails before it starts, and
    // what it commits never comes back. A container's own command reads the bundle as it is (`runWorkerTask`).
    return {
      input: {
        ...common,
        files: { "migration.json": state },
        ...(joined ? { code: bundle.length } : {}),
      },
      bundle: [bundle],
    };
  }
  // An ssh remote needs a key the container does not have; the token works over https.
  const remote = (await must(["remote", "get-url", "origin"])).replace(
    /^(?:ssh:\/\/)?git@github\.com[:/]/,
    "https://github.com/",
  );
  let token: string | undefined;
  try {
    token = joined ? undefined : (gitChildEnv({}).GH_TOKEN ?? process.env.GH_TOKEN);
  } catch (e) {
    if (e instanceof NoGitAccess)
      throw new Error(`no GitHub access for the container: ${e.message}`);
    throw e;
  }
  // Read here, and kept here: the container gets the relay's address and a token (`inContainer`).
  const key = ownAccount ? undefined : modelKey(o.credential);
  if (key && "error" in key) throw new Error(key.error);
  const limits = grantLimits(t.job);
  // Before any credential is read: a brief the container cannot follow is refused, not sent half-blind.
  // A joined worker fetches the recording itself, once, by its identity (`golden-copy.ts`): no cap, no tar here.
  const ship = shipBrief(
    t.job.prompt,
    t.job.agent,
    dir,
    joined ? Number.POSITIVE_INFINITY : undefined,
  );
  if ("refused" in ship) throw new Error(`not sent to a container: ${ship.refused}`);
  const goldenCopy = joined && ship.golden ? (goldenId(dir) ?? undefined) : undefined;
  const golden =
    ship.golden && !joined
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
  // A writer builds its branch's preview where it runs, on the URL its brief names (`parity preview up`), which reads
  // the reservation here. What the hub itself serves (its pid, its commit) is not the worker's.
  const reserved = t.write
    ? (
        readJson<{ previews?: Array<Record<string, unknown>> }>(join(dir, "previews.json"))
          ?.previews ?? []
      ).filter((p) => typeof p.key === "string" && ship.prompt.includes(p.key))
    : [];
  if (reserved.length)
    files["previews.json"] = JSON.stringify({
      previews: reserved.map(({ pid: _pid, sha: _sha, ...p }) => p),
    })
      .split(dir)
      .join(`${HERE}/${PARITY_AT}`);
  const code = joined ? await codeBundle() : undefined;
  return {
    input: {
      ...common,
      task: { ...t, job: { ...t.job, prompt: ship.prompt } },
      ...(code ? { code: code.length } : { remote }),
      files,
      git: token,
      tools: tools ?? undefined,
      ship: ship.files,
      back: ship.back,
      golden: golden?.length,
      ...(goldenCopy ? { goldenCopy } : {}),
      source: ship.source?.sha,
      ...(ownAccount ? { ownAccount: true as const } : {}),
    },
    // The cut, not the working tree (someone's uncommitted edits), and never an `.env*` (`transpile.ts`).
    bundle: [
      ...(code ? [code] : []),
      ...(golden ? [golden] : []),
      ...(ship.source
        ? [
            await gitBytes(ship.source.repo, [
              ...["archive", "--format=tar", ship.source.sha, "--", "."],
              ":(exclude,glob)**/.env*",
            ]),
          ]
        : []),
    ],
    ship,
    key,
    limits,
  };
}

export function containerWorker(o: ContainerWorkerOptions): Worker {
  const dir = resolve(o.dir);
  const repoDir = resolve(o.repoDir);
  const docker = o.docker ?? "docker";
  const live = new Set<string>();
  /** What each live task holds besides its container: its network, and an agent's relay. */
  const held = new Map<string, () => Promise<void>>();
  const me = { pid: String(process.pid), started: startOf(process.pid) };

  const locked = <T>(
    lock: string,
    signal: AbortSignal,
    f: () => Promise<T>,
    waited?: (ms: number) => void,
  ) => fileLocked(lock, signal, f, o.pollMs, waited);
  const inputOf = (t: WorkerTask) => taskInput(o, t);

  async function inContainer(
    t: WorkerTask,
    signal: AbortSignal,
    beat: () => void,
    started: () => void,
  ): Promise<TaskResult> {
    const { input, bundle, ship, key, limits } = await inputOf(t);
    const name = `parity-worker-${ownerOf(dir)}-${randomBytes(4).toString("hex")}`;
    const labels = [`${OWNER}=${ownerOf(dir)}`, `${PID}=${me.pid}`, `${STARTED}=${me.started}`];
    const ttl = o.maxTaskMs ?? TASK_MAX_MS;
    // Its own network, by the container's name: on Docker's shared bridge one task's container reached another's.
    const net = await createNetwork(docker, name, labels);
    if ("error" in net) throw new Error(net.error);
    let relay: Relay | undefined;
    let revoke = () => {};
    let spent: (() => ReturnType<ReturnType<Relay["issue"]>["spent"]>) | undefined;
    const release = async () => {
      revoke();
      // What the relay metered: a dispatch's own usage line is what the budgets count, and this is not added to it.
      // Read beside that line (same `id`), a gap between the two is spend that went past the dispatch.
      const s = spent?.();
      spent = undefined;
      if (s && (s.calls || s.refused.length))
        emitEvent(dir, "model-relay-usage", {
          id: t.id,
          agent: "agent" in t.job ? t.job.agent : undefined,
          ...s,
          usd: Math.round(s.usd * 1e4) / 1e4,
          maxUsd: limits?.maxUsd,
        });
      await relay?.close();
      await run(docker, ["network", "rm", name]);
    };
    held.set(name, release);
    try {
      if (key) {
        relay = await relayOn(net, key);
        const grant = relay.issue(ttl, limits as GrantLimits);
        revoke = grant.revoke;
        spent = grant.spent;
        input.claude = { ANTHROPIC_BASE_URL: relay.url, ANTHROPIC_AUTH_TOKEN: grant.token };
      }
      input.ttlMs = ttl;
      return await runContainer(t, signal, beat, started, {
        ...{ input, bundle, ship, name, labels, apiKey: key?.apiKey },
        revoke: () => revoke(),
      });
    } finally {
      held.delete(name);
      await release();
    }
  }

  async function runContainer(
    t: WorkerTask,
    signal: AbortSignal,
    beat: () => void,
    started: () => void,
    c: {
      input: TaskInput;
      bundle?: Buffer[];
      ship?: Shipment;
      name: string;
      labels: string[];
      apiKey?: string;
      revoke: () => void;
    },
  ): Promise<TaskResult> {
    const { input, bundle, ship, name } = c;
    const args = [
      // No log driver: docker would keep on this disk all a container prints while it runs.
      ...["run", "--rm", "-i", "--init", "--log-driver", "none", "--name", name],
      ...labelArgs(c.labels),
      ...["--network", name],
      ...["--memory", o.memory ?? "8g", "--cpus", o.cpus ?? "2", "--pids-limit", "4096"],
      ...WALL,
      ...["--env", "PARITY_WORKER_ROOT=/app", o.image, ...(o.entry ?? ["parity", "worker-task"])],
    ];
    // The line goes first in the same list, which `run` empties: no copy of the bytes behind it stays referenced.
    const stdin = bundle ?? [];
    stdin.unshift(Buffer.from(`${JSON.stringify(input)}\n`));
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
    // The lease is gone: the token goes with it, though the container still has its seconds to push its WIP.
    const onAbort = () => {
      c.revoke();
      void stop();
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    // From here on only the container beats: this process beating for it would hide one that hangs.
    started();
    try {
      const r = await run(docker, args, {
        input: stdin,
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
          reason: `the container ended without a result (exit ${r.code}): ${hide(r.err, input, c.apiKey).slice(-300)}`,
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
      // The container's own pieces (checkout, install, build) stay in the container: `takeBack` keeps only the lines a
      // dispatch writes about itself. Its task span is written here, with the size it was given.
      const about = taskAbout(t, {
        worker: `container-${slugOf(t.isolation)}`,
        workerKind: "container",
        memoryGB: sizeGB(o.memory ?? "8g"),
        cpus: Number(o.cpus ?? "2") || undefined,
      });
      try {
        beat();
        // The protocol's promise: one isolation key at a time, across this machine's processes too.
        return await locked(
          join(dir, "containers", `${slugOf(t.isolation)}.lock`),
          signal,
          async () => {
            signal.throwIfAborted();
            const close = openSpan(dir, TASK, about);
            let out: TaskResult = { status: "failed", reason: "it ended without a result" };
            try {
              out = await inContainer(t, signal, beat, () => clearInterval(timer));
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
      for (const name of live) await run(docker, ["rm", "-f", name]);
      for (const [name, release] of held) {
        await release();
        held.delete(name);
      }
      // A container keeps nothing: what it did is on the remote, or it is not the task's work.
      return [];
    },
  };
}

/** Docker's `--memory` (`8g`, `512m`, bytes) in GiB, for the task span; undefined when it cannot be read. */
export function sizeGB(v: string): number | undefined {
  const m = /^(\d+(?:\.\d+)?)([bkmg]?)$/i.exec(v.trim());
  if (!m) return undefined;
  const per = { b: 2 ** -30, k: 2 ** -20, m: 2 ** -10, g: 1, "": 2 ** -30 }[
    (m[2] ?? "").toLowerCase() as "g"
  ];
  return Math.round(Number(m[1]) * per * 100) / 100;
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
const hide = (text: string, i: TaskInput, apiKey?: string) =>
  [i.git, apiKey, ...Object.values(i.claude ?? {}), ...Object.values(i.tools?.secrets ?? {})]
    .filter((s): s is string => !!s && s.length > 3)
    .reduce((t, s) => t.split(s).join("***"), text);

/**
 * Where a loop's tasks run, read where both loops bind their worker. A setting of the machine and not of the
 * migration: whether Docker and the image are here is the operator's fact, and the run contract travels with a
 * migration that another hub may conduct. An option of one command would miss the hub's own loops.
 */
export const workerKind = () => process.env.PARITY_WORKER?.trim() || "local";
const dockerBin = () => process.env.PARITY_WORKER_DOCKER?.trim() || "docker";

/**
 * Why the configured worker cannot run here, or null. With the loop's credential, one that cannot go through the relay
 * is refused too: the same answer for every agent, so said once, before anything starts. A missing one is still each
 * task's, as it is for the local worker: the organization may add it while the loop runs.
 */
export async function workerRefusal(
  o: { dir?: string; credential?: LocalWorkerOptions["credential"] } = {},
): Promise<string | null> {
  if (workerKind() === "local") return null;
  if (workerKind() !== "container")
    return `PARITY_WORKER=${workerKind()}: it is local (the default) or container`;
  const image = process.env.PARITY_WORKER_IMAGE?.trim();
  const early = await containerPreflight(image, dockerBin());
  if (early) return early;
  const key = modelKey(o.credential);
  if ("kind" in key && key.kind === "not-a-key") return key.error;
  // Before the probe: a dead hub's networks hold subnets the probe's network may need.
  if (o.dir) await removeOrphans(o.dir, dockerBin());
  return relayPreflight(image as string, dockerBin());
}

/** The worker of a loop. Throws the refusal, before anything is dispatched: never a fallback to local. */
export async function bindWorker(o: LocalWorkerOptions): Promise<Worker> {
  const own = await ownWorker(o);
  // Workers on other machines take what they can beside it (#1071); with none joined it is the hub's own alone.
  // Imported here: that module builds on this one.
  const { joinedWorker } = await import("./joined-workers.ts");
  const { machineCapacity } = await import("./milestones.ts");
  const { hubLimits } = await import("./machines.ts");
  const room = () => {
    const max = readJson<{ budget?: { maxParallel?: number } }>(
      join(resolve(o.dir), "migration.json"),
    )?.budget?.maxParallel;
    const c = machineCapacity(o.dir, max);
    // A machine that could not be read is not one with room, as for the loops.
    return { slots: capacityExitCode(c) === 0 ? c.slots : 0, max: hubLimits(o.dir, max).max };
  };
  return joinedWorker({ ...o, own, room });
}

async function ownWorker(o: LocalWorkerOptions): Promise<Worker> {
  if (workerKind() === "local") return localWorker(o);
  const why = await workerRefusal(o);
  if (why) throw new Error(why);
  return containerWorker({
    ...o,
    image: process.env.PARITY_WORKER_IMAGE?.trim() as string,
    docker: dockerBin(),
    memory: process.env.PARITY_WORKER_MEMORY?.trim() || undefined,
    cpus: process.env.PARITY_WORKER_CPUS?.trim() || undefined,
  });
}
