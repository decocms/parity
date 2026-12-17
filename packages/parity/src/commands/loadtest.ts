import { existsSync, readFileSync } from "node:fs";
import chalk from "chalk";
import {
  type CacheState,
  type HeaderLike,
  classifyCacheHeaders,
  hitRate,
} from "../diff/cache-probe.ts";
import { resolveSitemapUrls } from "../diff/sitemap.ts";
import { filterInScope, scopeOrExit } from "../scope/routes.ts";
import { userAgentFor } from "../engine/browser.ts";
import { percentile } from "../engine/collect.ts";
import { classifyPath } from "../engine/sitemap-discover.ts";
import { Viewport } from "../types/schema.ts";

/**
 * Constant-arrival-rate load over plain HTTP, cycling device UAs so every
 * device-keyed cache segment is warmed and measured (issue #353).
 *
 * A single-UA generator warms exactly one segment: a desktop-only run reported a
 * reassuring p50 while the mobile half of the cache stayed cold. That is why the
 * per-segment breakdown, not the aggregate, is the point of this command.
 */

export const MAX_RPS = 100;
export const MAX_DURATION_SEC = 900;
/**
 * In-flight ceiling. Past it a scheduled request is dropped rather than queued:
 * queueing would silently turn constant-arrival into closed-loop and the report
 * would quote the lower rate as if it were the site's throughput.
 */
const MAX_IN_FLIGHT = 512;
/** A request dispatched later than this behind its slot counts as late. */
const LATE_MS = 250;
/** More than this share of late dispatches and the rate was not really offered. */
const LATE_SHARE = 0.05;

export interface LoadSample {
  path: string;
  kind: string;
  device: Viewport;
  /** `x-cache-segment`, or null when the worker does not report one. */
  segment: string | null;
  /** 0 = network error / timeout. */
  status: number;
  durationMs: number;
  state: CacheState;
}

export interface LoadStats {
  requests: number;
  /** Status code → count; `"error"` = no response at all. */
  status: Record<string, number>;
  p50Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  /** null = no request carried a readable cache header (not 0%). */
  hitRate: number | null;
  cache: Partial<Record<CacheState, number>>;
}

export interface LoadResult {
  url: string;
  paths: number;
  devices: Viewport[];
  requestedRps: number;
  durationSec: number;
  scheduled: number;
  sent: number;
  dropped: number;
  late: number;
  /** Requests actually dispatched per second of the schedule window. */
  sentRps: number;
  /** Responses (any status) per second of wall time, drain included. */
  completedRps: number;
  /**
   * The generator, not the site, capped the rate. When true, `sentRps` is
   * what this machine managed to offer — not the site's ceiling.
   */
  clientLimited: boolean;
  clientLimitedWhy: string | null;
  /** Share of (path × device) pairs that got at least one request. */
  coverage: number;
  overall: LoadStats;
  byKind: Record<string, LoadStats>;
  byDevice: Record<string, LoadStats>;
  /** Keyed by the worker's `x-cache-segment`; `<device>:unreported` when absent. */
  bySegment: Record<string, LoadStats>;
}

/** Fire time (ms from start) of each request: evenly spaced, open-loop. */
export function scheduleOffsets(rps: number, durationSec: number): number[] {
  const n = Math.floor(rps * durationSec);
  const step = 1000 / rps;
  return Array.from({ length: n }, (_, i) => i * step);
}

/**
 * Request i → (path, device). Devices rotate fastest, so each path is hit by
 * every device back-to-back: a run of `paths × devices` requests warms every
 * segment of every path instead of whichever UA happened to land on it.
 */
export function pickTarget<T>(i: number, paths: readonly string[], devices: readonly T[]) {
  return {
    path: paths[Math.floor(i / devices.length) % paths.length]!,
    device: devices[i % devices.length]!,
  };
}

/** Cache state from the worker's headers, falling back to Cloudflare's. */
export function cacheStateOf(h: HeaderLike): { state: CacheState; segment: string | null } {
  const obs = classifyCacheHeaders(h);
  if (obs.state !== "unknown") return { state: obs.state, segment: obs.segment };
  const cf = h.get("cf-cache-status")?.trim().toLowerCase();
  // Same mapping as `isFromHttpCache` in engine/collect.ts; BYPASS/DYNAMIC stay
  // unknown so a non-cacheable route does not drag the rate down as a "miss".
  const state: CacheState =
    cf === "hit" || cf === "revalidated"
      ? "hit"
      : cf === "stale"
        ? "stale-hit"
        : cf === "miss" || cf === "expired"
          ? "miss"
          : "unknown";
  return { state, segment: obs.segment };
}

export function summarize(samples: readonly LoadSample[]): LoadStats {
  const status: Record<string, number> = {};
  const cache: Partial<Record<CacheState, number>> = {};
  for (const s of samples) {
    const k = s.status === 0 ? "error" : String(s.status);
    status[k] = (status[k] ?? 0) + 1;
    cache[s.state] = (cache[s.state] ?? 0) + 1;
  }
  const ok = samples
    .filter((s) => s.status !== 0)
    .map((s) => s.durationMs)
    .sort((a, b) => a - b);
  const p = (q: number) => (ok.length === 0 ? null : Math.round(percentile(ok, q)));
  return {
    requests: samples.length,
    status,
    p50Ms: p(50),
    p95Ms: p(95),
    p99Ms: p(99),
    hitRate: hitRate(samples.map((s) => s.state)),
    cache,
  };
}

function groupBy(
  samples: readonly LoadSample[],
  key: (s: LoadSample) => string,
): Record<string, LoadStats> {
  const groups = new Map<string, LoadSample[]>();
  for (const s of samples) {
    const k = key(s);
    (groups.get(k) ?? groups.set(k, []).get(k)!).push(s);
  }
  return Object.fromEntries([...groups].map(([k, v]) => [k, summarize(v)]));
}

export interface RunLoadArgs {
  baseUrl: string;
  paths: readonly string[];
  devices: readonly Viewport[];
  rps: number;
  durationSec: number;
  timeoutMs?: number;
}

export async function runLoad(args: RunLoadArgs): Promise<LoadResult> {
  const { baseUrl, paths, devices, rps, durationSec } = args;
  const offsets = scheduleOffsets(rps, durationSec);
  const samples: LoadSample[] = [];
  const inFlight = new Set<Promise<void>>();
  let dropped = 0;
  let late = 0;
  let lastSentAt = 0;

  const fire = async (path: string, device: Viewport) => {
    const started = performance.now();
    let status = 0;
    let state: CacheState = "unknown";
    let segment: string | null = null;
    try {
      const res = await fetch(new URL(path, baseUrl), {
        // A 301 is recorded as itself; following it would measure another URL's
        // cache and hide redirect loops, which a full-sitemap run is good at finding.
        redirect: "manual",
        headers: {
          "user-agent": userAgentFor(device),
          "accept-encoding": "gzip",
          accept: "text/html",
        },
        signal: AbortSignal.timeout(args.timeoutMs ?? 30_000),
      });
      // Read the body to the end: cancelling the stream can kill the worker
      // before its `waitUntil(cache.put)`, and the warmup would never land.
      await res.arrayBuffer();
      status = res.status;
      ({ state, segment } = cacheStateOf(res.headers));
    } catch {
      /* status 0 = error */
    }
    samples.push({
      path,
      kind: classifyPath(path.split("?")[0]!),
      device,
      segment,
      status,
      durationMs: performance.now() - started,
      state,
    });
  };

  const t0 = performance.now();
  for (let i = 0; i < offsets.length; i++) {
    const wait = t0 + offsets[i]! - performance.now();
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    else if (-wait > LATE_MS) late++;
    if (inFlight.size >= MAX_IN_FLIGHT) {
      dropped++;
      continue;
    }
    const { path, device } = pickTarget(i, paths, devices);
    const p = fire(path, device).finally(() => inFlight.delete(p));
    inFlight.add(p);
    lastSentAt = performance.now() - t0;
  }
  await Promise.all(inFlight);
  const wallSec = (performance.now() - t0) / 1000;

  const sent = offsets.length - dropped;
  // Window = last dispatch + one slot, so an on-time run reports exactly `rps`.
  const sentRps = sent / Math.max((lastSentAt + 1000 / rps) / 1000, 1e-9);
  const why: string[] = [];
  if (dropped > 0)
    why.push(
      `${dropped} requests dropped at the ${MAX_IN_FLIGHT} in-flight ceiling (latency × rate outran the client)`,
    );
  if (late / Math.max(offsets.length, 1) > LATE_SHARE)
    why.push(
      `${late} requests left >${LATE_MS}ms behind schedule (this machine's event loop fell behind)`,
    );

  const covered = new Set(samples.map((s) => `${s.path}\u0000${s.device}`)).size;
  return {
    url: baseUrl,
    paths: paths.length,
    devices: [...devices],
    requestedRps: rps,
    durationSec,
    scheduled: offsets.length,
    sent,
    dropped,
    late,
    sentRps: round(sentRps),
    completedRps: round(samples.length / Math.max(wallSec, 1e-9)),
    clientLimited: why.length > 0,
    clientLimitedWhy: why.length > 0 ? why.join("; ") : null,
    coverage: round(covered / (paths.length * devices.length)),
    overall: summarize(samples),
    byKind: groupBy(samples, (s) => s.kind),
    byDevice: groupBy(samples, (s) => s.device),
    bySegment: groupBy(samples, (s) => s.segment ?? `${s.device}:unreported`),
  };
}

const round = (n: number) => Math.round(n * 100) / 100;

// ---------------------------------------------------------------------------

export interface LoadtestOptions {
  url: string;
  pathsFrom?: string;
  /** routes.json (or its directory); default ./.parity/routes.json when present. */
  routes?: string;
  paths?: string;
  limit?: number;
  rps: number;
  duration: number;
  devices: string;
  json?: boolean;
}

/** Exit: 0 ok · 1 any 5xx/network error · 2 refused / nothing measured · 3 client-limited. */
export async function loadtestCommand(opts: LoadtestOptions): Promise<number> {
  const refuse = (msg: string) => {
    console.error(chalk.red(`parity loadtest: ${msg}`));
    return 2;
  };
  const scope = scopeOrExit({ routes: opts.routes });
  if (!Number.isFinite(opts.rps) || opts.rps <= 0 || opts.rps > MAX_RPS)
    return refuse(
      `--rps must be in (0, ${MAX_RPS}] (got ${opts.rps}) — the cap keeps a typo from becoming an attack on someone's store`,
    );
  if (!Number.isFinite(opts.duration) || opts.duration <= 0 || opts.duration > MAX_DURATION_SEC)
    return refuse(`--duration must be in (0, ${MAX_DURATION_SEC}] seconds (got ${opts.duration})`);
  const devices: Viewport[] = [];
  for (const d of opts.devices
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)) {
    const v = Viewport.safeParse(d);
    if (!v.success) return refuse(`unknown device "${d}" (mobile, tablet, desktop)`);
    devices.push(v.data);
  }
  if (devices.length === 0) return refuse("--devices is empty");

  let paths: string[];
  if (opts.paths) {
    const raw = existsSync(opts.paths)
      ? readFileSync(opts.paths, "utf8").split("\n")
      : opts.paths.split(",");
    paths = raw.map((s) => toPath(s.trim())).filter(Boolean);
  } else {
    if (opts.pathsFrom && opts.pathsFrom !== "sitemap")
      return refuse(`--paths-from only supports "sitemap" (got "${opts.pathsFrom}")`);
    // Auth pages BYPASS the cache by design; loading them only pollutes the rate.
    paths = (await resolveSitemapUrls(opts.url, undefined, { scope }))
      .map(toPath)
      .filter((p) => p && classifyPath(p) !== "auth");
  }
  if (scope) {
    const r = filterInScope(paths, scope, (p) => p);
    if (r.dropped.length) console.error(chalk.dim(`  routes scope: ${r.dropped.length} path(s) outside routes.json skipped`));
    paths = r.kept;
  }
  paths = [...new Set(paths)].slice(0, opts.limit && opts.limit > 0 ? opts.limit : undefined);
  // Nothing to request is not a quiet pass: a run over zero paths would print
  // zero errors and look exactly like a site that held the load.
  if (paths.length === 0)
    return refuse(
      "no paths to load — sitemap empty/unreachable or --paths empty. Nothing measured.",
    );

  if (!opts.json)
    console.error(
      chalk.dim(
        `loadtest ${opts.url}: ${opts.rps} rps × ${opts.duration}s over ${paths.length} paths × ${devices.join("/")}`,
      ),
    );
  const r = await runLoad({
    baseUrl: opts.url,
    paths,
    devices,
    rps: opts.rps,
    durationSec: opts.duration,
  });

  if (opts.json) console.log(JSON.stringify(r, null, 2));
  else printSummary(r);

  if (r.overall.requests === 0 || r.overall.requests === (r.overall.status.error ?? 0)) return 2;
  if (r.clientLimited) return 3;
  const failed = Object.entries(r.overall.status).some(
    ([k, n]) => n > 0 && (k === "error" || Number(k) >= 500),
  );
  return failed ? 1 : 0;
}

function toPath(s: string): string {
  if (!s) return "";
  try {
    const u = new URL(s);
    return u.pathname + u.search;
  } catch {
    return s.startsWith("/") ? s : `/${s}`;
  }
}

function printSummary(r: LoadResult): void {
  const pct = (v: number | null) => (v == null ? "n/a" : `${Math.round(v * 100)}%`);
  const line = (label: string, s: LoadStats) =>
    `  ${label.padEnd(28)} ${String(s.requests).padStart(6)} req  p50 ${s.p50Ms ?? "-"}  p95 ${s.p95Ms ?? "-"}  p99 ${s.p99Ms ?? "-"} ms  hit ${pct(s.hitRate)}  ${Object.entries(
      s.status,
    )
      .map(([k, n]) => `${k}:${n}`)
      .join(" ")}`;
  console.log(
    `Throughput: requested ${r.requestedRps} rps · sent ${r.sentRps} rps · completed ${r.completedRps} rps · coverage ${pct(r.coverage)} of path×device`,
  );
  if (r.clientLimited)
    console.log(
      chalk.yellow(
        `  CLIENT-LIMITED — the generator, not the site, capped the rate: ${r.clientLimitedWhy}`,
      ),
    );
  console.log(line("overall", r.overall));
  console.log("By segment (x-cache-segment):");
  for (const [k, s] of Object.entries(r.bySegment)) console.log(line(k, s));
  console.log("By device:");
  for (const [k, s] of Object.entries(r.byDevice)) console.log(line(k, s));
  console.log("By path kind:");
  for (const [k, s] of Object.entries(r.byKind)) console.log(line(k, s));
}
