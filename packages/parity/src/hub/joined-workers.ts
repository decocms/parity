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
import { AsyncLocalStorage } from "node:async_hooks";
import { randomBytes } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { DEFAULT_WINDOW_MS } from "../agent-runtime/token-pool.mjs";
import { type CapacityInputs, capacityExitCode, decideCapacity } from "../commands/capacity.ts";
import { emitEvent } from "../events.ts";
import { CLAIM_RENEW_MS, CLAIM_TTL_MS } from "../migrate/plan.ts";
import type { OrgCredential } from "../server/hub-accounts.ts";
import { TASK, openSpan, spanLine } from "../timeline/spans.ts";
import { COMMITS_CAP, GIVEN_CAP } from "./container-brief.ts";
import {
  TASK_MAX_MS,
  type TaskPayload,
  fileLocked,
  modelKey,
  taskInput,
} from "./container-worker.ts";
import { readJson } from "./data.ts";
import { git, pushableTo, targetBranch } from "./dispatch-git.ts";
import { loadAgent } from "./dispatch.ts";
import {
  type Elsewhere,
  type MachineState,
  agentsOnHub,
  countOnHub,
  limitsOf,
  machineState,
} from "./machines.ts";
import { type Relay, startRelay } from "./model-relay.ts";
import { type TaskOutput, piecesOf, takeBack } from "./worker-task.ts";
import {
  type LocalWorkerOptions,
  type TaskLease,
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
  /** Tasks at once, when whoever started it said (`--parallel`). */
  parallel?: number;
  version?: string;
  /**
   * It runs agents on the login of its own machine (`--own-account`). The hub receives that it does, and nothing of
   * the login: it stays on the worker. Kept only where `join` says it may be.
   */
  ownAccount?: boolean;
  /** It knows how to run an agent on a login the hub lends with the task. One of an older version would not. */
  takesLent?: boolean;
  /** What it measured, sent again with every poll: the hub judges it, by that machine's mode. Absent = unknown. */
  room?: CapacityInputs;
  /**
   * The package managers on its PATH, and whether Claude Code's sandbox starts there (`toolsHere`). Absent = an older
   * worker that did not say: it is sent what it was sent before, never held back on a guess.
   */
  packageManagers?: string[];
  sandbox?: boolean;
}

/** A task a worker took, as the screen shows it. */
interface HeldView {
  task: string;
  role: string;
  card?: string;
  page?: string;
  since: string;
}

export interface JoinedView extends Partial<MachineState> {
  id: string;
  /** Its machine credential's id: what the Máquinas screen sets a mode for. */
  machine: string;
  name: string;
  memoryGB?: number;
  cpus?: number;
  browser: boolean;
  roles: string[];
  /** Tasks at once, by its mode and its maximum. */
  parallel: number;
  /** Tasks it runs now, for every migration it joined. */
  running: number;
  /** It missed its calls: its last reading is old, and nobody counts it. */
  silent?: true;
  limits: MachineState["limits"];
  joinedAt: string;
  seenAt: string;
  leaving: "after" | "now" | null;
  /** Whose model account its agents run on: its own (`--own-account`), or the hub's through the relay. */
  account: "own" | "hub";
  /** Its own account hit its usage limit: no agent task goes to it until then. */
  limitedUntil?: string;
  tasks: HeldView[];
  /** It takes no agent: the hub's credential cannot be lent, and it brought no account of its own. */
  commandsOnly?: true;
  /** What it said it lacks for this migration's tasks, so the screen says why it is not sent them (`lacking`). */
  lacks?: { packageManager?: string; sandbox?: true };
}

/** A computer that stopped answering and was given up on: said until it joins again, never counted. */
export interface LostView {
  machine: string;
  name: string;
  silent: true;
  seenAt: string;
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
  /** What it last measured, and how many tasks it took since: those are not in that reading. */
  room?: CapacityInputs;
  takenSince: number;
  /** A poll of it is open: it would take a task at once. */
  polling: number;
  held: Map<string, Offer>;
  wake: Set<() => void>;
}

/** An account of the hub's in use by a task elsewhere. */
type Lent = Extract<OrgCredential, { label: string }>;

/** What the screen and the events call a worker: never its host name, which it did not give. */
const labelOf = (w: Pick<Joined, "id">) => `joined-${w.id}`;

interface Offer {
  lease: string;
  dir: string;
  task: WorkerTask;
  /**
   * For an agent whose credential cannot go through the relay (a subscription login). `lent`: the hub sends the login
   * with the task, to a worker that may have it. `ownAccount`: only a worker with its own account fits.
   */
  needs: Needs;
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

interface Needs {
  browser: boolean;
  role: string;
  ownAccount?: boolean;
  lent?: boolean;
  /** The migration's package manager: a task that installs, builds or runs its gates (`toolsOf`). */
  packageManager?: string;
  /** Claude Code's sandbox: an agent whose login is in its process (lent or own) runs its shell in it. */
  sandbox?: boolean;
}

/** Why a task waits for a joined worker: every one is busy, or the free ones lack a browser, the role, the account or a tool. */
export type HeldBy = "busy" | "no-browser" | "no-role" | "no-account" | "no-tools";

/**
 * What a task needs that a computer said it does not have. One that said nothing lacks nothing: an older worker is
 * routed as before. A task sent to a computer without its package manager or sandbox fails there, after its brief and
 * its code went across; kept, it runs on another computer or on the hub's.
 */
export function lacking(
  caps: Pick<JoinCaps, "packageManagers" | "sandbox">,
  needs: Pick<Needs, "packageManager" | "sandbox">,
): { packageManager?: string; sandbox?: true } {
  return {
    ...(needs.packageManager &&
    caps.packageManagers &&
    !caps.packageManagers.includes(needs.packageManager)
      ? { packageManager: needs.packageManager }
      : {}),
    ...(needs.sandbox && caps.sandbox === false ? { sandbox: true as const } : {}),
  };
}
const lacksAny = (l: ReturnType<typeof lacking>) => !!(l.packageManager || l.sandbox);

/** `full`: it has no room for one more; it measures again and asks again. */
export type PollAnswer =
  | { full: true }
  | { offer: { lease: string; task: string; leaseMs: number; body: Buffer } }
  | { leave: true }
  | { gone: true }
  | null;

export interface JoinBoard {
  /**
   * `machine.org`: the organization of the migration it joins, `null` for none. Its own account is kept on `null`,
   * and on an organization only with `subscription`: the operator's setting lets that one work on a subscription
   * (`--subscription-org`). Undefined (a caller that did not say) refuses it.
   */
  join(
    machine: { id: string; roles?: string[]; org?: string | null; subscription?: boolean },
    dir: string,
    caps: JoinCaps,
  ): { worker: string; leaseMs: number; ownAccount?: { accepted: boolean; reason?: string } };
  /** `room`: its capacity as it asks. */
  poll(
    machine: string,
    worker: string,
    waitMs: number,
    signal?: AbortSignal,
    room?: CapacityInputs,
  ): Promise<PollAnswer>;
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
  /** `own`: what the hub's own worker runs beside them. */
  view(dir: string): { workers: JoinedView[]; queued: number; own: HeldView[] };
  /** The computers that serve one migration, or any: each once, with the ones that stopped answering. */
  machines(dir?: string): Array<JoinedView | LostView>;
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
  /**
   * How many more tasks that need this the joined workers can take now, less those already on their way to them:
   * `total` of all, `best` of the one with the most room.
   */
  free(dir: string, needs: Offer["needs"]): { total: number; best: number };
  /** A task on its way to a joined worker, before its offer: it takes room from now on. Returns its release. */
  reserve(dir: string, needs: Offer["needs"]): () => void;
  /** A task the hub's own worker runs. Returns its release. */
  onHub(dir: string, t: WorkerTask): () => void;
  /** Agents given a computer, and what the joined ones run at once together; null when none is joined. */
  load(dir: string): { ceiling: number; placed: Elsewhere["placed"] } | null;
  /** Whether the hub's credential can be lent through the relay: said by the loop's worker, for the screen. */
  lendable(dir: string, yes: boolean): void;
  /** Gives back an offer nobody took, so its loop places it again. */
  recall(lease: string): void;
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
/** A reset further out than this is not believed: a week and a day, as the account pool caps one. */
const MAX_REST_MS = 8 * 24 * 3_600_000;

/**
 * Why a subscription login may not serve this migration. Its terms are one person's: a worker's own login runs no
 * organization's work, except the one organization the hub's operator named for it (`--subscription-org`), the same
 * that may add a subscription to the hub itself.
 */
export const OWN_ACCOUNT_REFUSED =
  "this migration belongs to an organization, and a computer's own subscription login never serves an organization's work unless the hub's operator allowed it for that one (--subscription-org): this worker takes commands here, and agents only through the hub's relay";

const now = () => Date.now();
const SILENT = "it stopped answering";

export function createJoinBoard(o: { leaseMs?: number } = {}): JoinBoard {
  const leaseMs = o.leaseMs ?? CLAIM_TTL_MS;
  const workers = new Map<string, Joined>();
  const offers: Offer[] = [];
  const leases = new Map<string, Offer>();
  const relays = new Map<string, string>();
  const reserved = new Set<Pick<Offer, "dir" | "needs">>();
  const own = new Set<{ dir: string; view: HeldView }>();
  const unlendable = new Set<string>();
  const lost = new Map<string, LostView & { dir: string }>();

  /** One computer may have joined two migrations: it is still one. */
  const same = (a: Joined, b: Joined) => a.machine === b.machine && a.caps.name === b.caps.name;
  const running = (w: Joined) =>
    [...workers.values()].reduce((n, x) => n + (same(x, w) ? x.held.size : 0), 0);
  const limits = (w: Joined) =>
    limitsOf(
      w.machine,
      { cores: w.room?.cores ?? w.caps.cpus, totalGB: w.room?.totalGB ?? w.caps.memoryGB },
      w.caps.parallel,
    );
  /** It missed its calls (a poll is held well under this, a task renews every quarter of it): it may be gone. */
  const quiet = (w: Joined) => !w.polling && now() - w.seenAt > leaseMs / 2;
  const fitsNow = (w: Joined) => (w.room ? decideCapacity(w.room, limits(w).params) : null);
  /** How many more tasks it takes now: under its ceiling, and under what it last measured. Not read is not room. */
  const spare = (w: Joined) => {
    const c = fitsNow(w);
    if (w.leaving || quiet(w) || !c || capacityExitCode(c) !== 0) return 0;
    return Math.max(0, Math.min(limits(w).max - running(w), c.slots - w.takenSince));
  };
  /**
   * An idle one takes a task whatever it measured, as an idle hub does: nothing of ours would end and free it. Not one
   * a person works on: there the new work waits for the room to come back (a reading that is missing holds it at one).
   */
  const takes = (w: Joined) =>
    spare(w) > 0 ||
    (!running(w) &&
      !w.leaving &&
      !quiet(w) &&
      (limits(w).mode === "dedicated" || (fitsNow(w)?.slots ?? 0) > 0));
  /** One with more room that could take it instead. A full one leaves it to any with room, polling now or about to. */
  const better = (w: Joined, needs: Offer["needs"]) =>
    [...workers.values()].some(
      (x) =>
        x !== w &&
        x.dir === w.dir &&
        fits(x, needs) &&
        spare(x) > spare(w) &&
        (x.polling > 0 || !spare(w)),
    );
  const heldView = (t: WorkerTask, since: number): HeldView => {
    const agent = "argv" in t.job ? undefined : t.job;
    return {
      task: t.id,
      role: agent?.agent ?? "command",
      card: agent?.task?.card,
      page: agent?.task?.page,
      since: new Date(since).toISOString(),
    };
  };

  const wakeAll = (dir: string) => {
    for (const w of workers.values()) if (w.dir === dir) for (const f of w.wake) f();
  };
  const fits = (w: Joined, needs: Offer["needs"]) =>
    !w.leaving &&
    (!needs.lent || !!w.caps.takesLent) &&
    (!needs.ownAccount || (!!w.caps.ownAccount && !((w.restUntil ?? 0) > now()))) &&
    (!needs.browser || w.caps.browser) &&
    (!w.caps.roles.length || w.caps.roles.includes(needs.role)) &&
    !lacksAny(lacking(w.caps, needs));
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
    if (why === SILENT) {
      const key = `${w.dir}\0${w.machine}\0${w.caps.name}`;
      lost.delete(key);
      if (lost.size >= 100) lost.delete(lost.keys().next().value as string);
      lost.set(key, {
        ...{ dir: w.dir, machine: w.machine, name: w.caps.name },
        ...{ silent: true as const, seenAt: new Date(w.seenAt).toISOString() },
      });
    }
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
        if (t - w.seenAt > leaseMs && !w.held.size) gone(w, SILENT);
    },
    Math.max(50, Math.min(5_000, leaseMs / 4)),
  );
  sweep.unref();

  const viewed = (w: Joined): JoinedView => {
    const iso = (t: number) => new Date(t).toISOString();
    const l = limits(w);
    // What this migration's tasks need of it: its package manager, and the sandbox an agent on a login needs.
    const lacks = lacking(w.caps, {
      packageManager: packageManagerOf(w.dir),
      sandbox: true,
    });
    return {
      id: w.id,
      machine: w.machine,
      name: w.caps.name,
      memoryGB: w.caps.memoryGB,
      cpus: w.caps.cpus,
      browser: w.caps.browser,
      roles: w.caps.roles,
      ...(w.room ? { ...machineState(l, w.room), slots: spare(w) } : { limits: l }),
      parallel: l.max,
      running: running(w),
      ...(quiet(w) ? { silent: true as const } : {}),
      joinedAt: iso(w.joinedAt),
      seenAt: iso(w.seenAt),
      leaving: w.leaving,
      account: w.caps.ownAccount && !w.caps.takesLent ? ("own" as const) : ("hub" as const),
      ...((w.restUntil ?? 0) > now() ? { limitedUntil: iso(w.restUntil as number) } : {}),
      tasks: [...w.held.values()].map((off) => heldView(off.task, off.takenAt ?? now())),
      ...(unlendable.has(w.dir) && !w.caps.ownAccount && !w.caps.takesLent
        ? { commandsOnly: true as const }
        : {}),
      ...(lacksAny(lacks) ? { lacks } : {}),
    };
  };

  /** What a poll is answered: a task it can take, or nothing once its wait is over. */
  const next = async (
    machine: string,
    worker: string,
    waitMs: number,
    signal?: AbortSignal,
  ): Promise<PollAnswer> => {
    const until = now() + Math.max(0, Math.min(POLL_WAIT_MAX_MS, waitMs));
    for (;;) {
      const w = mine(machine, worker);
      if (!w) return { gone: true };
      if (w.leaving) {
        if (w.held.size) return null;
        gone(w, `removed (${w.leaving})`);
        return { leave: true };
      }
      if (!takes(w)) return { full: true };
      if (running(w) < limits(w).max) {
        const off = offers.find(
          (x) => !x.holder && x.dir === w.dir && fits(w, x.needs) && !better(w, x.needs),
        );
        if (off) {
          offers.splice(offers.indexOf(off), 1);
          off.holder = w;
          off.takenAt = off.renewedAt = now();
          w.held.set(off.lease, off);
          w.takenSince++;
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
  };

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
      // The hub's own subscription goes to a registered machine of the one organization it may work for, and no other.
      const lent = caps.takesLent === true && !!machine.org && machine.subscription === true;
      const own =
        caps.ownAccount === true &&
        (machine.org === null || (!!machine.org && machine.subscription === true));
      const w: Joined = {
        id: randomBytes(6).toString("hex"),
        machine: machine.id,
        dir: d,
        caps: {
          ...caps,
          roles,
          ownAccount: own,
          takesLent: lent,
        },
        joinedAt: now(),
        seenAt: now(),
        leaving: null,
        room: caps.room,
        takenSince: 0,
        polling: 0,
        held: new Map(),
        wake: new Set(),
      };
      workers.set(w.id, w);
      for (const [k, x] of lost)
        if (x.machine === w.machine && x.name === caps.name) lost.delete(k);
      emitEvent(d, "worker-joined", {
        worker: labelOf(w),
        name: caps.name,
        memoryGB: caps.memoryGB,
        cpus: caps.cpus,
        browser: caps.browser,
        roles,
        ...(caps.packageManagers ? { packageManagers: caps.packageManagers } : {}),
        ...(caps.sandbox !== undefined ? { sandbox: caps.sandbox } : {}),
        parallel: limits(w).max,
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

    async poll(machine, worker, waitMs, signal, room) {
      const asks = workers.get(worker);
      if (!asks || asks.machine !== machine) return { gone: true };
      if (room) {
        asks.room = room;
        asks.takenSince = 0;
      }
      asks.polling++;
      try {
        return await next(machine, worker, waitMs, signal);
      } finally {
        asks.polling--;
        // One that left a task to this one, which went without it, looks again.
        if (offers.some((x) => x.dir === asks.dir)) wakeAll(asks.dir);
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
      return {
        workers: [...workers.values()].filter((w) => w.dir === d).map(viewed),
        queued: offers.filter((x) => x.dir === d).length,
        own: [...own].filter((x) => x.dir === d).map((x) => x.view),
      };
    },

    machines(dirIn) {
      const dir = dirIn && resolve(dirIn);
      const each: Joined[] = [];
      for (const w of workers.values())
        if ((!dir || w.dir === dir) && !each.some((x) => same(x, w))) each.push(w);
      const gone = [...lost.values()].filter(
        (x) =>
          (!dir || x.dir === dir) &&
          !each.some((w) => w.machine === x.machine && w.caps.name === x.name),
      );
      return [...each.map(viewed), ...gone.map(({ dir: _, ...x }) => x)];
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
        (w) => w.dir === d && !w.leaving && running(w) < limits(w).max && takes(w),
      );
      if (free.some((w) => fits(w, needs))) return undefined;
      if (!free.length) return "busy";
      const role = free.filter((w) => !w.caps.roles.length || w.caps.roles.includes(needs.role));
      if (!role.length) return "no-role";
      if (needs.browser && !role.some((w) => w.caps.browser)) return "no-browser";
      return role.some((w) => lacksAny(lacking(w.caps, needs))) ? "no-tools" : "no-account";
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

    free(dirIn, needs) {
      const dir = resolve(dirIn);
      const each = [...workers.values()].filter((w) => w.dir === dir && fits(w, needs)).map(spare);
      const coming = [...offers, ...reserved].filter((x) => x.dir === dir).length;
      const total = Math.max(0, each.reduce((n, x) => n + x, 0) - coming);
      return { total, best: Math.min(total, Math.max(0, ...each)) };
    },

    reserve(dir, needs) {
      const r = { dir: resolve(dir), needs };
      reserved.add(r);
      return () => void reserved.delete(r);
    },

    onHub(dir, t) {
      const r = { dir: resolve(dir), view: heldView(t, now()) };
      own.add(r);
      if (r.view.role !== "command") countOnHub(r.dir, 1);
      return () => {
        if (own.delete(r) && r.view.role !== "command") countOnHub(r.dir, -1);
      };
    },

    load(dirIn) {
      const dir = resolve(dirIn);
      const here = [...workers.values()].filter((w) => w.dir === dir);
      if (!here.length) return null;
      const agents = (xs: Array<{ role: string }>) => xs.filter((x) => x.role !== "command").length;
      return {
        ceiling: here.reduce((n, w) => n + (w.leaving ? w.held.size : limits(w).max), 0),
        placed: {
          hub: agentsOnHub(dir),
          joined:
            agents(here.flatMap((w) => [...w.held.values()].map((x) => x.needs))) +
            agents([...offers, ...reserved].filter((x) => x.dir === dir).map((x) => x.needs)),
        },
      };
    },

    lendable: (dir, yes) =>
      void (yes ? unlendable.delete(resolve(dir)) : unlendable.add(resolve(dir))),

    recall(lease) {
      const off = offers.find((x) => x.lease === lease);
      if (off) end(off, "fallback");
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
  return needsOfAgent(t.job.agent);
}
/** The package manager the migration records (`conventions.packageManager`); undefined = none yet. */
function packageManagerOf(dir: string): string | undefined {
  const pm = readJson<{ conventions?: { packageManager?: unknown } }>(join(dir, "migration.json"))
    ?.conventions?.packageManager;
  return typeof pm === "string" && /^(bun|npm|pnpm|yarn)$/.test(pm) ? pm : undefined;
}

/**
 * The tools a task needs on the computer that runs it. The package manager: a writer (it installs, builds and runs
 * the gates), or a command that names it. The sandbox: an agent whose login goes with it (`lent`, `ownAccount`); one
 * through the relay holds no credential, and the scrub is off for it (`dispatch.ts`).
 */
export function toolsOf(
  needs: Needs,
  pm: string | undefined,
  task: { command: string } | { write: boolean },
): Needs {
  const usesPm =
    pm && ("command" in task ? new RegExp(`(^|\\s|/)${pm}(\\s|$)`).test(task.command) : task.write);
  return {
    ...needs,
    ...(usesPm ? { packageManager: pm } : {}),
    ...(!("command" in task) && (needs.lent || needs.ownAccount) ? { sandbox: true } : {}),
  };
}
const shapeOf = (t: WorkerTask) =>
  "argv" in t.job
    ? { command: [...(t.job.setup ?? []), ...t.job.argv].join(" ") }
    : { write: t.write };
/** The agents that commit: each installs, builds and runs the target's gates. */
const WRITES = /^(porter|fixer|builder|fallbacker|perf-optimizer|reconciler|cms-writer)$/;

export function needsOfAgent(role: string): Offer["needs"] {
  let tools: string[] = [];
  try {
    tools = loadAgent(role).tools;
  } catch {
    /* an agent this build does not know: the dispatch says why; here it counts as needing everything */
    return { browser: true, role };
  }
  return { browser: tools.some((x) => x === "Bash" || /playwright/i.test(x)), role };
}

/**
 * A judge told to open a page the hub serves on its own loopback (`preview-run.ts`): on another computer that address
 * is another computer's. A writer's is not one: it builds its branch's preview where it runs (`taskInput`).
 */
const opensHubPage = (t: WorkerTask) =>
  !("argv" in t.job) &&
  !t.write &&
  /\bhttps?:\/\/(?:127\.0\.0\.1|localhost|\[::1\])[:/]/.test(t.job.prompt);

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
  /**
   * The hub's own machine, now: how many more agents fit, and how many it runs at once (`hubLimits`). Absent:
   * it is never preferred to a joined one.
   */
  room?: () => { slots: number; max: number };
}

/**
 * The `Worker` a loop gets when workers may join: a task goes to the computer with more room, a joined one on a tie,
 * and to the hub's own worker when none is joined, none can take that role, or the task cannot be handed over (an agent
 * whose credential is not an API key, a brief that cannot leave the machine, a page only the hub serves).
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
    // Before the first await: the loop may ask for room again while the payload is built.
    const release = board.reserve(dir, needs);
    try {
      return await offer(t, lease, needs, release);
    } finally {
      release();
    }
  }

  async function offer(
    t: WorkerTask,
    lease: { signal: AbortSignal; beat(): void },
    needs: Offer["needs"],
    release: () => void,
  ) {
    let payload: TaskPayload;
    /** The hub's account it runs on there, chosen as for an agent here: by its share, its hours and its limit. */
    let lent: Lent | undefined;
    try {
      payload = await taskInput(o, t, true, needs.ownAccount || needs.lent);
      if (needs.lent && !("argv" in t.job)) {
        const c = o.credential?.({ role: t.job.agent, model: loadAgent(t.job.agent).model });
        if (!c || "error" in c) throw new Error(c?.error ?? "no account to lend");
        lent = c;
        payload.input.ownAccount = undefined;
        // `undefined` = not to be set there, and a worker's environment has none of them: only what has a value goes.
        payload.input.lent = Object.fromEntries(
          Object.entries(c.env).filter((e): e is [string, string] => !!e[1]),
        );
      }
    } catch (e) {
      emitEvent(dir, "worker-kept-here", { id: t.id, reason: (e as Error).message.slice(0, 300) });
      return "kept" as const;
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
    let told = false;
    const hubBeat = setInterval(() => {
      lease.beat();
      // Every joined one is at work and the hub's own machine has room again: it does not wait for them.
      if (!board.heldBy(dir, needs)) return;
      if (spareHere(!("argv" in t.job)) > 0) board.recall(id);
    }, o.beatMs ?? CLAIM_RENEW_MS);
    const onAbort = () => board.drop(id, "the loop stopped it");
    lease.signal.addEventListener("abort", onAbort, { once: true });
    try {
      // Stopped while its payload was built: that signal is not heard twice, and the offer would wait for ever.
      if (lease.signal.aborted) {
        r = { status: "aborted", reason: "the loop stopped it" };
        return r;
      }
      release();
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
            // Its own events come back with its result: until then this line is all a screen has of the agent.
            ...("agent" in t.job
              ? {
                  ...t.job.task,
                  agent: `parity:${t.job.agent}`,
                  ...(w.caps.name ? { name: w.caps.name } : {}),
                }
              : {}),
          });
        },
        beat: () => lease.beat(),
        // Called from the worker's own request, whose GitHub access is the request's organization's, or none: what it
        // gives back is this run's work, and lands with the access this run started with.
        accept: AsyncLocalStorage.bind(async (out, w) => {
          const by = { worker: labelOf(w), workerKind: "joined" };
          let result = believed(out?.result);
          // Its own account is out, not the hub's: that worker rests, and `run` hands the task to another.
          if (needs.ownAccount && result.status === "limited" && result.limit === "usage")
            board.rest(w.id, result.resetAt);
          // The hub's: it rests for every machine, and `run` starts the task again on the next one.
          if (lent && result.limit === "usage") lent.limited?.(result.resetAt);
          if (lent && result.costUsd) lent.spent?.(result.costUsd, result.models);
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
          // Its agent read live production, or did not run, for want of the recording: said where a reader of the run
          // looks, never left to the worker's own terminal.
          const gm = out?.goldenMissing;
          if (gm && typeof gm === "object")
            emitEvent(dir, "worker-golden-missing", {
              id: t.id,
              ...by,
              reason: String(gm.reason).slice(0, 300),
              instead: gm.instead === "refused" ? "refused" : "live",
            });
          const spans = forged ? undefined : keepPieces(out?.files?.["events.jsonl"]);
          told = true;
          emitEvent(dir, "worker-task", {
            id: t.id,
            ...by,
            ...account,
            status: result.status,
            ...spans,
          });
          return result;
        }),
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
      // Its computer was lost or the loop stopped it: no result came, and the screens would show it running.
      if (taken && !told)
        emitEvent(dir, "worker-task", {
          id: t.id,
          ...{ worker: taken.about.worker, workerKind: "joined" },
          ...account,
          status: r === "fallback" ? "aborted" : r.status,
        });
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

  /** How many more tasks the hub's own machine takes now. An agent also counts against its ceiling. */
  function spareHere(agent: boolean): number {
    if (!o.room) return 0;
    const { slots, max } = o.room();
    return Math.max(0, agent ? Math.min(slots, max - agentsOnHub(dir)) : slots);
  }
  const here = async (t: WorkerTask, lease: TaskLease) => {
    const release = board.onHub(dir, t);
    try {
      return await o.own.run(t, lease);
    } finally {
      release();
    }
  };
  /** How an agent's model credential reaches a joined computer: the relay, else lent, else that computer's own. */
  const way = (base: Offer["needs"]): Offer["needs"] => {
    const relayed = !("error" in modelKey(o.credential));
    board.lendable(dir, relayed);
    if (relayed) return base;
    const c = o.credential?.();
    const needs = { ...base, lent: true };
    return c && "env" in c && c.env.CLAUDE_CODE_OAUTH_TOKEN && board.canServe(dir, needs)
      ? needs
      : { ...base, ownAccount: true };
  };

  return {
    elsewhere(agent) {
      const load = board.load(dir);
      if (!load) return null;
      const needs = toolsOf(way(needsOfAgent(agent)), packageManagerOf(dir), {
        write: WRITES.test(agent),
      });
      return { ...load, free: board.free(dir, needs).total };
    },
    async run(t, lease) {
      if (!board.load(dir)) return here(t, lease);
      const agent = !("argv" in t.job);
      // The relay first: the hub's credential is the one the migration runs on, under its money and its models. Then
      // the hub's subscription, lent. A worker's own account serves only an agent neither can carry.
      let stays = opensHubPage(t);
      let told = false;
      for (let tries = 0; ; ) {
        // Asked at each turn: the account of the last try may rest by now.
        const base = agent ? way(needsOf(t)) : needsOf(t);
        const needs = toolsOf(base, packageManagerOf(dir), shapeOf(t));
        // A joined computer would take it but for a tool it lacks: it runs here, and a person is told which and why,
        // once, instead of it going where it fails or waiting with nothing said.
        if (!told && !stays && !board.canServe(dir, needs) && board.canServe(dir, base)) {
          told = true;
          const what = [needs.packageManager, needs.sandbox && "Claude Code's sandbox"];
          emitEvent(dir, "worker-kept-here", {
            id: t.id,
            reason: `no joined computer has what it needs (${what.filter(Boolean).join(", ")}): it runs on the hub's`,
            needs: { packageManager: needs.packageManager, sandbox: needs.sandbox },
          });
        }
        if (!stays && tries < MAX_WORKERS_PER_DIR && board.canServe(dir, needs)) {
          const there = board.free(dir, needs).best;
          // With room nowhere a task waits for a joined one, until the hub's own has some (`recall`); one
          // marked `now` does not.
          if (spareHere(agent) <= there && (there > 0 || !t.now)) {
            tries++;
            const r = await remote(t, lease, needs);
            if (r === "kept") stays = true;
            // An account of the hub's at its limit rests there (`accept`), and the next turn takes another.
            // A worker's own account out is that worker's limit, not the run's: the loops pause a whole run on `limited`,
            // so it never reaches them from here. The worker rests (`accept`), and the task goes to another computer.
            else if (
              r !== "fallback" &&
              !(
                (needs.ownAccount || needs.lent) &&
                r.status === "limited" &&
                r.limit === "usage" &&
                !lease.signal.aborted
              )
            )
              return r;
            continue;
          }
        }
        // Admitted for a joined computer's room and back here (it left, or the brief cannot go): the hub's own ceiling
        // and capacity still hold, and the first one never waits, or it would for ever.
        if (agent && o.room && agentsOnHub(dir) > 0 && spareHere(true) < 1) {
          if (lease.signal.aborted)
            return { status: "aborted", reason: "stopped while it waited for room on the hub" };
          lease.beat();
          await delay(Math.min(5_000, o.beatMs ?? 5_000), undefined, {
            signal: lease.signal,
          }).catch(() => {});
          continue;
        }
        return here(t, lease);
      }
    },
    async close() {
      const kept = await o.own.close();
      await (await relay?.catch(() => undefined))?.close();
      relay = undefined;
      return kept;
    },
  };
}
