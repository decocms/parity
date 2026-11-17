import { describe, expect, it } from "vitest";
import {
  type CandProbe,
  captureDegradation,
  judgeProbe,
  judgeRecheck,
  markDegradedCaptures,
  watchesCandHealth,
} from "../../src/engine/cand-health.ts";
import { detectRunCaveats } from "../../src/engine/run-context.ts";
import { buildCandHealthReport } from "../../src/engine/cand-health.ts";
import type { NetworkEntry } from "../../src/types/schema.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";

const U = "http://localhost:3000/";
const MB = 1024 * 1024;
const base = (over: Partial<CandProbe> = {}): CandProbe => ({
  url: U,
  status: 200,
  bytes: 1.9 * MB,
  ms: 1200,
  ...over,
});
const doc = (bytes: number | null, durationMs = 900, url = U): NetworkEntry => ({
  url,
  method: "GET",
  status: 200,
  resourceType: "document",
  fromCache: false,
  bytes,
  durationMs,
  cacheControl: null,
  serverTiming: null,
  decoSection: null,
});
const cap = (over: Parameters<typeof makePageCapture>[0] = {}, bytes: number | null = 1.9 * MB, ms = 900) =>
  makePageCapture({ url: U, side: "cand", network: [doc(bytes, ms)], ...over });

describe("judgeProbe", () => {
  it("true positives: bytes collapse, no answer, new 5xx, slowness", () => {
    expect(judgeProbe(base(), { status: 200, bytes: 245 * 1024, ms: 900 })).toBe("bytes-collapsed");
    expect(judgeProbe(base(), { status: 0, bytes: null, ms: 90_000 })).toBe("no-answer");
    expect(judgeProbe(base(), { status: 502, bytes: 10, ms: 100 })).toBe("server-error");
    expect(judgeProbe(base(), { status: 200, bytes: 1.9 * MB, ms: 20_000 })).toBe("slow");
  });

  it("false positives: a page that is small on both sides, a consistent 404/500, a fast absolute time", () => {
    expect(judgeProbe(base({ bytes: 3_000 }), { status: 200, bytes: 3_000, ms: 1200 })).toBeNull();
    expect(judgeProbe(base({ status: 404, bytes: 8_000 }), { status: 404, bytes: 8_000, ms: 900 })).toBeNull();
    expect(judgeProbe(base({ status: 500, bytes: 8_000 }), { status: 500, bytes: 8_000, ms: 900 })).toBeNull();
    // 20 ms -> 150 ms is 7x and nothing.
    expect(judgeProbe(base({ ms: 20 }), { status: 200, bytes: 1.9 * MB, ms: 150 })).toBeNull();
    // never answered at priming: no healthy baseline to degrade from
    expect(judgeProbe(base({ status: 0, bytes: null }), { status: 200, bytes: 5, ms: 1 })).toBeNull();
  });
});

describe("judgeRecheck", () => {
  const baselines = new Map([
    [U, base()],
    ["http://localhost:3000/b", base({ url: "http://localhost:3000/b" })],
    ["http://localhost:3000/c", base({ url: "http://localhost:3000/c" })],
  ]);
  const ok = { status: 200, bytes: 1.9 * MB, ms: 1000 };
  const slow = { status: 200, bytes: 1.9 * MB, ms: 30_000 };

  it("one slow request is within tolerance", () => {
    const v = judgeRecheck(baselines, new Map([[U, slow], ["http://localhost:3000/b", ok], ["http://localhost:3000/c", ok]]));
    expect(v.degraded).toBe(false);
  });
  it("slowness on several URLs is degradation", () => {
    const v = judgeRecheck(baselines, new Map([[U, slow], ["http://localhost:3000/b", slow], ["http://localhost:3000/c", ok]]));
    expect(v.degraded).toBe(true);
    expect(v.evidence).toHaveLength(2);
  });
  it("hard evidence on one URL is enough", () => {
    const v = judgeRecheck(baselines, new Map([[U, { status: 0, bytes: null, ms: 90_000 }]]));
    expect(v.degraded).toBe(true);
  });
  it("a healthy server is not degraded, and an empty re-request judges nothing", () => {
    expect(judgeRecheck(baselines, new Map([...baselines.keys()].map((k) => [k, ok]))).degraded).toBe(false);
    expect(judgeRecheck(baselines, new Map()).degraded).toBe(false);
  });
});

describe("markDegradedCaptures", () => {
  const baselines = new Map([[U, base()], ["http://localhost:3000/b", base({ url: "http://localhost:3000/b" })]]);
  const healthy = judgeRecheck(baselines, new Map());
  const bad = judgeRecheck(baselines, new Map([[U, { status: 0, bytes: null, ms: 1 }]]));

  it("marks only the captures with their own evidence when the run is degraded", () => {
    const collapsed = cap({}, 245 * 1024);
    const fine = cap({ url: "http://localhost:3000/b" }, 1.9 * MB);
    fine.network = [doc(1.9 * MB, 900, "http://localhost:3000/b")];
    const r = markDegradedCaptures([collapsed, fine], baselines, bad);
    expect(r).toEqual({ degraded: true, marked: 1 });
    expect(collapsed.candDegraded).toMatch(/245 KB against 1946 KB/);
    expect(fine.candDegraded).toBeUndefined();
  });

  it("a single collapsed capture on a healthy re-request is not called degraded", () => {
    const c = cap({}, 245 * 1024);
    expect(markDegradedCaptures([c], baselines, healthy)).toEqual({ degraded: false, marked: 0 });
    expect(c.candDegraded).toBeUndefined();
  });

  it("two collapsed captures degrade the run even if the server recovered", () => {
    const a = cap({}, 245 * 1024);
    const b = cap({ viewport: "desktop" }, 200 * 1024);
    expect(markDegradedCaptures([a, b], baselines, healthy).marked).toBe(2);
  });

  it("a candidate answering 404 consistently stays live", () => {
    const bl = new Map([[U, base({ status: 404, bytes: 9_000 })]]);
    const c = cap({ status: 404 }, 9_000);
    expect(captureDegradation(c, bl)).toBeNull();
    expect(markDegradedCaptures([c, cap({ status: 404 }, 9_000)], bl, judgeRecheck(bl, new Map())).degraded).toBe(false);
  });

  it("a page that is small at priming and at capture is not degraded", () => {
    const bl = new Map([[U, base({ bytes: 2_000 })]]);
    const cs = [cap({}, 2_000), cap({ viewport: "desktop" }, 1_900)];
    expect(markDegradedCaptures(cs, bl, judgeRecheck(bl, new Map())).degraded).toBe(false);
  });

  it("status 0 after a good prime is marked only once the run is degraded", () => {
    const c = cap({ status: 0, network: [] });
    expect(markDegradedCaptures([c], baselines, healthy).marked).toBe(0);
    expect(markDegradedCaptures([c], baselines, bad).marked).toBe(1);
  });

  it("nothing to compare against (no baselines) never marks", () => {
    expect(markDegradedCaptures([cap({}, 1)], new Map(), bad)).toEqual({ degraded: false, marked: 0 });
  });

  it("never touches prod captures", () => {
    const p = makePageCapture({ url: U, side: "prod", network: [doc(10)] });
    expect(captureDegradation(p, baselines)).toBeNull();
  });
});

describe("scope and caveat", () => {
  it("watches local candidates only", () => {
    expect(watchesCandHealth("http://localhost:3000")).toBe(true);
    expect(watchesCandHealth("https://slow-but-remote.example")).toBe(false);
  });

  const input = {
    prodUrl: "https://prod.example",
    candUrl: "http://localhost:3000",
    prodPages: [],
    candPages: [],
    llmEnabled: true,
  };
  it("emits cand-degraded naming the URLs and before/after numbers; none when healthy", () => {
    const baselines = new Map([[U, base()]]);
    const bad = judgeRecheck(baselines, new Map([[U, { status: 200, bytes: 245 * 1024, ms: 20_000 }]]));
    const report = buildCandHealthReport(baselines, bad, { degraded: true, marked: 3 });
    const c = detectRunCaveats({ ...input, candHealth: report }).find((x) => x.id === "cand-degraded");
    expect(c?.level).toBe("warn");
    expect(c?.detail).toContain(U);
    expect(c?.detail).toContain("1946 KB");
    expect(c?.detail).toContain("245 KB");
    const healthy = buildCandHealthReport(baselines, judgeRecheck(baselines, new Map()), { degraded: false, marked: 0 });
    expect(detectRunCaveats({ ...input, candHealth: healthy }).map((x) => x.id)).not.toContain("cand-degraded");
  });
  it("a remote candidate with a slow page produces no cand-degraded (nothing is watched)", () => {
    const ids = detectRunCaveats({ ...input, candUrl: "https://cand.example", candHealth: undefined }).map((x) => x.id);
    expect(ids).not.toContain("cand-degraded");
  });
});
