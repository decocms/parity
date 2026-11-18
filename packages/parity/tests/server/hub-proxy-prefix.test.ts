import { mkdirSync, writeFileSync } from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startHub } from "../../src/server/hub.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const TOKEN = "t0ken";
const bearer = { authorization: `Bearer ${TOKEN}` };

describe("hub /proxy serves allow-listed origins under /p/<scheme>/<host>", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let site: Server;
  let origin: string;
  let hub: Awaited<ReturnType<typeof startHub>>;
  const seen: Array<{ url: string; cookie?: string; auth?: string }> = [];

  beforeEach(async () => {
    tmp = makeTmpDir("hub-prefix-");
    const dir = join(tmp.path, ".parity");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "migration.json"), JSON.stringify({ phase: "fix", round: 1 }));
    writeFileSync(join(dir, "events.jsonl"), "");
    site = createServer((req, res) => {
      seen.push({ url: req.url ?? "", cookie: req.headers.cookie, auth: req.headers.authorization });
      if (req.url?.startsWith("/assets/a.css")) {
        return void res.writeHead(200, { "content-type": "text/css" }).end("body{background:url(/assets/bg.png)}");
      }
      if (req.url?.startsWith("/assets/a.js")) {
        return void res.writeHead(200, { "content-type": "application/javascript" }).end('import("/assets/b.js");');
      }
      res.writeHead(200, {
        "content-type": "text/html",
        "set-cookie": "sid=1; Domain=example.com; Path=/; Secure; SameSite=None",
      });
      res.end(
        `<html><head><link rel="stylesheet" href="/assets/a.css"><script type="module" src="/assets/a.js"></script></head><body><img srcset="/i/a.png 1x, /i/b.png 2x"><a href="${origin}/abs">x</a><script>fetch("/live/invoke/x")</script></body></html>`,
      );
    });
    await new Promise<void>((r) => site.listen(0, "127.0.0.1", () => r()));
    origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
    hub = await startHub({ port: 0, token: TOKEN, uiDir: "", dir, candUrl: origin });
  });
  afterEach(async () => {
    await hub.close();
    await new Promise((r) => site.close(r));
    tmp.cleanup();
    seen.length = 0;
  });

  const prefix = () => `/p/http/${new URL(origin).host}`;
  const page = () => fetch(`${hub.url}/proxy?url=${encodeURIComponent(`${origin}/`)}`, { headers: bearer });

  it("rewrites the page so no attribute points at the upstream's own address", async () => {
    const r = await page();
    const html = await r.text();
    expect(html).toContain(`<base href="${prefix()}/">`);
    expect(html).toContain(`href="${prefix()}/assets/a.css"`);
    expect(html).toContain(`src="${prefix()}/assets/a.js"`);
    expect(html).toContain(`srcset="${prefix()}/i/a.png 1x, ${prefix()}/i/b.png 2x"`);
    expect(html).toContain(`href="${prefix()}/abs"`);
    const attrs = html.match(/(?:href|src|srcset)="[^"]*"/g) ?? [];
    expect(attrs.length).toBeGreaterThan(4); // a floor: the scan saw the markup
    for (const attr of attrs) expect(attr).not.toContain("://");
    const cookie = r.headers.getSetCookie()[0] ?? "";
    expect(cookie).toContain(`Path=${prefix()}/`);
    expect(cookie).not.toMatch(/Domain|Secure|SameSite=None/i);
  });

  it("serves a root-relative asset through the prefix, fetched from the upstream, css/js rewritten", async () => {
    const css = await (await fetch(`${hub.url}${prefix()}/assets/a.css`, { headers: bearer })).text();
    expect(css).toContain(`url(${prefix()}/assets/bg.png)`);
    const js = await (await fetch(`${hub.url}${prefix()}/assets/a.js`, { headers: bearer })).text();
    expect(js).toContain(`import("${prefix()}/assets/b.js")`);
    expect(seen.map((s) => s.url)).toEqual(["/assets/a.css", "/assets/a.js"]);
  });

  it("a prod-like script's root-relative API call is routed through the prefix by the shim", async () => {
    const html = await (await page()).text();
    const shim = html.slice(html.indexOf("<script>(function(){"), html.indexOf("</script>") + 9);
    expect(shim).toContain(`P=${JSON.stringify(prefix())}`);
    // Run the shim for real: fetch("/live/invoke/x") must land under the prefix on the hub origin.
    const calls: string[] = [];
    const loc = new URL(`${hub.url}${prefix()}/`);
    const g = globalThis as Record<string, unknown>;
    const saved = { ...g };
    try {
      g.location = loc;
      g.document = { baseURI: loc.href, addEventListener() {} };
      g.history = { state: null, replaceState() {}, pushState() {} };
      g.Element = { prototype: { setAttribute() {} } };
      g.XMLHttpRequest = { prototype: { open() {} } };
      g.fetch = (u: string) => {
        calls.push(String(u));
        return Promise.resolve();
      };
      g.window = g;
      new Function(shim.replace(/^<script>/, "").replace(/<\/script>$/, ""))();
      await (g.fetch as (u: string) => Promise<void>)("/live/invoke/x");
    } finally {
      for (const k of ["location", "document", "history", "Element", "XMLHttpRequest", "fetch", "window"]) g[k] = saved[k];
    }
    expect(calls).toEqual([`${hub.url}${prefix()}/live/invoke/x`]);
  });

  it("forwards the site's cookies but never the hub's credentials", async () => {
    await fetch(`${hub.url}${prefix()}/`, { headers: { ...bearer, cookie: "parity_hub=secret; sid=1" } });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]?.cookie).toBe("sid=1");
    expect(seen[0]?.auth).toBeUndefined();
  });

  it("sends a stray root-relative request from a proxied page back under its prefix", async () => {
    const r = await fetch(`${hub.url}/_frsh/js/x.js?v=1`, {
      headers: { ...bearer, referer: `${hub.url}${prefix()}/` },
      redirect: "manual",
    });
    expect(r.status).toBe(307);
    expect(r.headers.get("location")).toBe(`${prefix()}/_frsh/js/x.js?v=1`);
    expect((await fetch(`${hub.url}/_frsh/js/x.js`, { headers: bearer, redirect: "manual" })).status).toBe(404);
  });

  it("refuses an origin that is not on the allow-list, and requires auth", async () => {
    expect((await fetch(`${hub.url}/p/http/127.0.0.1:1/`, { headers: bearer })).status).toBe(403);
    expect((await fetch(`${hub.url}/p/https/example.org/`, { headers: bearer })).status).toBe(403);
    expect((await fetch(`${hub.url}/proxy?url=${encodeURIComponent("http://169.254.169.254/")}`, { headers: bearer })).status).toBe(403);
    expect((await fetch(`${hub.url}${prefix()}/`)).status).toBe(401);
    expect(seen.length).toBe(0);
  });
});
