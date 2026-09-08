import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  cacheGapCommand,
  type ProbeFetch,
  type ProbeResponse,
} from "../../src/commands/cache-gap.ts";

const OUT = join(process.cwd(), ".tmp-cache-gap-test");
afterEach(() => rmSync(OUT, { recursive: true, force: true }));

const res = (h: Record<string, string>, durationMs = 50): ProbeResponse => ({
  status: 200,
  headers: { get: (n: string) => h[n.toLowerCase()] ?? null },
  bytes: 2048,
  durationMs,
});

function latestArtifact(): any {
  const runs = join(OUT, "runs");
  const dirs = readFileSync; // silence unused
  void dirs;
  const { readdirSync } = require("node:fs");
  const [runId] = readdirSync(runs).sort().reverse();
  return JSON.parse(readFileSync(join(runs, runId, "cache-probe.json"), "utf8"));
}

const base = {
  url: "https://cand.example.com",
  output: OUT,
  urls: "/a,/b",
  samples: 3,
  settle: 0,
  deep: 0,
  pages: 2,
  loaders: false,
  concurrency: 1,
};

describe("cacheGapCommand — the priming request must not count", () => {
  /**
   * The bug this guards: the worker stores its response inside
   * `ctx.waitUntil(cache.put)`, so the FIRST request after a cold start always
   * reports MISS even on a perfectly healthy route. Counting that priming
   * request in the denominator is what produced ~17 false "never caches" in the
   * manual scan this command replaces.
   */
  it("reports 100% when every post-settle sample hits", async () => {
    const seen = new Map<string, number>();
    const probe: ProbeFetch = async (url) => {
      const n = (seen.get(url) ?? 0) + 1;
      seen.set(url, n);
      // attempt 1 = the prime (MISS, as the real worker behaves); the rest HIT
      return n === 1
        ? res({ "x-cache": "MISS", "x-cache-version": "v1", "x-cache-profile": "listing" })
        : res({ "x-cache": "HIT", "x-cache-version": "v1", "x-cache-profile": "listing" });
    };

    await cacheGapCommand({ ...base }, probe);

    const a = latestArtifact();
    expect(a.routes).toHaveLength(2);
    for (const r of a.routes) expect(r.hitRate).toBe(1);
  });

  it("still reports a genuine never-cacher as 0%", async () => {
    const probe: ProbeFetch = async () =>
      res({ "x-cache": "MISS", "x-cache-version": "v1" });
    await cacheGapCommand({ ...base }, probe);
    for (const r of latestArtifact().routes) expect(r.hitRate).toBe(0);
  });

  // A degraded route renders fine and is refused by the worker on purpose —
  // it must not silently drag the hit rate down as if it were a miss.
  it("keeps a degraded route out of the hit rate and names it", async () => {
    const probe: ProbeFetch = async () =>
      res({ "x-cache": "BYPASS", "x-cache-reason": "degraded", "x-cache-version": "v1" });
    await cacheGapCommand({ ...base }, probe);
    const a = latestArtifact();
    for (const r of a.routes) expect(r.hitRate).toBeNull();
    expect(a.routes.every((r: any) => r.reason === "degraded")).toBe(true);
  });
});

describe("cacheGapCommand — the differential is paired", () => {
  const deepBase = { ...base, urls: "/a,/b,/c,/d", pages: 4, deep: 4, decorations: "utm" };

  /**
   * Regression for a real false positive. A first version measured one control
   * at the start of the phase and compared every decoration against it. Because
   * `caches.default` is per-colo, a decorated request can MISS just by landing
   * where the entry was never stored — and a run reported `utm_source` as a key
   * leak on a site where it provably is not in the key.
   *
   * Paired probing kills it: if the BARE half of the pair also misses, the colo
   * was cold and the route is discarded instead of counted.
   */
  it("discards a route whose bare URL also misses instead of calling it a leak", async () => {
    // Warm through phase 1 (4 primes + 4x3 measures = 16), then the colo goes
    // cold: from phase 2 on, EVERY request misses — bare and decorated alike.
    let n = 0;
    const probe: ProbeFetch = async () =>
      ++n <= 16
        ? res({ "x-cache": "HIT", "x-cache-version": "v1", "x-cache-profile": "listing" })
        : res({ "x-cache": "MISS", "x-cache-version": "v1", "x-cache-profile": "listing" });

    await cacheGapCommand({ ...deepBase }, probe);
    const utm = latestArtifact().decorations.find((d: any) => d.id === "utm");
    // The bare half missed on all four, so all four are discarded — never a leak.
    expect(utm.verdict).not.toBe("leak");
    expect(utm.why).toMatch(/colo frio/);
  });

  it("still reports a leak when the bare half hits and the decorated half does not", async () => {
    const probe: ProbeFetch = async (url) =>
      url.includes("utm_source")
        ? res({ "x-cache": "MISS", "x-cache-version": "v1" })
        : res({ "x-cache": "HIT", "x-cache-version": "v1" });
    await cacheGapCommand({ ...deepBase }, probe);
    const utm = latestArtifact().decorations.find((d: any) => d.id === "utm");
    expect(utm.verdict).toBe("leak");
    expect(utm.routesAffected).toBe(4);
  });

  it("calls a shared entry ok", async () => {
    const probe: ProbeFetch = async () => res({ "x-cache": "HIT", "x-cache-version": "v1" });
    await cacheGapCommand({ ...deepBase }, probe);
    const utm = latestArtifact().decorations.find((d: any) => d.id === "utm");
    expect(utm.verdict).toBe("ok");
  });
});

describe("cacheGapCommand — guards", () => {
  it("aborts when the build hash changes mid-run", async () => {
    let n = 0;
    const probe: ProbeFetch = async () =>
      res({ "x-cache": "HIT", "x-cache-version": ++n > 2 ? "v2" : "v1" });
    const code = await cacheGapCommand({ ...base }, probe);
    expect(code).toBe(4);
    expect(latestArtifact().deployChangedMidRun).toBe(true);
  });

  it("stops at the request budget and writes a partial report", async () => {
    const probe: ProbeFetch = async () => res({ "x-cache": "HIT", "x-cache-version": "v1" });
    const code = await cacheGapCommand({ ...base, maxRequests: 3 }, probe);
    expect(code).toBe(3);
    const a = latestArtifact();
    expect(a.truncated).toBe(true);
    expect(a.requestCount).toBe(3);
  });

  it("always writes a loadable report.json alongside the artifact", async () => {
    const probe: ProbeFetch = async () => res({ "x-cache": "HIT", "x-cache-version": "v1" });
    await cacheGapCommand({ ...base }, probe);
    const { readdirSync } = await import("node:fs");
    const [runId] = readdirSync(join(OUT, "runs")).sort().reverse();
    expect(existsSync(join(OUT, "runs", runId!, "report.json"))).toBe(true);
  });
});
