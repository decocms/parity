import { execFile } from "node:child_process";
import { closeSync, existsSync, openSync, readSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { readJson } from "./data.ts";
import { withWriteLock } from "./dir-lock.ts";
import { gitChildEnv, gitScopeKey } from "./org-git.ts";

/**
 * A card's PR as GitHub says it right now. The hub never trusts `queue[].pr` alone: a number says
 * a PR exists, not whether it merged, so the board paints the badge from this. Every failure
 * (no `gh`, no auth, offline, timeout) is `unknown` or the last known value — never a throw.
 */
export type PrState = "open" | "draft" | "merged" | "closed" | "unknown";

export interface PrInfo {
  number: number;
  state: PrState;
  url?: string;
  title?: string;
  additions?: number;
  deletions?: number;
  files?: number;
  checks?: { pass: number; fail: number; pending: number };
  mergedAt?: string;
  mergeSha?: string;
  /** The PR branch's head commit at the last fetch: what a merged PR actually contained. */
  headSha?: string;
  /** Written by the merge/close hook from a few fields: settled, but the hub refetches the full ones once. */
  partial?: boolean;
}

export interface PrCtx {
  repo?: string;
  cwd?: string;
  /** The `.parity` dir: where the PR states are cached on disk, shared with the hook and `queue sync`. */
  dir?: string;
  /** Never write the disk cache (a dry run): reads, memory and `gh` only. */
  readOnly?: boolean;
}

type Runner = (args: string[], cwd?: string, timeoutMs?: number) => Promise<string>;

export const FIELDS = "state,isDraft,title,url,mergedAt,mergeCommit,additions,deletions,changedFiles,statusCheckRollup,headRefOid";
const TTL_MS = 120_000;
const TIMEOUT_MS = 4000;
/** `warmPr` gives up on a PR after this: the bound on a whole sync's lookups, which run in parallel. */
export const WARM_MAX_MS = TIMEOUT_MS + 500;

// `gitChildEnv`: a signed-in organization's migration asks GitHub as that organization, or not at all.
const ghRunner: Runner = (args, cwd, timeoutMs = TIMEOUT_MS) =>
  new Promise((resolve, reject) =>
    execFile("gh", args, { cwd, timeout: timeoutMs, maxBuffer: 4 << 20, env: gitChildEnv(process.env) }, (err, out) => (err ? reject(err) : resolve(out))),
  );
let run: Runner = ghRunner;
/** Tests stub `gh` here; no argument restores the real one and drops the cache. */
export function setGhRunner(r?: Runner) {
  run = r ?? ghRunner;
  cache.clear();
  inflight.clear();
  seen.clear();
}

/** One `gh` call through the same (stubbable) runner; rejects when gh fails. */
export const ghCall = (args: string[], cwd?: string, timeoutMs?: number) => run(args, cwd, timeoutMs);

const cache = new Map<string, { at: number; info: PrInfo }>();

/**
 * `<dir>/pr-state.json`: `{ syncedAt?, prs: { "<n>": { at, info } } }`. One file per migration (one
 * target repo), read by the hub, `parity queue sync` and the Stop hook alike, so a turn does not
 * re-ask GitHub for what it just said: merged/closed are permanent, open/draft live for TTL_MS.
 * `unknown` (gh failed) is never written. Written read-modify-write under the write lock, then renamed.
 */
type DiskCache = { syncedAt?: number; syncFail?: { exit: number; at: number; streak: number }; prs?: Record<string, { at: number; info: PrInfo }> };
export const prStatePath = (dir: string) => join(dir, "pr-state.json");
/** Parsed file per (inode, mtime, size): a board poll asks per PR, and re-parsing the whole file each time was the cost. Readers must not mutate the result. */
const parsed = new Map<string, { k: string; c: DiskCache }>();
export const readDiskCache = (dir: string): DiskCache => {
  const f = prStatePath(dir);
  try {
    const st = statSync(f);
    const k = `${st.ino}:${st.mtimeMs}:${st.size}`;
    const hit = parsed.get(f);
    if (hit?.k === k) return hit.c;
    const c = readJson<DiskCache>(f) ?? {};
    parsed.set(f, { k, c });
    return c;
  } catch {
    return {};
  }
};
export function patchDiskCache(dir: string, f: (c: DiskCache) => void): void {
  try {
    // Under the write lock (dir-lock.ts): the detached sync and the queue hooks write this file too.
    withWriteLock(dir, () => {
      const c = readJson<DiskCache>(prStatePath(dir)) ?? {}; // a fresh copy: `f` mutates it
      f(c);
      const tmp = `${prStatePath(dir)}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(c));
      renameSync(tmp, prStatePath(dir));
    });
  } catch {
    /* a cache that cannot be written is only a cache */
  }
}
/**
 * Wait after N consecutive failed syncs before the next launch: the normal cadence, then 15 min, then an hour. A sync that
 * fails keeps no `syncedAt`, so without this every tick (and every Stop) would start it again, silently, for as long as
 * GitHub or the auth stays down.
 */
export const SYNC_BACKOFF_MS = [15 * 60_000, 60 * 60_000];
/** Is a sync due? `everyMs` after the last good one, or after the last failed attempt scaled by its streak. Mirror: `syncDue` in hooks/lib/queue-ops.mjs. */
export function syncDue(c: DiskCache, now: number, everyMs: number): boolean {
  const f = c.syncFail;
  if (!f || !(f.streak > 0)) return now - (c.syncedAt ?? 0) >= everyMs;
  const wait = Math.max(everyMs, SYNC_BACKOFF_MS[Math.min(f.streak, SYNC_BACKOFF_MS.length) - 1] as number);
  return now - Math.max(c.syncedAt ?? 0, f.at) >= wait;
}
/** Record how a sync ended; true when this is the first failure of a streak (the one `queue-sync-failed` is emitted for). A good run clears the streak. */
export function recordSyncExit(dir: string, exit: number): boolean {
  let first = false;
  patchDiskCache(dir, (c) => {
    if (exit === 0) {
      c.syncFail = undefined;
      return;
    }
    const streak = (c.syncFail?.streak ?? 0) + 1;
    first = streak === 1;
    c.syncFail = { exit, at: Date.now(), streak };
  });
  return first;
}
const fromDisk = (ctx: PrCtx, n: number) => {
  const e = ctx.dir ? readDiskCache(ctx.dir).prs?.[String(n)] : undefined;
  return e?.info?.state && typeof e.at === "number" ? e : undefined;
};
/** A cached state is usable until it is stale; merged/closed never are, unless the hook wrote them `partial` (then they age like an open one, until a full fetch replaces them). */
const fresh = (e: { at: number; info: PrInfo }) => (settled(e.info) && !e.info.partial) || Date.now() - e.at <= TTL_MS;
/** Memory first, then disk (which another process may have filled); a usable disk hit is adopted. */
function lookup(ctx: PrCtx, n: number) {
  const k = key(ctx, n);
  const mem = cache.get(k);
  const disk = fromDisk(ctx, n);
  // A settled state on disk (the hook saw the merge) beats an in-memory open/unknown: a PR does not reopen, and
  // memory is only older news. A partial one is not adopted into memory, so the full fetch it triggers still runs.
  if (disk && settled(disk.info) && !(mem && settled(mem.info))) {
    if (!disk.info.partial) cache.set(k, disk);
    return disk.info.partial ? { at: Math.max(disk.at, mem?.at ?? 0), info: disk.info } : disk;
  }
  if (mem && fresh(mem)) return mem;
  if (disk && fresh(disk)) {
    cache.set(k, disk);
    return disk;
  }
  return mem ?? disk;
}
const inflight = new Map<string, Promise<void>>();

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);

export function parseGhPr(n: number, raw: unknown): PrInfo {
  const o = (raw && typeof raw === "object" ? raw : {}) as Record<string, unknown>;
  const st = String(o.state ?? "").toUpperCase();
  const state: PrState =
    o.mergedAt || st === "MERGED" ? "merged" : st === "CLOSED" ? "closed" : st === "OPEN" ? (o.isDraft ? "draft" : "open") : "unknown";
  const checks = { pass: 0, fail: 0, pending: 0 };
  for (const c of Array.isArray(o.statusCheckRollup) ? (o.statusCheckRollup as Array<Record<string, unknown>>) : []) {
    // CheckRun carries status+conclusion, a commit status carries state.
    const v = String(c.conclusion || c.state || "").toUpperCase();
    if (["SUCCESS", "NEUTRAL", "SKIPPED"].includes(v)) checks.pass++;
    else if (["FAILURE", "CANCELLED", "TIMED_OUT", "ACTION_REQUIRED", "ERROR", "STARTUP_FAILURE"].includes(v)) checks.fail++;
    else checks.pending++;
  }
  const oid = (o.mergeCommit as { oid?: unknown } | null)?.oid;
  return {
    number: n,
    state,
    url: typeof o.url === "string" ? o.url : undefined,
    title: typeof o.title === "string" ? o.title : undefined,
    additions: num(o.additions),
    deletions: num(o.deletions),
    files: num(o.changedFiles),
    checks: checks.pass + checks.fail + checks.pending ? checks : undefined,
    mergedAt: typeof o.mergedAt === "string" ? o.mergedAt : undefined,
    mergeSha: typeof oid === "string" ? oid : undefined,
    headSha: typeof o.headRefOid === "string" ? o.headRefOid : undefined,
  };
}

/** With no organization to tell apart, the migration does: its disk entries are adopted into this memory. */
const key = (ctx: PrCtx, n: number) => `${gitScopeKey() ?? `none:${ctx.dir ?? ""}:`}${ctx.repo ?? ctx.cwd ?? ""}#${n}`;

/** Answers of one batch of lookups, written to disk together once the batch ends (`warmPrs`). */
type Batch = { infos: PrInfo[]; closed: boolean };
const store = (ctx: PrCtx, infos: PrInfo[]) => {
  if (!ctx.dir || ctx.readOnly || !infos.length) return;
  const at = Date.now();
  patchDiskCache(ctx.dir, (c) => {
    for (const info of infos) c.prs = { ...c.prs, [String(info.number)]: { at, info } };
  });
};

function refresh(ctx: PrCtx, n: number, batch?: Batch): Promise<void> {
  const k = key(ctx, n);
  const running = inflight.get(k);
  if (running) return running;
  const p = run(["pr", "view", String(n), ...(ctx.repo ? ["--repo", ctx.repo] : []), "--json", FIELDS], ctx.cwd)
    .then((out) => {
      const info = parseGhPr(n, JSON.parse(out));
      cache.set(k, { at: Date.now(), info });
      if (info.state === "unknown") return;
      if (batch && !batch.closed) batch.infos.push(info);
      else store(ctx, [info]);
    })
    .catch(() => {
      // Keep the last known value; stamp the time so a dead `gh` is retried every TTL, not every poll.
      cache.set(k, { at: Date.now(), info: cache.get(k)?.info ?? { number: n, state: "unknown" } });
    })
    .finally(() => inflight.delete(k));
  inflight.set(k, p);
  return p;
}

/**
 * Seed the cache from rows `gh pr list` already returned (same fields as `pr view`), so a sync does not
 * re-ask GitHub for each. A row with no readable state is skipped: `unknown` is never cached.
 */
export function seedPrs(ctx: PrCtx, rows: Array<{ number: number }>): void {
  const got = rows.map((r) => parseGhPr(r.number, r)).filter((i) => i.state !== "unknown");
  const at = Date.now();
  for (const info of got) cache.set(key(ctx, info.number), { at, info });
  if (ctx.dir && !ctx.readOnly && got.length)
    patchDiskCache(ctx.dir, (c) => {
      for (const info of got) c.prs = { ...c.prs, [String(info.number)]: { at, info } };
    });
}

/** Terminal states do not change: no refetch. */
const settled = (i: PrInfo) => i.state === "merged" || i.state === "closed";

/** What is known now; a stale or missing entry starts a background refresh and answers with what there is. */
export function peekPr(ctx: PrCtx, n: number): PrInfo {
  const hit = lookup(ctx, n);
  if (!hit || !fresh(hit)) void refresh(ctx, n);
  return hit?.info ?? { number: n, state: "unknown" };
}

/**
 * Like `peekPr`, but waits (bounded) for a first answer of every PR: the card detail is one, the board is many.
 * The answers reach pr-state.json in ONE write (one lock, one rewrite), not one per PR; an answer that lands
 * after the bound is written on its own.
 */
export async function warmPrs(ctx: PrCtx, ns: number[]): Promise<void> {
  const batch: Batch = { infos: [], closed: false };
  const timeout = new Promise((r) => setTimeout(r, WARM_MAX_MS));
  await Promise.all(
    [...new Set(ns)].map((n) => {
      const hit = lookup(ctx, n);
      return hit && fresh(hit) ? undefined : Promise.race([refresh(ctx, n, batch), timeout]);
    }),
  );
  batch.closed = true;
  store(ctx, batch.infos);
}

/** Target repo and checkout of the migration, from `migration.json` (`target.repo`, `target.dir`). */
export function prCtx(dir: string): PrCtx {
  const t = readJson<{ target?: { repo?: unknown; dir?: unknown } }>(join(dir, "migration.json"))?.target;
  const repo = typeof t?.repo === "string" && t.repo ? t.repo : undefined;
  const guess = typeof t?.dir === "string" && t.dir ? t.dir : basename(dir) === ".parity" ? dirname(dir) : undefined;
  return { repo, cwd: guess && existsSync(guess) ? guess : undefined, dir };
}

/**
 * Merged PRs the hook recorded (`pr-merged` events), read incrementally: the board polls CARDS
 * every few seconds and the log grows without bound, so only the bytes appended since the last
 * call are read (offset by file size; a shrunk file starts over). Only the merged set is kept.
 */
const seen = new Map<string, { offset: number; merged: Set<number> }>();
export function mergedSeen(dir: string): Set<number> {
  const file = join(dir, "events.jsonl");
  let st = seen.get(file);
  try {
    const size = statSync(file).size;
    if (!st || size < st.offset) st = { offset: 0, merged: new Set() };
    seen.set(file, st);
    if (size > st.offset) {
      const buf = Buffer.alloc(size - st.offset);
      const fd = openSync(file, "r");
      try {
        readSync(fd, buf, 0, buf.length, st.offset);
      } finally {
        closeSync(fd);
      }
      const text = buf.toString("utf8");
      // A torn last line stays unread until its newline lands.
      const end = text.lastIndexOf("\n") + 1;
      st.offset += Buffer.byteLength(text.slice(0, end));
      for (const l of text.slice(0, end).split("\n"))
        if (l.includes('"pr-merged"'))
          try {
            const e = JSON.parse(l) as { type?: string; pr?: unknown };
            if (e.type === "pr-merged" && Number(e.pr) > 0) st.merged.add(Number(e.pr));
          } catch {
            /* torn line */
          }
    }
  } catch {
    return new Set();
  }
  return st.merged;
}
