import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { type ServerHandle, startProxyServer, tabTitled } from "../../src/server/proxy-server.js";
import { makeTmpDir } from "../helpers/tmp-dir.js";

describe("proxy — origin shim", () => {
  const cleanups: Array<() => unknown> = [];
  afterEach(async () => {
    for (const c of cleanups.splice(0)) await c();
  });

  it("injects the history/fetch shim before the page's own scripts", async () => {
    const upstream = createServer((_req, res) => {
      res.setHeader("content-type", "text/html");
      res.end('<html><head><script src="/app.js"></script></head><body>hi</body></html>');
    });
    await new Promise<void>((r) => upstream.listen(0, "127.0.0.1", r));
    cleanups.push(() => new Promise((r) => upstream.close(r)));
    const origin = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;

    const dir = makeTmpDir();
    cleanups.push(dir.cleanup);
    const proxy: ServerHandle = await startProxyServer(dir.path);
    cleanups.push(proxy.close);

    const html = await (
      await fetch(`${proxy.url}proxy?url=${encodeURIComponent(`${origin}/`)}`)
    ).text();
    const shimAt = html.indexOf("history[k]");
    // The shim has to run before the site's runtime, or the SecurityError it
    // prevents fires first and unmounts the app.
    expect(shimAt).toBeGreaterThan(-1);
    expect(shimAt).toBeLessThan(html.indexOf('src="/app.js"'));
    expect(html).toContain(JSON.stringify(origin));
  });
});

describe("tabTitled: the tab says which site it is", () => {
  it("puts the words before the page's own title, and gives one to a page with none", () => {
    expect(tabTitled("<html><head><title>Acme</title></head></html>", "Site atual · ")).toBe(
      "<html><head><title>Site atual &#183; Acme</title></head></html>",
    );
    expect(tabTitled('<head><title data-x="1">Acme</title>', "Site novo · ")).toBe(
      '<head><title data-x="1">Site novo &#183; Acme</title>',
    );
    expect(tabTitled("<html><head></head><body>x</body></html>", "Site atual · ")).toBe(
      "<html><head><title>Site atual</title></head><body>x</body></html>",
    );
    // A look-alike tag is not the title (false-positive guard).
    expect(tabTitled("<head><titlebar>x</titlebar></head>", "Site novo · ")).toBe(
      "<head><title>Site novo</title><titlebar>x</titlebar></head>",
    );
  });
});
