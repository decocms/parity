import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { CaptureResult } from "../../src/commands/heatmap.ts";
import { compareViewportSafely } from "../../src/commands/heatmap.ts";
import { locateCommand } from "../../src/commands/locate.ts";
import { sectionCommand } from "../../src/commands/section.ts";
import { goldenPage, usableProbe } from "../../src/engine/golden-read.ts";
import { loadGolden } from "../../src/engine/golden.ts";
import { saveCheckContext, saveFetchLog } from "../../src/storage/capture-store.ts";
import { makeContext } from "../helpers/make-context.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

// The live browser is faked: what these tests pin is WHICH sides get loaded. `gotos` collects every
// URL a page was sent to, so "prod was not touched" is an assertion about that list, not a hope.
const gotos: string[] = [];
const contexts = vi.fn();
vi.mock("../../src/engine/browser.ts", () => ({
  launchBrowser: async () => ({ close: async () => undefined }),
  newContext: async (...a: unknown[]) => {
    contexts(...a);
    const page = {
      goto: async (url: string) => {
        gotos.push(url);
        return { status: () => 200 };
      },
      waitForLoadState: async () => undefined,
      waitForTimeout: async () => undefined,
      context: () => ({ close: async () => undefined }),
      close: async () => undefined,
    };
    return { newPage: async () => page, close: async () => undefined };
  },
}));
vi.mock("../../src/engine/collect.ts", async (orig) => ({
  ...(await orig<typeof import("../../src/engine/collect.ts")>()),
  reloadIfOptionalFonts: async () => false,
  scrollFullPage: async () => undefined,
  waitForLayoutStable: async () => undefined,
  settlePage: async () => ({ settle: undefined }),
}));
vi.mock("../../src/engine/box-tree.ts", () => ({
  readBoxTree: async () => ({ found: true, truncated: false, nodes: [node("body>h1[0]", 40)] }),
}));
vi.mock("../../src/engine/section-capture.ts", () => ({
  captureSectionArtifacts: async () => ({ html: '<div id="hero">cand</div>', styles: null }),
  captureSectionScreenshot: async () => undefined,
}));

const PROD = "https://shop.example.com";
const CAND = "https://cand.example.com";
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==",
  "base64",
);

function node(key: string, height: number) {
  return {
    key,
    tag: "h1",
    depth: 1,
    label: null,
    rect: { x: 0, y: 10, width: 300, height },
    styles: { "font-size": "20px" },
    text: "Summer",
  };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const c of cleanups.splice(0)) c();
  gotos.length = 0;
  contexts.mockClear();
  vi.restoreAllMocks();
});

/** A recording of prod's home at mobile: html, box tree, and both frames on disk. */
function recording(over: { repeat?: boolean; boxTree?: boolean; truncated?: boolean } = {}) {
  const t = makeTmpDir("golden-cmds-");
  cleanups.push(t.cleanup);
  const dir = join(t.path, "rec");
  const files = join(t.path, "src");
  mkdirSync(files, { recursive: true });
  writeFileSync(join(files, "p.png"), PNG);
  writeFileSync(join(files, "p-repeat.png"), PNG);
  const shot = join(files, "p.png");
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
    repeatScreenshot: over.repeat === false ? null : join(files, "p-repeat.png"),
    ...(over.boxTree === false
      ? {}
      : {
          boxTree: {
            found: true as const,
            truncated: over.truncated ?? false,
            nodes: [node("body>h1[0]", 80)],
          },
        }),
  };
  saveCheckContext(
    dir,
    makeContext({
      prodPages: [
        makePageCapture({
          url: `${PROD}/`,
          viewport: "mobile",
          pass: "visual",
          pairKey: "/",
          screenshotPath: shot,
          html: '<html><body><div id="hero">prod</div></body></html>',
        }),
      ],
      visualProbes: new Map([[shot, probe]]),
    }),
    { prodUrl: PROD, candUrl: CAND },
  );
  saveFetchLog(dir, { formatVersion: 1, entries: [] });
  return dir;
}

const json = (spy: { mock: { calls: unknown[][] } }) =>
  JSON.parse(String(spy.mock.calls.at(-1)?.[0]));

describe("golden-read", () => {
  it("finds the recorded page, and only the page and viewport asked for", () => {
    const loaded = loadGolden(recording());
    if ("error" in loaded) throw new Error(loaded.error);
    expect(goldenPage(loaded.rec, "/", "mobile")?.probe?.boxTree).toBeDefined();
    // The recording was made at mobile only: desktop is absent, not an empty page.
    expect(goldenPage(loaded.rec, "/", "desktop")).toBeUndefined();
    expect(goldenPage(loaded.rec, "/other", "mobile")).toBeUndefined();
  });

  it("refuses a probe it cannot judge pixels with (no repeat = no noise floor)", () => {
    const ok = loadGolden(recording());
    const noRepeat = loadGolden(recording({ repeat: false }));
    if ("error" in ok || "error" in noRepeat) throw new Error("recording did not load");
    expect(usableProbe(goldenPage(ok.rec, "/", "mobile"))).toBeDefined();
    expect(usableProbe(goldenPage(noRepeat.rec, "/", "mobile"))).toBeUndefined();
    expect(usableProbe(undefined)).toBeUndefined();
  });
});

describe("parity locate --golden", () => {
  const run = async (golden: string, over: Record<string, string> = {}) => {
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const code = await locateCommand({
      cand: `${CAND}/`,
      golden,
      labels: ["Summer"],
      viewports: "mobile",
      wait: "0",
      json: true,
      ...over,
    });
    return { code, out: log.mock.calls.length ? json(log) : undefined };
  };

  it("reads prod from the recording: prod is never navigated, and the answer is prod's recorded box", async () => {
    const { code, out } = await run(recording());
    expect(gotos).toEqual([`${CAND}/`]);
    const r = out.results[0];
    expect(r.prod.found).toBe(true);
    expect(r.prod.hit.rect.height).toBe(80); // the recording's, not cand's 40
    expect(r.cand.hit.rect.height).toBe(40);
    expect(r.delta).toContain("height -40");
    expect(out.caveats.join()).toContain("read from the recording");
    expect(code).toBe(0);
  });

  it("falls back to live prod with a note when the recording lacks the viewport", async () => {
    const { out } = await run(recording(), { viewports: "desktop" });
    expect(gotos).toContain(`${PROD}/`);
    expect(out.caveats.join()).toContain("read live");
  });

  it("falls back live for a narrower root: the recording only holds body", async () => {
    await run(recording(), { selector: "main" });
    expect(gotos).toContain(`${PROD}/`);
  });

  it("falls back live on a truncated tree rather than call a missing label absent", async () => {
    await run(recording({ truncated: true }));
    expect(gotos).toContain(`${PROD}/`);
  });

  it("exits 2 for a recording that does not load, never comparing against nothing", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const { code } = await run("/nonexistent/recording");
    expect(code).toBe(2);
    expect(gotos).toEqual([]);
  });
});

describe("parity section --golden", () => {
  const opts = (golden: string, over: Record<string, unknown> = {}) => ({
    cand: `${CAND}/`,
    golden,
    selector: "#hero",
    viewport: "mobile",
    wait: "0",
    outDir: join(makeTmpDir("section-out-").path),
    json: true,
    outputHtml: true,
    ...over,
  });

  it("answers --output-html from the recorded page: prod is not navigated", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    const log = vi.spyOn(console, "log").mockImplementation(() => undefined);
    const code = await sectionCommand(opts(recording()));
    const out = json(log);
    expect(gotos).toEqual([`${CAND}/`]);
    expect(out.prodFrom).toBe("golden");
    expect(out.prodSide.html).toContain("prod");
    expect(out.candSide.html).toContain("cand");
    expect(code).toBe(1); // the two htmls differ: a finding, not a pass
  });

  it("reads prod live when a geometry facet is asked for (no facet flag = all of them)", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await sectionCommand(opts(recording(), { outputHtml: false }));
    expect(gotos).toContain(`${PROD}/`);
  });

  it("reads prod live when the recording lacks the viewport", async () => {
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    vi.spyOn(console, "log").mockImplementation(() => undefined);
    await sectionCommand(opts(recording(), { viewport: "desktop" }));
    expect(gotos).toContain(`${PROD}/`);
  });
});

describe("parity heatmap --golden", () => {
  const spec = { label: "mobile", viewport: "mobile" as const, size: null };
  const args = (prodGolden?: CaptureResult) => ({
    spec,
    prodGolden,
    prodUrl: `${PROD}/`,
    candUrl: `${CAND}/`,
    selector: null,
    candSelector: null,
    waitMs: 0,
    outDir: makeTmpDir("heatmap-out-").path,
    prefix: "t",
  });

  it("opens one browser context (cand) with a recorded prod, two without", async () => {
    const loaded = loadGolden(recording());
    if ("error" in loaded) throw new Error(loaded.error);
    const probe = usableProbe(goldenPage(loaded.rec, "/", "mobile"));
    expect(probe).toBeDefined();
    // Fake browser: the real newContext is mocked above, so the count is what matters.
    const browser = {} as never;
    await compareViewportSafely(browser, args(probe));
    expect(contexts).toHaveBeenCalledTimes(1);
    contexts.mockClear();
    await compareViewportSafely(browser, args(undefined));
    expect(contexts).toHaveBeenCalledTimes(2);
  });
});
