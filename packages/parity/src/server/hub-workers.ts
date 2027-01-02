/**
 * The hub's doors for workers on other machines (#1071, `hub/joined-workers.ts`):
 *
 *   POST /m/<migration>/api/worker/join     what it has          -> { worker, leaseMs }
 *   POST /m/<migration>/api/worker/poll     { worker, waitMs, room } -> a task (bytes) | 204 | { full } | { leave } | 410
 *   POST /m/<migration>/api/worker/renew    { worker, lease }    -> 200 | 410 (the lease ended: stop)
 *   POST /m/<migration>/api/worker/deliver  { worker, lease, output } -> 200 | 409 (a late answer: refused)
 *   POST /m/<migration>/api/worker/leave    { worker }           -> 200
 *   POST /m/<migration>/api/worker/golden   { worker, golden }   -> production's recording, a tar streamed from disk
 *   *    /api/worker/relay/<lease>/v1/...   the model relay of one lease, for the agent it runs
 *
 * Each of the first six takes a machine credential (`Authorization: Bearer pmt_…`) whose organization is the
 * migration's. A credential that is missing, wrong, revoked, expired or another organization's, and a migration that
 * does not exist, get the same 401 bytes: nothing says the migration is there. Every body has a cap, read as it
 * arrives. The relay's door takes no machine credential: its lease is 128 random bits, and the relay checks its own
 * token behind it as it does for a container.
 */
import { type IncomingMessage, type ServerResponse, request } from "node:http";
import type { CapacityInputs } from "../commands/capacity.ts";
import { emitEvent } from "../events.ts";
import { sendGolden } from "../hub/golden-copy.ts";
import {
  DELIVER_BODY,
  JOIN_BODY,
  type JoinBoard,
  type JoinCaps,
  SMALL_BODY,
} from "../hub/joined-workers.ts";
import { MAX_AGENTS } from "../hub/machines.ts";
import type { TaskOutput } from "../hub/worker-task.ts";
import { getPackageVersion } from "../util/version.ts";
import type { Machine } from "./hub-accounts.ts";
import { sendJson } from "./hub-util.ts";

export interface WorkerDoorOptions {
  authenticate(credential: string | undefined): Machine | null;
  board: JoinBoard;
  /** The migrations whose tasks run in this process, with their organization. */
  migrations(): Array<{ id: string; dir: string; orgId?: string }>;
  /** The one organization that may work on a Claude subscription (`--subscription-org`), a worker's own included. */
  subscriptionOrg?: string;
}

/** The body, or null past `max` (the rest is not read). */
async function readCapped(req: IncomingMessage, max: number): Promise<Buffer | null> {
  const declared = Number(req.headers["content-length"]);
  if (Number.isFinite(declared) && declared > max) return null;
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) return null;
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks);
}

const num = (v: unknown, max: number) =>
  typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= max ? v : undefined;
const id = (v: unknown) => (typeof v === "string" && /^[0-9a-f]{12,32}$/.test(v) ? v : undefined);

/** What a worker measured of its machine. A number that is none is `null`, unreadable, which is never room. */
export function roomOf(v: unknown): CapacityInputs | undefined {
  if (!v || typeof v !== "object") return undefined;
  const r = v as Record<string, unknown>;
  const gb = (x: unknown) => num(x, 1 << 24) ?? null;
  return {
    cores: num(r.cores, 4096) || null,
    load1: num(r.load1, 1 << 16) ?? null,
    availableGB: gb(r.availableGB),
    swapUsedGB: gb(r.swapUsedGB),
    swapTotalGB: gb(r.swapTotalGB),
    freeDiskGB: gb(r.freeDiskGB),
    totalGB: gb(r.totalGB),
  };
}

/** What a worker says of itself, bounded; null when it is not that. */
export function capsOf(b: Record<string, unknown>): JoinCaps | string {
  const name = typeof b.name === "string" ? b.name.trim().slice(0, 60) : "";
  if (!name) return "name: a name for the worker, up to 60 characters";
  const roles = Array.isArray(b.roles) ? b.roles : [];
  if (
    roles.length > 40 ||
    !roles.every((r) => typeof r === "string" && /^[a-z][\w-]{0,39}$/.test(r))
  )
    return "roles: up to 40 role names (fixer, porter, command…)";
  const parallel = num(b.parallel, MAX_AGENTS);
  return {
    name,
    memoryGB: num(b.memoryGB, 1 << 16),
    cpus: num(b.cpus, 4096),
    browser: b.browser === true,
    roles: roles as string[],
    parallel: parallel && Number.isInteger(parallel) ? parallel : undefined,
    version: typeof b.version === "string" ? b.version.slice(0, 40) : undefined,
    ownAccount: b.ownAccount === true,
    takesLent: b.takesLent === true,
    room: roomOf(b.room),
    // Only when said: an older worker that says nothing is routed as before (`lacking`).
    ...(Array.isArray(b.packageManagers)
      ? {
          packageManagers: b.packageManagers.filter(
            (x): x is string => typeof x === "string" && /^(bun|npm|pnpm|yarn)$/.test(x),
          ),
        }
      : {}),
    ...(typeof b.sandbox === "boolean" ? { sandbox: b.sandbox } : {}),
  };
}

export function workerDoor(o: WorkerDoorOptions) {
  const denied = (res: ServerResponse) =>
    sendJson(res, 401, {
      error: "unauthorized: a valid machine credential for this migration is required",
    });

  return async function door(
    req: IncomingMessage,
    res: ServerResponse,
    migration: string,
    op: string,
  ) {
    if (req.method !== "POST") return sendJson(res, 405, { error: "POST only" }, { allow: "POST" });
    const bearer = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "")?.[1]?.trim();
    const machine = o.authenticate(bearer);
    const mig = machine && o.migrations().find((m) => m.id === migration);
    // One answer for every way in that is not this organization's: the migration's existence included.
    if (!machine || !mig || (machine.org ?? null) !== (mig.orgId ?? null)) {
      req.resume();
      return denied(res);
    }
    const raw = await readCapped(
      req,
      op === "deliver" ? DELIVER_BODY : op === "join" ? JOIN_BODY : SMALL_BODY,
    );
    if (!raw) return sendJson(res, 413, { error: "body too large" }, { connection: "close" });
    let b: Record<string, unknown>;
    try {
      const v = JSON.parse(raw.toString("utf8") || "{}");
      b = v && typeof v === "object" && !Array.isArray(v) ? v : {};
    } catch {
      return sendJson(res, 400, { error: "the body must be JSON" });
    }
    if (op === "join") {
      const caps = capsOf({ ...b, name: b.name ?? machine.name });
      if (typeof caps === "string") return sendJson(res, 400, { error: caps });
      // The task line is the hub's internal types: both ends are one build, as a container's image is.
      if (caps.version !== getPackageVersion())
        return sendJson(res, 409, {
          error: `this worker has parity ${caps.version ?? "(unknown)"} and the hub ${getPackageVersion()}: install the hub's version on the worker`,
        });
      try {
        // The migration's organization, which the credential's equals (checked above): the board keeps a worker's own
        // account on none, and on the one the operator lets work on a subscription.
        const subscription = !!mig.orgId && mig.orgId === o.subscriptionOrg;
        return sendJson(
          res,
          200,
          o.board.join({ ...machine, org: mig.orgId ?? null, subscription }, mig.dir, caps),
        );
      } catch (e) {
        return sendJson(res, 409, { error: (e as Error).message });
      }
    }
    const worker = id(b.worker);
    const lease = id(b.lease);
    if (op === "deliver") {
      if (!worker || !lease) return sendJson(res, 400, { error: "worker and lease are required" });
      const out = b.output as TaskOutput | undefined;
      if (!out || typeof out !== "object")
        return sendJson(res, 400, { error: "output is required" });
      // Before the worker is looked up: an answer from one the hub gave up on is refused by the board, which says so.
      const r = await o.board.deliver(machine.id, worker, lease, out, mig.dir);
      return sendJson(res, r.accepted ? 200 : 409, r);
    }
    // A worker of another migration, or one the hub forgot (a restart): it joins again. Its machine too: an id is
    // not a secret the recording may be had for.
    if (
      !worker ||
      !o.board.view(mig.dir).workers.some((w) => w.id === worker && w.machine === machine.id)
    )
      return sendJson(res, 410, {
        gone: true,
        error: "this worker is not joined to this migration: join again",
      });
    if (op === "poll") {
      const stop = new AbortController();
      res.once("close", () => stop.abort());
      const got = await o.board.poll(
        machine.id,
        worker,
        num(b.waitMs, 60_000) ?? 0,
        stop.signal,
        roomOf(b.room),
      );
      if (res.destroyed) {
        // Nobody to hand it to: the offer's lease runs out, and the task goes back as `lost`.
        return;
      }
      if (!got) return void res.writeHead(204, { "cache-control": "no-store" }).end();
      if ("gone" in got)
        return sendJson(res, 410, { gone: true, error: "this worker is not joined: join again" });
      if ("leave" in got || "full" in got) return sendJson(res, 200, got);
      const { offer } = got;
      return void res
        .writeHead(200, {
          "content-type": "application/octet-stream",
          "content-length": offer.body.length,
          "cache-control": "no-store",
          "x-parity-lease": offer.lease,
          "x-parity-task": encodeURIComponent(offer.task),
          "x-parity-lease-ms": String(offer.leaseMs),
        })
        .end(offer.body);
    }
    if (op === "renew") {
      if (!lease || o.board.renew(machine.id, worker, lease) !== "ok")
        return sendJson(res, 410, { gone: true, error: "this lease has ended: stop the task" });
      return sendJson(res, 200, { ok: true });
    }
    if (op === "golden")
      return sendGolden(mig.dir, b.golden, res, (e) =>
        emitEvent(mig.dir, "worker-golden-sent", { worker: `joined-${worker}`, ...e }),
      );
    if (op === "leave") {
      o.board.leave(machine.id, worker);
      return sendJson(res, 200, { ok: true });
    }
    return sendJson(res, 404, { error: "not found" });
  };
}

/**
 * The relay of one lease, through the hub's own address: a worker on another machine reaches no loopback of the hub.
 * Streamed both ways, as the relay streams; its caps, its token and its refusals are the relay's.
 */
export function relayDoor(board: JoinBoard) {
  return function relay(
    req: IncomingMessage,
    res: ServerResponse,
    lease: string,
    rest: string,
    search: string,
  ) {
    const to = board.relayOf(lease);
    if (!to) {
      req.resume();
      return sendJson(res, 404, {
        type: "error",
        error: { type: "relay_error", message: "no such grant" },
      });
    }
    const { host: _host, connection: _c, ...headers } = req.headers;
    const up = request(`${to}${rest}${search}`, { method: req.method, headers }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.once("error", () => {
      if (!res.headersSent)
        sendJson(res, 502, {
          type: "error",
          error: { type: "relay_error", message: "the relay did not answer" },
        });
      else res.destroy();
    });
    res.once("close", () => up.destroy());
    req.pipe(up);
  };
}
