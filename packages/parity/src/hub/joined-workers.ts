/**
 * Workers on other machines that join a running migration (#1071): `parity worker join --hub <url>`.
 *
 * The worker dials in, the hub never reaches out: it signs in with a machine credential, says what it has, and asks for
 * work (a long poll). What it is handed is what a container is handed on stdin (`taskInput`, `runWorkerTask`), with
 * the code as a git bundle both ways: it reaches no GitHub, and what it pushed comes back as a bundle of its task's
 * branch, which the hub fetches (no hooks, no config, that one ref) and pushes itself. So no GitHub token goes out,
 * the hub's least of all. An agent's model goes through the hub's relay (`model-relay.ts`), reached through the hub's
 * own address (`/api/worker/relay/<lease>`), with a token for its task only, as in a container.
 *
 * The hub keeps deciding everything. A joined worker runs one task as the hub words it, and has no router, no merge and
 * no `.parity/` of the migration: what it gives back is filtered by `takeBack`, as a container's is.
 *
 * Leases. A task taken is held by one worker under a random lease. A worker that stops renewing loses it after
 * `leaseMs`, and the task ends `lost`, the outcome the loops already retry. An answer under a lease that ended (lost,
 * given back, stopped by the loop) is refused and changes nothing: no event, no push.
 *
 * In memory, in the hub's process, as the loops that use it are: a restart forgets every joined worker, and each one
 * that still runs is told so on its next call and joins again.
 */
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { DEFAULT_WINDOW_MS } from "../agent-runtime/token-pool.mjs";
import { emitEvent } from "../events.ts";
import { CLAIM_RENEW_MS, CLAIM_TTL_MS } from "../migrate/plan.ts";
import { TASK, openSpan, spanLine } from "../timeline/spans.ts";
import {
  TASK_MAX_MS,
  type TaskPayload,
  fileLocked,
  modelKey,
  taskInput,
} from "./container-worker.ts";
import { git, pushableTo, targetBranch } from "./dispatch-git.ts";
import { loadAgent } from "./dispatch.ts";
import { type Relay, startRelay } from "./model-relay.ts";
import { COMMITS_CAP, GIVEN_CAP, type TaskOutput, piecesOf, takeBack } from "./worker-task.ts";
import {
  type LocalWorkerOptions,
  type TaskResult,
  type Worker,
  type WorkerTask,
  spanResult,
  taskAbout,
} from "./worker.ts";

/** What a worker says of itself when it joins. Read from its body, bounded, never trusted for more than routing. */
export interface JoinCaps {
  name: string;
  memoryGB?: number;
  cpus?: number;
  /** It can start a browser: a task that needs one never goes to a worker without. */
  browser: boolean;
  /** The roles it takes (`fixer`, `command`…); empty = any its machine credential allows. */
  roles: string[];
  /** Tasks at once. */
  parallel: number;
  version?: string;
  /**
   * It runs agents on the login of its own machine (`--own-account`). The hub receives that it does, and nothing of
   * the login: it stays on the worker. Kept only for a migration with no organization (`join`).
   */
  ownAccount?: boolean;
}

/** A task a worker took, as the screen shows it. */
interface HeldView {
  task: string;
  role: string;
  card?: string;
  page?: string;
  since: string;
}

export interface JoinedView {
  id: string;
  name: string;
  memoryGB?: number;
  cpus?: number;
  browser: boolean;
  roles: string[];
  parallel: number;
  joinedAt: string;
  seenAt: string;
  leaving: "after" | "now" | null;
  /** Whose model account its agents run on: its own (`--own-account`), or the hub's through the relay. */
  account: "own" | "hub";
  /** Its own account hit its usage limit: no agent task goes to it until then. */
  limitedUntil?: string;
  tasks: HeldView[];
}

interface Joined {
  id: string;
  machine: string;
  dir: string;
  caps: JoinCaps;
  joinedAt: number;
  seenAt: number;
  leaving: "after" | "now" | null;
  /** Its own account is out until then (ms): it takes commands, and agent tasks through the relay, meanwhile. */
  restUntil?: number;
  held: Map<string, Offer>;
  wake: Set<() => void>;
}

/** What the screen and the events call a worker: never its host name, which it did not give. */
const labelOf = (w: Pick<Joined, "id">) => `joined-${w.id}`;

interface Offer {
  lease: string;
  dir: string;
  task: WorkerTask;
  /** `ownAccount`: the hub's credential cannot go through the relay, so only a worker with its own account fits. */
  needs: { browser: boolean; role: string; ownAccount?: boolean };
  /** The line and the bytes after it; emptied once handed over. */
  payload: Buffer[];
  holder?: Joined;
  takenAt?: number;
  renewedAt?: number;
  /** An answer is being taken in: the lease no longer expires, and a second answer is refused. */
  delivering?: boolean;
  /** The task's end, once: a later call finds the lease gone. */
  settle: (r: TaskResult | "fallback") => void;
  /** What the hub does with a worker's answer. */
  accept: (out: TaskOutput, w: Joined) => Promise<TaskResult>;
  /** A worker took it. */
  taken: (w: Joined) => void;
  /** It renewed its lease. */
  beat: () => void;
}

/** Why a task waits for a joined worker: every one is busy, or the free ones lack a browser, the role or the account. */
export type HeldBy = "busy" | "no-browser" | "no-role" | "no-account";

export type PollAnswer =
  | { offer: { lease: string; task: string; leaseMs: number; body: Buffer } }
  | { leave: true }
  | { gone: true }
  | null;

export interface JoinBoard {
  /**
   * `machine.org`: the organization of the migration it joins, `null` for none. Its own account is kept only on
   * `null`: undefined (a caller that did not say) refuses it, as an organization does.
   */
  join(
    machine: { id: string; roles?: string[]; org?: string | null },
    dir: string,
    caps: JoinCaps,
  ): { worker: string; leaseMs: number; ownAccount?: { accepted: boolean; reason?: string } };
  poll(machine: string, worker: string, waitMs: number, signal?: AbortSignal): Promise<PollAnswer>;
  renew(machine: string, worker: string, lease: string): "ok" | "gone";
  /** `dir`: the migration the answer came for, where a refused one is said. */
  deliver(
    machine: string,
    worker: string,
    lease: string,
    out: TaskOutput,
    dir: string,
  ): Promise<{ accepted: boolean; reason?: string }>;
  leave(machine: string, worker: string): boolean;
  /** The screen's button: `after` its current tasks, or `now` (they go back to the queue). */
  remove(dir: string, worker: string, when: "after" | "now"): boolean;
  view(dir: string): { workers: JoinedView[]; queued: number };
  /** Where a relay call of a live lease goes, or null. */
  relayOf(lease: string): string | null;
  setRelay(lease: string, url: string): void;
  /** Its own account hit its usage limit: until `resetAt` (or the usual window) no agent task that needs it goes to it. */
  rest(worker: string, resetAt?: string): void;
  /** Whether a live worker of `dir` could take a task that needs this. */
  canServe(dir: string, needs: Offer["needs"]): boolean;
  /**
   * What would hold a task that needs this in the queue right now, or undefined when a free worker could take it (it
   * waits only for that worker's next poll). Read as the task is offered: the reason may change while it waits.
   */
  heldBy(dir: string, needs: Offer["needs"]): HeldBy | undefined;
  enqueue(o: Omit<Offer, "settle" | "lease"> & { lease: string }): Promise<TaskResult | "fallback">;
  /** Ends a lease the loop gave up on (its signal), as `aborted`. */
  drop(lease: string, why: string): void;
  close(): void;
}

/** Caps on what one call carries in. The answer's is its line's: a container's stdout cap. */
export const JOIN_BODY = 16 << 10;
export const SMALL_BODY = 4 << 10;
/** Two given-back files, the result's text and the commits in base64, with room for the JSON around them. */
export const DELIVER_BODY = 3 * GIVEN_CAP + Math.ceil((COMMITS_CAP * 4) / 3) + (1 << 20);
/** The longest a poll is held open: under the usual 30 s or 60 s a proxy in between allows an idle answer. */
export const POLL_WAIT_MAX_MS = 25_000;
const MAX_WORKERS_PER_DIR = 32;
const MAX_PARALLEL = 16;
/** A reset further out than this is not believed: a week and a day, as the account pool caps one. */
const MAX_REST_MS = 8 * 24 * 3_600_000;

/**
 * Why a subscription login may not serve this migration, or null. Its terms are one person's: a worker's own login
 * never runs an organization's work, the hub's operator's own included, whoever offered it.
 */
export const OWN_ACCOUNT_REFUSED =
  "this migration belongs to an organization, and a computer's own subscription login never serves an organization's work: this worker takes commands here, and agents only through the hub's relay";

const now = () => Date.now();

export function createJoinBoard(o: { leaseMs?: number } = {}): JoinBoard {
  const leaseMs = o.leaseMs ?? CLAIM_TTL_MS;
  const workers = new Map<string, Joined>();
  const offers: Offer[] = [];
  const leases = new Map<string, Offer>();
  const relays = new Map<string, string>();

  const wakeAll = (dir: string) => {
    for (const w of workers.values()) if (w.dir === dir) for (const f of w.wake) f();
  };
  const fits = (w: Joined, needs: Offer["needs"]) =>
    !w.leaving &&
    (!needs.ownAccount || (!!w.caps.ownAccount && !((w.restUntil ?? 0) > now()))) &&
    (!needs.browser || w.caps.browser) &&
    (!w.caps.roles.length || w.caps.roles.includes(needs.role));
  const mine = (machine: string, worker: string) => {
    const w = workers.get(worker);
    if (!w || w.machine !== machine) return null;
    w.seenAt = now();
    return w;
  };
  /** The lease ends: the task's run gets `r`, the worker loses it, and its relay grant dies (`settle`'s own `finally`). */
  const end = (off: Offer, r: TaskResult | "fallback") => {
    if (!leases.has(off.lease) && !offers.includes(off)) return;
    leases.delete(off.lease);
    relays.delete(off.lease);
    const at = offers.indexOf(off);
    if (at >= 0) offers.splice(at, 1);
    off.holder?.held.delete(off.lease);
    if (off.holder) for (const f of off.holder.wake) f();
    off.settle(r);
  };
  const gone = (w: Joined, why: string) => {
    for (const off of [...w.held.values()]) end(off, { status: "lost", reason: why });
    workers.delete(w.id);
    for (const f of w.wake) f();
    emitEvent(w.dir, "worker-left", { worker: labelOf(w), why });
    orphans();
  };
  /** A task waiting for a worker that no longer exists, or is leaving, goes to the hub's own. */
  const orphans = () => {
    for (const off of [...offers])
      if (!off.holder && !board.canServe(off.dir, off.needs)) end(off, "fallback");
  };

  const sweep = setInterval(
    () => {
      const t = now();
      for (const off of [...leases.values()])
        if (off.holder && !off.delivering && t - (off.renewedAt ?? t) > leaseMs)
          end(off, {
            status: "lost",
            reason: `the worker ${labelOf(off.holder)} stopped answering`,
          });
      for (const w of [...workers.values()])
        if (t - w.seenAt > leaseMs && !w.held.size) gone(w, "it stopped answering");
    },
    Math.max(50, Math.min(5_000, leaseMs / 4)),
  );
  sweep.unref();

  const board: JoinBoard = {
    join(machine, dir, caps) {
      const d = resolve(dir);
      if ([...workers.values()].filter((w) => w.dir === d).length >= MAX_WORKERS_PER_DIR)
        throw new Error(`a migration takes at most ${MAX_WORKERS_PER_DIR} joined workers`);
      // The machine's own scope is the hub's: a role it may not ask for, it does not take.
      const scope = machine.roles?.length ? machine.roles : null;
      const roles = scope
        ? caps.roles.length
          ? caps.roles.filter((r) => scope.includes(r))
          : scope
        : caps.roles;
      if (scope && !roles.length)
        throw new Error("this machine's credential takes none of the roles the worker offers");
      // Here and not only on the worker: the worker is somebody else's process, and it is the hub that routes.
      const own = caps.ownAccount === true && machine.org === null;
      const w: Joined = {
        id: randomBytes(6).toString("hex"),
        machine: machine.id,
        dir: d,
        caps: {
          ...caps,
          roles,
          parallel: Math.max(1, Math.min(MAX_PARALLEL, caps.parallel)),
          ownAccount: own,
        },
        joinedAt: now(),
        seenAt: now(),
        leaving: null,
        held: new Map(),
        wake: new Set(),
      };
      workers.set(w.id, w);
      emitEvent(d, "worker-joined", {
        worker: labelOf(w),
        name: caps.name,
        memoryGB: caps.memoryGB,
        cpus: caps.cpus,
        browser: caps.browser,
        roles,
        parallel: w.caps.parallel,
        account: own ? "own" : "hub",
        ...(caps.ownAccount && !own ? { ownAccountRefused: OWN_ACCOUNT_REFUSED } : {}),
      });
      return {
        worker: w.id,
        leaseMs,
        ...(caps.ownAccount
          ? {
              ownAccount: own
                ? { accepted: true }
                : { accepted: false, reason: OWN_ACCOUNT_REFUSED },
            }
          : {}),
      };
    },

    async poll(machine, worker, waitMs, signal) {
      const until = now() + Math.max(0, Math.min(POLL_WAIT_MAX_MS, waitMs));
      for (;;) {
        const w = mine(machine, worker);
        if (!w) return { gone: true };
        if (w.leaving) {
          if (w.held.size) return null;
          gone(w, `removed (${w.leaving})`);
          return { leave: true };
        }
        if (w.held.size < w.caps.parallel) {
          const off = offers.find((x) => !x.holder && x.dir === w.dir && fits(w, x.needs));
          if (off) {
            offers.splice(offers.indexOf(off), 1);
            off.holder = w;
            off.takenAt = off.renewedAt = now();
            w.held.set(off.lease, off);
            leases.set(off.lease, off);
            off.taken(w);
            const body = Buffer.concat(off.payload);
            off.payload = [];
            return { offer: { lease: off.lease, task: off.task.id, leaseMs, body } };
          }
        }
        const left = until - now();
        if (left <= 0 || signal?.aborted) return null;
        const waits = w.wake;
        await new Promise<void>((done) => {
          const timer = setTimeout(wake, left);
          function wake() {
            clearTimeout(timer);
            waits.delete(wake);
            signal?.removeEventListener("abort", wake);
            done();
          }
          waits.add(wake);
          signal?.addEventListener("abort", wake, { once: true });
        });
      }
    },

    renew(machine, worker, lease) {
      const w = mine(machine, worker);
      const off = leases.get(lease);
      if (!w || !off || off.holder !== w) return "gone";
      off.renewedAt = now();
      off.beat();
      return "ok";
    },

    async deliver(machine, worker, lease, out, dir) {
      const w = mine(machine, worker);
      const off = leases.get(lease);
      // A late answer: the lease was lost, given back or stopped, or the worker was given up on. It changes nothing,
      // and is said: a worker that keeps losing its tasks is worth a look.
      if (!w || !off || off.holder !== w || off.delivering || w.dir !== resolve(dir)) {
        emitEvent(resolve(dir), "worker-answer-refused", {
          worker: labelOf({ id: worker }),
          task: off?.dir === resolve(dir) ? off.task.id : undefined,
          reason: !w ? "the worker was given up on" : "the lease ended",
        });
        return { accepted: false, reason: "this lease has ended: the answer is not taken" };
      }
      off.delivering = true;
      // Landing its commits can take a while: the loop that lent the task hears from it meanwhile.
      const still = setInterval(() => off.beat(), 1_000);
      let r: TaskResult;
      try {
        r = await off.accept(out, w);
      } catch (e) {
        r = {
          status: "failed",
          reason: `the hub could not take the answer in: ${(e as Error).message}`,
        };
      } finally {
        clearInterval(still);
      }
      end(off, r);
      return { accepted: true };
    },

    leave(machine, worker) {
      const w = mine(machine, worker);
      if (!w) return false;
      gone(w, "it left");
      return true;
    },

    remove(dir, worker, when) {
      const w = workers.get(worker);
      if (!w || w.dir !== resolve(dir)) return false;
      w.leaving = when;
      if (when === "now") gone(w, "removed now");
      else {
        for (const f of w.wake) f();
        orphans();
      }
      return true;
    },

    view(dir) {
      const d = resolve(dir);
      const iso = (t: number) => new Date(t).toISOString();
      return {
        workers: [...workers.values()]
          .filter((w) => w.dir === d)
          .map((w) => ({
            id: w.id,
            name: w.caps.name,
            memoryGB: w.caps.memoryGB,
            cpus: w.caps.cpus,
            browser: w.caps.browser,
            roles: w.caps.roles,
            parallel: w.caps.parallel,
            joinedAt: iso(w.joinedAt),
            seenAt: iso(w.seenAt),
            leaving: w.leaving,
            account: w.caps.ownAccount ? ("own" as const) : ("hub" as const),
            ...((w.restUntil ?? 0) > now() ? { limitedUntil: iso(w.restUntil as number) } : {}),
            tasks: [...w.held.values()].map((off) => {
              const job = off.task.job;
              const agent = "argv" in job ? undefined : job;
              return {
                task: off.task.id,
                role: off.needs.role,
                card: agent?.task?.card,
                page: agent?.task?.page,
                since: iso(off.takenAt ?? now()),
              };
            }),
          })),
        queued: offers.filter((x) => x.dir === d).length,
      };
    },

    rest(worker, resetAt) {
      const w = workers.get(worker);
      if (!w) return;
      const t = now();
      const at = resetAt ? Date.parse(resetAt) : Number.NaN;
      w.restUntil =
        Number.isFinite(at) && at > t ? Math.min(at, t + MAX_REST_MS) : t + DEFAULT_WINDOW_MS;
      emitEvent(w.dir, "worker-account-limited", {
        worker: labelOf(w),
        until: new Date(w.restUntil).toISOString(),
      });
      // A task waiting for its account goes to another worker's, or to the hub's own.
      orphans();
    },

    relayOf: (lease) => relays.get(lease) ?? null,
    setRelay: (lease, url) => void relays.set(lease, url),

    canServe(dir, needs) {
      const d = resolve(dir);
      return [...workers.values()].some((w) => w.dir === d && fits(w, needs));
    },

    heldBy(dir, needs) {
      const d = resolve(dir);
      const free = [...workers.values()].filter(
        (w) => w.dir === d && !w.leaving && w.held.size < w.caps.parallel,
      );
      if (free.some((w) => fits(w, needs))) return undefined;
      if (!free.length) return "busy";
      const role = free.filter((w) => !w.caps.roles.length || w.caps.roles.includes(needs.role));
      if (!role.length) return "no-role";
      return needs.browser && !role.some((w) => w.caps.browser) ? "no-browser" : "no-account";
    },

    enqueue(o) {
      return new Promise((done) => {
        let settled = false;
        const off: Offer = {
          ...o,
          settle: (r) => {
            if (settled) return;
            settled = true;
            done(r);
          },
        };
        // Its payload took a while to build: the worker that could take it may have left meanwhile.
        if (!board.canServe(off.dir, off.needs)) return off.settle("fallback");
        offers.push(off);
        wakeAll(off.dir);
      });
    },

    drop(lease, why) {
      const off = leases.get(lease) ?? offers.find((x) => x.lease === lease);
      if (off && !off.delivering) end(off, { status: "aborted", reason: why });
    },

    close() {
      clearInterval(sweep);
      for (const w of [...workers.values()]) gone(w, "the hub stopped");
      for (const off of [...offers]) end(off, "fallback");
    },
  };
  return board;
}

/** The hub's one board: its routes and every loop it runs find each other here. */
export const joinBoard = createJoinBoard();

/**
 * Whether a task needs a browser. An agent with a shell can run `parity`, which starts Chromium, and one with a
 * Playwright tool drives one: both do. A command does when it names a browser or parity. Read generously: a task sent
 * to a worker without a browser fails there, one kept here only waits.
 */
export function needsOf(t: WorkerTask): Offer["needs"] {
  if ("argv" in t.job) {
    const line = [...(t.job.setup ?? []), ...t.job.argv].join(" ");
    return {
      browser: /playwright|puppeteer|chrom|parity|e2e|lighthouse/i.test(line),
      role: "command",
    };
  }
  let tools: string[] = [];
  try {
    tools = loadAgent(t.job.agent).tools;
  } catch {
    /* an agent this build does not know: the dispatch says why; here it counts as needing everything */
    return { browser: true, role: t.job.agent };
  }
  return { browser: tools.some((x) => x === "Bash" || /playwright/i.test(x)), role: t.job.agent };
}

/**
 * The commits a joined worker gave back, on the task's branch at the remote. Fetched from the bundle as from a
 * stranger's repository: no hooks (`git` runs every command so), the bundle's one ref of the task's branch into a ref
 * of the hub's own, then pushed as the local worker's dispatch pushes: never to the base, never forced. Returns why
 * not, or null.
 */
export async function landCommits(
  o: { dir: string; repoDir: string; pollMs?: number },
  branch: string,
  lease: string,
  b64: string,
): Promise<string | null> {
  const bytes = Buffer.from(b64, "base64");
  if (bytes.length > COMMITS_CAP) return `its commits are over ${COMMITS_CAP >> 20} MB as a bundle`;
  const tmp = mkdtempSync(join(tmpdir(), "parity-joined-"));
  const file = join(tmp, "commits.bundle");
  const ref = `refs/parity/joined/${lease}`;
  try {
    writeFileSync(file, bytes);
    return await fileLocked(
      join(o.dir, "worktrees", "git.lock"),
      new AbortController().signal,
      async () => {
        const to = await pushableTo(o.repoDir, branch, targetBranch(o.dir));
        if (!to.length)
          return `${branch} may not be pushed: it is a default branch, or no remote's default is known`;
        const got = await git(
          o.repoDir,
          [
            "fetch",
            "-q",
            "--no-tags",
            "--no-write-fetch-head",
            file,
            `+refs/heads/${branch}:${ref}`,
          ],
          120_000,
        );
        if (!got.ok) return `git fetch of its bundle: ${got.err}`;
        const remote = to.includes("origin") ? "origin" : (to[0] as string);
        const pushed = await git(
          o.repoDir,
          [
            "push",
            "--no-verify",
            "--no-follow-tags",
            "--recurse-submodules=no",
            remote,
            `${ref}:refs/heads/${branch}`,
          ],
          120_000,
        );
        return pushed.ok ? null : `git push: ${pushed.err}`;
      },
      o.pollMs,
    );
  } finally {
    await git(o.repoDir, ["update-ref", "-d", ref]);
    rmSync(tmp, { recursive: true, force: true });
  }
}

const STATUSES = new Set(["done", "failed", "limited", "parked", "aborted", "lost"]);

/** A worker's result, as far as the hub believes it: a known status, text that fits. */
function believed(r: unknown): TaskResult {
  const x = (r && typeof r === "object" ? r : {}) as Record<string, unknown>;
  if (typeof x.status !== "string" || !STATUSES.has(x.status))
    return { status: "failed", reason: "the worker's result has no known status" };
  const text = (v: unknown) => (typeof v === "string" ? v.slice(-GIVEN_CAP / 4) : undefined);
  return { ...(x as unknown as TaskResult), output: text(x.output), reason: text(x.reason) };
}

export interface JoinedWorkerOptions
  extends Pick<LocalWorkerOptions, "dir" | "repoDir" | "credential" | "tools"> {
  /** The hub's own worker: it takes what no joined worker can. */
  own: Worker;
  board?: JoinBoard;
  beatMs?: number;
  pollMs?: number;
}

/**
 * The `Worker` a loop gets when workers may join: a task goes to a joined worker of its migration that can take it, and
 * to the hub's own worker when none is joined, none can take that role, or the task cannot be handed over (an agent
 * whose credential is not an API key, a brief that cannot leave the machine). The hub's own keeps working beside them.
 */
export function joinedWorker(o: JoinedWorkerOptions): Worker {
  const board = o.board ?? joinBoard;
  const dir = resolve(o.dir);
  let relay: Promise<Relay> | undefined;
  /** One relay per loop, on loopback: the hub's server is the only way in (`/api/worker/relay/<lease>`). */
  const relayFor = (key: { apiKey: string; upstream: string }) => {
    relay ??= startRelay({
      host: "127.0.0.1",
      allow: (a) => /^(::ffff:)?127\./.test(a) || a === "::1",
      ...key,
    });
    return relay;
  };

  async function remote(
    t: WorkerTask,
    lease: { signal: AbortSignal; beat(): void },
    needs: Offer["needs"],
  ) {
    let payload: TaskPayload;
    try {
      payload = await taskInput(o, t, true, needs.ownAccount);
    } catch (e) {
      emitEvent(dir, "worker-kept-here", { id: t.id, reason: (e as Error).message.slice(0, 300) });
      return "fallback" as const;
    }
    const id = randomBytes(16).toString("hex");
    /** Whose account its agent ran on, in its events: a worker's own is not the hub's money, and a reader can tell. */
    const account = "argv" in t.job ? {} : { account: needs.ownAccount ? "worker" : "hub" };
    let revoke = () => {};
    let spent: (() => ReturnType<ReturnType<Relay["issue"]>["spent"]>) | undefined;
    if (payload.key && payload.limits) {
      const r = await relayFor(payload.key);
      const grant = r.issue(TASK_MAX_MS, payload.limits);
      revoke = grant.revoke;
      spent = grant.spent;
      board.setRelay(id, r.url);
      payload.input.claude = {
        ANTHROPIC_BASE_URL: `/api/worker/relay/${id}`,
        ANTHROPIC_AUTH_TOKEN: grant.token,
      };
    }
    payload.input.ttlMs = TASK_MAX_MS;
    let close: ((result: string) => void) | undefined;
    let r: TaskResult | "fallback" = { status: "failed", reason: "it ended without a result" };
    // Its wait in the queue, from the offer to a worker taking it (or to its end when none did), with what held it.
    const held = board.heldBy(dir, needs);
    const offered = performance.now();
    let waited = false;
    const wait = (result: string, about = taskAbout(t, {})) => {
      if (waited) return;
      waited = true;
      spanLine(dir, "wait:worker", performance.now() - offered, { ...about, name: held, result });
    };
    /** When it was taken, on both clocks: the window its worker's own pieces are placed in. */
    let taken: { mono: number; wall: number; about: ReturnType<typeof taskAbout> } | undefined;
    const hubBeat = setInterval(() => lease.beat(), o.beatMs ?? CLAIM_RENEW_MS);
    const onAbort = () => board.drop(id, "the loop stopped it");
    lease.signal.addEventListener("abort", onAbort, { once: true });
    try {
      r = await board.enqueue({
        lease: id,
        dir,
        task: t,
        needs,
        payload: [Buffer.from(`${JSON.stringify(payload.input)}\n`), ...(payload.bundle ?? [])],
        // Taken: from here on only the worker beats for it, and the span is of its time there.
        taken: (w) => {
          clearInterval(hubBeat);
          lease.beat();
          const { memoryGB, cpus } = w.caps;
          const about = taskAbout(t, { worker: labelOf(w), workerKind: "joined", memoryGB, cpus });
          wait("ok", about);
          close = openSpan(dir, TASK, about);
          // After its start is written: what is placed from here falls inside the task's span.
          taken = { mono: performance.now(), wall: Date.now(), about };
          emitEvent(dir, "worker-task-start", {
            id: t.id,
            worker: labelOf(w),
            workerKind: "joined",
            ...account,
          });
        },
        beat: () => lease.beat(),
        accept: async (out, w) => {
          const by = { worker: labelOf(w), workerKind: "joined" };
          let result = believed(out?.result);
          // Its own account is out, not the hub's: that worker rests, and `run` hands the task to another.
          if (needs.ownAccount && result.status === "limited" && result.limit === "usage")
            board.rest(w.id, result.resetAt);
          // The commits first: a fix that did not reach the remote is not done, whatever its own line says.
          if (typeof out?.commits === "string" && t.write && t.branch) {
            const why = await landCommits(o, t.branch, id, out.commits);
            if (why) result = { status: "failed", reason: `its commits did not land: ${why}` };
          }
          const forged = takeBack(
            dir,
            t,
            { ...out, result },
            payload.ship?.back,
            payload.ship?.unmap,
            by,
          );
          if (forged)
            result = { status: "failed", reason: forged.replace("its container", "the worker") };
          const spans = forged ? undefined : keepPieces(out?.files?.["events.jsonl"]);
          emitEvent(dir, "worker-task", {
            id: t.id,
            ...by,
            ...account,
            status: result.status,
            ...spans,
          });
          return result;
        },
      });
      return r;
    } finally {
      clearInterval(hubBeat);
      lease.signal.removeEventListener("abort", onAbort);
      revoke();
      const s = spent?.();
      if (s && (s.calls || s.refused.length))
        emitEvent(dir, "model-relay-usage", {
          id: t.id,
          agent: "agent" in t.job ? t.job.agent : undefined,
          ...s,
          usd: Math.round(s.usd * 1e4) / 1e4,
          maxUsd: payload.limits?.maxUsd,
        });
      wait(r === "fallback" ? "fallback" : r.status);
      close?.(r === "fallback" ? "fallback" : spanResult(r));
    }

    /**
     * Its worker's own checkout, install and command spans (`piecesOf`), into the run's record under this task and
     * worker. That machine's clock is not believed: they are laid end to end from the moment the hub handed the task
     * over, each cut to what is left of the time the hub itself saw go by, so none is longer than the task, none falls
     * outside its span, and a worker that claims more than it had loses the excess. What was not kept is counted.
     */
    function keepPieces(text: unknown): { spans: number; spansRefused?: number } | undefined {
      if (!taken) return undefined;
      const { pieces, refused } = piecesOf(typeof text === "string" ? text : "", t.id);
      // The monotonic clock bounds it; the wall clock too, which the task's span is closed on next.
      // Whole milliseconds: a line rounds its length and cuts its end, and a fraction would start a piece 1 ms early.
      const room = Math.floor(Math.min(performance.now() - taken.mono, Date.now() - taken.wall));
      let at = 0;
      let kept = 0;
      let cut = 0;
      for (const p of pieces) {
        const ms = Math.max(0, Math.min(p.ms, room - at));
        if (ms < p.ms) cut++;
        if (ms === 0 && p.ms > 0) continue;
        at += ms;
        spanLine(
          dir,
          p.kind,
          ms,
          { ...taken.about, result: p.result, cache: p.cache },
          taken.wall + at,
        );
        kept++;
      }
      return { spans: kept, ...(refused + cut ? { spansRefused: refused + cut } : {}) };
    }
  }

  return {
    async run(t, lease) {
      const needs = needsOf(t);
      // The relay first: the hub's credential is the one the migration runs on, under its money and its models. A
      // worker's own account serves only an agent the relay cannot carry (the hub on a subscription login).
      if ("argv" in t.job || !("error" in modelKey(o.credential))) {
        if (!board.canServe(dir, needs)) return o.own.run(t, lease);
        const r = await remote(t, lease, needs);
        return r === "fallback" ? o.own.run(t, lease) : r;
      }
      // Its own account out is that worker's limit, not the run's: the loops pause a whole run on `limited`, so it never
      // reaches them from here. The worker rests (`accept`), and the task goes to another, or to the hub's own.
      const mine = { ...needs, ownAccount: true };
      for (let tries = 0; tries < MAX_WORKERS_PER_DIR && board.canServe(dir, mine); tries++) {
        const r = await remote(t, lease, mine);
        if (r === "fallback") break;
        if (r.status !== "limited" || r.limit !== "usage" || lease.signal.aborted) return r;
      }
      return o.own.run(t, lease);
    },
    async close() {
      const kept = await o.own.close();
      await (await relay?.catch(() => undefined))?.close();
      relay = undefined;
      return kept;
    },
  };
}
