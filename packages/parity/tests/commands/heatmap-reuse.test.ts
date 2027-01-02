import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PNG } from "pngjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type CaptureResult, heatmapCommand } from "../../src/commands/heatmap.ts";
import { planAuditCommand } from "../../src/commands/plan-audit.ts";
import { CACHE_DIR } from "../../src/engine/measure-cache.ts";
import type { PreviewRecord } from "../../src/hub/preview-run.ts";
import { type MigrationPlan, loadPlan, savePlan } from "../../src/migrate/plan.ts";
import { saveCheckContext, saveFetchLog } from "../../src/storage/capture-store.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

// `heatmap --golden --selector` asked twice. The browser is faked: `gotos` is every page the candidate was loaded
// on, and `cuts` every time production's component was cut from the recorded frame, so "answered from the cache" is
// an assertion about those counts.
const gotos: string[] = [];
const cuts = vi.fn();
let candHeight = 40;
const png = (w: number, h: number) => PNG.sync.write(new PNG({ width: w, height: h }));
const placement = () => ({
  x: 0,
  y: 10,
  width: 300,
  height: candHeight,
  gapAbove: null,
  gapBelow: null,
  pageWidth: 300,
});

vi.mock("../../src/engine/browser.ts", () => ({
  launchBrowser: async () => ({ close: async () => undefined }),
  newContext: async () => {
    const page = {
      goto: async (url: string) => {
        gotos.push(url);
        return { status: () => 200, ok: () => true };
      },
      waitForLoadState: async () => undefined,
      waitForTimeout: async () => undefined,
      viewportSize: () => ({ width: 300, height: 600 }),
      evaluate: async (fn: unknown, arg: unknown) => {
        const src = String(fn);
        if (arg && typeof arg === "object" && "sel" in arg) return placement();
        if (typeof arg === "string") return [];
        if (src.includes("devicePixelRatio")) return 1;
        if (src.includes("fonts")) return "loaded";
        return null;
      },
      locator: () => ({
        count: async () => 1,
        first: () => ({
          boundingBox: async () => ({ x: 0, y: 10, width: 300, height: candHeight }),
        }),
      }),
      close: async () => undefined,
    };
    return { newPage: async () => page, close: async () => undefined };
  },
}));
vi.mock("../../src/engine/collect.ts", async (orig) => ({
  ...(await orig<typeof import("../../src/engine/collect.ts")>()),
  settlePage: async () => ({ settle: undefined }),
}));
vi.mock("../../src/engine/box-tree.ts", async (orig) => ({
  ...(await orig<typeof import("../../src/engine/box-tree.ts")>()),
  readBoxTree: async () => ({
    found: true,
    truncated: false,
    nodes: [
      {
        key: "h1",
        tag: "h1",
        depth: 0,
        label: null,
        rect: { x: 0, y: 0, width: 300, height: candHeight },
        styles: {},
        text: "Summer",
      },
    ],
  }),
}));
vi.mock("../../src/engine/section-capture.ts", async (orig) => ({
  ...(await orig<typeof import("../../src/engine/section-capture.ts")>()),
  captureSectionScreenshot: async (_p: unknown, _s: string, out: string) => {
    writeFileSync(out, png(300, candHeight));
    return undefined;
  },
}));
vi.mock("../../src/engine/golden-section.ts", async (orig) => {
  const real = await orig<typeof import("../../src/engine/golden-section.ts")>();
  return {
    ...real,
    goldenSection: (...a: Parameters<typeof real.goldenSection>) => {
      cuts();
      return real.goldenSection(...a);
    },
  };
});
// The hub's preview registry: which commit serves the candidate's origin.
let previews: PreviewRecord[] = [];
vi.mock("../../src/hub/preview-run.ts", async (orig) => ({
  ...(await orig<typeof import("../../src/hub/preview-run.ts")>()),
  readPreviews: () => previews,
  isOurs: () => true,
}));

const PROD = "https://shop.example.com";
const CAND = "http://127.0.0.1:4100";
let t: ReturnType<typeof makeTmpDir>;
let parity: string;
let golden: string;

/** A recording of prod's home at mobile: a 300×100 frame, the h1 at 0,10 300×40. `at` changes its identity. */
function record(at = "1") {
  rmSync(golden, { recursive: true, force: true });
  const src = join(t.path, `src-${at}`);
  mkdirSync(src, { recursive: true });
  const shot = join(src, "p.png");
  writeFileSync(shot, png(300, 100));
  writeFileSync(join(src, "r.png"), png(300, 100));
  const probe: CaptureResult = {
    side: {
      selector: null,
      matches: null,
      rect: null,
      screenshot: shot,
      imageHosts: [],
      devicePixelRatio: 1,
      fontsStatus: "loaded",
    },
    repeatScreenshot: join(src, "r.png"),
    boxTree: {
      found: true,
      truncated: false,
      nodes: [
        {
          key: "body",
          tag: "body",
          depth: 0,
          label: null,
          rect: { x: 0, y: 0, width: 300, height: 100 },
          styles: {},
          text: "Summer",
        },
        {
          key: "body>h1[0]",
          tag: "h1",
          depth: 1,
          label: null,
          rect: { x: 0, y: 10, width: 300, height: 40 },
          styles: {},
          text: "Summer",
        },
      ],
    },
  };
  saveCheckContext(
    golden,
    makeContext({
      prodPages: [
        makePageCapture({
          url: `${PROD}/`,
          viewport: "mobile",
          pass: "visual",
          pairKey: "/",
          screenshotPath: shot,
          html: `<html><body><h1 id="hero">Summer</h1><!-- ${at} --></body></html>`,
        }),
      ],
      visualProbes: new Map([[shot, probe]]),
    }),
    { prodUrl: PROD, candUrl: CAND },
  );
  saveFetchLog(golden, { formatVersion: 1, entries: [] });
}

const preview = (sha: string): PreviewRecord =>
  ({
    key: "task:x",
    kind: "task",
    sha,
    port: 4100,
    url: CAND,
    pid: 4242,
    cwd: "/w/x",
    log: "",
    at: "",
  }) as PreviewRecord;

async function heatmap(
  over: {
    fresh?: boolean;
    selector?: string;
    viewports?: string;
    capture?: { browserPath: string };
  } = {},
) {
  const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
  const err = vi.spyOn(console, "error").mockImplementation(() => undefined);
  const code = await heatmapCommand({
    golden,
    cand: `${CAND}/`,
    selector: over.selector ?? "#hero",
    viewports: over.viewports ?? "mobile",
    wait: "0",
    outDir: join(t.path, "out"),
    json: true,
    fresh: over.fresh,
    capture: over.capture,
  });
  const out = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
  const said = err.mock.calls.map((c) => String(c[0])).join("\n");
  log.mockRestore();
  err.mockRestore();
  return { code, out, said };
}

const entries = () =>
  existsSync(join(parity, CACHE_DIR))
    ? readdirSync(join(parity, CACHE_DIR)).filter((n) => !n.startsWith("."))
    : [];

beforeEach(() => {
  t = makeTmpDir("heatmap-reuse-");
  parity = join(t.path, "target", ".parity");
  golden = join(parity, "golden");
  mkdirSync(parity, { recursive: true });
  writeFileSync(join(parity, "migration.json"), JSON.stringify({ source: { prodUrl: PROD } }));
  record();
  previews = [];
  candHeight = 40;
  gotos.length = 0;
  cuts.mockClear();
  vi.stubEnv("PARITY_AGENT", "porter");
  vi.stubEnv("PARITY_MEASURE_CACHE", "");
});
afterEach(() => {
  vi.unstubAllEnvs();
  t.cleanup();
});

describe("heatmap --golden --selector: production's cut is answered from the recording's cache", () => {
  it("the second call cuts nothing, says it reused the cut and from when, and judges alike", async () => {
    const first = await heatmap();
    expect(first.out.verdict).toBe("identical");
    expect(cuts).toHaveBeenCalledTimes(1);
    expect(first.out.reused).toBeUndefined();

    const second = await heatmap();
    expect(cuts).toHaveBeenCalledTimes(1);
    expect(second.out.reused).toHaveLength(1);
    expect(second.out.reused[0]).toMatchObject({
      what: "prod",
      viewport: "mobile",
      source: "the recording",
    });
    expect(second.said).toMatch(/prod's cut of #hero reused from \S+ \(\d+ s ago, the recording\)/);
    const { reused: _r, ...rest } = second.out;
    expect(JSON.stringify(rest)).toBe(JSON.stringify(first.out));
    // No hub preview serves the candidate: it was loaded both times.
    expect(gotos).toHaveLength(2);
  });

  it("capture options neither read nor write the cache: its key does not name them", async () => {
    await heatmap();
    const on = await heatmap({ capture: { browserPath: "/opt/chromium" } });
    expect(on.out.reused).toBeUndefined();
    expect(cuts).toHaveBeenCalledTimes(2);
  });

  it("a new recording, another selector or another viewport never reads the old cut; --fresh cuts again", async () => {
    await heatmap();
    record("2");
    await heatmap();
    expect(cuts).toHaveBeenCalledTimes(2);
    await heatmap({ selector: "h1" });
    expect(cuts).toHaveBeenCalledTimes(3);
    // Desktop is not in the recording: read live, never cut, never answered from mobile's entry.
    const desk = await heatmap({ viewports: "desktop" });
    expect(cuts).toHaveBeenCalledTimes(3);
    expect(desk.out.reused).toBeUndefined();
    await heatmap({ fresh: true });
    expect(cuts).toHaveBeenCalledTimes(4);
  });

  it("a cut the recording cannot make is not stored", async () => {
    const r = await heatmap({ selector: "#nowhere" });
    expect(r.out.prodFrom.mobile).toBe("live");
    expect(entries()).toEqual([]);
  });
});

describe("heatmap: a whole viewport, the candidate at the hub preview's commit", () => {
  it("an author's second call loads nothing; a judge and another commit load the candidate", async () => {
    previews = [preview("a".repeat(40))];
    const first = await heatmap();
    expect(gotos).toHaveLength(1);

    const again = await heatmap();
    expect(gotos).toHaveLength(1);
    expect(again.out.reused.map((r: { what: string }) => r.what)).toContain("viewport");
    expect(again.said).toMatch(
      /this viewport's verdict reused from .*the candidate at commit aaaaaaa/,
    );
    const { reused: _r, ...rest } = again.out;
    expect(JSON.stringify(rest)).toBe(JSON.stringify(first.out));

    // QA, the reviewer and the hub's own gate (no agent) judge what the candidate is now.
    for (const judge of ["qa", "reviewer", ""]) {
      vi.stubEnv("PARITY_AGENT", judge);
      await heatmap();
    }
    expect(gotos).toHaveLength(4);

    vi.stubEnv("PARITY_AGENT", "porter");
    previews = [preview("b".repeat(40))];
    await heatmap();
    expect(gotos).toHaveLength(5);
  });

  it("an inconclusive answer is not stored: the next call measures again", async () => {
    previews = [preview("c".repeat(40))];
    candHeight = 41; // another size than prod's crop: not compared
    const r = await heatmap();
    expect(r.out.verdict).toBe("inconclusive");
    await heatmap();
    expect(gotos).toHaveLength(2);
  });

  it("a candidate no hub preview serves is measured every time", async () => {
    previews = [{ ...preview("d".repeat(40)), url: "http://127.0.0.1:4999" }];
    await heatmap();
    await heatmap();
    expect(gotos).toHaveLength(2);
  });
});

describe("plan audit --golden", () => {
  it("cuts a component's prod side from the recording, and loads prod only for one that is not in it", async () => {
    const row = (name: string) => ({ name, scope: "page", status: "done", selector: `#${name}` });
    savePlan(parity, {
      ...{ url: PROD, source: { kind: "live-only", label: "", dir: null } },
      components: [row("hero"), row("absent")],
      pages: [{ path: "/", kind: "home", components: ["hero", "absent"] }],
    } as unknown as MigrationPlan);
    const audit = async (only: string) => {
      const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
      gotos.length = 0;
      await planAuditCommand({
        ...{ prod: PROD, cand: CAND, dir: parity, golden, viewports: "mobile", wait: "0" },
        ...{ page: "/", only: [only], json: true },
      });
      const out = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
      log.mockRestore();
      return out;
    };
    expect(await audit("hero")).toMatchObject({ identical: 1, prodLive: 0 });
    expect(gotos).toEqual([`${CAND}/`]);
    expect(loadPlan(parity)?.components[0]?.verified).toMatchObject({ verdict: "pass", page: "/" });
    expect(await audit("absent")).toMatchObject({ audited: 1, prodLive: 1 });
    expect([...gotos].sort()).toEqual([`${CAND}/`, `${PROD}/`]);
  });
});
