import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Browser, BrowserContext } from "playwright";
import { PNG } from "pngjs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchBrowser, newContext } from "../../src/engine/browser.ts";
import { captureSectionScreenshot } from "../../src/engine/section-capture.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

/**
 * Real-browser fixture (#514): `locator.screenshot` scrolls the element itself,
 * and for a region that fits the viewport that scroll slides it under a fixed
 * header — the PNG showed the header where the heading should be, and the
 * helper said success. The mock harness in section-capture.test.ts cannot
 * reproduce this: the obstruction exists only in a real layout.
 */
const page = (header: string, regionHeight: number) =>
  `<!doctype html><style>*{box-sizing:border-box}body{margin:0}
  #h{${header};height:64px;z-index:1000;background:rgb(176,0,0)}
  #r{height:${regionHeight}px;padding:24px;background:rgb(238,238,238)}</style>
  <header id="h"></header><div style="height:1000px"></div>
  <section id="r"><h2>REGION HEADING</h2></section><div style="height:1000px"></div>`;

const FIXED = "position:fixed;inset:0 0 auto";
const INFLOW = "position:static";

function topLeftPixel(path: string): number[] {
  const png = PNG.sync.read(readFileSync(path));
  return Array.from(png.data.slice(0, 3));
}

describe("captureSectionScreenshot — fixed header over the target (real browser)", () => {
  let browser: Browser;
  let ctx: BrowserContext;
  let dir: { path: string; cleanup: () => void };

  beforeAll(async () => {
    browser = await launchBrowser({ headless: true });
    ctx = await newContext(browser, {
      viewport: "desktop",
      viewportSize: { width: 1440, height: 900 },
      deviceScaleFactor: 1,
    });
    dir = makeTmpDir();
  }, 180_000); // first run downloads Chromium
  afterAll(async () => {
    await ctx?.close();
    await browser?.close();
    dir?.cleanup();
  });

  async function shoot(html: string) {
    const p = await ctx.newPage();
    await p.setContent(html);
    const out = join(dir.path, `${Math.random().toString(36).slice(2)}.png`);
    const err = await captureSectionScreenshot(p, "#r", out);
    const headerVisibility = await p.evaluate(
      () => getComputedStyle(document.querySelector("#h") as Element).visibility,
    );
    await p.close();
    return { err, out, headerVisibility };
  }

  it("never returns a picture of the header: the cover is moved aside for the shot and restored", async () => {
    const r = await shoot(page(FIXED, 888));
    expect(r.err).toBeNull();
    // Top-left of the crop is the region background, not the header red.
    expect(topLeftPixel(r.out)).toEqual([238, 238, 238]);
    expect(r.headerVisibility).toBe("visible");
  });

  it("an in-flow header is not a cover: no hiding, first shot stands", async () => {
    const r = await shoot(page(INFLOW, 888));
    expect(r.err).toBeNull();
    expect(topLeftPixel(r.out)).toEqual([238, 238, 238]);
  });

  it("a fixed header that does not reach the target is left alone", async () => {
    const r = await shoot(page(FIXED, 300));
    expect(r.err).toBeNull();
    expect(topLeftPixel(r.out)).toEqual([238, 238, 238]);
    expect(r.headerVisibility).toBe("visible");
  });
});
