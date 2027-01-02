import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { launchBrowser } from "../../src/engine/browser.ts";
import {
  BrowserPathError,
  captureOptionsOf,
  captureOptionsRecord,
  recordedRules,
  rulesMismatch,
  stoppedReadReason,
} from "../../src/engine/capture-options.ts";
import { acceptCookieBanner } from "../../src/engine/cookie-banner.ts";
import {
  type ClassifiedRequest,
  type RequestKind,
  classifyRequest,
  writeGuardOf,
} from "../../src/engine/write-guard.ts";

const json = (o: unknown) => JSON.stringify(o);
const post = (
  url: string,
  body: string | null,
  contentType = "application/json",
): ClassifiedRequest => ({
  method: "POST",
  url,
  body,
  contentType,
  resourceType: "Fetch",
});

/** Every row is a request a storefront really sends; the expected kind is what it does to the store. */
const CASES: [string, ClassifiedRequest, RequestKind][] = [
  [
    "a page",
    { method: "GET", url: "https://acme.example.com/p", body: null, resourceType: "Document" },
    "read",
  ],
  ["a CORS preflight", { method: "OPTIONS", url: "https://api.example.com/x", body: null }, "read"],
  [
    "a GraphQL query by POST",
    post("https://acme.example.com/graphql", json({ query: "query Shelf { products { id } }" })),
    "read",
  ],
  [
    "an anonymous GraphQL query",
    post("https://acme.example.com/graphql", json({ query: "# shelf\n{ products { id } }" })),
    "read",
  ],
  [
    "a batch of GraphQL queries",
    post(
      "https://acme.example.com/graphql",
      json([{ query: "query A { a }" }, { query: "{ b }" }]),
    ),
    "read",
  ],
  [
    "a GraphQL mutation",
    post(
      "https://acme.example.com/graphql",
      json({ query: "mutation Sub($e: String) { subscribe(email: $e) }" }),
    ),
    "write",
  ],
  [
    "a batch with one mutation",
    post(
      "https://acme.example.com/graphql",
      json([{ query: "query A { a }" }, { query: "mutation B { b }" }]),
    ),
    "write",
  ],
  [
    "a deco loader invoke",
    post(
      "https://acme.example.com/live/invoke",
      json({ key: "vtex/loaders/intelligentSearch/productList.ts", props: {} }),
    ),
    "read",
  ],
  [
    "a deco loader invoke by path",
    post("https://acme.example.com/deco/invoke/site/loaders/shelf.ts", "{}"),
    "read",
  ],
  [
    "a deco batch of loaders",
    post(
      "https://acme.example.com/live/invoke",
      json({ a: { key: "vtex/loaders/a.ts" }, b: { key: "site/loaders/b.ts" } }),
    ),
    "read",
  ],
  [
    "a deco action invoke",
    post(
      "https://acme.example.com/live/invoke",
      json({ key: "vtex/actions/cart/addItems.ts", props: {} }),
    ),
    "write",
  ],
  [
    "a deco batch with an action",
    post(
      "https://acme.example.com/live/invoke",
      json({ a: { key: "vtex/loaders/a.ts" }, b: { key: "vtex/actions/newsletter/subscribe.ts" } }),
    ),
    "write",
  ],
  [
    "a VTEX shipping simulation",
    post("https://acme.example.com/api/checkout/pub/orderForms/simulation", json({ items: [] })),
    "read",
  ],
  [
    "a VTEX orderForm item write",
    post("https://acme.example.com/api/checkout/pub/orderForm/abc/items", json({ orderItems: [] })),
    "write",
  ],
  [
    "a VTEX add-to-cart link",
    {
      method: "GET",
      url: "https://acme.example.com/checkout/cart/add?sku=123&qty=1&seller=1",
      body: null,
    },
    "write",
  ],
  [
    "a FastStore query by name",
    post(
      "https://acme.example.com/api/graphql",
      json({ operationName: "ClientProductsQuery", variables: {} }),
    ),
    "read",
  ],
  [
    "a FastStore mutation by name",
    post(
      "https://acme.example.com/api/graphql",
      json({ operationName: "ValidateCartMutation", variables: {} }),
    ),
    "write",
  ],
  [
    "a newsletter form",
    post(
      "https://acme.example.com/newsletter",
      "email=a%40example.com",
      "application/x-www-form-urlencoded",
    ),
    "write",
  ],
  [
    "a form's own submission",
    {
      method: "POST",
      url: "https://acme.example.com/contact",
      body: "a=1",
      resourceType: "Document",
    },
    "write",
  ],
  [
    "a beacon",
    { method: "POST", url: "https://rum.example.com/e", body: "{}", resourceType: "Ping" },
    "write",
  ],
  [
    "a plain-text telemetry POST",
    post("https://rum.example.com/v1/e", "x", "text/plain;charset=UTF-8"),
    "write",
  ],
  [
    "a DELETE",
    { method: "DELETE", url: "https://acme.example.com/api/wishlist/1", body: null },
    "write",
  ],
  [
    "a JSON POST nobody described",
    post("https://api.example.com/v2/things", json({ a: 1 })),
    "unknown",
  ],
  [
    "a POST whose body the browser withheld",
    post("https://api.example.com/v2/upload", null, "application/octet-stream"),
    "unknown",
  ],
];

describe("classifyRequest", () => {
  it("reads every row the way a store means it", () => {
    // Floor: the table is the subject; an emptied table must not pass.
    expect(CASES.length).toBeGreaterThanOrEqual(24);
    for (const kind of ["read", "write", "unknown"] as const)
      expect(CASES.filter(([, , k]) => k === kind).length, kind).toBeGreaterThan(1);
    const got = CASES.map(([name, r]) => [name, classifyRequest(r).kind]);
    expect(got).toEqual(CASES.map(([name, , k]) => [name, k]));
  });

  it("a deco invoke whose key says neither is not guessed", () => {
    expect(
      classifyRequest(
        post("https://acme.example.com/live/invoke", json({ key: "site/sections/x.tsx" })),
      ).kind,
    ).toBe("unknown");
  });
});

describe("no option, nothing changes", () => {
  it("no flag is no option set, no record, no recorded rule", () => {
    expect(captureOptionsOf({})).toBeUndefined();
    expect(captureOptionsOf({ blockWrites: false, keepConsent: false })).toBeUndefined();
    expect(captureOptionsRecord(undefined, null)).toBeUndefined();
    expect(recordedRules(undefined)).toBeUndefined();
    expect(recordedRules({ browserPath: "/x" })).toBeUndefined();
    expect(rulesMismatch(undefined, undefined)).toBeNull();
    expect(stoppedReadReason(undefined)).toBeNull();
  });

  it("a recording and a run under different options do not pair", () => {
    expect(rulesMismatch(undefined, { blockWrites: true })).toMatch(
      /--block-writes was off in the recording and is on now/,
    );
    expect(rulesMismatch({ keepConsent: true }, undefined)).toMatch(/--keep-consent was on/);
    expect(
      rulesMismatch({ blockWrites: true }, { blockWrites: true, browserPath: "/x" }),
    ).toBeNull();
  });
});

// --- real Chromium, local pages only ---------------------------------------------------------------

let server: Server;
let base = "";
const arrived: string[] = [];

const PAGE = `<!doctype html><html><body>
<div id="banner"><button id="onetrust-accept-btn-handler" onclick="document.getElementById('banner').remove()">Accept</button></div>
<ul id="shelf">loading</ul>
<script>
  fetch('/newsletter?email=a%40example.com', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'email=a%40example.com' });
  fetch('/graphql', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ query: 'query { products }' }) })
    .then((r) => r.text()).then((t) => { document.getElementById('shelf').textContent = t; });
  navigator.sendBeacon('/beacon', 'x=1');
  fetch('/keepalive', { method: 'POST', body: 'k', keepalive: true });
  addEventListener('pagehide', () => navigator.sendBeacon('/unload-beacon', 'bye'));
  navigator.serviceWorker.register('/sw.js');
  new Worker('/worker.js');
</script></body></html>`;

beforeAll(async () => {
  server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      if (req.method !== "GET") arrived.push(`${req.method} ${req.url?.split("?")[0]}`);
      if (req.url === "/sw.js" || req.url === "/worker.js") {
        res.setHeader("content-type", "text/javascript");
        return res.end(
          req.url === "/sw.js"
            ? "self.addEventListener('install', () => self.skipWaiting()); self.addEventListener('activate', () => { fetch('/sw-write', { method: 'POST', body: 's' }); });"
            : "fetch('/worker-write', { method: 'POST', body: 'w' });",
        );
      }
      if (req.url === "/graphql") return res.end("product A, product B");
      res.setHeader("content-type", "text/html");
      res.end(req.url === "/next" ? "<p>next</p>" : PAGE);
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => server.close());

const WRITES = [
  "POST /newsletter",
  "POST /beacon",
  "POST /keepalive",
  "POST /unload-beacon",
  "POST /sw-write",
  "POST /worker-write",
];

/** Load the page, navigate away (the `pagehide` beacon), close: what arrived at the store. */
async function visit(capture?: Parameters<typeof captureOptionsOf>[0]) {
  arrived.length = 0;
  const browser = await launchBrowser({
    headless: true,
    capture: capture && captureOptionsOf(capture),
  });
  try {
    const page = await browser.newPage();
    await page.goto(`${base}/`);
    await page.waitForFunction(() => document.getElementById("shelf")?.textContent !== "loading");
    await page.waitForTimeout(1_000);
    const shelf = await page.textContent("#shelf");
    const clicked = await acceptCookieBanner(page);
    const banner = await page.locator("#banner").count();
    await page.goto(`${base}/next`);
    await page.waitForTimeout(500);
    await page.close();
    await new Promise((r) => setTimeout(r, 300));
    const rec = captureOptionsRecord(capture && captureOptionsOf(capture), browser);
    return {
      shelf,
      clicked,
      banner,
      arrived: [...arrived].sort(),
      rec,
      guard: writeGuardOf(browser),
    };
  } finally {
    await browser.close();
  }
}

describe("--block-writes in a real Chromium", () => {
  it("negative control: with no option every write of the page arrives, and nothing is guarded", async () => {
    const r = await visit();
    for (const w of WRITES) expect(r.arrived, w).toContain(w);
    expect(r.arrived).toContain("POST /graphql");
    expect(r.guard).toBeUndefined();
    expect(r.rec).toBeUndefined();
    // The banner is accepted, as it always was.
    expect(r.clicked).toBe(true);
    expect(r.banner).toBe(0);
  }, 60_000);

  it("stops each write (on load, beacon, keepalive, pagehide, service worker, worker) and lets the POST read through", async () => {
    const r = await visit({ blockWrites: true });
    expect(r.arrived).toEqual(["POST /graphql"]);
    // The read arrived, so the page measured has its shelf.
    expect(r.shelf).toBe("product A, product B");
    const stopped = r.rec?.stopped ?? [];
    expect(stopped.map((s) => `${s.method} ${s.path}`).sort()).toEqual([...WRITES].sort());
    // By host and path only: the query string (an e-mail here) never reaches the report.
    expect(JSON.stringify(r.rec)).not.toContain("example.com");
    expect(stopped.every((s) => s.kind === "write")).toBe(true);
    expect(stoppedReadReason(r.rec)).toBeNull();
  }, 60_000);

  it("--keep-consent leaves the banner alone", async () => {
    const r = await visit({ keepConsent: true });
    expect(r.clicked).toBe(false);
    expect(r.banner).toBe(1);
    expect(r.rec).toEqual({ blockWrites: false, keepConsent: true, browserPath: null });
  }, 60_000);
});

describe("--browser-path", () => {
  it("a path that does not exist is BrowserPathError, and no other browser is launched", async () => {
    await expect(
      launchBrowser({ headless: true, capture: { browserPath: "/nonexistent/chromium" } }),
    ).rejects.toBeInstanceOf(BrowserPathError);
  });

  it("a file that is not a browser is BrowserPathError too, not a download", async () => {
    await expect(
      launchBrowser({ headless: true, capture: { browserPath: "/bin/false" } }),
    ).rejects.toBeInstanceOf(BrowserPathError);
  }, 60_000);
});
