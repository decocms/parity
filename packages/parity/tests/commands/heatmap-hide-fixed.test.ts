import { afterAll, beforeAll, expect, it } from "vitest";
import type { Browser } from "playwright";
import { hideFixedOver } from "../../src/commands/heatmap.ts";
import { launchBrowser } from "../../src/engine/browser.ts";

let browser: Browser;
beforeAll(async () => {
  browser = await launchBrowser({ headless: true });
});
afterAll(() => browser?.close());

it("hides what is fixed over or inside the component, keeps what holds it, and puts it all back", async () => {
  const page = await browser.newPage();
  await page.setContent(`<div id="wrap" style="position:fixed"><div id="it">
      <div id="bar" style="position:fixed;bottom:0">Buy</div><p id="text">x</p></div></div>
    <div id="notice" style="position:fixed"><b style="visibility:visible">cookies</b></div>`);
  const opacity = () =>
    page.evaluate(() =>
      ["wrap", "it", "bar", "text", "notice"].map(
        (id) => getComputedStyle(document.getElementById(id) as HTMLElement).opacity,
      ),
    );
  const show = await hideFixedOver(page, "#it");
  expect(await opacity()).toEqual(["1", "1", "0", "1", "0"]);
  await show();
  expect(await opacity()).toEqual(["1", "1", "1", "1", "1"]);
  await page.close();
});
