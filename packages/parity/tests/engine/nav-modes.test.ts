import type { EventEmitter } from "node:events";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type NavReading,
  fillByKind,
  leadsTo,
  measureNavigation,
  tabsFor,
} from "../../src/engine/nav-modes.ts";
import { NOISE_PROFILES } from "../../src/engine/noise.ts";

describe("fillByKind", () => {
  const r = (path: string, kind: string, mode: NavReading["mode"]): NavReading => ({
    ...{ path, kind, mode, reason: "no link to it" },
  });

  it("takes the kind's mode only when every measured page of the kind agrees, and says from where", () => {
    const out = fillByKind([r("/c/a", "plp", "reload"), r("/c/b", "plp", null)]);
    expect(out[1]).toMatchObject({ mode: "reload" });
    expect(out[1]?.reason).toContain("no link to it; the same as /c/a, a measured plp page");
    const split = [r("/a", "plp", "reload"), r("/b", "plp", "spa"), r("/c", "plp", null)];
    expect(fillByKind(split)[2]?.mode).toBeNull();
    // Nothing measured, and a kind that only means "nobody knew".
    expect(fillByKind([r("/p", "pdp", null), r("/x", "plp", "spa")])[0]?.mode).toBeNull();
    expect(fillByKind([r("/a", "other", "spa"), r("/b", "other", null)])[1]?.mode).toBeNull();
  });

  it("matches a link to the page, its samples, or its template, and nothing else", () => {
    const route = { path: "/blog/one", kind: "other", template: "/blog/*", samples: ["/news"] };
    const hits = ["/blog/one/", "/blog/two", "/news", "/about", "/"].filter((p) =>
      leadsTo(p, route),
    );
    expect(hits).toEqual(["/blog/one/", "/blog/two", "/news"]);
  });
});

/** A router that takes `data-spa` links after 2 s, as a slow hydration does: before it, they reload. */
const PAGE = `<!doctype html><body>
<div id="late"></div>
<a data-spa href="/blog/one">post</a>
<a href="/shelf">category</a>
<nav style="display:none"><a data-spa href="/hidden">in a closed menu</a></nav>
<a href="/dead" onclick="event.preventDefault()">dead</a>
<a href="/newtab" target="_blank">new tab</a>
<script>setTimeout(() => document.querySelectorAll("[data-spa]").forEach((a) =>
  a.addEventListener("click", (e) => { e.preventDefault(); history.pushState({}, "", a.href); })), 2000)</script>
</body>`;

describe("tabs", () => {
  it("never more than the noise profile lets be in flight on one host", () => {
    expect(tabsFor(NOISE_PROFILES.quiet)).toBe(1);
    expect(tabsFor(NOISE_PROFILES.balanced)).toBe(2);
    expect(tabsFor(NOISE_PROFILES.aggressive)).toBe(3);
    // No limiter (the default outside the CLI): the three tabs, not an infinity of them.
    expect(tabsFor(NOISE_PROFILES.off)).toBe(3);
    expect(tabsFor()).toBe(3);
  });
});

describe("measured in a real browser", () => {
  let server: Server;
  let browser: Browser;
  let url: string;
  beforeAll(async () => {
    server = createServer((_, res) => res.setHeader("content-type", "text/html").end(PAGE));
    await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    browser = await chromium.launch();
  }, 60_000);
  afterAll(async () => {
    await browser?.close();
    await new Promise((done) => server.close(done));
  });

  it("tells a transition in place from a reload, and says what proved nothing", async () => {
    const routes = ["/blog/two", "/shelf", "/hidden", "/dead", "/newtab"].map((path) => ({
      ...{ path, kind: "other" },
      ...(path.startsWith("/blog") ? { template: "/blog/*" } : {}),
    }));
    const out = await measureNavigation(browser, url, routes);
    expect(out.map((r) => [r.path, r.mode])).toEqual([
      ["/blog/two", "spa"],
      ["/shelf", "reload"],
      ["/hidden", "spa"],
      ["/dead", null],
      ["/newtab", null],
    ]);
    expect(out[0]?.reason).toContain("clicking /blog/one on /");
    expect(out[3]?.reason).toContain("proved nothing");
    expect(out[4]?.reason).toContain("no link to it");
    // A link that proved nothing is not a route nobody links to.
    expect(out.map((r) => r.unlinked)).toEqual([undefined, undefined, undefined, undefined, true]);
  }, 180_000);

  it("a tab that crashes stops taking routes, and the others measure the rest", async () => {
    // The second tab crashes on its first page, and no call on it settles again, as one under way in a real crash may
    // not. Said by the event, not by `chrome://crash`: that took the whole browser down with it on a CI machine.
    let n = 0;
    const crashing = new Proxy(browser, {
      get(target, key) {
        if (key === "newContext")
          return async (...a: Parameters<Browser["newContext"]>) => {
            const ctx = await target.newContext(...a);
            ctx.on("page", (p) => {
              if (++n === 2)
                p.once("framenavigated", () => {
                  const never = () => new Promise<never>(() => undefined);
                  Object.assign(p, { goto: never, evaluateHandle: never, evaluate: never });
                  (p as unknown as EventEmitter).emit("crash", p);
                });
            });
            return ctx;
          };
        const v = Reflect.get(target, key);
        return typeof v === "function" ? v.bind(target) : v;
      },
    });
    const routes = ["/blog/two", "/shelf", "/hidden", "/dead", "/newtab"].map((path) => ({
      ...{ path, kind: "other" },
      ...(path.startsWith("/blog") ? { template: "/blog/*" } : {}),
    }));
    const out = await measureNavigation(crashing, url, routes);
    expect(n).toBe(3);
    expect(out.map((r) => [r.path, r.mode])).toEqual([
      ["/blog/two", "spa"],
      ["/shelf", "reload"],
      ["/hidden", "spa"],
      ["/dead", null],
      ["/newtab", null],
    ]);
    expect(out.filter((r) => /crash/i.test(r.reason))).toEqual([]);
  }, 180_000);

  it("throws when the site cannot be opened: that is no measurement", async () => {
    await expect(
      measureNavigation(browser, "http://127.0.0.1:1", [{ path: "/", kind: "home" }]),
    ).rejects.toThrow(/could be opened/);
  }, 60_000);
});
