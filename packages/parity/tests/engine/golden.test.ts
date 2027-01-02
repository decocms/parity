import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type CheckContext, runAllChecks } from "../../src/checks/index.ts";
import { pairCaptures } from "../../src/checks/lib/pairing.ts";
import { goldenPages } from "../../src/commands/gate.ts";
import type { CaptureResult } from "../../src/commands/heatmap.ts";
import {
  GOLDEN_STALE_AFTER_DAYS,
  type GoldenPlanInput,
  goldenAge,
  goldenPlatform,
  goldenReportField,
  installGoldenFetch,
  loadGolden,
  makeRelocator,
  mergeGoldenContext,
  planGoldenRun,
  withGoldenFetch,
} from "../../src/engine/golden.ts";
import { saveCheckContext } from "../../src/storage/capture-store.ts";
import { recordFetch, saveFetchLog } from "../../src/storage/capture-store.ts";
import type { FlowCapture, PageCapture } from "../../src/types/schema.ts";
import { Run } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { makeRun } from "../helpers/make-run.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { FOUR, ICON_HTML, META, PROD_HTML, record } from "../replay/helpers.ts";

const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);
const PROD = "https://example.com";
const CAND = "https://candidate.example.com";

const cleanups: Array<() => void> = [];
const tmp = (): string => {
  const t = makeTmpDir("golden-");
  cleanups.push(t.cleanup);
  return t.path;
};
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  vi.restoreAllMocks();
});

function shot(dir: string, name: string): string {
  mkdirSync(dir, { recursive: true });
  const p = join(dir, name);
  writeFileSync(p, PNG);
  return p;
}

const probe = (screenshot: string, repeat: string | null): CaptureResult => ({
  side: {
    selector: null,
    matches: null,
    rect: null,
    screenshot,
    imageHosts: [],
    devicePixelRatio: 1,
    fontsStatus: "ready",
  },
  repeatScreenshot: repeat,
});

interface Fixture {
  dir: string;
  ctx: CheckContext;
  /** What a normal run would have captured live on the cand side. */
  candPages: PageCapture[];
  candFlows: FlowCapture[];
}

/**
 * The shape a normal run records: a flow page, two visual-pass pages (one pinned pair), one
 * extra-vitals page wrapped in its synthetic flow, a prod noise-floor frame per visual page.
 */
function fixture(base: string, over: { prodHtml?: string; candHtml?: string } = {}): Fixture {
  const src = join(base, "src");
  const page = (side: "prod" | "cand", path: string, file: string, extra: Partial<PageCapture>) =>
    makePageCapture({
      url: `${side === "prod" ? PROD : CAND}${path}`,
      side,
      viewport: "mobile",
      html: side === "prod" ? (over.prodHtml ?? PROD_HTML) : (over.candHtml ?? PROD_HTML),
      screenshotPath: shot(src, `${file}-mobile-${side}.png`),
      ...extra,
    });
  const mk = (side: "prod" | "cand") => {
    const flowHome = page(side, "/", "homepage", {});
    const v1 = page(side, "/", "visual-_root", { pairKey: "/", pass: "visual" });
    const v2 = page(side, side === "prod" ? "/a" : "/b", "visual-_a", {
      pairKey: "/a",
      pass: "visual",
    });
    // never written, as with the real extra pass (skipScreenshot)
    const extra = page(side, "/x", "extra-_x", { pass: "extra" });
    rmSync(extra.screenshotPath);
    const pages = [flowHome, v1, v2, extra];
    const flows: FlowCapture[] = [
      { flow: "homepage", side, viewport: "mobile", pages: [flowHome], totalDurationMs: 1 },
      { flow: "homepage", side, viewport: "mobile", pages: [extra], totalDurationMs: 1 },
    ];
    return { pages, flows };
  };
  const prod = mk("prod");
  const cand = mk("cand");
  const probes = new Map<string, CaptureResult>();
  for (const p of prod.pages.filter((x) => x.pass === "visual")) {
    probes.set(
      p.screenshotPath,
      probe(
        p.screenshotPath,
        shot(src, p.screenshotPath.replace(/.*\//, "").replace(".png", "-repeat.png")),
      ),
    );
  }
  for (const p of cand.pages.filter((x) => x.pass === "visual")) {
    probes.set(p.screenshotPath, probe(p.screenshotPath, null));
  }
  const ctx = makeContext({
    prodPages: prod.pages,
    candPages: cand.pages,
    prodFlows: prod.flows,
    candFlows: cand.flows,
    viewports: ["mobile"],
    visualProbes: probes,
    outDir: join(base, "out"),
  });
  return { dir: join(base, "golden"), ctx, candPages: cand.pages, candFlows: cand.flows };
}

async function recorded(f: Fixture, checkNames?: string[]) {
  await record(f.dir, f.ctx, checkNames, () => new Response("ICON"));
  const loaded = loadGolden(f.dir);
  if ("error" in loaded) throw new Error(loaded.error);
  return loaded.rec;
}

const input = (over: Partial<GoldenPlanInput> = {}): GoldenPlanInput => ({
  viewports: ["mobile"],
  flows: ["homepage"],
  explicitPages: null,
  visualPagesLimit: 5,
  vitalsPagesLimit: 10,
  ...over,
});

describe("planGoldenRun: validation", () => {
  it("accepts the golden's own prod, with or without a trailing slash and path", async () => {
    const rec = await recorded(fixture(tmp()));
    expect(planGoldenRun(rec, input({ prod: `${PROD}/` })).errors).toEqual([]);
    expect(planGoldenRun(rec, input()).errors).toEqual([]);
  });

  it("a loadable-recording failure is an error naming the directory", () => {
    const r = loadGolden(join(tmp(), "nope"));
    expect("error" in r && r.error).toMatch(/--golden .*nope.*holds no recording/);
  });

  it("--prod on another origin is refused", async () => {
    const rec = await recorded(fixture(tmp()));
    const { errors } = planGoldenRun(rec, input({ prod: "https://other.example.org" }));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/not the golden's prod/);
  });

  it("a viewport the golden lacks is refused", async () => {
    const rec = await recorded(fixture(tmp()));
    const { errors } = planGoldenRun(rec, input({ viewports: ["mobile", "desktop"] }));
    expect(errors.join()).toMatch(/holds viewport\(s\) mobile .* asks for desktop/);
  });

  it("a check selection that does not cover this run is refused, naming the checks", async () => {
    const rec = await recorded(fixture(tmp()), FOUR);
    // all checks wanted
    const wide = planGoldenRun(rec, input()).errors.join();
    expect(wide).toMatch(/does not cover \d+ check/);
    expect(wide).toContain("seo-deep-audit");
    // a subset of the recorded selection is fine
    expect(planGoldenRun(rec, input({ checkNames: new Set(FOUR.slice(0, 2)) })).errors).toEqual([]);
    // one check outside it is not
    const out = planGoldenRun(rec, input({ checkNames: new Set([...FOUR, "favicon-parity"]) }));
    expect(out.errors.join()).toContain("favicon-parity");
  });

  it("a golden with no prod pages and no prod flows is refused (never a pass)", async () => {
    const base = tmp();
    const ctx = makeContext({ candPages: [makePageCapture({ side: "cand" })], outDir: base });
    await record(join(base, "g"), ctx, FOUR);
    const rec = (loadGolden(join(base, "g")) as { rec: Awaited<ReturnType<typeof recorded>> }).rec;
    const { errors } = planGoldenRun(rec, input({ checkNames: new Set(FOUR) }));
    expect(errors.join()).toMatch(/no prod pages and no prod flows/);
  });

  it("--pages paths the golden does not hold are named", async () => {
    const rec = await recorded(fixture(tmp()));
    const { errors } = planGoldenRun(
      rec,
      input({
        explicitPages: [
          { prod: "/", cand: "/" },
          { prod: "/nope", cand: "/nope" },
          { prod: "/gone", cand: "/gone" },
        ],
      }),
    );
    expect(errors).toHaveLength(1);
    expect(errors[0]).toContain("/nope, /gone");
  });
});

describe("planGoldenRun: what cand is captured at", () => {
  it("asks for exactly the golden's page keys, keeping a pinned pair's cand path", async () => {
    const rec = await recorded(fixture(tmp()));
    const plan = planGoldenRun(rec, input());
    expect(plan.visualPaths).toEqual([
      { prod: "/", cand: "/" },
      { prod: "/a", cand: "/b" },
    ]);
    expect(plan.extraPaths).toEqual(["/x"]);
  });

  it("honours the visual and vitals limits and the explicit list", async () => {
    const rec = await recorded(fixture(tmp()));
    expect(planGoldenRun(rec, input({ visualPagesLimit: 1 })).visualPaths).toHaveLength(1);
    expect(planGoldenRun(rec, input({ vitalsPagesLimit: 0 })).extraPaths).toEqual([]);
    const only = planGoldenRun(rec, input({ explicitPages: [{ prod: "/a", cand: "/zzz" }] }));
    expect(only.visualPaths).toEqual([{ prod: "/a", cand: "/zzz" }]);
  });

  it("refuses a golden recorded before the pass was stored, instead of guessing", async () => {
    const f = fixture(tmp());
    const strip = (p: PageCapture): PageCapture => ({ ...p, pass: undefined });
    f.ctx.prodPages = f.ctx.prodPages.map(strip);
    const rec = await recorded(f);
    expect(planGoldenRun(rec, input()).errors.join()).toMatch(/before the capture pass was stored/);
  });

  it("a golden with no pass pages at all (every page is a flow's) is not refused", async () => {
    const f = fixture(tmp());
    f.ctx.prodPages = [f.ctx.prodFlows[0]?.pages[0] as PageCapture];
    f.ctx.visualProbes = undefined;
    const rec = await recorded(f);
    expect(planGoldenRun(rec, input()).errors.join()).not.toMatch(/capture pass/);
  });

  it("warns, rather than silently passing, when there are no visual pages", async () => {
    const base = tmp();
    const f = fixture(base);
    f.ctx.prodPages = f.ctx.prodPages.filter((p) => p.pass !== "visual");
    f.ctx.visualProbes = undefined;
    const rec = await recorded(f);
    expect(planGoldenRun(rec, input()).warnings.join()).toMatch(/no visual-pass pages/);
  });
});

const byDeterministic = (rs: { name: string; status: string }[]) =>
  Object.fromEntries(
    [...rs].sort((a, b) => a.name.localeCompare(b.name)).map((r) => [r.name, r.status]),
  );

describe("mergeGoldenContext", () => {
  it("gives each side the order and content a normal run's side-split gives, and pairs everything", async () => {
    const f = fixture(tmp());
    const rec = await recorded(f);
    const plan = planGoldenRun(rec, input());
    const dest = join(tmp(), "screenshots");
    const merged = mergeGoldenContext(
      rec,
      plan,
      {
        pages: f.candPages,
        flows: f.candFlows,
        visualProbes: new Map(
          f.candPages.map((p) => [p.screenshotPath, probe(p.screenshotPath, null)]),
        ),
      },
      makeRelocator(dest),
    );

    const prodPages = merged.pages.filter((p) => p.side === "prod");
    const candPages = merged.pages.filter((p) => p.side === "cand");
    // prod-then-cand, and per side the recorded order
    expect(merged.pages.map((p) => p.side)).toEqual([
      ...prodPages.map(() => "prod"),
      ...candPages.map(() => "cand"),
    ]);
    expect(prodPages.map((p) => p.url)).toEqual(f.ctx.prodPages.map((p) => p.url));
    expect(candPages).toEqual(f.candPages);
    expect(merged.flows.filter((x) => x.side === "prod").map((x) => x.pages[0]?.url)).toEqual(
      f.ctx.prodFlows.map((x) => x.pages[0]?.url),
    );

    const { pairs, orphansProd, orphansCand } = pairCaptures(prodPages, candPages);
    expect(orphansProd).toEqual([]);
    expect(orphansCand).toEqual([]);
    // flow home and visual home share a key (last wins), so 3 keys: "/", "/a", "/x"
    expect(pairs.map((p) => p.key).sort()).toEqual(["/::mobile", "/a::mobile", "/x::mobile"]);
  });

  it("gives production's page what its second load pushed on each action, only when recorded against itself", async () => {
    const f = fixture(tmp());
    const rec = await recorded(f);
    const second = [{ action: "buy" as const, done: true, dataLayer: [{ event: "acmeAdd", keys: [] }] }];
    for (const p of rec.ctx.candPages) p.dataLayerActions = second;
    const again = (candUrl: string) =>
      mergeGoldenContext(
        { ...rec, meta: { ...rec.meta, candUrl } },
        planGoldenRun(rec, input()),
        { pages: f.candPages, flows: f.candFlows, visualProbes: undefined },
        makeRelocator(join(tmp(), "s")),
      ).pages.find((p) => p.side === "prod" && p.pass === "visual" && p.pairKey === "/")?.dataLayerActionsAgain;
    expect(again(rec.meta.prodUrl)).toEqual(second);
    expect(again(CAND)).toBeUndefined();
  });

  it("reports an unpaired cand page and an uncaptured golden page through the orphan lists", async () => {
    const f = fixture(tmp());
    const rec = await recorded(f);
    const plan = planGoldenRun(rec, input());
    const live = f.candPages.filter((p) => p.pairKey !== "/a");
    live.push(
      makePageCapture({ side: "cand", url: `${CAND}/extra-cand-only`, viewport: "mobile" }),
    );
    const m = mergeGoldenContext(
      rec,
      plan,
      { pages: live, flows: [], visualProbes: undefined },
      makeRelocator(join(tmp(), "s")),
    );
    const { orphansProd, orphansCand } = pairCaptures(
      m.pages.filter((p) => p.side === "prod"),
      m.pages.filter((p) => p.side === "cand"),
    );
    expect(orphansProd.map((p) => p.pairKey)).toEqual(["/a"]);
    expect(orphansCand.map((p) => p.url)).toEqual([`${CAND}/extra-cand-only`]);
  });

  it("copies golden files into the run dir, so deleting the repeat frame cannot touch the golden", async () => {
    const f = fixture(tmp());
    const rec = await recorded(f);
    const plan = planGoldenRun(rec, input());
    const before = readdirSync(join(f.dir, "files")).sort();
    const dest = join(tmp(), "screenshots");
    const m = mergeGoldenContext(
      rec,
      plan,
      { pages: [], flows: [], visualProbes: new Map() },
      makeRelocator(dest),
    );
    // the extra pass has no screenshot file to copy, so it keeps its path
    for (const p of m.pages.filter((x) => x.pass !== "extra")) {
      expect(p.screenshotPath.startsWith(dest)).toBe(true);
    }
    // the pass prefix survives, so a recording of this merged context is itself a usable golden
    expect(m.pages.filter((p) => p.pass === "visual")).toHaveLength(2);
    const repeats = [...(m.visualProbes?.values() ?? [])].map((v) => v.repeatScreenshot);
    expect(repeats.length).toBe(2);
    for (const r of repeats) {
      expect(String(r).startsWith(dest)).toBe(true);
      expect(existsSync(String(r))).toBe(true);
      rmSync(r as string); // what run.ts does after the checks
    }
    // probe keys follow their page's screenshot
    for (const k of m.visualProbes?.keys() ?? []) {
      expect(m.pages.some((p) => p.screenshotPath === k)).toBe(true);
    }
    expect(readdirSync(join(f.dir, "files")).sort()).toEqual(before);
  });

  it("drops prod captures this run does not reproduce (other flows, narrower passes)", async () => {
    const f = fixture(tmp());
    const rec = await recorded(f);
    const m = mergeGoldenContext(
      rec,
      planGoldenRun(rec, input({ flows: ["plp"], visualPagesLimit: 1, vitalsPagesLimit: 0 })),
      { pages: [], flows: [], visualProbes: undefined },
      makeRelocator(join(tmp(), "s")),
    );
    expect(m.flows).toEqual([]);
    // Only the visual-pass page: the homepage flow's own page went with its flow. (This asserted
    // `["/", "/"]`, which kept the dropped flow's page and left it as an orphan in the checks.)
    expect(m.pages.map((p) => p.pairKey ?? new URL(p.url).pathname)).toEqual(["/"]);
    expect(m.visualProbes).toBeUndefined();
  });

  it("`--flows none`: a flow page present only because a flow visited it is not left as an orphan", async () => {
    const base = tmp();
    const f = fixture(base);
    // The purchase journey landed on a listing no pass captured: prod holds it only through the flow.
    const flowPlp = makePageCapture({
      url: `${PROD}/plp-only-in-flow`,
      side: "prod",
      viewport: "mobile",
      screenshotPath: shot(join(base, "src"), "plp-mobile-prod.png"),
    });
    f.ctx.prodPages.push(flowPlp);
    f.ctx.prodFlows.push({
      flow: "purchase-journey",
      side: "prod",
      viewport: "mobile",
      pages: [flowPlp],
      totalDurationMs: 1,
    });
    const rec = await recorded(f);
    const merged = (flows: string[]) =>
      mergeGoldenContext(
        rec,
        planGoldenRun(rec, input({ flows, visualPagesLimit: 5, vitalsPagesLimit: 0 })),
        {
          pages: f.candPages.filter((p) => p.pass === "visual"),
          flows: [],
          visualProbes: undefined,
        },
        makeRelocator(join(tmp(), "s")),
      );
    const orphansOf = (m: ReturnType<typeof merged>) =>
      pairCaptures(
        m.pages.filter((p) => p.side === "prod"),
        m.pages.filter((p) => p.side === "cand"),
      ).orphansProd.map((p) => new URL(p.url).pathname);
    expect(orphansOf(merged([]))).toEqual([]);
    expect(merged([]).flows).toEqual([]);
    // False-positive guard: with the journey in scope its page is still the golden's.
    expect(
      merged(["purchase-journey"]).pages.some((p) => p.url.endsWith("/plp-only-in-flow")),
    ).toBe(true);
  });
});

describe("withGoldenFetch", () => {
  const log = {
    formatVersion: 1 as const,
    entries: [
      { method: "GET", url: `${PROD}/seen`, status: 200, body: { text: "from the golden" } },
    ],
  };

  it("serves a recorded prod request from the log and never calls the network", async () => {
    const real = vi.fn(async () => new Response("live"));
    globalThis.fetch = real as unknown as typeof fetch;
    const orig = globalThis.fetch;
    const { result, stale } = await withGoldenFetch(log, PROD, async () => {
      return await (await fetch(`${PROD}/seen`)).text();
    });
    expect(result).toBe("from the golden");
    expect(stale).toEqual([]);
    expect(real).not.toHaveBeenCalled();
    expect(globalThis.fetch).toBe(orig);
  });

  it("one the caller can do without (`force-cache`) throws, is never fetched, and is not stale", async () => {
    const { result, stale } = await withGoldenFetch(log, PROD, () =>
      fetch(`${PROD}/unseen`, { cache: "force-cache" }).catch((e) => (e as Error).name),
    );
    expect(result).toBe("UnrecordedFetchError");
    expect(stale).toEqual([]);
  });

  it("`reload` is production as it is now: fetched, and not stale", async () => {
    globalThis.fetch = (async () => new Response("live")) as unknown as typeof fetch;
    const { result, stale } = await withGoldenFetch(log, PROD, async () =>
      (await fetch(`${PROD}/unseen`, { cache: "reload" })).text(),
    );
    expect([result, stale]).toEqual(["live", []]);
  });

  it("an unrecorded prod request is reported stale, thrown, and never fetched", async () => {
    const real = vi.fn(async () => new Response("live"));
    globalThis.fetch = real as unknown as typeof fetch;
    const { result, stale } = await withGoldenFetch(log, PROD, async () => {
      try {
        await fetch(`${PROD}/unseen`);
        return "answered";
      } catch (err) {
        return (err as Error).name;
      }
    });
    expect(result).toBe("UnrecordedFetchError");
    expect(stale).toEqual([`GET ${PROD}/unseen`]);
    expect(real).not.toHaveBeenCalled();
  });

  it("other origins go to the network, and fetch is restored even when fn throws", async () => {
    const real = vi.fn(async () => new Response("live"));
    globalThis.fetch = real as unknown as typeof fetch;
    const orig = globalThis.fetch;
    const r = await withGoldenFetch(log, PROD, async () => (await fetch(`${CAND}/z`)).text());
    expect(r.result).toBe("live");
    expect(real).toHaveBeenCalledTimes(1);
    await expect(
      withGoldenFetch(log, PROD, async () => {
        throw new Error("boom");
      }),
    ).rejects.toThrow("boom");
    expect(globalThis.fetch).toBe(orig);
  });
});

describe("--golden with --record", () => {
  it("a recording made on top of the golden fetch holds the prod answers it served", async () => {
    const real = vi.fn(async () => new Response("live"));
    globalThis.fetch = real as unknown as typeof fetch;
    const orig = globalThis.fetch;
    const g = installGoldenFetch(
      {
        formatVersion: 1,
        entries: [{ method: "GET", url: `${PROD}/seen`, status: 200, body: { text: "g" } }],
      },
      PROD,
    );
    const { log } = await recordFetch(async () => {
      await fetch(`${PROD}/seen`);
      await fetch(`${CAND}/c`);
    });
    g.restore();
    expect(log.entries.map((e) => e.url)).toEqual([`${PROD}/seen`, `${CAND}/c`]);
    expect(real).toHaveBeenCalledTimes(1); // only cand
    expect(globalThis.fetch).toBe(orig);
  });
});

describe("a merged golden context through runAllChecks", () => {
  const NAMES = [...FOUR, "favicon-parity"];
  const FAVICON = `${PROD}/f.ico`;

  async function liveVsGolden(candHtml: string) {
    const base = tmp();
    const f = fixture(base, { prodHtml: ICON_HTML, candHtml });
    // The recording's prod half: one page pair, no visual pass.
    f.ctx.prodFlows = [f.ctx.prodFlows[0] as FlowCapture]; // its page is the flow's, as in a real run
    f.ctx.candFlows = [];
    f.ctx.visualProbes = undefined;
    f.ctx.prodPages = [f.ctx.prodPages[0] as PageCapture];
    f.ctx.candPages = [f.ctx.candPages[0] as PageCapture];
    // all-live: what a normal run hands the checks (fetches answered by a stub for both origins)
    const stub = async () => new Response("ICON");
    globalThis.fetch = stub as unknown as typeof fetch;
    const live = await runAllChecks(f.ctx, undefined, new Set(NAMES));
    await record(f.dir, f.ctx, NAMES, () => new Response("ICON"));

    const loaded = loadGolden(f.dir);
    const rec = (loaded as { rec: Awaited<ReturnType<typeof recorded>> }).rec;
    const plan = planGoldenRun(
      rec,
      input({ checkNames: new Set(NAMES), visualPagesLimit: 0, vitalsPagesLimit: 0 }),
    );
    expect(plan.errors).toEqual([]);
    const m = mergeGoldenContext(
      rec,
      plan,
      { pages: f.ctx.candPages, flows: [], visualProbes: undefined },
      makeRelocator(join(base, "shots")),
    );
    const ctx: CheckContext = {
      ...f.ctx,
      outDir: join(base, "out2"),
      prodPages: m.pages.filter((p) => p.side === "prod"),
      candPages: m.pages.filter((p) => p.side === "cand"),
    };
    const network = vi.fn(
      async (i: RequestInfo | URL) =>
        new Response(String(i).startsWith(CAND) ? "ICON" : "PROD-LIVE"),
    );
    globalThis.fetch = network as unknown as typeof fetch;
    const golden = await withGoldenFetch(rec.fetchLog, PROD, () =>
      runAllChecks(ctx, undefined, new Set(NAMES)),
    );
    return { live, golden, network, rec };
  }

  const ids = (rs: { issues: { id: string }[] }[]) =>
    [...new Set(rs.flatMap((c) => c.issues.map((i) => i.id)))].sort();

  it("yields the statuses and issue ids of the all-live context, without asking prod", async () => {
    const { live, golden, network } = await liveVsGolden(
      "<html><head><title>Other</title></head><body><h1>Shop</h1></body></html>",
    );
    expect(ids(live)).not.toEqual([]); // equal-and-empty is not what passed
    expect(byDeterministic(golden.result)).toEqual(byDeterministic(live));
    expect(ids(golden.result)).toEqual(ids(live));
    expect(golden.stale).toEqual([]);
    // the favicon check did read prod's icon, and it came from the recording
    expect(network.mock.calls.map((c) => String(c[0]))).not.toContain(FAVICON);
    expect(network.mock.calls.every((c) => String(c[0]).startsWith(CAND))).toBe(true);
  });

  it("false-positive fixture: a cand that differs only in whitespace and attribute order adds no issue", async () => {
    const reformatted = `<html>\n<head>\n  <title>x</title>\n  <link href="/f.ico" rel="icon">\n</head>\n<body>\n  x\n</body>\n</html>`;
    const same = await liveVsGolden(ICON_HTML);
    const fmt = await liveVsGolden(reformatted);
    expect(ids(fmt.golden.result).filter((i) => !ids(same.golden.result).includes(i))).toEqual([]);
    expect(byDeterministic(fmt.golden.result)).toEqual(byDeterministic(same.golden.result));
  });
});

describe("report field and age", () => {
  it("report.json parses with the golden field, and without it", () => {
    const run = makeRun({
      golden: goldenReportField(
        "/tmp/g",
        { ...META, recordedAt: "2026-01-01T00:00:00Z", parityVersion: "1.2.3" },
        [`GET ${PROD}/x`],
      ),
    });
    expect(Run.parse(JSON.parse(JSON.stringify(run))).golden?.staleRequests).toEqual([
      `GET ${PROD}/x`,
    ]);
    const plain = makeRun();
    expect(Run.parse(JSON.parse(JSON.stringify(plain))).golden).toBeUndefined();
    expect(goldenReportField("/g", { ...META, recordedAt: "t" }, [])).toEqual({
      dir: "/g",
      recordedAt: "t",
    });
  });

  it("prints the age always and warns only past the threshold", () => {
    const now = Date.parse("2026-02-01T00:00:00Z");
    const day = 86_400_000;
    expect(goldenAge(new Date(now - 3_600_000 * 5).toISOString(), now)).toEqual({
      text: "5h old",
      warn: false,
    });
    expect(goldenAge(new Date(now - 3 * day).toISOString(), now)).toEqual({
      text: "3 days old",
      warn: false,
    });
    expect(
      goldenAge(new Date(now - (GOLDEN_STALE_AFTER_DAYS + 1) * day).toISOString(), now).warn,
    ).toBe(true);
    expect(goldenAge("garbage", now).warn).toBe(true);
  });

  it("a golden is never written into by the merge or relocation", async () => {
    const f = fixture(tmp());
    const rec = await recorded(f);
    const snap = () => readFileSync(join(f.dir, "context.json"), "utf8");
    const before = snap();
    mergeGoldenContext(
      rec,
      planGoldenRun(rec, input()),
      { pages: [], flows: [], visualProbes: new Map() },
      makeRelocator(join(tmp(), "s")),
    );
    expect(snap()).toBe(before);
  });
});

describe("goldenPlatform", () => {
  it("reads the recorded platform, and re-detects from the recorded home html on an old recording", async () => {
    const base = tmp();
    const ctx = fixture(base).ctx;
    saveCheckContext(join(base, "new"), ctx, { ...META, platform: "vtex" });
    saveFetchLog(join(base, "new"), { formatVersion: 1, entries: [] });
    const rec = (loadGolden(join(base, "new")) as { rec: Parameters<typeof goldenPlatform>[0] })
      .rec;
    expect(goldenPlatform(rec)).toBe("vtex");
    // no recorded platform and an undetectable page: "custom", not a guess
    const old = await recorded(fixture(tmp()));
    expect(goldenPlatform(old)).toBe("custom");
  });
});

describe("goldenPages: what `parity gate --golden` reads of prod", () => {
  /** A PNG header is all it reads. */
  const png = (w: number, h: number) => {
    const b = Buffer.from(PNG);
    b.writeUInt32BE(w, 16);
    b.writeUInt32BE(h, 20);
    return b;
  };
  async function read(w: number, h: number, html: string, served?: string, status = 200) {
    const f = fixture(tmp(), { prodHtml: html });
    for (const p of f.ctx.prodPages) Object.assign(p, { serverHtml: served, status });
    await recorded(f);
    const files = join(f.dir, "files");
    const prods = readdirSync(files).filter((n) => /visual-_root.*prod/.test(n));
    expect(prods.length).toBeGreaterThan(0);
    for (const n of prods) writeFileSync(join(files, n), png(w, h));
    const g = goldenPages(f.dir);
    if ("error" in g) throw new Error(g.error);
    return g;
  }
  it("takes the height in CSS px at either pixel ratio, and counts prod's controls", async () => {
    const html = '<a href="/a">A</a><a>no href</a><button>B</button><input type="hidden"><input>';
    // The visual pass takes a phone's page at ratio 1: 412 px wide, and already in CSS px.
    const one = await read(412, 6876, html, "<p>é</p>");
    expect(one.heights["/::mobile"]).toBe(6876);
    expect(one.interactive["/::mobile"]).toBe(3);
    // Bytes of what the server sent, not of the rendered DOM.
    expect(one.html["/::mobile"]).toBe(9);
    const served = await read(412, 6876, html, '<header><a href="/new">What is new</a></header>');
    expect(served.content["/::mobile"]).toEqual([["/new", "What is new"]]);
    const dense = await read(1082, 6300, "<p>nothing to click</p>");
    expect(dense.heights["/::mobile"]).toBe(2400);
    // No control in the recorded DOM is no reading: a count of 0 would excuse any drop.
    expect(dense.interactive).toEqual({});
    expect(dense.html).toEqual({});
    expect(dense.content).toEqual({});
    // Fewer than a drop can be measured from: 130 -> 0 would read as "toward prod's 2".
    expect((await read(412, 900, '<a href="/">A</a><button>B</button>')).interactive).toEqual({});
    // A challenge page prod answered says nothing about what prod sends.
    const refused = await read(412, 900, html, "<header>Are you a robot?</header>", 403);
    // toMatchObject takes {} for any object: each reading is asserted empty on its own.
    for (const k of ["heights", "interactive", "html", "content"] as const)
      expect(refused[k], k).toEqual({});
    expect(refused.pages).toContain("/");
  });
});

describe("makeRelocator and a read-only recording", () => {
  it.skipIf(process.getuid?.() === 0)(
    "gives the run a copy it can change, of a file a joined worker keeps read-only",
    () => {
      const src = join(tmp(), "golden-file.png");
      writeFileSync(src, PNG);
      chmodSync(src, 0o444);
      const out = makeRelocator(join(tmp(), "run"))(src);
      expect(out).not.toBe(src);
      writeFileSync(out, "changed");
      expect(readFileSync(out, "utf8")).toBe("changed");
      expect(readFileSync(src)).toEqual(PNG);
    },
  );
});
