import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { capturePage } from "../../src/engine/collect.ts";
import { installDataLayerRecorder } from "../../src/engine/datalayer.ts";

/** What a page capture records, in a real Chromium on local pages. */
const PAGES: Record<string, string> = {
  "/": `<script>dataLayer = [{ event: "acmeView", url: "secret-value" }];</script>
    <h1>Acme</h1><div style="height:3000px"></div><p id="shelf">Shelf</p>
    <script>new IntersectionObserver((es) => { if (es[0].isIntersecting) dataLayer.push({ event: "acmeShelf", items: [{ id: 1 }] }); })
      .observe(document.getElementById("shelf"));</script>`,
  "/none": "<h1>Acme</h1>",
};
let server: Server;
let base = "";
let browser: Browser;
beforeAll(async () => {
  server = createServer((req, res) => {
    res.setHeader("content-type", "text/html");
    res.end(PAGES[req.url ?? ""] ?? "");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  browser = await chromium.launch();
}, 30_000);
afterAll(async () => {
  await browser?.close();
  server.close();
});

const capture = async (path: string, recorder = true, fast = false) => {
  const ctx = await browser.newContext();
  try {
    if (recorder) await installDataLayerRecorder(ctx);
    const page = await ctx.newPage();
    const cap = await capturePage(page, {
      ...{ url: `${base}${path}`, side: "prod", viewport: "desktop", screenshotPath: "" },
      ...{ skipScreenshot: true, settleMs: 100, fast },
    });
    return { events: cap.dataLayer, has: await page.evaluate(() => "dataLayer" in window) };
  } finally {
    await ctx.close();
  }
};

describe("dataLayer of a page capture", () => {
  it("holds what the page pushes on load and when it scrolls, as shapes", async () => {
    const { events } = await capture("/");
    expect(events?.map((e) => e.event)).toEqual(["acmeView", "acmeShelf"]);
    expect(events?.[0]?.keys).toEqual(["url"]);
    expect(JSON.stringify(events)).not.toContain("secret-value");
  }, 60_000);

  it("a page with no dataLayer stays without one and reads as none pushed; no recorder reads as not recorded", async () => {
    expect(await capture("/none", true, true)).toEqual({ events: [], has: false });
    expect((await capture("/", false, true)).events).toBeUndefined();
  }, 60_000);
});
