import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runAllChecks } from "../../src/checks/index.ts";
import { applyProdFindings } from "../../src/diff/expected-divergence.ts";
import { scoreChecks } from "../../src/engine/score-run.ts";
import { setAsideOn } from "../../src/migrate/page-score.ts";
import {
  type ProdVaries,
  measureProdVaries,
  prodVariesReport,
  prodVariesSummary,
  readProdVaries,
  variesMap,
} from "../../src/migrate/prod-varies.ts";
import { type FetchLog, saveCheckContext, saveFetchLog } from "../../src/storage/capture-store.ts";
import type { CheckResult, Issue, PageCapture, Viewport } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

// Production against itself (#1264): an error only its second load logs, a layout shift, an ad host on one load.
const PROD = "https://shop.example.com";
const CAND = "http://localhost:3000";
const VIEWPORTS: Viewport[] = ["mobile", "desktop"];
const AD = "Uncaught Error: ad slot is empty";
const error = (text: string) => ({ type: "error" as const, text });
const request = (host: string): PageCapture["network"][number] => ({
  ...{ url: `https://${host}/a.js`, method: "GET", status: 200, resourceType: "script" },
  ...{ durationMs: 1, fromCache: false, bytes: 1 },
  ...{ cacheControl: null, serverTiming: null, decoSection: null },
});

interface Load {
  errors?: string[];
  cls?: number;
  hosts?: string[];
}
const pages = (origin: string, o: Load, path = "/") =>
  VIEWPORTS.map((viewport) =>
    makePageCapture({
      ...{ url: `${origin}${path}`, finalUrl: `${origin}${path}`, pairKey: path, viewport },
      ...{ side: origin === CAND ? ("cand" as const) : ("prod" as const), pass: "visual" as const },
      console: (o.errors ?? []).map(error),
      vitals: { lcp: null, fcp: null, ttfb: null, inp: null, cls: o.cls ?? 0 },
      network: (o.hosts ?? []).map(request),
      screenshotPath: "/nowhere/p.png",
    }),
  );
const FIRST: Load = { cls: 0.01, hosts: ["ads.example.net", "pixel.example.org"] };
const SECOND: Load = { cls: 0.3, hosts: ["pixel.example.org"], errors: [AD] };
const answer = (url: string, body: string, status = 200): FetchLog["entries"][number] => ({
  ...{ method: "GET", url, status, statusText: "", finalUrl: url, redirected: false },
  ...{ headers: [], body: { text: body } },
});

let tmp: ReturnType<typeof makeTmpDir>;
beforeEach(() => {
  tmp = makeTmpDir();
});
afterEach(() => tmp.cleanup());

async function measured(): Promise<ProdVaries> {
  const dir = join(tmp.path, "golden");
  const second = pages(PROD, SECOND).map((p) => ({ ...p, side: "cand" as const }));
  const ctx = makeContext({
    ...{ prodPages: pages(PROD, FIRST), candPages: second, viewports: VIEWPORTS },
  });
  saveCheckContext(dir, ctx, {
    ...{ prodUrl: PROD, candUrl: PROD },
    checkNames: [
      ...["console-errors-baseline", "web-vitals-mobile", "third-party-scripts-parity"],
      ...["url-compat-sweep", "seo-deep-audit"],
    ],
  });
  saveFetchLog(dir, { formatVersion: 1, entries: [] });
  const own = globalThis.fetch;
  const v = await measureProdVaries(dir, join(tmp.path, "out"));
  expect(globalThis.fetch).toBe(own);
  expect(readProdVaries(dir)).toEqual(v);
  return v as ProdVaries;
}

async function candidate(o: Load, v: ProdVaries | null, path = "/") {
  const ctx = makeContext({
    ...{ prodPages: pages(PROD, FIRST, path), candPages: pages(CAND, o, path) },
    ...{ viewports: VIEWPORTS, outDir: tmp.path },
  });
  // Judged as the final address, or a local candidate's vendors and vitals are inconclusive whatever production does.
  ctx.candIsProduction = true;
  const checks = await runAllChecks(
    ctx,
    undefined,
    new Set(["console-errors-baseline", "web-vitals-mobile", "third-party-scripts-parity"]),
  );
  const scored = scoreChecks(checks, ctx.ignore, {
    ...{ ...ctx, prodVaries: variesMap(v), prodFindings: v?.findings },
  });
  const report = prodVariesReport(v, scored.prodVaries ?? [], scored.prodFindings);
  const live = scored.allIssues.filter((i) => !i.inconclusive).map((i) => i.id.replace(/:.*/, ""));
  return { live: live.sort(), report, score: scored.verdict.score };
}

describe("a finding production has against itself (#1264)", () => {
  it("is recorded with its page and kind, and a check the recording cannot answer is said, not recorded", async () => {
    const v = await measured();
    const of = (check: string) => v.findings?.filter((f) => f.check === check);
    for (const check of ["console-errors-baseline", "web-vitals-mobile"])
      expect(of(check)).toMatchObject([{ page: "/", kind: "differs" }]);
    expect(of("third-party-scripts-parity")?.map((f) => f.details)).toEqual([
      "example.net",
      "example.net",
    ]);
    // Its sitemap and robots.txt were not in the recording: "production has none" would be a guess.
    expect(of("seo-deep-audit")).toEqual([]);
    expect(v.findingsUnchecked).toContain("seo-deep-audit on /");
  });

  it("false positive: the same findings on the candidate cost nothing, and are listed with the reason", async () => {
    const v = await measured();
    const same = { ...SECOND, cls: 0.25 };
    expect((await candidate(same, null)).live).toEqual(["3p-scripts", "3p-scripts", "console", "vitals"]);
    const got = await candidate(same, v);
    expect(got.live).toEqual([]);
    expect(got.score).toBe(100);
    expect(got.report.findings?.setAside).toHaveLength(4);
    expect(got.report.findings?.setAside[0]).toMatchObject({
      ...{ check: "console-errors-baseline", page: "/::mobile", kind: "differs" },
      reason: expect.stringContaining("production's second load"),
    });
    expect(prodVariesSummary(got.report)).toContain("4 finding(s) of other checks set aside");
    // Who triages the page reads them as set aside, not as work.
    expect(setAsideOn({ prodVaries: got.report }, "/")).toHaveLength(4);
    expect(setAsideOn({ prodVaries: got.report }, "/other")).toEqual([]);
  });

  it("worse than production's own noise still counts: another error, a larger shift, one more host", async () => {
    const v = await measured();
    const worse = await candidate({ cls: 0.31, hosts: [], errors: ["Uncaught Error: no cart"] }, v);
    expect(worse.live).toEqual(["3p-scripts", "3p-scripts", "console", "vitals"]);
    expect(worse.report.findings).toMatchObject({ known: 4, setAside: [] });
    // Only on the page production has it on.
    expect((await candidate(SECOND, v, "/other")).live).toHaveLength(4);
  });

  it("never recognises a failed request Chrome does not name, nor a critical finding", async () => {
    const v = await measured();
    const nameless = "Failed to load resource: the server responded with a status of 404 ()";
    const hydration = "Hydration failed because the server rendered HTML didn't match";
    const id = (v.findings ?? []).find((f) => f.check === "console-errors-baseline");
    for (const text of [nameless, hydration]) {
      const raw = await runAllChecks(
        makeContext({ prodPages: pages(PROD, FIRST), candPages: pages(CAND, { errors: [text] }) }),
        undefined,
        new Set(["console-errors-baseline"]),
      );
      const own = [{ ...(id as NonNullable<typeof id>), id: raw[0]?.issues[0]?.id as string }];
      expect((await candidate({ ...FIRST, errors: [text] }, { ...v, findings: own })).live).toEqual([
        "console",
      ]);
    }
  });

  it("tells production's 404 from the candidate's 500 in the same words, whose ids are one", async () => {
    const v = await measured();
    const own = v.findings?.find((f) => f.check === "console-errors-baseline");
    const said = (n: number) => `Error: the shelf answered ${n}`;
    const of = async (n: number) => {
      const ctx = { prodPages: pages(PROD, FIRST), candPages: pages(CAND, { errors: [said(n)] }) };
      const raw = await runAllChecks(makeContext(ctx), undefined, new Set([own?.check as string]));
      const i = raw[0]?.issues[0] as Issue;
      return { ...(own as NonNullable<typeof own>), id: i.id, details: i.details };
    };
    const known = await of(404);
    expect((await of(500)).id).toBe(known.id);
    const withOwn = { ...v, findings: [known] };
    expect((await candidate({ ...FIRST, errors: [said(404)] }, withOwn)).live).toEqual([]);
    expect((await candidate({ ...FIRST, errors: [said(500)] }, withOwn)).live).toEqual(["console"]);
  });

  it("a file from before this changes nothing, and no reader says it was measured", async () => {
    const { findings: _f, findingsUnchecked: _u, ...old } = await measured();
    const got = await candidate(SECOND, old);
    expect(got.live).toHaveLength(4);
    expect(got.report.findings).toBeUndefined();
    expect(prodVariesSummary(got.report)).not.toContain("other checks");
  });
});

describe("a finding with no number to compare", () => {
  const KNOWN = {
    ...{ check: "seo-deep-audit", id: "seo:x:/::mobile", page: "/", kind: "both" as const },
    ...{ severity: "high" as const, summary: "2 links fail", details: `${PROD}/a\n${PROD}/b` },
  };
  const filed = (over: Partial<Issue>, known = [KNOWN], paths = ["/"]) => {
    const { kind: _k, ...own } = KNOWN;
    const issue: Issue = { ...own, category: "seo", page: "/::mobile", ...over };
    const check: CheckResult = {
      ...{ name: "seo-deep-audit", status: "fail", severity: "high", durationMs: 1, summary: "" },
      issues: [issue],
    };
    const run = {
      prodPages: paths.flatMap((p) => pages(PROD, {}, p)),
      candPages: paths.flatMap((p) => pages(CAND, {}, p)),
    };
    applyProdFindings([check], known, run);
    return [issue.inconclusive === true, check.status];
  };

  it("is the same only word for word, the candidate's own address read as production's", () => {
    expect(filed({ details: `${CAND}/a\n${CAND}/b` })).toEqual([true, "warn"]);
    expect(filed({ details: `${CAND}/a\n${CAND}/c` })).toEqual([false, "fail"]);
    expect(filed({ summary: "3 links fail" })).toEqual([false, "fail"]);
    expect(filed({ severity: "critical" })).toEqual([false, "fail"]);
  });

  it("that names no page is production's only when it has it on every page of the run", () => {
    const over = { page: undefined };
    expect(filed(over)).toEqual([true, "warn"]);
    expect(filed(over, [KNOWN], ["/", "/p/shoe"])).toEqual([false, "fail"]);
    const everywhere = [KNOWN, { ...KNOWN, page: "/p/shoe" }];
    expect(filed(over, everywhere, ["/", "/p/shoe"])).toEqual([true, "warn"]);
  });

  it("what both loads lack is `both`, by the recording's answers; the hub's own requests meanwhile go out", async () => {
    const dir = join(tmp.path, "golden");
    const second = pages(PROD, {}).map((p) => ({ ...p, side: "cand" as const }));
    const ctx = makeContext({
      ...{ prodPages: pages(PROD, {}), candPages: second, viewports: VIEWPORTS },
    });
    saveCheckContext(dir, ctx, {
      ...{ prodUrl: PROD, candUrl: PROD, checkNames: ["seo-deep-audit"] },
    });
    const none = ["robots.txt", "sitemap.xml", "sitemap_index.xml", "sitemap-index.xml", "llms.txt"];
    saveFetchLog(dir, {
      ...{ formatVersion: 1, entries: none.map((f) => answer(`${PROD}/${f}`, "", 404)) },
    });
    const own = globalThis.fetch;
    const out: string[] = [];
    const hub = (async (u: string) => {
      out.push(u);
      return new Response("hub");
    }) as unknown as typeof fetch;
    globalThis.fetch = hub;
    try {
      const measuring = measureProdVaries(dir, join(tmp.path, "out"));
      for (let n = 0; n < 1000 && globalThis.fetch === hub; n++) await Promise.resolve();
      expect(globalThis.fetch).not.toBe(hub);
      expect(await (await fetch("https://api.example.com/")).text()).toBe("hub");
      const v = await measuring;
      expect(out).toEqual(["https://api.example.com/"]);
      expect(v?.findingsUnchecked).toEqual([]);
      expect(v?.findings?.find((f) => f.id === "seo:sitemap-absent")).toMatchObject({
        ...{ kind: "both", page: "/" },
      });
    } finally {
      globalThis.fetch = own;
    }
  });
});
