import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PNG } from "pngjs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { captureSectionScreenshot } from "../../src/engine/section-capture.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

/**
 * Which capture path is taken, and why.
 *
 * The rule under test: a `position: fixed` or `sticky` element may never be
 * cropped out of a shared full-page buffer, because for those the page
 * coordinates `boundingBox()` reports and the place a full-page capture paints
 * them do not agree — a live storefront's promo bar came out blank that way,
 * and a blank crop is a confident verdict about pixels nobody looked at.
 */

function solidPng(w: number, h: number, v: number): Buffer {
  const png = new PNG({ width: w, height: h });
  for (let i = 0; i < png.data.length; i += 4) {
    png.data[i] = v;
    png.data[i + 1] = v;
    png.data[i + 2] = v;
    png.data[i + 3] = 255;
  }
  return PNG.sync.write(png);
}

interface Harness {
  page: {
    locator: ReturnType<typeof vi.fn>;
    screenshot: ReturnType<typeof vi.fn>;
    evaluate: ReturnType<typeof vi.fn>;
    waitForTimeout: ReturnType<typeof vi.fn>;
  };
  locatorScreenshot: ReturnType<typeof vi.fn>;
  scrollYReads: number[];
}

function makeHarness(opts: {
  position?: string;
  count?: number;
  box?: { x: number; y: number; width: number; height: number } | null;
  /** Successive values `window.scrollY` returns. */
  scrollYSeries?: number[];
  /** What the page-offset read (`pageXOffset`/`pageYOffset`) returns. */
  pageOffset?: { x: number; y: number };
  outPath?: string;
}): Harness {
  const scrollYSeries = [...(opts.scrollYSeries ?? [0])];
  const scrollYReads: number[] = [];
  const locatorScreenshot = vi.fn(async ({ path }: { path: string }) => {
    writeFileSync(path, solidPng(4, 4, 7));
  });
  const loc = {
    count: vi.fn().mockResolvedValue(opts.count ?? 1),
    scrollIntoViewIfNeeded: vi.fn().mockResolvedValue(undefined),
    boundingBox: vi
      .fn()
      .mockResolvedValue(opts.box === undefined ? { x: 0, y: 0, width: 4, height: 4 } : opts.box),
    evaluate: vi.fn(async () => {
      const p = opts.position ?? "static";
      return p === "fixed" || p === "sticky";
    }),
    screenshot: locatorScreenshot,
  };
  const page = {
    locator: vi.fn(() => ({ first: () => loc })),
    screenshot: vi.fn().mockResolvedValue(solidPng(8, 8, 99)),
    evaluate: vi.fn(async (fn: unknown) => {
      // `settleAtTop` alternates scrollTo (returns undefined) with a scrollY read.
      const src = String(fn);
      if (src.includes("pageYOffset")) return opts.pageOffset ?? { x: 0, y: 0 };
      if (src.includes("scrollTo")) return undefined;
      if (src.includes("scrollY")) {
        const v = scrollYSeries.shift() ?? 0;
        scrollYReads.push(v);
        return v;
      }
      return 1; // devicePixelRatio
    }),
    waitForTimeout: vi.fn().mockResolvedValue(undefined),
  };
  return { page, locatorScreenshot, scrollYReads };
}

describe("captureSectionScreenshot — which path", () => {
  let dir: { path: string; cleanup: () => void };
  let out: string;
  beforeEach(() => {
    dir = makeTmpDir();
    out = join(dir.path, "shot.png");
  });
  afterEach(() => {
    dir.cleanup();
    vi.restoreAllMocks();
  });

  it("crops the shared buffer for an ordinary element — the cheap path survives", async () => {
    // `extract` takes one full-page screenshot and crops N components out of
    // it. That saving is real and must not be given up to fix the fixed case.
    const h = makeHarness({ position: "static" });
    const err = await captureSectionScreenshot(h.page as never, ".thing", out, solidPng(8, 8, 42));
    expect(err).toBeNull();
    expect(h.locatorScreenshot).not.toHaveBeenCalled();
    expect(PNG.sync.read(readFileSync(out)).data[0]).toBe(42);
  });

  it("crops at PAGE coordinates: the viewport-relative box is shifted by the scroll offset", async () => {
    // A 4px-tall element at page y=8 (second band). After scrollIntoViewIfNeeded
    // the viewport sits at y=8, so boundingBox() reports y=0. Cropping at 0 would
    // return the FIRST band — a neighbouring section, the defect this guards.
    const band = (v0: number, v1: number) => {
      const png = new PNG({ width: 4, height: 16 });
      for (let y = 0; y < 16; y++)
        for (let x = 0; x < 4; x++)
          png.data.fill(y < 8 ? v0 : v1, (y * 4 + x) * 4, (y * 4 + x) * 4 + 4);
      return PNG.sync.write(png);
    };
    const h = makeHarness({
      position: "static",
      box: { x: 0, y: 0, width: 4, height: 4 },
      pageOffset: { x: 0, y: 8 },
    });
    await captureSectionScreenshot(h.page as never, ".below", out, band(10, 200));
    expect(PNG.sync.read(readFileSync(out)).data[0]).toBe(200);
  });

  it("refuses the shared buffer for a FIXED element, even when one is offered", async () => {
    const h = makeHarness({ position: "fixed" });
    const err = await captureSectionScreenshot(h.page as never, ".promo", out, solidPng(8, 8, 42));
    expect(err).toBeNull();
    expect(h.locatorScreenshot).toHaveBeenCalledTimes(1);
    // 7, not 42 — it did not come out of the shared buffer.
    expect(PNG.sync.read(readFileSync(out)).data[0]).toBe(7);
  });

  it("refuses it for a STICKY element too", async () => {
    const h = makeHarness({ position: "sticky" });
    await captureSectionScreenshot(h.page as never, ".hdr", out, solidPng(8, 8, 42));
    expect(h.locatorScreenshot).toHaveBeenCalledTimes(1);
  });

  it("pins the page to the top before shooting a viewport-anchored element", async () => {
    // The scroll position is part of a fixed element's state: the settle
    // sequence ends with a full-page scroll, and a hide-on-scroll bar is gone
    // by then. Capturing there photographs what the bar was covering.
    const h = makeHarness({ position: "fixed", scrollYSeries: [0] });
    await captureSectionScreenshot(h.page as never, ".promo", out);
    expect(h.scrollYReads.length).toBeGreaterThan(0);
    const scrolled = h.page.evaluate.mock.calls.some((c) => String(c[0]).includes("scrollTo"));
    expect(scrolled).toBe(true);
  });

  it("keeps asking when the page scrolls itself back down", async () => {
    // Observed on a real page: 229px, four hundred milliseconds after being
    // told to go to zero. One request is not enough.
    const h = makeHarness({ position: "fixed", scrollYSeries: [229, 180, 0] });
    await captureSectionScreenshot(h.page as never, ".promo", out);
    expect(h.scrollYReads).toEqual([229, 180, 0]);
  });

  it("gives up quietly rather than failing when the page never settles", async () => {
    // A slightly-wrong capture beats a missing one.
    const h = makeHarness({ position: "fixed", scrollYSeries: [300, 300, 300, 300, 300] });
    const err = await captureSectionScreenshot(h.page as never, ".promo", out);
    expect(err).toBeNull();
    expect(h.locatorScreenshot).toHaveBeenCalledTimes(1);
  });

  it("does not pin the scroll for an ordinary element", async () => {
    const h = makeHarness({ position: "static" });
    await captureSectionScreenshot(h.page as never, ".thing", out);
    const scrolled = h.page.evaluate.mock.calls.some((c) => String(c[0]).includes("scrollTo"));
    expect(scrolled).toBe(false);
  });

  it("reports a selector that matched nothing", async () => {
    const h = makeHarness({ count: 0 });
    await expect(captureSectionScreenshot(h.page as never, ".gone", out)).resolves.toMatch(
      /não casou nenhum elemento/,
    );
  });

  it("reports an element with no visible box, on either path", async () => {
    for (const position of ["static", "fixed"]) {
      const h = makeHarness({ position, box: null });
      await expect(
        captureSectionScreenshot(h.page as never, ".hidden", out, solidPng(8, 8, 42)),
      ).resolves.toMatch(/boundingBox visível/);
      expect(h.locatorScreenshot).not.toHaveBeenCalled();
    }
  });

  it("treats an unreadable position as viewport-anchored", async () => {
    // Failing closed: guessing "static" would put an element we could not
    // classify back on the path that produces blank crops.
    const h = makeHarness({ position: "static" });
    h.page.locator = vi.fn(() => ({
      first: () => ({
        count: vi.fn().mockResolvedValue(1),
        scrollIntoViewIfNeeded: vi.fn().mockResolvedValue(undefined),
        boundingBox: vi.fn().mockResolvedValue({ x: 0, y: 0, width: 4, height: 4 }),
        evaluate: vi.fn().mockRejectedValue(new Error("detached")),
        screenshot: h.locatorScreenshot,
      }),
    })) as never;
    await captureSectionScreenshot(h.page as never, ".x", out, solidPng(8, 8, 42));
    expect(h.locatorScreenshot).toHaveBeenCalledTimes(1);
  });
});
