import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { readJson } from "./data.ts";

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
}

export interface PrCtx {
  repo?: string;
  cwd?: string;
}

type Runner = (args: string[], cwd?: string) => Promise<string>;

const FIELDS = "state,isDraft,title,url,mergedAt,mergeCommit,additions,deletions,changedFiles,statusCheckRollup";
const TTL_MS = 120_000;
const TIMEOUT_MS = 4000;

const ghRunner: Runner = (args, cwd) =>
  new Promise((resolve, reject) =>
    execFile("gh", args, { cwd, timeout: TIMEOUT_MS, maxBuffer: 4 << 20 }, (err, out) => (err ? reject(err) : resolve(out))),
  );
let run: Runner = ghRunner;
/** Tests stub `gh` here; no argument restores the real one and drops the cache. */
export function setGhRunner(r?: Runner) {
  run = r ?? ghRunner;
  cache.clear();
  inflight.clear();
}

const cache = new Map<string, { at: number; info: PrInfo }>();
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
  };
}

const key = (ctx: PrCtx, n: number) => `${ctx.repo ?? ctx.cwd ?? ""}#${n}`;

function refresh(ctx: PrCtx, n: number): Promise<void> {
  const k = key(ctx, n);
  const running = inflight.get(k);
  if (running) return running;
  const p = run(["pr", "view", String(n), ...(ctx.repo ? ["--repo", ctx.repo] : []), "--json", FIELDS], ctx.cwd)
    .then((out) => {
      cache.set(k, { at: Date.now(), info: parseGhPr(n, JSON.parse(out)) });
    })
    .catch(() => {
      // Keep the last known value; stamp the time so a dead `gh` is retried every TTL, not every poll.
      cache.set(k, { at: Date.now(), info: cache.get(k)?.info ?? { number: n, state: "unknown" } });
    })
    .finally(() => inflight.delete(k));
  inflight.set(k, p);
  return p;
}

/** Terminal states do not change: no refetch. */
const settled = (i: PrInfo) => i.state === "merged" || i.state === "closed";

/** What is known now; a stale or missing entry starts a background refresh and answers with what there is. */
export function peekPr(ctx: PrCtx, n: number): PrInfo {
  const hit = cache.get(key(ctx, n));
  if (!hit || (!settled(hit.info) && Date.now() - hit.at > TTL_MS)) void refresh(ctx, n);
  return hit?.info ?? { number: n, state: "unknown" };
}

/** Like `peekPr`, but waits (bounded) for a first answer: the card detail is one PR, the board is many. */
export async function warmPr(ctx: PrCtx, n: number): Promise<void> {
  const hit = cache.get(key(ctx, n));
  if (hit && (settled(hit.info) || Date.now() - hit.at <= TTL_MS)) return;
  await Promise.race([refresh(ctx, n), new Promise((r) => setTimeout(r, TIMEOUT_MS + 500))]);
}

/** Target repo and checkout of the migration, from `migration.json` (`target.repo`, `target.dir`). */
export function prCtx(dir: string): PrCtx {
  const t = readJson<{ target?: { repo?: unknown; dir?: unknown } }>(join(dir, "migration.json"))?.target;
  const repo = typeof t?.repo === "string" && t.repo ? t.repo : undefined;
  const guess = typeof t?.dir === "string" && t.dir ? t.dir : basename(dir) === ".parity" ? dirname(dir) : undefined;
  return { repo, cwd: guess && existsSync(guess) ? guess : undefined };
}

export const prNumber = (pr: string | undefined) => {
  const n = Number(pr);
  return Number.isInteger(n) && n > 0 ? n : undefined;
};
