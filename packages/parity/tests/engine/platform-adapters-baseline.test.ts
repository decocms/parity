/**
 * What platform-specific code resolves to today, recorded so that moving platform facts behind an
 * adapter (#916 part e) can be shown to change nothing. Each recording is a snapshot taken before
 * the move; a move that alters a resolved list or a login verdict fails here.
 */
import { type Browser, type Page, chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type LoginEvidence,
  classifyLoginMode,
  detectLoginMode,
} from "../../src/engine/login/mode.ts";
import { DEFAULT_SELECTORS, type SelectorKey, selectorsFor } from "../../src/engine/selectors.ts";
import { loginModeFromFetch } from "../../src/intake/detect.ts";
import type { Platform } from "../../src/learned/platform.ts";
import type { LearnedSelectors } from "../../src/learned/repo.ts";

// A Record so that a new Platform value fails to compile until it is listed here.
const PLATFORM_SET = {
  vtex: true,
  "vtex-fs": true,
  shopify: true,
  "salesforce-commerce": true,
  deco: true,
  wake: true,
  nuvemshop: true,
  custom: true,
} satisfies Record<Platform, true>;
const PLATFORMS = Object.keys(PLATFORM_SET) as Platform[];
const KEYS = Object.keys(DEFAULT_SELECTORS) as SelectorKey[];

describe("selectorsFor, per detected platform", () => {
  // One learned entry per platform for one key, so the platform does reach the cascade.
  const learned: LearnedSelectors = {
    schemaVersion: "0.1",
    platforms: Object.fromEntries(
      PLATFORMS.map((p) => [
        p,
        {
          searchInput: [
            {
              selector: `.learned-${p}`,
              confirmedHosts: [],
              successRate: 1,
              totalAttempts: 3,
              lastValidated: "2026-01-01",
              origin: "verified",
            },
          ],
        },
      ]),
    ),
  } as LearnedSelectors;

  const resolve = (platform: Platform | undefined) =>
    Object.fromEntries(
      KEYS.map((k) => [k, selectorsFor(k, platform ? { learned, platform } : {})]),
    );

  it("resolves the same lists as before the move, for every platform and for none", () => {
    const none = resolve(undefined);
    const tables = PLATFORMS.map((p) => [p, resolve(p)] as const);
    // Floor: the subject is an enumeration, so prove it enumerated something.
    expect(tables.length).toBe(8);
    expect(KEYS.length).toBeGreaterThanOrEqual(35);
    const entries = Object.values(none).reduce((n, l) => n + l.length, 0);
    expect(entries).toBeGreaterThanOrEqual(300);

    expect(none).toMatchSnapshot("no platform detected");
    for (const [p, table] of tables) {
      // Every platform resolves the same defaults; only its own learned entry comes first.
      const { searchInput, ...rest } = table;
      const { searchInput: noneSearch, ...noneRest } = none;
      expect(rest, p).toEqual(noneRest);
      expect(searchInput, p).toEqual([`.learned-${p}`, ...(noneSearch ?? [])]);
    }
  });
});

const MODE_CHAR = {
  platform: "P",
  "site-code": "S",
  none: "N",
  unknown: "U",
  "broken-proxy": "B",
} as const;

describe("login mode, every evidence combination", () => {
  const hosts = [
    "https://shop.example.com/login",
    "https://www.shop.example.com/login",
    "https://account.shop.example.com/login",
    "https://acme.vtexid.com.br/login",
    "https://acme.myvtex.com/login",
    "https://acme.vtexcommercestable.com.br/login",
    "https://io.vtex.com/login",
    "https://sso.example.org/auth",
    "not a url",
  ];
  const flags = [
    "hasForm",
    "ioRuntime",
    "vtexidUi",
    "entryMissing",
    "platformAssets",
    "platformServed",
  ] as const;

  it("classifies as before the move", () => {
    const rows = hosts.map((finalUrl) => {
      let line = "";
      for (let bits = 0; bits < 1 << flags.length; bits++) {
        const ev = { finalUrl, siteHost: "www.shop.example.com" } as LoginEvidence;
        flags.forEach((f, i) => {
          ev[f] = Boolean(bits & (1 << i));
        });
        line += MODE_CHAR[classifyLoginMode(ev)];
      }
      return `${finalUrl} ${line}`;
    });
    expect(rows.length).toBe(9);
    expect(rows.every((r) => r.split(" ").pop()?.length === 64)).toBe(true);
    expect(rows).toMatchSnapshot();
  });

  it("reads a fetched login page as before the move", () => {
    const pages = {
      empty: "",
      shell: "<div id=app></div>",
      form: '<form><input type="email"><input type="password"></form>',
      newsletter: '<form><input type="text" name="email"></form>',
      vtexidFrame: '<iframe src="https://acme.vtexid.com.br/x"></iframe>',
      authFrame: '<iframe class="x" src="/authentication/frame"></iframe>',
      // The runtime markers only decide a page that has a form, so each comes with one.
      runtimeGlobal: '<script>window.__RENDER_8_RUNTIME__={}</script><input type="password">',
      runtimeGlobalLower: '<script>window.__render_8_runtime__={}</script><input type="password">',
      renderRuntime: '<script src="/x/vtex.render-runtime@8/a.js"></script><input type="password">',
      segment: '<a href="/_v/segment">s</a><input type="password">',
      vtexIo: '<div class="vtex-io"></div><input type="password">',
      runtimeNoForm: '<script src="/x/vtex.render-runtime@8/a.js"></script>',
      assets: '<script src="/x/vtex.my-authentication@1/a.js"></script>',
      assetsVtexid: '<script src="/x/vtex.react-vtexid@4/a.js"></script>',
      assetsLogin: '<script src="/x/vtex.login@2/a.js"></script>',
      assetsAndForm: '<script src="/x/vtex.login@2/a.js"></script><input type="password">',
    };
    const headerSets = {
      none: {},
      xvtex: { "x-vtex-cache-status": "HIT" },
      poweredBy: { "powered-by": "VTEX" },
      xPoweredBy: { "x-powered-by": "vtex io" },
      other: { "x-powered-by": "Express" },
    };
    const url = "https://www.shop.example.com/";
    const finals = [`${url}login`, "https://acme.vtexid.com.br/login"];
    const rows: string[] = [];
    for (const [name, html] of Object.entries(pages)) {
      let line = "";
      for (const headers of Object.values(headerSets))
        for (const status of [200, 404])
          for (const final of finals)
            line += MODE_CHAR[loginModeFromFetch(url, final, status, html, headers)];
      rows.push(`${name} ${line}`);
    }
    expect(rows.length).toBe(16);
    expect(rows.every((r) => r.split(" ").pop()?.length === 20)).toBe(true);
    expect(rows).toMatchSnapshot();
  });
});

interface Fixture {
  status?: number;
  headers?: Record<string, string>;
  body?: string;
}

describe("detectLoginMode in a browser", () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch();
  }, 30_000);
  afterAll(async () => {
    await browser?.close();
  });

  /** Serve every request from `routes` (by full URL), 404 for the rest, so no request leaves the machine. */
  async function detect(routes: Record<string, Fixture>) {
    const page: Page = await browser.newPage();
    try {
      await page.route("**/*", (route) => {
        const f = routes[route.request().url()];
        return route.fulfill({
          status: f?.status ?? (f ? 200 : 404),
          headers: { "content-type": "text/html", ...f?.headers },
          body: f?.body ?? "",
        });
      });
      const r = await detectLoginMode(page, "https://www.shop.example.com/");
      return { mode: r.mode, url: r.url, formOpen: r.formOpen };
    } finally {
      await page.close();
    }
  }

  const SITE = "https://www.shop.example.com";
  const FORM = '<form><input type="email"><input type="password"></form>';
  const ASSET = `<script src="${SITE}/assets/vtex.login@2.0.0/a.js"></script>`;

  it("labels each kind of login as before the move", async () => {
    const cases: Record<string, Record<string, Fixture>> = {
      siteCode: { [`${SITE}/login`]: { body: FORM } },
      ioRuntime: {
        [`${SITE}/login`]: { body: `<script>window.__RENDER_8_RUNTIME__={}</script>${FORM}` },
      },
      ioRuntimeHtml: { [`${SITE}/login`]: { body: `<div class="vtex-io">${FORM}</div>` } },
      servedAssets: {
        [`${SITE}/login`]: { headers: { "x-vtex-cache-status": "HIT" }, body: `${ASSET}${FORM}` },
        [`${SITE}/assets/vtex.login@2.0.0/a.js`]: { body: "" },
      },
      assetsNotServed: {
        [`${SITE}/login`]: { body: `${ASSET}${FORM}` },
        [`${SITE}/assets/vtex.login@2.0.0/a.js`]: { body: "" },
      },
      vtexidFrame: {
        [`${SITE}/login`]: {
          body: '<p>login</p><iframe src="https://acme.vtexid.com.br/frame"></iframe>',
        },
        "https://acme.vtexid.com.br/frame": { body: "<p>x</p>" },
      },
      offSite: {
        // A client-side hop: a fulfilled 302 is not followed by the routed page.
        [`${SITE}/login`]: {
          body: '<script>location.href="https://acme.myvtex.com/login"</script>',
        },
        "https://acme.myvtex.com/login": { body: FORM },
      },
      brokenProxy: {
        [`${SITE}/login`]: { body: `<p>loading</p>${ASSET}` },
        [`${SITE}/assets/vtex.login@2.0.0/a.js`]: { body: "" },
        [`${SITE}/`]: { body: "<p>home</p>" },
      },
    };
    const out: Record<string, unknown> = {};
    for (const [name, routes] of Object.entries(cases)) out[name] = await detect(routes);
    expect(Object.keys(out).length).toBe(8);
    expect(out).toMatchSnapshot();
  }, 90_000);
});
