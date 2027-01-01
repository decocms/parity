import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import type { Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buyCommand, buyPath, buyReport } from "../../src/commands/buy.ts";
import { launchBrowser } from "../../src/engine/browser.ts";
import { type BuyWalk, judgeBuy, walkBuyPath } from "../../src/engine/buy-path.ts";
import { CART_ADAPTERS } from "../../src/engine/platforms/index.ts";
import { ParityRc } from "../../src/types/schema.ts";

const walk = (over: Partial<BuyWalk> = {}): BuyWalk => ({
  ...{ outcome: "added", step: "product", path: "/shoe/p", control: '<a.buy> "Comprar"' },
  ...{ by: "navigation", sku: "12", seen: "opens /checkout/cart/add", errors: [] },
  ...over,
});
const stopped = walk({
  outcome: "stopped",
  by: undefined,
  sku: undefined,
  seen: "the click does nothing",
});

describe("the verdict of one viewport", () => {
  const cases: Array<[string, BuyWalk, BuyWalk, string, RegExp]> = [
    ["both add the same SKU", walk(), walk(), "ok", /SKU 12/],
    [
      "the base adds, the PR does not",
      walk(),
      stopped,
      "changes",
      /\/shoe\/p, <a\.buy> "Comprar": the click does nothing\. The base adds/,
    ],
    ["the PR has no button", walk(), walk({ outcome: "no-control" }), "changes", /The base adds/],
    [
      "the base's shelf buys, the PR's has no button",
      walk({ shelf: "used" }),
      walk({ shelf: "none" }),
      "changes",
      /shelf has no buy button/,
    ],
    ["the PR repairs a dead button", stopped, walk(), "ok", /the base does not/],
    ["neither adds", stopped, stopped, "inconclusive", /neither side/],
    [
      "out of stock on both",
      walk({ outcome: "out-of-stock" }),
      walk({ outcome: "out-of-stock" }),
      "inconclusive",
      /neither side/,
    ],
    [
      "the PR sells what the base says is out of stock",
      walk({ outcome: "out-of-stock" }),
      walk(),
      "inconclusive",
      /only the PR sells/,
    ],
    [
      "the PR did not load",
      walk(),
      walk({ outcome: "not-loaded" }),
      "inconclusive",
      /did not load/,
    ],
    [
      "the base did not load",
      walk({ outcome: "not-loaded" }),
      walk(),
      "inconclusive",
      /did not load/,
    ],
    ["another way to the cart", walk(), walk({ by: "request" }), "inconclusive", /different ways/],
    [
      "another SKU of the same product",
      walk(),
      walk({ sku: "13" }),
      "inconclusive",
      /different SKUs/,
    ],
    [
      "a shelf that shows another product",
      walk(),
      walk({ sku: "13", path: "/boot/p" }),
      "ok",
      /SKU 13/,
    ],
    [
      "an error only the PR throws",
      walk(),
      walk({ errors: ["x is not defined"] }),
      "inconclusive",
      /x is not defined/,
    ],
    ["an error both throw", walk({ errors: ["x"] }), walk({ errors: ["x"] }), "ok", /SKU/],
  ];
  it.each(cases)("%s", (_, base, pr, verdict, reason) => {
    const v = judgeBuy(base, pr);
    expect(v.verdict).toBe(verdict);
    expect(v.reason).toMatch(reason);
  });

  it("one viewport that refuses refuses, one nobody could judge is no pass, and the checkout is never claimed", () => {
    const of = (...vs: Array<[BuyWalk, BuyWalk]>) =>
      buyReport(
        { cand: "c", base: "b" },
        vs.map(([base, pr], i) => ({
          ...{ viewport: i ? ("desktop" as const) : ("mobile" as const), base, pr },
          ...judgeBuy(base, pr),
        })),
      );
    const refused = of([stopped, stopped], [walk(), stopped]);
    expect(refused).toMatchObject({ verdict: "changes", checkoutWalked: false });
    expect(refused.reason).toMatch(/^desktop: product page/);
    expect(of([walk(), walk()], [stopped, stopped]).verdict).toBe("inconclusive");
    expect(of().verdict).toBe("inconclusive");
    for (const r of [refused, of([walk(), walk()])])
      expect(r.reason).toContain("The checkout itself was not walked");
  });
});

it("a request adds to the cart only when it names an item", () => {
  const sku = (method: string, url: string, body = "") =>
    CART_ADAPTERS.map((a) => a.addedSku({ method, url, body })).find(Boolean) ?? null;
  const add = "https://example.com/checkout/cart/add";
  expect(sku("GET", `${add}?sku=12&qty=1&seller=1`)).toBe("12");
  expect(sku("GET", `${add}?sku=undefined`)).toBeNull();
  expect(sku("GET", "https://example.com/checkout")).toBeNull();
  expect(
    sku(
      "POST",
      "https://example.com/x",
      '{"orderFormId":"a","orderItems":[{"id":"7","quantity":1}]}',
    ),
  ).toBe("7");
  const offers = (items: string) => `{"variables":{"cart":{"order":{"acceptedOffer":[${items}]}}}}`;
  expect(
    sku(
      "POST",
      "https://example.com/api/graphql",
      offers('{"quantity":1,"itemOffered":{"sku":"9"}}'),
    ),
  ).toBe("9");
  expect(sku("POST", "https://example.com/api/graphql", offers(""))).toBeNull();
});

/** Each site is a path prefix of one server: `/<site>/…`, so a page's links are relative to its site. */
const page = (body: string) =>
  `<!doctype html><meta name=viewport content="width=device-width"><style>html{scroll-behavior:smooth}body{margin:0}.gap{height:1800px}</style>${body}`;
const LINK =
  '<div class=gap></div><a class="buy" href="/checkout/cart/add?sku=12">Comprar</a><div class=gap></div>';
const DEAD = '<div class=gap></div><button class="buy" type="button">Comprar</button>';
const POSTS = (url: string) =>
  `<button class="buy" type="button" onclick="fetch('${url}',{method:'POST',body:'{}'})">Adicionar ao carrinho</button>`;
// Both come before the real button and match "buy": a closed drawer off screen, an inert one, and a slide out of view.
const DRAWER = `<aside style="position:fixed;top:0;left:0;width:300px;height:400px;transform:translateX(-100%)"><button onclick="fetch('/trap')">Comprar</button></aside>
  <div inert><button onclick="fetch('/trap')">Comprar</button></div>
  <div style="overflow:hidden;width:300px;display:flex"><div style="flex:0 0 100%">1</div><div style="flex:0 0 100%"><button onclick="fetch('/trap')">Comprar</button></div></div>`;
const SHELF =
  '<div class=gap></div><article><a href="/shoe/p">Shoe</a><button type="button" onclick="location.href=\'/shoe/p\'">Comprar</button></article>';
const SITES: Record<string, Record<string, string>> = {
  works: {
    "/": SHELF,
    "/shoe/p": LINK,
    "/institutional": "<footer><a href='/help'>Como comprar</a></footer>",
  },
  dead: { "/": SHELF, "/shoe/p": DEAD },
  deadShelf: { "/": '<button type="button">Comprar</button>', "/shoe/p": LINK },
  sold: { "/shoe/p": "<p>Produto esgotado</p><button disabled>Comprar</button>" },
  drawer: { "/shoe/p": DRAWER + LINK },
  api: { "/shoe/p": POSTS("/api/cart/add") },
  apiFails: { "/shoe/p": POSTS("/fails/cart/add") },
  noSku: { "/shoe/p": '<a href="/checkout/cart/add?sku=undefined">Comprar</a>' },
  // The page's own button is gone; another product's, below it, is not a way to buy this one.
  related: { "/shoe/p": '<a href="/boot/p">Comprar</a>', "/boot/p": LINK },
};

describe("the walk, in a browser", () => {
  const servers: Server[] = [];
  const at: Record<string, string> = {};
  const asked: string[] = [];
  let browser: Browser;
  beforeAll(async () => {
    for (const [name, pages] of Object.entries(SITES)) {
      const server = createServer((req, res) => {
        const path = new URL(req.url ?? "/", "http://x").pathname;
        if (path !== "/favicon.ico") asked.push(`${name} ${req.method} ${path}`);
        const body = pages[path];
        res.statusCode = body
          ? 200
          : path === "/api/cart/add"
            ? 200
            : path.startsWith("/fails")
              ? 500
              : 404;
        res.setHeader("content-type", "text/html").end(body ? page(body) : "");
      });
      servers.push(server);
      await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
      at[name] = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    }
    browser = await launchBrowser();
  }, 180_000);
  afterAll(async () => {
    await browser?.close();
    for (const s of servers) {
      s.closeAllConnections();
      s.close();
    }
  });
  const one = (site: string, o: { page?: string; product?: string } = { product: "/shoe/p" }) =>
    walkBuyPath(browser, {
      ...{
        base: at[site] as string,
        viewport: "mobile",
        rc: ParityRc.parse({}),
        waitMs: 900,
        ...o,
      },
    });
  const both = (
    base: string,
    cand: string,
    o: { page?: string; product?: string } = { product: "/shoe/p" },
  ) =>
    buyPath({
      base: at[base] as string,
      cand: at[cand] as string,
      viewports: "mobile,desktop",
      waitMs: 900,
      ...o,
    });

  it("passes from the shelf to the cart on both viewports, and loads nothing of the checkout", async () => {
    asked.length = 0;
    const r = await both("works", "works", { page: "/", product: "/shoe/p" });
    expect(r.verdict).toBe("ok");
    expect(r.viewports.map((v) => v.viewport)).toEqual(["mobile", "desktop"]);
    for (const v of r.viewports)
      expect(v.pr).toMatchObject({
        outcome: "added",
        shelf: "used",
        step: "product",
        path: "/shoe/p",
        by: "navigation",
        sku: "12",
      });
    expect(asked.length).toBeGreaterThanOrEqual(8);
    expect(asked.filter((a) => a.includes("checkout"))).toEqual([]);
  }, 60_000);

  it("refuses a button that does nothing, naming the viewport, the step and the element", async () => {
    const r = await both("works", "dead");
    expect(r.verdict).toBe("changes");
    expect(r.reason).toMatch(
      /^mobile: product page \/shoe\/p, <button\.buy> "Comprar": the click does nothing/,
    );
  }, 90_000);

  it("refuses a dead shelf button even though the product page sells", async () => {
    const r = await both("works", "deadShelf", { page: "/", product: "/shoe/p" });
    expect(r.verdict).toBe("changes");
    expect(r.reason).toMatch(/^mobile: shelf \//);
  }, 90_000);

  it("cannot tell when the product is out of stock on both sides", async () => {
    const r = await both("sold", "sold");
    expect(r.verdict).toBe("inconclusive");
    expect(r.reason).toMatch(/esgotado/);
  }, 90_000);

  it("clicks the button that can be reached, not the closed drawer's before it", async () => {
    asked.length = 0;
    expect(await one("drawer")).toMatchObject({
      outcome: "added",
      sku: "12",
      control: '<a.buy> "Comprar"',
    });
    expect(asked).toContain("drawer GET /shoe/p");
    expect(asked.filter((a) => a.includes("trap"))).toEqual([]);
  }, 30_000);

  it("takes the cart's answer, not the request: a write it refused adds nothing", async () => {
    expect(await one("api")).toMatchObject({ outcome: "added", by: "request" });
    expect(await one("apiFails")).toMatchObject({
      outcome: "stopped",
      seen: "POST /fails/cart/add → 500",
    });
  }, 60_000);

  it("says a link built without its SKU adds nothing", async () => {
    expect(await one("noSku")).toMatchObject({
      outcome: "stopped",
      seen: "opens /checkout/cart/add with no SKU to add",
    });
  }, 30_000);

  it("does not buy another product in place of the page's own", async () => {
    expect(await one("related")).toMatchObject({
      outcome: "stopped",
      seen: "opens /boot/p and adds nothing",
    });
  }, 30_000);

  it("walks the product page of the plan when the page has no shelf", async () => {
    expect(await one("works", { page: "/institutional", product: "/shoe/p" })).toMatchObject({
      ...{ outcome: "added", shelf: "none", step: "product", path: "/shoe/p" },
    });
    expect(await one("works", { page: "/institutional" })).toMatchObject({ outcome: "no-control" });
    expect(await one("works", { product: "/gone" })).toMatchObject({
      outcome: "not-loaded",
      path: "/gone",
    });
  }, 60_000);

  it("exits 2 when it is asked for nothing it can walk", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const o = { cand: "https://a.example.com", base: "https://b.example.com", viewports: "mobile" };
    expect(await buyCommand(o)).toBe(2);
    expect(await buyCommand({ ...o, product: "/p", viewports: "phone" })).toBe(2);
    expect(await buyCommand({ ...o, product: "/p", base: "x" })).toBe(2);
    expect(said).toHaveBeenCalledTimes(3);
    said.mockRestore();
  });
});
