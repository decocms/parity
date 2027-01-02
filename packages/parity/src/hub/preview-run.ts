/**
 * The previews the hub serves itself (#1078 gap 6), for a run whose target nothing deploys: one of the migration's
 * branch (the candidate a page is measured on) and one per task (a port's or a fix's branch).
 *
 * `previews.ts` only finds servers that are already listening; this starts them. Each preview is a production build
 * of ONE commit, in a worktree of its own (`worktrees/preview-<key>`), so what it serves is exactly the commit it
 * names: an agent's uncommitted edits are never in it, and QA can tell whether it measures the commit under review.
 * A later commit of the same key refreshes it on the same port (`cand_url` stays valid), never a second server.
 *
 * The target's code is untrusted: install, build and server run with `commandEnv` (an empty `HOME`, none of the
 * hub's tokens), the rule the target's own build step follows on a local worker. Each server is its own process
 * group and is found again by pid AND cwd (`.parity/previews.json`), never by name or port: on a shared machine a
 * port or a process name may be anyone's.
 */
import { execFileSync, spawn } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { capacityExitCode } from "../commands/capacity.ts";
import { emitEvent } from "../events.ts";
import { writeStateAtomic } from "../migrate/state-file.ts";
import { getTarget } from "../migrate/targets/index.ts";
import { readJson } from "./data.ts";
import { claimLock, newRec, releaseLock, withWriteLock } from "./dir-lock.ts";
import { git } from "./dispatch-git.ts";
import { hubLimits } from "./machines.ts";
import { machineCapacity } from "./milestones.ts";
import { redactSecrets } from "./redact.ts";
import { commandEnv, runProcess, slugOf } from "./worker.ts";

// biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
type State = Record<string, any>;

export interface PreviewRecord {
  /** `branch:<name>` for the migration's branch, `task:<branch>` for a port's or a fix's, `live` for a person's. */
  key: string;
  /** `live`: the one a person opened to try a component (component-live.ts); an agent's preview takes its place. */
  kind: "branch" | "task" | "live";
  branch?: string;
  /** The commit it serves; absent = reserved, nothing built yet. */
  sha?: string;
  port: number;
  url: string;
  /** The server's process group leader, and the directory it runs in: both must match to stop it. */
  pid?: number;
  cwd: string;
  log: string;
  at: string;
}

export type PreviewAnswer =
  | { url: string; sha: string; log: string; reused: boolean }
  /** The build or the start failed: a finding for the author, with the log's end. */
  | { failed: string; log: string }
  /** Not started, for a reason that is nobody's code: no recipe, no room, no commit. `full`: others hold the room. */
  | { refused: string; full?: boolean };

const REGISTRY = "previews.json";
/** A server the build said it started and that still does not answer after this is a failure, with its log. */
const READY_MS = 120_000;
/** Install and build together; the target's own build step allows its command 30 minutes. */
const BUILD_MS = 30 * 60_000;
/** At once by default (`budget.maxPreviews`), at least: on a computer that runs more agents, one each and the branch's. */
export const MAX_PREVIEWS = 4;

const registryOf = (dir: string) => join(dir, REGISTRY);
export const keyOfTask = (branch: string) => `task:${branch}`;
export const keyOfBranch = (branch: string) => `branch:${branch}`;

export function readPreviews(dir: string): PreviewRecord[] {
  const r = readJson<{ previews?: PreviewRecord[] }>(registryOf(dir));
  return Array.isArray(r?.previews) ? r.previews : [];
}
function edit(dir: string, f: (all: PreviewRecord[]) => PreviewRecord[]): void {
  withWriteLock(dir, () => {
    const next = f(readPreviews(dir));
    const tmp = `${registryOf(dir)}.tmp`;
    writeFileSync(tmp, JSON.stringify({ previews: next }, null, 2));
    renameSync(tmp, registryOf(dir));
  });
}
const put = (dir: string, rec: PreviewRecord) =>
  edit(dir, (all) => [...all.filter((p) => p.key !== rec.key), rec]);
const drop = (dir: string, key: string) => edit(dir, (all) => all.filter((p) => p.key !== key));

// ---- is it ours ------------------------------------------------------------------------------------

/** The cwd of a live process; undefined = gone, or not readable (another user's): then it is not ours to stop. */
export function processCwd(pid: number): string | undefined {
  try {
    process.kill(pid, 0);
  } catch {
    // Gone, or alive and another user's (EPERM): not ours either way.
    return undefined;
  }
  if (existsSync("/proc/self/cwd"))
    try {
      return readlinkSync(`/proc/${pid}/cwd`);
    } catch {
      return undefined;
    }
  // macOS has no /proc: lsof names the cwd (`n<path>` after `fcwd`).
  try {
    const out = execFileSync("lsof", ["-a", "-p", String(pid), "-d", "cwd", "-Fn"], {
      encoding: "utf8",
      timeout: 5_000,
      stdio: ["ignore", "pipe", "ignore"],
    });
    return /^n(.+)$/m.exec(out)?.[1];
  } catch {
    return undefined;
  }
}

/** A process's cwd is reported with its links resolved (macOS: `/tmp` is `/private/tmp`). */
const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};
/** Ours = the recorded pid lives AND runs in the recorded directory. A reused pid elsewhere is someone else's. */
export const isOurs = (rec: Pick<PreviewRecord, "pid" | "cwd">, cwdOf = processCwd): boolean => {
  const at = rec.pid ? cwdOf(rec.pid) : undefined;
  return at !== undefined && real(at) === real(rec.cwd);
};

/** Its whole process group, TERM then KILL. Only after `isOurs`: a group id is a pid too. */
async function killGroup(pid: number, graceMs = 5_000): Promise<void> {
  const send = (s: NodeJS.Signals | 0) => {
    try {
      process.kill(-pid, s);
      return true;
    } catch {
      return false;
    }
  };
  if (!send("SIGTERM")) return;
  for (let waited = 0; waited < graceMs; waited += 200) {
    await delay(200);
    if (!send(0)) return;
  }
  send("SIGKILL");
}

/** Stops one preview; its record goes whether or not a process was still there. */
export async function stopPreview(dir: string, key: string, cwdOf = processCwd): Promise<boolean> {
  const rec = readPreviews(dir).find((p) => p.key === key);
  if (!rec) return false;
  const ours = isOurs(rec, cwdOf);
  if (ours) await killGroup(rec.pid as number);
  // A task's checkout (its modules and its build) goes with it: one per component would fill the disk. The branch's
  // is kept, the next page needs it again; `git worktree prune` clears the entry on the next build.
  if (rec.kind !== "branch" && resolve(rec.cwd).startsWith(resolve(dir, "worktrees", "preview-")))
    rmSync(rec.cwd, { recursive: true, force: true });
  drop(dir, key);
  return ours;
}

/**
 * Every preview on record: at a hub's start (a left-over of a hub that died) and at its stop. `keep`: the ones to
 * leave, the branch's for example. Found by pid AND cwd, so a left-over is closed and a stranger never is.
 */
export async function stopPreviews(
  dir: string,
  o: { kind?: PreviewRecord["kind"]; skip?: PreviewRecord["kind"]; cwdOf?: typeof processCwd } = {},
): Promise<string[]> {
  const stopped: string[] = [];
  for (const rec of readPreviews(dir))
    if ((!o.kind || rec.kind === o.kind) && rec.kind !== o.skip)
      if (await stopPreview(dir, rec.key, o.cwdOf)) stopped.push(rec.key);
  return stopped;
}

// ---- where and how -------------------------------------------------------------------------------

/** A free loopback port, chosen by binding it: the kernel's answer, not a guess in a range. */
export function freePort(): Promise<number> {
  return new Promise((done, fail) => {
    const s = createServer();
    s.once("error", fail);
    s.listen(0, "127.0.0.1", () => {
      const a = s.address();
      s.close(() => (a && typeof a === "object" ? done(a.port) : fail(new Error("no port"))));
    });
  });
}

/**
 * Why the hub does not serve this run's previews itself, or null when it does. A target whose host deploys every
 * push keeps using that deploy; one with no recipe is said, never served some other way.
 */
export function localPreviewOff(state: State | null): string | null {
  const name = state?.target?.platform ?? state?.platform ?? state?.target?.name;
  const t = typeof name === "string" ? getTarget(name) : undefined;
  if (!t) return `no registered target is recorded (${name ?? "none"})`;
  if (!t.preview) return `${t.id} declares no way to serve a preview`;
  if (t.preview.hostDeploys(state ?? {})) return `${t.id}'s host deploys each push`;
  if (!/^(bun|npm|pnpm|yarn)$/.test(state?.conventions?.packageManager ?? ""))
    return "conventions.packageManager is not recorded, so nothing can be installed or run";
  return null;
}

/** The commands for the checkout at `cwd`, from the adapter and the checkout's own scripts. */
export function recipeOf(
  state: State,
  cwd: string,
): { install: string[]; build: string[]; start: (port: number) => string[] } | { reason: string } {
  const off = localPreviewOff(state);
  if (off) return { reason: off };
  const t = getTarget(state.target?.platform ?? state.platform ?? state.target?.name);
  const pkg = readJson<{ scripts?: Record<string, string> }>(join(cwd, "package.json"));
  if (!pkg) return { reason: "the checkout has no readable package.json" };
  const how = t?.preview?.serve(pkg.scripts ?? {});
  if (!how || "reason" in how) return { reason: how?.reason ?? "no recipe" };
  const pm = state.conventions.packageManager as string;
  return { install: [pm, "install"], build: [pm, "run", how.build], start: how.start };
}

/**
 * Reserves the task's preview: a port and a URL, nothing built. The URL goes into the brief as `cand_url` and stays
 * the same through every refresh, so the porter, the reviewer, QA and the gate all name one address.
 */
export async function reservePreview(
  dir: string,
  o: { key: string; kind: PreviewRecord["kind"]; branch?: string },
): Promise<PreviewRecord> {
  const had = readPreviews(dir).find((p) => p.key === o.key);
  if (had) return had;
  const port = await freePort();
  const rec: PreviewRecord = {
    ...{ key: o.key, kind: o.kind, branch: o.branch, port },
    url: `http://127.0.0.1:${port}`,
    cwd: join(dir, "worktrees", `preview-${slugOf(o.key)}`),
    log: join(dir, "jobs", `preview-${slugOf(o.key)}.log`),
    at: new Date().toISOString(),
  };
  put(dir, rec);
  return rec;
}

export interface EnsureOptions {
  key: string;
  kind: PreviewRecord["kind"];
  /** The commit to serve. In this clone: an agent's local commit counts, its worktree shares the objects. */
  sha: string;
  branch?: string;
  /** The clone of the target the preview's worktree belongs to. */
  repoDir: string;
  signal?: AbortSignal;
  /** Injected by tests. */
  readyMs?: number;
  cwdOf?: typeof processCwd;
  admits?: () => boolean;
}

/**
 * The preview of `key` serving `sha`: the running one when it already does, else rebuilt on its own port. One build
 * per key at a time (a lock per key); a failed build or start is `failed` with the log's end, for its author.
 */
export async function ensurePreview(dir: string, o: EnsureOptions): Promise<PreviewAnswer> {
  const state = readJson<State>(join(dir, "migration.json"));
  if (!state) return { refused: "migration.json cannot be read" };
  const off = localPreviewOff(state);
  if (off) return { refused: off };
  if (!/^[0-9a-f]{7,40}$/.test(o.sha)) return { refused: `${o.sha} is not a commit` };
  mkdirSync(join(dir, "jobs"), { recursive: true });
  const lock = join(dir, "jobs", `preview-${slugOf(o.key)}.lock`);
  const rec0 = newRec();
  while (!claimLock(lock, Number.POSITIVE_INFINITY, rec0)) {
    o.signal?.throwIfAborted();
    await delay(500);
  }
  try {
    const cwdOf = o.cwdOf ?? processCwd;
    let rec = readPreviews(dir).find((p) => p.key === o.key);
    const mine = rec !== undefined && isOurs(rec, cwdOf);
    // A gone server refuses at once. A slow one (its page renders on a loaded machine) is up: building it again would
    // cost the caller a minute and the machine the very load that made it slow.
    if (rec?.sha === o.sha && mine && (await answers(rec.url, 20_000)))
      return { url: rec.url, sha: o.sha, log: rec.log, reused: true };
    let others = readPreviews(dir).filter((p) => p.key !== o.key && p.pid);
    const max = previewCeiling(dir, state);
    // A person's live preview never holds an agent's place: it goes, and their screen says why.
    const evict = async () => {
      const live = o.kind === "live" ? undefined : others.find((p) => p.kind === "live");
      if (!live) return false;
      emitEvent(dir, "component-live", { state: "stopped", why: "agent-needed", for: o.key });
      await stopPreview(dir, live.key, cwdOf);
      others = others.filter((p) => p !== live);
      return true;
    };
    if (others.length >= max && !(await evict()))
      return {
        refused: `${others.length} previews already run (budget.maxPreviews is ${max})`,
        full: true,
      };
    const room =
      o.admits ?? (() => capacityExitCode(machineCapacity(dir, state.budget?.maxParallel)) === 0);
    // The first task's preview never asks: with no room it would be refused for good, and the task judged without one.
    // Nor does one that is running and is only refreshed: its server goes before the new one starts, so it is not
    // "another". Asked, every task that holds a preview would wait for the others to give up theirs, and none would.
    // A person's live one still asks: agents come first.
    // Nor does a task's reservation: it is the place its agent was given with its seat (`previewPlaceFree`, asked
    // before the dispatch, with the machine's room for that agent). Asked again here, once the other agents had
    // started, it found no room that only they could free, and the agent sat in its seat waiting for them.
    const placed = rec?.kind === "task" && o.kind === "task";
    if (
      !((mine || placed) && o.kind !== "live") &&
      others.some((p) => p.kind === "task") &&
      !room() &&
      !(await evict())
    )
      return {
        refused: "the machine has no room for another preview (parity capacity)",
        full: true,
      };
    // Refreshed, never doubled: the old server goes before the new one takes its port.
    if (mine && rec?.pid) await killGroup(rec.pid);
    rec = rec ?? (await reservePreview(dir, o));
    rec = { ...rec, sha: undefined, pid: undefined, branch: o.branch ?? rec.branch };
    put(dir, rec);
    return await build(dir, state, rec, o);
  } finally {
    releaseLock(lock, rec0.token);
  }
}

/** How many previews run at once (`budget.maxPreviews`), at least one per agent of this computer and the branch's. */
const previewCeiling = (dir: string, state: State | null) =>
  Number(state?.budget?.maxPreviews) ||
  Math.max(MAX_PREVIEWS, hubLimits(dir, state?.budget?.maxParallel).max + 1);

/**
 * Whether one more task may be given a preview's place now, asked before its agent is dispatched: a reservation holds
 * its place whether or not it is built yet, and a person's live one does not (it gives way). Asked only after the
 * agent had its seat, the place could be taken by agents that started since, and only their end would free it.
 */
export function previewPlaceFree(dir: string): boolean {
  const state = readJson<State>(join(dir, "migration.json"));
  return readPreviews(dir).filter((p) => p.kind !== "live").length < previewCeiling(dir, state);
}

/**
 * `ensurePreview` for a step that has to have one. A full house is not an answer: an `idle` preview (of a card nobody
 * works on now) gives its place and is built again when asked for; with none idle the step waits, as for a deploy.
 */
export async function previewWithRoom(
  dir: string,
  o: EnsureOptions,
  room: { idle: () => string[]; wait: () => Promise<unknown>; tries: number },
  ensure = ensurePreview,
): Promise<PreviewAnswer> {
  for (let i = 1; ; i++) {
    const got = await ensure(dir, o);
    if (!("refused" in got && got.full) || i >= room.tries || o.signal?.aborted) return got;
    const idle = room.idle().find((k) => k !== o.key && runs(dir, k));
    if (idle) await stopPreview(dir, idle, o.cwdOf);
    else await room.wait();
  }
}
const runs = (dir: string, key: string) => readPreviews(dir).some((p) => p.key === key && p.pid);

async function build(
  dir: string,
  state: State,
  rec: PreviewRecord,
  o: EnsureOptions,
): Promise<PreviewAnswer> {
  const log = (text: string) => {
    const fd = openSync(rec.log, "a");
    writeSync(fd, redactSecrets(text));
    closeSync(fd);
  };
  const tail = () => {
    try {
      return readFileSync(rec.log, "utf8").slice(-1_500);
    } catch {
      return "";
    }
  };
  rmSync(rec.log, { force: true });
  log(`# ${rec.key} at ${o.sha}, ${new Date().toISOString()}\n`);
  const signal = o.signal ?? new AbortController().signal;
  // Two worktrees of one clone share its refs: the local worker takes the same lock to fetch or add.
  const gitLock = join(dir, "worktrees", "git.lock");
  mkdirSync(join(dir, "worktrees"), { recursive: true });
  const lk = newRec();
  while (!claimLock(gitLock, Number.POSITIVE_INFINITY, lk)) {
    signal.throwIfAborted();
    await delay(300);
  }
  try {
    if (!(await git(o.repoDir, ["cat-file", "-e", `${o.sha}^{commit}`])).ok)
      await git(o.repoDir, ["fetch", "-q", "origin"], 120_000);
    if (!existsSync(rec.cwd)) await git(o.repoDir, ["worktree", "prune"]);
    const moved = existsSync(rec.cwd)
      ? await git(rec.cwd, ["checkout", "-q", "--force", "--detach", o.sha], 60_000)
      : await git(o.repoDir, ["worktree", "add", "-q", "--detach", rec.cwd, o.sha], 120_000);
    if (!moved.ok) return { refused: `${o.sha} could not be checked out: ${moved.err}` };
  } finally {
    releaseLock(gitLock, lk.token);
  }
  const how = recipeOf(state, rec.cwd);
  if ("reason" in how) return { refused: how.reason };
  const home = mkdtempSync(join(tmpdir(), "parity-preview-"));
  const base = commandEnv(home, join(dir, "worktrees", ".cache"));
  const env = { ...base, NODE_ENV: "production" };
  for (const c of [how.install, how.build]) {
    log(`\n$ ${c.join(" ")}\n`);
    // Not for the install: under it npm and yarn leave out the devDependencies, which the build needs.
    const e = c === how.install ? base : env;
    const r = await runProcess(c, { cwd: rec.cwd, signal, env: e, timeoutMs: BUILD_MS });
    log(`${r.out}\n${r.err}\n`);
    if (r.exit !== 0) {
      rmSync(home, { recursive: true, force: true });
      const why = r.exit === null ? "did not finish" : `exited ${r.exit}`;
      return {
        failed: `\`${c.join(" ")}\` ${why} at ${o.sha.slice(0, 8)}:\n${tail()}`,
        log: rec.log,
      };
    }
  }
  const argv = how.start(rec.port);
  log(`\n$ ${argv.join(" ")}\n`);
  const out = openSync(rec.log, "a");
  const child = spawn(argv[0] as string, argv.slice(1), {
    cwd: rec.cwd,
    // `PARITY_BENCH`: the guard of the target's `/__parity/bench` route (skills/knowledge/parity/bench-harness.md),
    // which a production build hides otherwise; this server is loopback-only and stopped with its task.
    env: {
      ...env,
      PORT: String(rec.port),
      HOSTNAME: "127.0.0.1",
      HOST: "127.0.0.1",
      PARITY_BENCH: "1",
    },
    // Its own group, so the stop takes what it started; it outlives this call (and an agent's `parity preview`).
    detached: true,
    stdio: ["ignore", out, out],
  });
  closeSync(out);
  child.unref();
  let exited: number | null | undefined;
  child.once("exit", (code) => {
    exited = code;
  });
  child.once("error", () => {
    exited = -1;
  });
  const started = { ...rec, sha: o.sha, pid: child.pid, at: new Date().toISOString() };
  put(dir, started);
  const deadline = Date.now() + (o.readyMs ?? READY_MS);
  while (Date.now() < deadline && exited === undefined && !signal.aborted) {
    if (await answers(rec.url)) {
      rmSync(home, { recursive: true, force: true });
      return { url: rec.url, sha: o.sha, log: rec.log, reused: false };
    }
    await delay(1_000);
  }
  // Said before the stop, which ends the server too and would read as its own exit.
  const why =
    exited !== undefined
      ? `the server exited ${exited} before it answered`
      : signal.aborted
        ? "stopped while it started"
        : `the server did not answer on ${rec.url} within ${Math.round((o.readyMs ?? READY_MS) / 1000)} s`;
  if (child.pid) await killGroup(child.pid);
  put(dir, { ...started, sha: undefined, pid: undefined });
  rmSync(home, { recursive: true, force: true });
  return { failed: `${why} (${o.sha.slice(0, 8)}):\n${tail()}`, log: rec.log };
}

/** Any HTTP answer is a server; what it answers is for the checks to judge. */
async function answers(url: string, withinMs = 3_000): Promise<boolean> {
  try {
    await fetch(url, { signal: AbortSignal.timeout(withinMs), redirect: "manual" });
    return true;
  } catch {
    return false;
  }
}

// ---- the migration's branch ------------------------------------------------------------------------

/**
 * The candidate pages are measured on, when nothing deploys it: the migration's branch at its head on the remote,
 * recorded where a deployed one is (`parity.preview`), with the commit it serves (`parity.previewSha`). A URL a
 * person recorded is theirs and is kept: only one the hub wrote (`parity.previewBy: "hub"`) is replaced.
 */
export async function ensureBranchPreview(
  dir: string,
  o: Pick<EnsureOptions, "repoDir" | "signal" | "admits">,
): Promise<PreviewAnswer> {
  const state = readJson<State>(join(dir, "migration.json"));
  const branch = state?.target?.branch;
  if (!state || typeof branch !== "string") return { refused: "no migration branch is recorded" };
  const given = state.parity?.mainReference?.preview ?? state.parity?.preview;
  if (given && state.parity?.previewBy !== "hub") return { refused: "a preview URL is recorded" };
  const off = localPreviewOff(state);
  if (off) return { refused: off };
  await git(o.repoDir, ["fetch", "-q", "origin", branch], 120_000);
  const head = await git(o.repoDir, [
    "rev-parse",
    "-q",
    "--verify",
    `refs/remotes/origin/${branch}`,
  ]);
  if (!head.ok || !head.out) return { refused: `origin/${branch} cannot be read` };
  const got = await ensurePreview(dir, {
    ...{ key: keyOfBranch(branch), kind: "branch", branch, sha: head.out.trim() },
    ...{ repoDir: o.repoDir, signal: o.signal, admits: o.admits },
  });
  if ("url" in got && (state.parity?.preview !== got.url || state.parity?.previewSha !== got.sha))
    withWriteLock(dir, () => {
      const s = readJson<State>(join(dir, "migration.json")) ?? {};
      s.parity = { ...s.parity, preview: got.url, previewSha: got.sha, previewBy: "hub" };
      writeStateAtomic(dir, s);
    });
  return got;
}
