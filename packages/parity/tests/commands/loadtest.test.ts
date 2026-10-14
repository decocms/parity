import { afterEach, describe, expect, it, vi } from "vitest";
import {
  type LoadSample,
  MAX_RPS,
  cacheStateOf,
  loadtestCommand,
  pickTarget,
  runLoad,
  scheduleOffsets,
  summarize,
} from "../../src/commands/loadtest.ts";
import { mockFetch } from "../helpers/mock-fetch.ts";

const headers = (h: Record<string, string>) => new Headers(h);

const sample = (over: Partial<LoadSample>): LoadSample => ({
  path: "/",
  kind: "home",
  device: "mobile",
  segment: null,
  status: 200,
  durationMs: 100,
  state: "unknown",
  ...over,
});

describe("scheduleOffsets", () => {
  it("spaces requests evenly at the requested rate (open loop)", () => {
    const o = scheduleOffsets(10, 2);
    expect(o).toHaveLength(20);
    expect(o[0]).toBe(0);
    expect(o[1]).toBe(100);
    expect(o[19]).toBe(1900);
  });
});

describe("pickTarget", () => {
  it("hits every path with every device within paths × devices requests", () => {
    const paths = ["/", "/a", "/b"];
    const devices = ["mobile", "desktop"] as const;
    const pairs = new Set<string>();
    for (let i = 0; i < paths.length * devices.length; i++) {
      const t = pickTarget(i, paths, devices);
      pairs.add(`${t.path}|${t.device}`);
    }
    expect(pairs.size).toBe(6);
  });
});

describe("cacheStateOf", () => {
  it("reads the worker's x-cache and segment first", () => {
    expect(cacheStateOf(headers({ "x-cache": "HIT", "x-cache-segment": "mobile|r=all" }))).toEqual({
      state: "hit",
      segment: "mobile|r=all",
    });
  });
  it("falls back to cf-cache-status", () => {
    expect(cacheStateOf(headers({ "cf-cache-status": "REVALIDATED" })).state).toBe("hit");
    expect(cacheStateOf(headers({ "cf-cache-status": "EXPIRED" })).state).toBe("miss");
  });
  it("leaves DYNAMIC/BYPASS unknown so a non-cacheable route is not counted as a miss", () => {
    expect(cacheStateOf(headers({ "cf-cache-status": "DYNAMIC" })).state).toBe("unknown");
  });
});

describe("summarize", () => {
  it("computes percentiles over responses only and counts errors in the status mix", () => {
    const ss = [
      ...Array.from({ length: 100 }, (_, i) => sample({ durationMs: i + 1, state: "hit" })),
      sample({ status: 0, durationMs: 30_000 }),
    ];
    const s = summarize(ss);
    expect(s.requests).toBe(101);
    expect(s.status).toEqual({ "200": 100, error: 1 });
    expect(s.p50Ms).toBe(51); // 50.5 rounded — the timeout is not a latency
    expect(s.p95Ms).toBe(95);
    expect(s.p99Ms).toBe(99);
    expect(s.hitRate).toBe(1);
  });
  it("reports hitRate null, not 0%, when no response carried a cache header", () => {
    expect(summarize([sample({}), sample({})]).hitRate).toBeNull();
  });
});

describe("runLoad", () => {
  let restore = () => {};
  afterEach(() => restore());

  it("warms both device segments and reports hit rate per segment", async () => {
    // Devices rotate per request, so even calls are mobile, odd are desktop:
    // a desktop-warm / mobile-cold cache — the exact case an aggregate hides.
    let n = 0;
    const m = mockFetch(() => {
      const mobile = n++ % 2 === 0;
      return {
        status: 200,
        body: "<html></html>",
        headers: mobile
          ? { "x-cache": "MISS", "x-cache-segment": "mobile|r=all" }
          : { "x-cache": "HIT", "x-cache-segment": "desktop|r=all" },
      };
    });
    restore = m.restore;

    const r = await runLoad({
      baseUrl: "https://example.test",
      paths: ["/", "/p/x/p"],
      devices: ["mobile", "desktop"],
      rps: 40,
      durationSec: 0.5,
    });

    expect(m.calls).toHaveLength(20);
    expect(r.scheduled).toBe(20);
    expect(r.sent).toBe(20);
    expect(r.dropped).toBe(0);
    expect(r.coverage).toBe(1);
    expect(r.overall.hitRate).toBe(0.5);
    const segs = Object.keys(r.bySegment).sort();
    expect(segs).toEqual(["desktop|r=all", "mobile|r=all"]);
    expect(r.bySegment["mobile|r=all"]!.hitRate).toBe(0);
    expect(r.bySegment["desktop|r=all"]!.hitRate).toBe(1);
    expect(r.byDevice.mobile!.requests).toBe(10);
    expect(Object.keys(r.byKind).length).toBeGreaterThan(0);
  });

  it("buckets an unreported segment under the device, not a shared null", async () => {
    restore = mockFetch(() => ({ status: 200, body: "" })).restore;
    const r = await runLoad({
      baseUrl: "https://example.test",
      paths: ["/"],
      devices: ["mobile", "desktop"],
      rps: 40,
      durationSec: 0.1,
    });
    expect(Object.keys(r.bySegment).sort()).toEqual(["desktop:unreported", "mobile:unreported"]);
  });
});

describe("loadtestCommand guards", () => {
  let restore = () => {};
  afterEach(() => {
    restore();
    vi.restoreAllMocks();
  });

  it("refuses to run with no paths — nothing measured is not a pass", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const m = mockFetch(() => ({ status: 404, body: "" }));
    restore = m.restore;
    const code = await loadtestCommand({
      url: "https://example.test",
      rps: 5,
      duration: 1,
      devices: "mobile",
    });
    expect(code).toBe(2);
    expect(m.calls.every((u) => !u.endsWith("/"))).toBe(true); // only sitemap lookups, no load
  });

  it("refuses a rate above the hard cap before sending anything", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const m = mockFetch(() => ({ status: 200, body: "" }));
    restore = m.restore;
    const code = await loadtestCommand({
      url: "https://example.test",
      paths: "/",
      rps: MAX_RPS + 1,
      duration: 1,
      devices: "mobile",
    });
    expect(code).toBe(2);
    expect(m.calls).toHaveLength(0);
  });
});
