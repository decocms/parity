import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import chalk from "chalk";
import ora from "ora";
import {
  type CacheState,
  classifyCacheHeaders,
  entriesUntilEviction,
  estimateWarmFraction,
  hitRate,
  verdictForDecoration,
  verdictForSegmentation,
} from "../diff/cache-probe.ts";
import { resolveSitemapUrls } from "../diff/sitemap.ts";
import { type RoutesScope, scopeOrExit, scopePathsOrExit } from "../scope/routes.ts";
import { noise } from "../engine/noise.ts";
import { decoRoutes } from "../engine/platforms/deco.ts";
import { classifyPath } from "../engine/sitemap-discover.ts";
import { computeVerdict } from "../engine/verdict.ts";
import { extractLoaderProps, type LoaderProbe } from "../extract/loader-props.ts";
import { renderHtmlReport } from "../report/render.ts";
import { createRunDir, newRunId, writeRunReportHtml, writeRunReportJson } from "../storage/fs.ts";
import type { CheckResult, Issue, Run, Viewport } from "../types/schema.ts";
import { runWithConcurrency } from "../util/concurrency.ts";
import { resolveDeprecatedPagesLimit } from "../util/pages.ts";

export interface CacheGapOptions {
  /** routes.json (or its directory); default ./.parity/routes.json when present. */
  routes?: string;
  url: string;
  /** Routes for the breadth phase (0 skips the HTML phase). */
  limit?: number;
  /** @deprecated Use `limit`. Kept for one release cycle (issue #413). */
  pages?: number;
  urls?: string;
  samples?: number;
  settle?: number;
  deep?: number;
  decorations?: string;
  loaders?: boolean;
  /** 8 = the candidate is deco v8, which has no `/deco/invoke`: the loader phase is skipped, not failed. */
  candMajor?: 7 | 8;
  dir?: string;
  loaderLimit?: number;
  loaderSamples?: number;
  loaderCacheBytes?: number;
  concurrency?: number;
  maxRequests?: number;
  ua?: string;
  output: string;
  json?: boolean;
  open?: boolean;
}

/** A real Chrome UA. Chromium's default differs and device is a cache-key input. */
const DESKTOP_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";
const MOBILE_UA =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

class RequestBudgetExceeded extends Error {
  constructor(readonly limit: number) {
    super(`request budget of ${limit} exhausted`);
    this.name = "RequestBudgetExceeded";
  }
}

class DeployDetected extends Error {
  constructor(
    readonly before: string,
    readonly after: string,
  ) {
    super(`build hash changed mid-run (${before} → ${after}) — every cache entry was invalidated`);
    this.name = "DeployDetected";
  }
}

export interface ProbeResponse {
  status: number;
  headers: { get(name: string): string | null | undefined };
  bytes: number;
  durationMs: number;
}

/**
 * `body` present ⇒ POST with a JSON payload. The loader phase needs it: props
 * like `selectedFacets` are arrays, and flattening them into query params drops
 * exactly the field that identifies the listing — the loader then answers
 * `null` and you measure four bytes instead of a cache entry.
 */
export type ProbeFetch = (
  url: string,
  ua: string,
  body?: unknown,
) => Promise<ProbeResponse>;

/**
 * Default transport.
 *
 * Two rules that look like details and are not:
 *
 * - the body is read to completion and thrown away. Cancelling the stream can
 *   tear down the worker before its `ctx.waitUntil(cache.put)` finishes, which
 *   manufactures the exact false MISS this command exists to avoid. The byte
 *   count comes free with reading it.
 * - `redirect: "manual"`, so a 301 is recorded as itself instead of silently
 *   measuring some other URL's cache.
 * - paced by the noise limiter, but not through `politeFetch`: the repeat GET
 *   is the measurement (it is what turns a MISS into a HIT), so it must never
 *   be merged, and the clock starts after the slot so queueing is not TTFB.
 */
const httpProbe: ProbeFetch = async (url, ua, body) => {
  const release = await noise().acquire(url);
  const started = Date.now();
  let res: Response;
  try {
    res = await fetch(url, {
      method: body === undefined ? "GET" : "POST",
      redirect: "manual",
      headers: {
        "user-agent": ua,
        "accept-encoding": "gzip",
        accept: "text/html,application/json;q=0.9,*/*;q=0.8",
        "x-parity-probe": "1",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(60_000),
    });
  } finally {
    release();
  }
  noise().observe(url, res.status, res.headers.get("retry-after"));
  const buf = await res.arrayBuffer();
  return {
    status: res.status,
    headers: res.headers,
    bytes: buf.byteLength,
    durationMs: Date.now() - started,
  };
};

interface Sample {
  state: CacheState;
  durationMs: number;
  bytes: number;
  status: number;
  profile: string | null;
  segment: string | null;
  reason: string | null;
}

interface RouteResult {
  path: string;
  kind: string;
  profile: string | null;
  states: CacheState[];
  hitRate: number | null;
  p50Ms: number | null;
  reason: string | null;
}

/** Decorations whose own cache entry is legitimate, not a defect. */
const EXPECTED_FRAGMENTATION = new Set(["skuId"]);

interface DecorationResultOut {
  id: string;
  param: string | null;
  verdict: string;
  why: string;
  baselineHitRate: number | null;
  decoratedHitRate: number | null;
  routesAffected: number;
}

interface LoaderResultOut {
  loaderKey: string;
  references: number;
  propsSource: string;
  bytes: number | null;
  serialWarmFraction: number | null;
  fannedWarmFraction: number | null;
  isolateFragmentationCost: number | null;
  p50SerialMs: number | null;
  p50FannedMs: number | null;
  entriesUntilEviction: number | null;
  error: string | null;
}

/**
 * Decoration values are unique per run on purpose.
 *
 * The decorated URL is never primed (see `measurePaired`), so a value left
 * over warm from an earlier run would read as "shared" and hide a real leak.
 */
function decorationsFor(runId: string): Record<string, string> {
  const tag = `parity${runId.replace(/[^0-9a-z]/gi, "").slice(-10)}`;
  return {
    utm: `utm_source=${tag}`,
    gclid: `gclid=${tag}`,
    srsltid: `srsltid=${tag}`,
    // Ambiguous by nature, so it is reported and never flagged: on a PDP the
    // rendered page genuinely differs by SKU (preload image, og:image, and the
    // robots meta all change), so its own entry is CORRECT. Stripping it to
    // "fix" the hit rate would serve the wrong variant.
    skuId: `skuId=${tag}`,
    // Control: an unlisted param. If this leaks but `utm` does not, the denylist
    // works and only unknown params fragment. If everything leaks, there is no
    // normalization at all. Two very different fixes.
    nonce: `parity_nonce=${tag}`,
  };
}

function median(xs: number[]): number | null {
  if (xs.length === 0) return null;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.floor(s.length / 2)]!;
}

function withParam(base: string, path: string, param: string): string {
  const u = new URL(path, base);
  const [k, v] = param.split("=");
  u.searchParams.set(k!, v ?? "1");
  return u.toString();
}

export async function cacheGapCommand(
  opts: CacheGapOptions,
  probe: ProbeFetch = httpProbe,
): Promise<number> {
  const t0 = Date.now();
  const runId = newRunId();
  const paths = createRunDir(opts.output, runId);

  const samples = Math.max(1, opts.samples ?? 3);
  const settleMs = Math.max(0, opts.settle ?? 3000);
  const deep = Math.max(0, opts.deep ?? 5);
  const concurrency = Math.max(1, Math.min(opts.concurrency ?? 4, 8));
  const maxRequests = Math.max(1, opts.maxRequests ?? 1500);
  const desktopUa = opts.ua ?? DESKTOP_UA;
  const loaderCacheBytes = opts.loaderCacheBytes ?? 32 * 1024 * 1024;
  const wantLoaders = opts.loaders ?? Boolean(opts.dir);

  let issued = 0;
  let cacheVersion: string | null = null;
  let deployChangedMidRun = false;
  let truncated = false;

  // Single chokepoint for the budget and the deploy guard. Enforcing either in
  // more than one place is how they drift.
  const hit = async (url: string, ua = desktopUa, body?: unknown): Promise<Sample> => {
    if (issued >= maxRequests) throw new RequestBudgetExceeded(maxRequests);
    issued++;
    const res = await probe(url, ua, body);
    const obs = classifyCacheHeaders(res.headers);
    if (obs.version) {
      if (cacheVersion == null) cacheVersion = obs.version;
      else if (cacheVersion !== obs.version) throw new DeployDetected(cacheVersion, obs.version);
    }
    return {
      state: obs.state,
      durationMs: res.durationMs,
      bytes: res.bytes,
      status: res.status,
      profile: obs.profile,
      segment: obs.segment,
      reason: obs.reason,
    };
  };

  const progress = ora();
  const routes: RouteResult[] = [];
  const decorationsOut: DecorationResultOut[] = [];
  const loadersOut: LoaderResultOut[] = [];
  let loadersSkipped: string | null = null;
  let segmentation: { verdict: string; why: string } = {
    verdict: "unknown",
    why: "not probed",
  };

  try {
    // ---------------------------------------------------------------- phase A
    const paths_ = await selectRoutes(opts);
    if (paths_.length > 0) {
      progress.start(`fase 1 — ${paths_.length} rotas, priming`);
      const primed = new Map<string, Sample>();
      await runWithConcurrency(paths_, concurrency, async (p) => {
        primed.set(p, await hit(new URL(p, opts.url).toString()));
      });

      // ctx.waitUntil settles on wall-clock, so ONE global sleep is correct —
      // and ~20x faster than sleeping per route.
      progress.text = `fase 1 — aguardando ${settleMs}ms (ctx.waitUntil)`;
      await sleep(settleMs);

      progress.text = `fase 1 — medindo ${paths_.length} rotas × ${samples}`;
      const measured = new Map<string, Sample[]>();
      await runWithConcurrency(paths_, concurrency, async (p) => {
        const url = new URL(p, opts.url).toString();
        const out: Sample[] = [];
        for (let i = 0; i < samples; i++) out.push(await hit(url));
        measured.set(p, out);
      });

      for (const p of paths_) {
        const ss = measured.get(p) ?? [];
        routes.push({
          path: p,
          kind: classifyPath(p),
          profile: ss[0]?.profile ?? primed.get(p)?.profile ?? null,
          states: ss.map((s) => s.state),
          hitRate: hitRate(ss.map((s) => s.state)),
          p50Ms: median(ss.map((s) => s.durationMs)),
          reason: ss.find((s) => s.reason)?.reason ?? primed.get(p)?.reason ?? null,
        });
      }
      progress.succeed(`fase 1 — ${routes.length} rotas medidas`);

      // ---------------------------------------------------------------- phase B
      // Seeded from proven hits: a collapse cannot be observed on a route that
      // never hit at baseline, so the cross product is never built.
      const seeds = routes
        .filter((r) => (r.hitRate ?? 0) >= 0.8)
        .sort((a, b) => (b.hitRate ?? 0) - (a.hitRate ?? 0));
      const chosen = pickOnePerProfile(seeds, deep);

      if (chosen.length < 3) {
        decorationsOut.push({
          id: "(skipped)",
          param: null,
          verdict: "inconclusive",
          why: `only ${chosen.length} route(s) hit at baseline — need 3 to tell a leak from a flaky route`,
          baselineHitRate: null,
          decoratedHitRate: null,
          routesAffected: 0,
        });
      } else {
        const table = decorationsFor(runId);
        const wanted = (opts.decorations ?? "utm,gclid,srsltid,skuId,nonce")
          .split(",")
          .map((x) => x.trim())
          .filter((x) => {
            if (x in table) return true;
            // Dropping an unknown id silently is how a typo becomes "no leak
            // found" — the one false all-clear this command must never give.
            console.log(chalk.yellow(`  ⚠ decoração desconhecida ignorada: "${x}"`));
            return false;
          });

        progress.start(`fase 2 — ${wanted.length} decorações × ${chosen.length} rotas`);

        // The baselines were primed in phase 1 and are warm. Re-measure them
        // here as the control: if they regressed, the worker went cold under us
        // and every decoration verdict from this pass is noise, not signal.
        for (const id of wanted) {
          const param = table[id]!;
          const [pk, pv] = param.split("=");
          const pairs = chosen.map((r) => ({
            bare: new URL(r.path, opts.url).toString(),
            decorated: withParam(opts.url, r.path, param),
            retry: withParam(opts.url, r.path, `${pk}=${pv}r`),
          }));
          const cell = await measurePaired(pairs, hit, concurrency);
          const v = verdictForDecoration({
            // Paired: the control IS the bare half of each pair, so a route whose
            // colo was cold never reaches the verdict at all.
            baselineHitRate: cell.usable > 0 ? 1 : null,
            decoratedHitRate: cell.rate,
            samples: cell.usable,
            routesAffected: cell.missed,
          });
          // A leak verdict on an ambiguous param is a true observation with the
          // wrong name: it fragments, and it is supposed to.
          const verdict =
            v.verdict === "leak" && EXPECTED_FRAGMENTATION.has(id) ? "expected-fragmentation" : v.verdict;
          decorationsOut.push({
            id,
            param,
            verdict,
            why:
              verdict === "expected-fragmentation"
                ? `keys separately, which is correct — the rendered page differs by ${id}`
                : cell.discarded > 0
                ? `${v.why} (${cell.discarded} rota(s) descartada(s): colo frio)`
                : v.why,
            baselineHitRate: cell.usable > 0 ? 1 : null,
            decoratedHitRate: cell.rate,
            routesAffected: cell.missed,
          });
        }

        // Device is a segmentation axis, not a leak axis — inverted expectation.
        // A separate mobile entry is CORRECT; the failure is sharing one.
        const desktop = await measureCell(
          chosen.map((r) => new URL(r.path, opts.url).toString()),
          hit,
          concurrency,
          samples,
          settleMs,
        );
        const mobile = await measureCell(
          chosen.map((r) => new URL(r.path, opts.url).toString()),
          (u) => hit(u, MOBILE_UA),
          concurrency,
          samples,
          settleMs,
        );
        segmentation = verdictForSegmentation({
          desktopSegment: desktop.segment,
          mobileSegment: mobile.segment,
          mobileHitRate: mobile.rate,
        });
        progress.succeed(`fase 2 — ${decorationsOut.length} decorações avaliadas`);
      }
    }

    // ---------------------------------------------------------------- phase C
    const loaderPhaseRuns = async (): Promise<boolean> => {
      loadersSkipped = await noInvokeSurface(opts, hit);
      return loadersSkipped === null;
    };
    if (wantLoaders) {
      const probes = loadProbes(opts);
      if (probes.length === 0) {
        console.log(chalk.yellow("  fase 3 pulada — sem --dir, nada de blocks.gen.json"));
      } else if (!(await loaderPhaseRuns())) {
        console.log(chalk.yellow(`  fase 3 pulada — ${loadersSkipped}`));
      } else {
        progress.start(`fase 3 — ${probes.length} loaders (serial + fanned)`);
        const lSamples = Math.max(2, opts.loaderSamples ?? 8);
        for (const lp of probes) {
          loadersOut.push(await probeLoader(lp, opts.url, hit, lSamples, concurrency, loaderCacheBytes));
        }
        progress.succeed(`fase 3 — ${loadersOut.length} loaders medidos`);
      }
    }
  } catch (err) {
    progress.stop();
    if (err instanceof RequestBudgetExceeded) {
      truncated = true;
      console.log(chalk.yellow(`  ⚠ ${err.message} — relatório parcial`));
    } else if (err instanceof DeployDetected) {
      deployChangedMidRun = true;
      console.log(chalk.red(`  ✖ ${err.message}`));
    } else {
      console.error(err);
      return 2;
    }
  }

  const checks = buildChecks({
    routes,
    decorationsOut,
    loadersOut,
    loadersSkipped,
    segmentation,
    deployChangedMidRun,
  });
  const allIssues = checks.flatMap((c) => c.issues);
  const run: Run = {
    schemaVersion: "0.1",
    id: runId,
    timestamp: new Date().toISOString(),
    prodUrl: "",
    candUrl: opts.url,
    flows: [],
    viewports: ["desktop" as Viewport],
    cep: "",
    durationMs: Date.now() - t0,
    verdict: computeVerdict(checks, allIssues, { pagesAnalyzed: routes.length }),
    topIssues: allIssues.slice(0, 10),
    issues: allIssues,
    checks,
    flowCaptures: [],
  };
  writeRunReportJson(paths.runDir, run);
  writeRunReportHtml(paths.runDir, renderHtmlReport(run, paths.runDir));

  const artifact = {
    schemaVersion: "0.1",
    url: opts.url,
    runId,
    timestamp: run.timestamp,
    settleMs,
    samples,
    ua: desktopUa,
    cacheVersion,
    deployChangedMidRun,
    truncated,
    requestCount: issued,
    loaderCacheBytes,
    routes,
    decorations: decorationsOut,
    segmentation,
    loaders: loadersOut,
    loadersSkipped,
  };
  writeFileSync(join(paths.runDir, "cache-probe.json"), `${JSON.stringify(artifact, null, 2)}\n`, "utf8");

  printSummary(artifact);
  if (opts.json) console.log(JSON.stringify({ runId, ...summaryNumbers(artifact) }));
  console.log(chalk.dim(`  → ${paths.reportHtml}`));

  if (opts.open) {
    const { default: open } = await import("open");
    await open(paths.reportHtml).catch(() => undefined);
  }
  if (deployChangedMidRun) return 4;
  if (truncated) return 3;
  return allIssues.some((i) => i.severity === "critical" || i.severity === "high") ? 1 : 0;
}

// ---------------------------------------------------------------------------

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function selectRoutes(opts: CacheGapOptions): Promise<string[]> {
  const scope = scopeOrExit({ routes: opts.routes });
  const picked = await selectRoutesUnscoped(opts, scope);
  return picked.length === 0 ? picked : scopePathsOrExit(picked, scope, "route(s)");
}

async function selectRoutesUnscoped(opts: CacheGapOptions, scope: RoutesScope | null): Promise<string[]> {
  const max = resolveDeprecatedPagesLimit(opts, 20);
  if (max === 0) return [];
  if (opts.urls) {
    const raw = existsSync(opts.urls)
      ? readFileSync(opts.urls, "utf8").split("\n")
      : opts.urls.split(",");
    return raw.map((s) => s.trim()).filter(Boolean).slice(0, max);
  }
  const urls = await resolveSitemapUrls(opts.url, undefined, { scope });
  const paths = urls.map((u) => {
    try {
      return new URL(u).pathname;
    } catch {
      return u;
    }
  });
  return quotaSample(paths, max);
}

/**
 * Spread the sample across cache profiles rather than across path prefixes.
 *
 * A VTEX sitemap is dominated by `/slug/p`, so prefix bucketing degenerates into
 * a PDP list and the report says nothing about listing pages.
 */
export function quotaSample(paths: string[], max: number): string[] {
  const buckets = new Map<string, string[]>();
  for (const p of paths) {
    if (classifyPath(p) === "auth") continue; // BYPASS by design; pollutes the rate
    const k = classifyPath(p);
    (buckets.get(k) ?? buckets.set(k, []).get(k)!).push(p);
  }
  const quotas: Record<string, number> = {
    home: 1,
    search: 1,
    plp: Math.floor(max * 0.4),
    pdp: Math.floor(max * 0.4),
  };
  const out: string[] = [];
  for (const [kind, list] of buckets) {
    const q = quotas[kind] ?? Math.max(1, Math.floor(max * 0.1));
    out.push(...list.slice(0, q));
  }
  return out.slice(0, max);
}

function pickOnePerProfile(routes: RouteResult[], deep: number): RouteResult[] {
  const seen = new Set<string>();
  const out: RouteResult[] = [];
  for (const r of routes) {
    const key = r.profile ?? r.kind;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(r);
    if (out.length >= deep) return out;
  }
  for (const r of routes) {
    if (out.length >= deep) break;
    if (!out.includes(r)) out.push(r);
  }
  return out;
}

/**
 * Paired probe: for each route, the bare URL and the decorated URL back to back.
 *
 * The unpaired version of this measured a control ONCE at the start of the phase
 * and compared every decoration against it — and it produced a false LEAK on a
 * param that provably is not in the key. `caches.default` is per-colo, so a
 * request can MISS simply by landing where the entry was never stored, and that
 * noise moves per route and per moment. A control measured minutes earlier does
 * not cancel it.
 *
 * Measuring the pair adjacently does: both requests meet the same colo, in the
 * same instant. A route where the BARE url misses is a cold colo, not a leak, and
 * its sample is discarded rather than counted against the decoration.
 *
 * The decorated URL is still never primed — priming it would create an entry FOR
 * it, after which it hits whether or not the param is in the key, answering "is
 * this cacheable" instead of "does it share the baseline entry".
 */
async function measurePaired(
  pairs: { bare: string; decorated: string; retry: string }[],
  hit: (url: string, ua?: string, body?: unknown) => Promise<Sample>,
  concurrency: number,
): Promise<{
  rate: number | null;
  segment: string | null;
  missed: number;
  usable: number;
  discarded: number;
}> {
  const states: CacheState[] = [];
  let segment: string | null = null;
  let missed = 0;
  let discarded = 0;
  await runWithConcurrency(pairs, concurrency, async (pair) => {
    const bare = await hit(pair.bare);
    segment ??= bare.segment;
    // Cold colo (or a route that stopped caching) — nothing to compare against.
    if (bare.state !== "hit" && bare.state !== "stale-hit") {
      discarded++;
      return;
    }
    const dec = await hit(pair.decorated);
    if (dec.state !== "miss") {
      states.push(dec.state);
      return;
    }
    // Confirm before accusing. A miss here is either a real leak or the colo
    // drifting between the two halves of the pair. The retry carries a FRESH
    // value on purpose: reusing the first one would hit the entry that first
    // request just created and mask every genuine leak.
    const again = await hit(pair.retry);
    states.push(again.state);
    if (again.state === "miss") missed++;
  });
  return {
    rate: hitRate(states),
    segment,
    missed,
    usable: states.length,
    discarded,
  };
}

async function measureCell(
  urls: string[],
  hit: (url: string, ua?: string) => Promise<Sample>,
  concurrency: number,
  samples: number,
  settleMs: number,
): Promise<{ rate: number | null; segment: string | null; perUrl: { url: string; rate: number | null }[] }> {
  await runWithConcurrency(urls, concurrency, async (u) => {
    await hit(u);
  });
  await sleep(settleMs);
  const perUrl: { url: string; rate: number | null }[] = [];
  const all: CacheState[] = [];
  let segment: string | null = null;
  await runWithConcurrency(urls, concurrency, async (u) => {
    const ss: Sample[] = [];
    for (let i = 0; i < samples; i++) ss.push(await hit(u));
    segment ??= ss.find((s) => s.segment)?.segment ?? null;
    const states = ss.map((s) => s.state);
    all.push(...states);
    perUrl.push({ url: u, rate: hitRate(states) });
  });
  return { rate: hitRate(all), segment, perUrl };
}

/**
 * Why the loader phase cannot run, or null when it can. v8 serves no `/deco/invoke`
 * (every call is a server function), and its worker answers 404 under `/deco/*`
 * — probing it measures 404 pages and reports a loader as "not invocable". The
 * explicit major wins; otherwise one `/deco/meta` request decides, and a 404 is
 * taken as "no invoke surface" without claiming which framework answered.
 */
async function noInvokeSurface(
  opts: CacheGapOptions,
  hit: (url: string) => Promise<Sample>,
): Promise<string | null> {
  if (opts.candMajor === 8)
    return `this candidate serves no ${decoRoutes.invoke} (deco v8 uses server functions)`;
  if (opts.candMajor === 7) return null;
  const meta = await hit(new URL(decoRoutes.meta, opts.url).toString());
  return meta.status === 404
    ? `${decoRoutes.meta} answers 404: this candidate serves no ${decoRoutes.invoke}`
    : null;
}

function loadProbes(opts: CacheGapOptions): LoaderProbe[] {
  if (!opts.dir) return [];
  const file = join(opts.dir, ...decoRoutes.blocksFile);
  if (!existsSync(file)) {
    console.log(chalk.yellow(`  fase 3 pulada — ${file} não existe`));
    return [];
  }
  return extractLoaderProps(JSON.parse(readFileSync(file, "utf8")), opts.loaderLimit ?? 25);
}

/**
 * Measure one loader twice on purpose.
 *
 * `serial` reuses one connection so requests tend to land on the same isolate —
 * the ceiling: "if you always hit a warm isolate, what does the cache buy?".
 * `fanned` sprays isolates — the realistic number. The GAP between them is the
 * isolate-fragmentation cost, and it is what separates "the loader cache is
 * broken" from "the cache is fine, there are simply too many isolates". Neither
 * number alone tells you which.
 */
async function probeLoader(
  lp: LoaderProbe,
  base: string,
  hit: (url: string, ua?: string, body?: unknown) => Promise<Sample>,
  samples: number,
  concurrency: number,
  capBytes: number,
): Promise<LoaderResultOut> {
  const url = new URL(`${decoRoutes.invoke}/${lp.loaderKey}`, base).toString();
  // Reproduce what `cms/resolve.ts` hands a commerce loader at render time:
  // the block's own props PLUS the injected page context. Without the latter the
  // VTEX PLP loader has nothing to resolve from and answers `null`.
  const payload: Record<string, unknown> = { ...lp.props };
  if (lp.pagePath) {
    payload.__pagePath = lp.pagePath;
    payload.__pageUrl = new URL(lp.pagePath, base).toString();
  }
  const out: LoaderResultOut = {
    loaderKey: lp.loaderKey,
    references: lp.references,
    propsSource: lp.propsSource,
    bytes: null,
    serialWarmFraction: null,
    fannedWarmFraction: null,
    isolateFragmentationCost: null,
    p50SerialMs: null,
    p50FannedMs: null,
    entriesUntilEviction: null,
    error: null,
  };

  try {
    const serial: number[] = [];
    let lastStatus = 0;
    let lastBytes = 0;
    for (let i = 0; i < samples; i++) {
      const s = await hit(url, undefined, payload);
      lastStatus = s.status;
      lastBytes = s.bytes;
      // A non-2xx or a stub body is an error page, not a cache entry — ranking
      // its byte size would be meaningless.
      if (s.status >= 200 && s.status < 300 && s.bytes >= 200) out.bytes ??= s.bytes;
      serial.push(s.durationMs);
    }

    // Not every `__resolveType` in the decofile is invokable on its own. The
    // `extensions/*` loaders are resolved inline while the CMS builds a page and
    // 404 here; a few site loaders legitimately return nothing without their
    // section's context. Say which, instead of reporting a blank row — the
    // timings for those are error-path timings and mean nothing.
    if (out.bytes == null) {
      out.error =
        lastStatus === 404
          ? "not invokable standalone (404) — resolved inline during page render"
          : lastBytes === 0
            ? "returned an empty body — needs its section's context"
            : `unusable response (status ${lastStatus}, ${lastBytes}B)`;
      return out;
    }
    const fanned: number[] = [];
    await runWithConcurrency(
      Array.from({ length: samples }, (_, i) => i),
      concurrency,
      async () => {
        fanned.push((await hit(url, undefined, payload)).durationMs);
      },
    );

    out.serialWarmFraction = estimateWarmFraction(serial);
    out.fannedWarmFraction = estimateWarmFraction(fanned);
    if (out.serialWarmFraction != null && out.fannedWarmFraction != null) {
      out.isolateFragmentationCost = out.serialWarmFraction - out.fannedWarmFraction;
    }
    out.p50SerialMs = median(serial);
    out.p50FannedMs = median(fanned);
    if (out.bytes != null) out.entriesUntilEviction = entriesUntilEviction(out.bytes, capBytes);
  } catch (err) {
    if (err instanceof RequestBudgetExceeded || err instanceof DeployDetected) throw err;
    out.error = (err as Error).message;
  }
  return out;
}

// ---------------------------------------------------------------------------

interface Artifact {
  routes: RouteResult[];
  decorations: DecorationResultOut[];
  loaders: LoaderResultOut[];
  segmentation: { verdict: string; why: string };
  deployChangedMidRun: boolean;
  requestCount: number;
  loaderCacheBytes: number;
}

function summaryNumbers(a: Artifact) {
  const measurable = a.routes.filter((r) => r.hitRate != null);
  return {
    htmlHitRate: measurable.length
      ? measurable.reduce((s, r) => s + (r.hitRate ?? 0), 0) / measurable.length
      : null,
    degradedRoutes: a.routes.filter((r) => r.reason === "degraded").length,
    keyLeaks: a.decorations.filter((d) => d.verdict === "leak").map((d) => d.id),
    requestCount: a.requestCount,
  };
}

function buildChecks(args: {
  routes: RouteResult[];
  decorationsOut: DecorationResultOut[];
  loadersOut: LoaderResultOut[];
  loadersSkipped?: string | null;
  segmentation: { verdict: string; why: string };
  deployChangedMidRun: boolean;
}): CheckResult[] {
  const { routes, decorationsOut, loadersOut, segmentation } = args;
  const checks: CheckResult[] = [];
  const mk = (id: string, sev: Issue["severity"], summary: string, details?: string): Issue => ({
    id,
    severity: sev,
    category: "performance",
    check: "cache-gap",
    summary,
    details,
  });

  // --- key leaks
  const leakIssues: Issue[] = decorationsOut
    .filter((d) => d.verdict === "leak")
    .map((d) => mk(`cache-key-leak-${d.id}`, "high", `\`${d.param}\` breaks the cache key`, d.why));
  if (segmentation.verdict === "not-segmented") {
    leakIssues.push(
      mk("cache-device-not-segmented", "high", "mobile and desktop share one cache entry", segmentation.why),
    );
  }
  checks.push({
    name: "cache-key-leak",
    status: leakIssues.length ? "fail" : "pass",
    severity: "high",
    durationMs: 0,
    summary: leakIssues.length
      ? `${leakIssues.length} decoração(ões) quebram a chave`
      : "nenhuma decoração quebra a chave",
    data: { decorations: decorationsOut, segmentation },
    issues: leakIssues,
  });

  // --- bypass / degraded
  const degraded = routes.filter((r) => r.reason === "degraded");
  checks.push({
    name: "cache-bypass",
    status: degraded.length ? "warn" : "pass",
    severity: "medium",
    durationMs: 0,
    summary: degraded.length
      ? `${degraded.length} rota(s) nunca cacheiam (degraded)`
      : "nenhuma rota degradada",
    data: { degraded: degraded.map((r) => r.path), routes },
    issues: degraded.length
      ? [
          mk(
            "cache-degraded-routes",
            "medium",
            `${degraded.length} rotas respondem BYPASS/degraded`,
            degraded.map((r) => r.path).join("\n"),
          ),
        ]
      : [],
  });

  // --- loader size / fragmentation
  // Skipped, not pass: "0 loaders measured" next to a green tick reads as "loaders are small".
  if (args.loadersSkipped) {
    checks.push({
      name: "loader-cache-size",
      status: "skipped",
      severity: "medium",
      durationMs: 0,
      summary: `loaders não medidos — ${args.loadersSkipped}`,
      data: { loaders: loadersOut },
      issues: [],
    });
    return checks;
  }
  const big = loadersOut.filter((l) => (l.bytes ?? 0) > 512 * 1024);
  checks.push({
    name: "loader-cache-size",
    status: big.length ? "warn" : "pass",
    severity: "medium",
    durationMs: 0,
    summary: big.length
      ? `${big.length} loader(s) com entrada > 512 KB`
      : `${loadersOut.length} loaders medidos`,
    data: { loaders: loadersOut },
    issues: big.map((l) =>
      mk(
        `loader-entry-large-${l.loaderKey}`,
        "medium",
        `${l.loaderKey} cacheia ${Math.round((l.bytes ?? 0) / 1024)} KB por entrada`,
        `cabem ~${l.entriesUntilEviction} entradas antes de evicção`,
      ),
    ),
  });

  return checks;
}

function printSummary(a: Artifact & Record<string, unknown>): void {
  const n = summaryNumbers(a);
  console.log("");
  console.log(chalk.bold("  cache-gap"));
  console.log(
    `  HTML hit rate: ${n.htmlHitRate == null ? "n/a" : `${Math.round(n.htmlHitRate * 100)}%`}   rotas degradadas: ${n.degradedRoutes}   requests: ${n.requestCount}`,
  );
  for (const d of a.decorations) {
    const mark =
      d.verdict === "leak"
        ? chalk.red("LEAK")
        : d.verdict === "ok"
          ? chalk.green("ok")
          : d.verdict === "expected-fragmentation"
            ? chalk.cyan("segmenta")
            : chalk.yellow("?");
    console.log(`   ${mark.padEnd(16)} ${String(d.param ?? d.id).padEnd(24)} ${d.why}`);
  }
  console.log(`   segmentação: ${a.segmentation.verdict} — ${a.segmentation.why}`);
  const usable = a.loaders.filter((l) => l.bytes != null);
  for (const l of usable.slice(0, 8)) {
    const kb = `${Math.round((l.bytes ?? 0) / 1024)}KB`;
    const frag =
      l.isolateFragmentationCost == null ? "?" : `${Math.round(l.isolateFragmentationCost * 100)}%`;
    console.log(
      `   ${l.loaderKey.slice(0, 44).padEnd(44)} ${kb.padStart(7)}  frag ${frag.padStart(5)}  ~${l.entriesUntilEviction} entradas`,
    );
  }
  const skipped = a.loaders.length - usable.length;
  if (skipped > 0) console.log(chalk.dim(`   (${skipped} loader(s) não invocáveis isoladamente)`));
  console.log("");
}
