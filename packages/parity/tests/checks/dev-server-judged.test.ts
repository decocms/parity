import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { cacheCoverage } from "../../src/checks/cache-coverage.ts";
import { runAllChecks } from "../../src/checks/index.ts";
import { cookieCepModalCls } from "../../src/checks/cookie-cep-modal-cls.ts";
import { httpStatusParity } from "../../src/checks/http-status.ts";
import { isCandDevServer } from "../../src/checks/lib/dev-server.ts";
import { lighthouseScores } from "../../src/checks/lighthouse-scores.ts";
import { networkSummaryDelta } from "../../src/checks/network-summary.ts";
import { webVitalsMobile } from "../../src/checks/web-vitals.ts";
import { computeScore, computeVerdict } from "../../src/engine/verdict.ts";
import { loadCheckContext, saveCheckContext, saveFetchLog } from "../../src/storage/capture-store.ts";
import type { CheckResult, NetworkEntry, PageCapture, WebVitals } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

function net(over: Partial<NetworkEntry> = {}): NetworkEntry {
  return {
    url: "https://x.com/a.js",
    method: "GET",
    status: 200,
    resourceType: "script",
    fromCache: false,
    bytes: 1000,
    durationMs: 50,
    cacheControl: null,
    serverTiming: null,
    decoSection: null,
    ...over,
  };
}

const good: WebVitals = { lcp: 1500, fcp: 800, ttfb: 200, inp: 100, cls: 0.05 };
const bad: WebVitals = { lcp: 5000, fcp: 3500, ttfb: 1500, inp: 600, cls: 0.4 };

const DEV_MARKER = net({ url: "http://localhost:5173/@vite/client", resourceType: "script" });
// 7x the volume prod has, every file a hashed asset with no cache header: the dev server's shape.
const manyModules = (origin: string) =>
  Array.from({ length: 70 }, (_, i) =>
    net({ url: `${origin}/assets/chunk${i}.deadbeef.js`, bytes: 30_000 }),
  );
const prodNet = Array.from({ length: 10 }, (_, i) =>
  net({ url: `https://shop.com/p${i}.js`, cacheControl: "public, max-age=31536000", fromCache: true }),
);

type Shape = "dev" | "local-build" | "staging";
function cand(shape: Shape, over: Partial<PageCapture> = {}): PageCapture {
  const origin = shape === "staging" ? "https://staging.example.net" : "http://localhost:5173";
  return makePageCapture({
    url: `${origin}/`,
    finalUrl: `${origin}/`,
    side: "cand",
    network: [...(shape === "dev" ? [DEV_MARKER] : []), ...manyModules(origin)],
    ...over,
  });
}
const prod = (over: Partial<PageCapture> = {}) =>
  makePageCapture({
    url: "https://shop.com/",
    finalUrl: "https://shop.com/",
    side: "prod",
    network: prodNet,
    ...over,
  });

const live = (r: CheckResult) => r.issues.filter((i) => !i.inconclusive);

describe("isCandDevServer", () => {
  it("needs a dev toolchain marker, not just a loopback host", () => {
    expect(isCandDevServer([cand("dev")])).toBe(true);
    expect(isCandDevServer([cand("local-build")])).toBe(false);
    expect(isCandDevServer([cand("staging")])).toBe(false);
  });
  it("reads the dev client tag from html and raw source requests", () => {
    expect(
      isCandDevServer([cand("local-build", { html: '<script src="/@vite/client"></script>' })]),
    ).toBe(true);
    expect(
      isCandDevServer([
        cand("local-build", { network: [net({ url: "http://localhost:5173/src/main.tsx?t=1" })] }),
      ]),
    ).toBe(true);
  });
  it("honours --cand-is-production", () => {
    expect(isCandDevServer([cand("dev")], true)).toBe(false);
  });
  it("a remote host serving /@vite/client is not judged as local", () => {
    const p = cand("staging", { network: [net({ url: "https://staging.example.net/@vite/client" })] });
    expect(isCandDevServer([p])).toBe(false);
  });
});

describe("cache-coverage", () => {
  it("dev server: findings kept but inconclusive, check does not fail", () => {
    const r = cacheCoverage(makeContext({ prodPages: [prod()], candPages: [cand("dev")] }));
    expect(r.issues.length).toBeGreaterThan(0);
    expect(r.issues.every((i) => i.inconclusive)).toBe(true);
    expect(r.issues[0]?.details).toContain("dev server");
    expect(r.status).toBe("warn");
  });
  it("production build on localhost: findings stay live and fail", () => {
    const r = cacheCoverage(makeContext({ prodPages: [prod()], candPages: [cand("local-build")] }));
    expect(live(r).length).toBeGreaterThan(0);
    expect(r.status).toBe("fail");
  });
  it("remote staging: unchanged", () => {
    const r = cacheCoverage(makeContext({ prodPages: [prod()], candPages: [cand("staging")] }));
    expect(live(r).length).toBeGreaterThan(0);
    expect(r.status).toBe("fail");
  });
  it("dev server with nothing to demote is still not a bare pass", () => {
    const r = cacheCoverage(
      makeContext({
        candPages: [
          cand("dev", {
            html: '<script type="module" src="/@vite/client"></script>',
            network: [net({ url: "http://localhost:5173/api/cart", resourceType: "fetch" })],
          }),
        ],
      }),
    );
    expect(r.status).toBe("warn");
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]?.inconclusive).toBe(true);
  });
});

describe("network-summary-delta", () => {
  it("dev server: volume divergence is inconclusive and the pair is not counted as judged", () => {
    const r = networkSummaryDelta(makeContext({ prodPages: [prod()], candPages: [cand("dev")] }));
    expect(r.issues.map((i) => i.id)).toEqual(["network:volume:/::mobile"]);
    expect(r.issues[0]?.inconclusive).toBe(true);
    expect(r.status).toBe("warn"); // never "pass" with nothing judged
    expect(r.compared).toBe(0);
    expect(r.inconclusive).toBe(1);
  });
  it("production build on localhost: volume divergence is live", () => {
    const r = networkSummaryDelta(makeContext({ prodPages: [prod()], candPages: [cand("local-build")] }));
    expect(live(r)).toHaveLength(1);
    expect(r.compared).toBe(1);
    expect(r.passed).toBe(0);
  });
  it("remote staging: unchanged", () => {
    const r = networkSummaryDelta(makeContext({ prodPages: [prod()], candPages: [cand("staging")] }));
    expect(live(r)).toHaveLength(1);
  });
  it("dev server: a deco section prod rendered and cand lost stays live", () => {
    const r = networkSummaryDelta(
      makeContext({
        prodPages: [prod({ network: [net({ url: "https://shop.com/a.js", decoSection: "Hero" })] })],
        candPages: [cand("dev", { network: [DEV_MARKER, net({ url: "http://localhost:5173/a.js" })] })],
      }),
    );
    expect(live(r).map((i) => i.id)).toEqual(["network:deco-section-gone:/::mobile:Hero"]);
    expect(r.status).toBe("warn");
  });
});

describe("web-vitals-mobile", () => {
  const withVitals = (shape: Shape) =>
    makeContext({
      prodPages: [prod({ vitals: good })],
      candPages: [cand(shape, { vitals: bad })],
    });
  it("dev server: regressions are inconclusive, not fail", () => {
    const r = webVitalsMobile(withVitals("dev"));
    expect(r.status).toBe("warn");
    expect(r.issues).toHaveLength(1);
    expect(r.issues[0]?.inconclusive).toBe(true);
    expect(r.compared).toBe(0);
    expect(r.inconclusive).toBe(1);
  });
  it("production build on localhost and remote staging: still fail", () => {
    expect(webVitalsMobile(withVitals("local-build")).status).toBe("fail");
    expect(webVitalsMobile(withVitals("staging")).status).toBe("fail");
  });
});

describe("lighthouse-scores", () => {
  const scores = (perf: number, a11y: number) => ({
    performance: perf,
    accessibility: a11y,
    bestPractices: 90,
    seo: 90,
  });
  it("dev server: performance drop is inconclusive, an accessibility drop stays live", () => {
    const r = lighthouseScores(
      makeContext({
        prodPages: [prod({ lhScores: scores(95, 95) })],
        candPages: [cand("dev", { lhScores: scores(40, 60) })],
      }),
    );
    const perf = r.issues.find((i) => i.id.startsWith("lh-score:performance"));
    const a11y = r.issues.find((i) => i.id.startsWith("lh-score:accessibility"));
    expect(perf?.inconclusive).toBe(true);
    expect(a11y?.inconclusive).toBeUndefined();
    expect(r.status).toBe("fail");
  });
  it("dev server, performance only: warn", () => {
    const r = lighthouseScores(
      makeContext({
        prodPages: [prod({ lhScores: scores(95, 95) })],
        candPages: [cand("dev", { lhScores: scores(40, 95) })],
      }),
    );
    expect(r.status).toBe("warn");
  });
});

describe("cookie-cep-modal-cls", () => {
  it("dev server: CLS finding is inconclusive", () => {
    const html = '<div role="dialog">cookies</div>';
    const r = cookieCepModalCls(
      makeContext({
        prodPages: [prod({ html, vitals: good })],
        candPages: [cand("dev", { html, vitals: bad })],
      }),
    );
    expect(r.issues.length).toBeGreaterThan(0);
    expect(r.issues.every((i) => i.inconclusive)).toBe(true);
    expect(r.status).toBe("warn");
  });
});

describe("true positives are preserved on a dev server", () => {
  it("a cand page that answers 500 still fails http-status", () => {
    const r = httpStatusParity(
      makeContext({
        prodPages: [prod({ status: 200 })],
        candPages: [cand("dev", { status: 500 })],
      }),
    );
    expect(live(r).length).toBeGreaterThan(0);
    expect(r.status).toBe("fail");
  });
});

describe("score", () => {
  it("a run whose only findings are dev-server-distorted is not failed or penalised by them", () => {
    const ctx = makeContext({
      prodPages: [prod({ vitals: good })],
      candPages: [cand("dev", { vitals: bad })],
    });
    const checks = [cacheCoverage(ctx), networkSummaryDelta(ctx), webVitalsMobile(ctx)];
    const issues = checks.flatMap((c) => c.issues);
    expect(issues.length).toBeGreaterThanOrEqual(3); // floor: something was demoted
    expect(issues.every((i) => i.inconclusive)).toBe(true);
    expect(computeScore(issues, { pagesAnalyzed: 1 }).score).toBe(100);
    const v = computeVerdict(checks, issues, { pagesAnalyzed: 1 });
    expect(v.status).not.toBe("fail");
    expect(v.checksFailed).toBe(0);
    expect(v.score).toBe(100);
    // and the same shape on a production build does fail
    const lctx = makeContext({
      prodPages: [prod({ vitals: good })],
      candPages: [cand("local-build", { vitals: bad })],
    });
    const lchecks = [cacheCoverage(lctx), networkSummaryDelta(lctx), webVitalsMobile(lctx)];
    expect(computeVerdict(lchecks, lchecks.flatMap((c) => c.issues), { pagesAnalyzed: 1 }).status).toBe("fail");
  });
});

describe("replay determinism", () => {
  const tmps: Array<() => void> = [];
  afterEach(() => {
    for (const c of tmps.splice(0)) c();
  });
  it("a recorded dev-server context reaches the same verdict after a round-trip", () => {
    const t = makeTmpDir("dev-server-");
    tmps.push(t.cleanup);
    const dir = join(t.path, "rec");
    const ctx = makeContext({
      prodPages: [prod({ vitals: good })],
      candPages: [cand("dev", { vitals: bad })],
    });
    saveCheckContext(dir, ctx, { prodUrl: "https://shop.com", candUrl: "http://localhost:5173" });
    saveFetchLog(dir, { formatVersion: 1, entries: [] });
    const { ctx: back } = loadCheckContext(dir);
    expect(back.candPages.length).toBe(1); // floor
    expect(isCandDevServer(back.candPages, back.candIsProduction)).toBe(true);
    const r = webVitalsMobile({ ...back, outDir: ctx.outDir });
    expect(r.status).toBe("warn");
    expect(r.issues[0]?.inconclusive).toBe(true);
  });
});

describe("dev-server candidate that also degraded", () => {
  it("withholds the degraded pair (one inconclusive finding), keeps #581's dev-server treatment on the rest, and never passes by emptiness", async () => {
    const mk = (path: string, over: Partial<PageCapture> = {}) =>
      cand("dev", {
        url: `http://localhost:5173${path}`,
        finalUrl: `http://localhost:5173${path}`,
        ...over,
      });
    const mkProd = (path: string) =>
      prod({ url: `https://shop.com${path}`, finalUrl: `https://shop.com${path}` });
    const [r] = await runAllChecks(
      makeContext({
        prodPages: [mkProd("/"), mkProd("/b")],
        candPages: [mk("/", { candDegraded: "document 245 KB against 1946 KB at priming" }), mk("/b")],
      }),
      undefined,
      new Set(["network-summary-delta"]),
    );
    expect(r!.issues.filter((i) => i.id.includes(":cand-degraded:"))).toHaveLength(1);
    // The non-degraded pair still produced its (dev-distorted) finding, as inconclusive.
    const rest = r!.issues.filter((i) => !i.id.includes(":cand-degraded:"));
    expect(rest.length).toBeGreaterThan(0);
    expect(rest.every((i) => i.inconclusive)).toBe(true);
    expect(live(r!)).toEqual([]);
    expect(r!.status).not.toBe("pass");
  });
});
