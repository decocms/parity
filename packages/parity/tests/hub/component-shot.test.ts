import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import jpeg from "jpeg-js";
import type { Browser } from "playwright";
import { PNG } from "pngjs";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { CaptureResult } from "../../src/commands/heatmap.ts";
import type { BoxNode } from "../../src/engine/box-tree.ts";
import { launchBrowser } from "../../src/engine/browser.ts";
import {
  type ShotDeps,
  type ShotEvent,
  pngToJpeg,
  prodFromPages,
  prodFromRecording,
  recordComponentShots,
  saidComponent,
  shootSide,
} from "../../src/hub/component-shot.ts";
import { readEvents } from "../../src/hub/data.ts";
import type { PreviewAnswer } from "../../src/hub/preview-run.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let t: ReturnType<typeof makeTmpDir>;
beforeEach(() => {
  t = makeTmpDir("component-shot-");
});
afterEach(() => t.cleanup());

const task = (over: object = {}) => ({
  ...{ id: "d-1", agent: "porter", component: "AcmeHeader", attempt: 1, branch: "parity/acme" },
  ...{ sha: "b".repeat(40), pages: ["/"], prodSelector: ".acme-header" },
  ...over,
});
const tiny = () =>
  jpeg.encode({ data: Buffer.alloc(4 * 4 * 4, 255), width: 4, height: 4 }, 70).data;
const served: PreviewAnswer = {
  url: "http://127.0.0.1:1/",
  sha: "b".repeat(40),
  log: "",
  reused: true,
};
const deps = (over: Partial<ShotDeps> = {}): ShotDeps => ({
  repoDir: t.path,
  freeBytes: () => 10 * 2 ** 30,
  ensure: async () => served,
  shoot: async () => ({ jpeg: tiny(), target: "component" }),
  ...over,
});
const by = (out: ShotEvent[], side: string) => out.filter((e) => e.side === side);

describe("the picture at the end of a task", () => {
  it("keeps both viewports of the new site, one event each, tied to the dispatch", async () => {
    const out = await recordComponentShots(t.path, task(), deps());
    const cand = by(out, "cand");
    expect(cand.map((e) => e.viewport)).toEqual(["mobile", "desktop"]);
    for (const e of cand) {
      expect(e).toMatchObject({
        id: "d-1",
        agent: "porter",
        component: "AcmeHeader",
        target: "component",
      });
      expect(existsSync(join(t.path, e.file as string))).toBe(true);
    }
    // No recording and no capture: production's side says so, and is never read live.
    expect(by(out, "prod").map((e) => e.why)).toEqual(["no-recording", "no-recording"]);
    const logged = readEvents(t.path).filter((e) => e.type === "component-shot");
    expect(logged).toHaveLength(4);
  });

  it("photographs what only shows after a click OPEN on both sides, and says when the new site's did not", async () => {
    const png = PNG.sync.write(new PNG({ width: 4, height: 4 }));
    mkdirSync(join(t.path, "golden", "open-states"), { recursive: true });
    writeFileSync(join(t.path, "golden", "context.json"), "{}");
    for (const vp of ["mobile", "desktop"])
      writeFileSync(join(t.path, "golden", "open-states", `menu-menu.${vp}.png`), png);
    writeFileSync(
      join(t.path, "migration-plan.json"),
      JSON.stringify({
        url: "https://example.com",
        pages: [],
        components: [
          { name: "AcmeHeader", status: "pending", opens: [{ id: "menu-menu", as: "row" }] },
          { name: "AcmeFooter", status: "pending", opens: [{ id: "menu-menu", as: "part" }] },
        ],
      }),
    );
    const asked: string[] = [];
    const shootOpen: ShotDeps["shootOpen"] = async (o) => {
      asked.push(`${o.id} ${o.viewport}`);
      return o.viewport === "mobile"
        ? { jpeg: tiny(), target: "component" }
        : { why: "did-not-open", detail: "no trigger" };
    };
    const out = await recordComponentShots(t.path, task(), deps({ shootOpen }));
    expect(asked).toEqual(["menu-menu mobile", "menu-menu desktop"]);
    expect(by(out, "prod")).toHaveLength(2);
    for (const e of by(out, "prod"))
      expect(e).toMatchObject({ open: true, from: "recording", file: expect.any(String) });
    expect(by(out, "cand")).toMatchObject([
      { open: true, target: "component" },
      { open: true, why: "did-not-open" },
    ]);
    // A row something else opens FROM is its own picture, closed.
    const part = await recordComponentShots(
      t.path,
      task({ component: "AcmeFooter" }),
      deps({ shootOpen }),
    );
    expect(asked).toHaveLength(2);
    expect(by(part, "cand").every((e) => e.target === "component" && !e.open)).toBe(true);
  });

  it("keeps every attempt: a second one never overwrites the first", async () => {
    const a = await recordComponentShots(t.path, task(), deps());
    const b = await recordComponentShots(t.path, task({ id: "d-2", attempt: 2 }), deps());
    const files = [...a, ...b].flatMap((e) => (e.file ? [e.file] : []));
    expect(files).toHaveLength(4);
    expect(new Set(files).size).toBe(4);
  });

  it("says the whole page when the component was not found, never the component", async () => {
    const out = await recordComponentShots(
      t.path,
      task(),
      deps({ shoot: async () => ({ jpeg: tiny(), target: "page", detail: "matched nothing" }) }),
    );
    for (const e of by(out, "cand")) expect(e).toMatchObject({ target: "page", why: "not-found" });
  });

  it.each([
    ["no commit", { sha: null }, {}, "no-commit"],
    ["no room on the disk", {}, { freeBytes: () => 1 }, "no-disk"],
    [
      "a build that failed",
      {},
      { ensure: async () => ({ failed: "exit 1", log: "" }) },
      "build-failed",
    ],
    [
      "no room for a preview",
      {},
      {
        ensure: async () => ({
          refused: "the machine has no room for another preview (parity capacity)",
        }),
      },
      "no-room",
    ],
    ["nothing to serve one", {}, { ensure: async () => ({ refused: "no recipe" }) }, "no-preview"],
    [
      "a preview that throws",
      {},
      { ensure: async () => Promise.reject(new Error("boom")) },
      "no-preview",
    ],
    [
      "a shooter that throws",
      {},
      { shoot: async () => Promise.reject(new Error("boom")) },
      "error",
    ],
  ] as const)(
    "with %s, nothing is photographed and the event says why",
    async (_, over, d, why) => {
      const out = await recordComponentShots(t.path, task(over), deps(d as Partial<ShotDeps>));
      const cand = by(out, "cand");
      expect(cand).toHaveLength(2);
      for (const e of cand) expect(e).toMatchObject({ why });
      expect(cand.some((e) => e.file)).toBe(false);
    },
  );

  it("does not hold the lane past its budget", async () => {
    const t0 = Date.now();
    const out = await recordComponentShots(
      t.path,
      task(),
      deps({ budgetMs: 200, shoot: () => new Promise(() => {}) }),
    );
    expect(Date.now() - t0).toBeLessThan(3_000);
    for (const e of by(out, "cand")) expect(e.why).toBe("timeout");
  });

  it("shows production's capture, and says it is the capture, when no recording exists", async () => {
    // The plan's capture of the component (`componentShot`): a file inside the capture dir of the plan's host.
    const host = join(t.path, "shop.example.com");
    mkdirSync(host, { recursive: true });
    writeFileSync(join(host, "header.png"), PNG.sync.write(new PNG({ width: 2, height: 2 })));
    writeFileSync(
      join(host, "capture.json"),
      JSON.stringify({
        components: [{ role: "AcmeHeader", screenshotPath: join(host, "header.png") }],
      }),
    );
    writeFileSync(
      join(t.path, "migration-plan.json"),
      JSON.stringify({
        ...{ url: "https://shop.example.com", timestamp: "2026-01-01T00:00:00.000Z" },
        ...{
          source: { kind: "live-only", label: "x", dir: null, notes: [] },
          target: { name: "tanstack-deco" },
        },
        ...{
          pages: [],
          components: [
            {
              name: "AcmeHeader",
              role: "AcmeHeader",
              scope: "global",
              origin: "both",
              status: "done",
            },
          ],
        },
      }),
    );
    const out = await recordComponentShots(t.path, task(), deps());
    for (const e of by(out, "prod")) expect(e).toMatchObject({ from: "capture" });
    expect(by(out, "prod").some((e) => e.file)).toBe(false);
  });

  it("reads the agent's `component` and nothing else", () => {
    expect(saidComponent({ component: { selector: " .x ", page: "/p" } })).toEqual({
      selector: ".x",
      page: "/p",
    });
    expect(saidComponent({ component: { page: "http://evil.example.com/" } })).toBeUndefined();
    expect(saidComponent({ component: { page: "//evil.example.com/" } })).toBeUndefined();
    expect(saidComponent({ component: "header" })).toBeUndefined();
    expect(saidComponent(null)).toBeUndefined();
  });
});

describe("production's side, from the recording", () => {
  const node = (key: string, rect: [number, number, number, number], text: string): BoxNode => ({
    ...{
      key,
      tag:
        key
          .split(">")
          .at(-1)
          ?.replace(/\[\d+\]$/, "") ?? "body",
    },
    ...{ depth: key.split(">").length - 1, label: null, styles: {}, text },
    rect: { x: rect[0], y: rect[1], width: rect[2], height: rect[3] },
  });
  const rec = () => {
    const png = new PNG({ width: 100, height: 300 });
    png.data.fill(255);
    const frame = join(t.path, "frame.png");
    writeFileSync(frame, PNG.sync.write(png));
    const probe: CaptureResult = {
      side: {
        ...{ selector: null, matches: null, rect: null, screenshot: frame, imageHosts: [] },
        ...{ devicePixelRatio: 1, fontsStatus: "loaded" },
      },
      repeatScreenshot: frame,
      boxTree: {
        found: true,
        truncated: false,
        nodes: [
          node("body", [0, 0, 100, 300], "Acme"),
          node("body>header[0]", [0, 0, 100, 50], "Acme"),
        ],
      },
    };
    const cap = {
      ...{ pass: "visual", viewport: "mobile", url: "https://example.com/", status: 200 },
      ...{
        screenshotPath: "k",
        html: '<html><body><header class="acme-header">Acme</header></body></html>',
      },
    };
    return { ctx: { prodPages: [cap], visualProbes: new Map([["k", probe]]) } } as never;
  };

  it("cuts the component's box out of the recorded frame", () => {
    const got = prodFromRecording(rec(), "/", "mobile", ".acme-header");
    expect("jpeg" in got).toBe(true);
    const img = jpeg.decode((got as { jpeg: Buffer }).jpeg);
    expect([img.width, img.height]).toEqual([100, 50]);
  });

  it("takes it from a page of the plan when the agent showed it on the bench route", () => {
    const pages = ["/__parity/bench?c=AcmeHeader", "/"];
    expect("jpeg" in prodFromPages(rec(), pages, "mobile", ".acme-header")).toBe(true);
    expect(prodFromPages(rec(), pages.slice(0, 1), "mobile", ".acme-header")).toMatchObject({
      why: "not-in-recording",
    });
  });

  it("says why when the recording cannot place it", () => {
    expect(prodFromRecording(rec(), "/", "mobile", ".gone")).toMatchObject({
      why: "not-in-recording",
    });
    expect(prodFromRecording(rec(), "/", "desktop", ".acme-header")).toMatchObject({
      why: "not-in-recording",
    });
    expect(prodFromRecording(rec(), "/", "mobile", null)).toMatchObject({ why: "no-selector" });
  });

  it("bounds a tall crop", () => {
    const png = new PNG({ width: 10, height: 5_000 });
    const img = jpeg.decode(pngToJpeg(PNG.sync.write(png), 1));
    expect(img.height).toBe(2_400);
  });
});

describe("the new site's side, in a real browser", () => {
  let server: Server;
  let base = "";
  let browser: Browser;
  const PAGE = `<!doctype html><html><head><meta name="viewport" content="width=device-width"></head><body style="margin:0">
    <header data-section="acme-header" style="height:80px;background:#c00">Acme</header>
    <main style="height:1500px"><section style="height:120px;background:#00c">Acme promo</section></main>
  </body></html>`;
  beforeAll(async () => {
    server = createServer((_, res) =>
      res.writeHead(200, { "content-type": "text/html" }).end(PAGE),
    );
    await new Promise<void>((ok) => server.listen(0, "127.0.0.1", ok));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    browser = await launchBrowser();
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
    await new Promise((ok) => server.close(ok));
  });
  const size = (b: Buffer) => {
    const i = jpeg.decode(b);
    return { w: i.width, h: i.height };
  };
  const shoot = (selectors: string[], label: string, viewport: "mobile" | "desktop") =>
    shootSide(browser, { url: base, selectors, label, planDir: t.path, viewport });

  it("photographs the element the selector names, at each viewport's width", async () => {
    const d = await shoot(['[data-section="acme-header"]'], "AcmeHeader", "desktop");
    const m = await shoot(['[data-section="acme-header"]'], "AcmeHeader", "mobile");
    expect(d).toMatchObject({ target: "component" });
    expect(m).toMatchObject({ target: "component" });
    const ds = size((d as { jpeg: Buffer }).jpeg);
    const ms = size((m as { jpeg: Buffer }).jpeg);
    expect(ds).toEqual({ w: 1440, h: 80 });
    // A phone's width, one pixel per CSS pixel: never the desktop's.
    expect(ms).toEqual({ w: 412, h: 80 });
  }, 60_000);

  it("falls to the next selector, then to the element carrying the name", async () => {
    const next = await shoot([".nothing", '[data-section="acme-header"]'], "AcmeHeader", "desktop");
    expect(size((next as { jpeg: Buffer }).jpeg).h).toBe(80);
    const named = await shoot([".nothing"], "Acme promo", "desktop");
    expect(named).toMatchObject({ target: "component" });
    expect(size((named as { jpeg: Buffer }).jpeg).h).toBe(120);
  }, 60_000);

  it("photographs the whole page, said as such, when nothing is found", async () => {
    const page = await shoot([".nothing"], "NoSuchThing", "desktop");
    expect(page).toMatchObject({ target: "page" });
    expect(size((page as { jpeg: Buffer }).jpeg).h).toBe(1580);
  }, 60_000);

  it("says the page failed when it does not load", async () => {
    const got = await shootSide(browser, {
      ...{ url: "http://127.0.0.1:1/", selectors: [], label: "x", planDir: t.path },
      viewport: "desktop",
    });
    expect(got).toMatchObject({ why: "page-failed" });
  }, 60_000);
});

// Fixture sanity: a jpeg file really is one.
it("writes JPEG files", async () => {
  const out = await recordComponentShots(t.path, task(), deps());
  const f = out.find((e) => e.file)?.file as string;
  expect(readFileSync(join(t.path, f)).subarray(0, 2)).toEqual(Buffer.from([0xff, 0xd8]));
});
