import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { sinkBrowser } from "../../src/engine/datalayer.ts";

/**
 * Real Chromium, real CDP. Collector hostnames are mapped to a local server with
 * `--host-resolver-rules`, so a request that is NOT answered by the sink shows up as a hit.
 * `control.example` is mapped the same way and must always arrive: it proves the server is
 * reachable from each context, so "0 collector hits" is not an artefact of a broken harness.
 */
let server: Server;
let port = 0;
const hits: string[] = [];

const frameHtml = (mode: string) => `<script>
  const hit = (h) => fetch("http://" + h + "/g/collect?from=${mode}", { mode: "no-cors" }).catch(() => {});
  // Late, like a tag manager's: the popup is only guarded once Playwright announces it.
  setTimeout(() => { hit("www.google-analytics.com"); hit("control.example"); }, 400);
</script>`;

beforeAll(async () => {
  server = createServer((req, res) => {
    const host = req.headers.host ?? "";
    if (host.startsWith("top.test")) {
      res.setHeader("content-type", "text/html");
      if (req.url === "/frame") return res.end(frameHtml("iframe"));
      if (req.url === "/popup") return res.end(frameHtml("popup"));
      if (req.url === "/worker.js") {
        res.setHeader("content-type", "text/javascript");
        return res.end(
          'fetch("http://www.google-analytics.com/g/collect?from=worker").catch(()=>{});fetch("http://control.example/ok?from=worker").catch(()=>{});',
        );
      }
      return res.end(
        // The iframe is another SITE (other.test): an out-of-process iframe.
        `<iframe src="http://other.test/frame"></iframe>
         <script>new Worker("/worker.js"); window.open("/popup");</script>`,
      );
    }
    if (host.startsWith("other.test") && req.url === "/frame") {
      res.setHeader("content-type", "text/html");
      return res.end(frameHtml("iframe"));
    }
    hits.push(`${host}${req.url}`);
    res.statusCode = 200;
    res.end("ok");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  port = (server.address() as AddressInfo).port;
});
afterAll(() => server.close());

const launch = () =>
  chromium.launch({
    args: [
      `--host-resolver-rules=MAP *.test 127.0.0.1:${port}, MAP *.example 127.0.0.1:${port}, MAP www.google-analytics.com 127.0.0.1:${port}`,
      "--site-per-process",
    ],
  });

describe("analytics sink in a real Chromium", () => {
  it("negative control: without the sink the same page DOES reach the collector", async () => {
    hits.length = 0;
    const browser = await launch();
    try {
      const page = await browser.newPage();
      await page.goto("http://top.test/");
      await page.waitForTimeout(2500);
      expect(hits.filter((h) => h.includes("google-analytics.com")).length).toBeGreaterThanOrEqual(
        3,
      );
    } finally {
      await browser.close();
    }
  }, 30_000);

  it("answers collectors from the top frame, an OOPIF, a worker and a popup, and lets everything else through", async () => {
    hits.length = 0;
    const browser = await sinkBrowser(await launch());
    try {
      const page = await browser.newPage();
      await page.goto("http://top.test/");
      await page.waitForTimeout(2500);
      const collectorHits = hits.filter((h) => h.includes("google-analytics.com"));
      const controlHits = hits.filter((h) => h.startsWith("control.example"));
      // control.example is reached from the iframe, the worker and the popup: 3 contexts that
      // the sink had to attach to without breaking their traffic.
      expect(controlHits.map((h) => h.split("from=")[1]).sort()).toEqual([
        "iframe",
        "popup",
        "worker",
      ]);
      expect(collectorHits).toEqual([]);
    } finally {
      await browser.close();
    }
  }, 30_000);
});
