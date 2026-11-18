import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { launchBrowser, newContext } from "../engine/browser.ts";

/**
 * One PNG of the spot the owner clicked, both sides next to each other, saved under
 * `<dir>/hub-shots/` so an inbox line can reference it by path. The element's own box when its
 * selector resolves, the viewport otherwise: a card that says "this header" should show the header,
 * and a card with no resolvable element still shows the page it was raised on.
 *
 * Only called with URLs the hub's allow-list already accepted; the selector is only ever handed to
 * `locator()`, never evaluated as code.
 */
export interface ShotSide {
  url: string;
  selector?: string;
}

export const SHOT_VIEWPORTS = ["mobile", "tablet", "desktop"] as const;
export type ShotViewport = (typeof SHOT_VIEWPORTS)[number];

export async function shootPair(
  dir: string,
  id: string,
  sides: { prod: ShotSide; cand: ShotSide },
  viewport: ShotViewport,
): Promise<string> {
  const browser = await launchBrowser();
  try {
    const grab = async (s: ShotSide) => {
      const ctx = await newContext(browser, { viewport });
      try {
        const page = await ctx.newPage();
        await page.goto(s.url, { waitUntil: "load", timeout: 30_000 });
        await page.waitForTimeout(800);
        if (s.selector) {
          const loc = page.locator(s.selector).first();
          try {
            await loc.scrollIntoViewIfNeeded({ timeout: 3000 });
            return await loc.screenshot({ timeout: 5000 });
          } catch {
            /* selector missing or hidden: the viewport is still evidence */
          }
        }
        return await page.screenshot();
      } finally {
        await ctx.close();
      }
    };
    const [prod, cand] = await Promise.all([grab(sides.prod), grab(sides.cand)]);
    const frame = await newContext(browser, { viewport: "desktop" });
    try {
      const page = await frame.newPage();
      const img = (b: Buffer, label: string) =>
        `<figure><figcaption>${label}</figcaption><img src="data:image/png;base64,${b.toString("base64")}"></figure>`;
      await page.setContent(
        `<style>body{margin:0;display:flex;gap:16px;padding:16px;background:#111;font:12px monospace;color:#ccc;align-items:flex-start}figure{margin:0}img{display:block;max-width:700px;max-height:1200px;border:1px solid #444}</style>${img(prod, "prod")}${img(cand, "cand")}`,
      );
      mkdirSync(join(dir, "hub-shots"), { recursive: true });
      const name = `${id}.png`;
      writeFileSync(join(dir, "hub-shots", name), await page.screenshot({ fullPage: true }));
      return `hub-shots/${name}`;
    } finally {
      await frame.close();
    }
  } finally {
    await browser.close();
  }
}
