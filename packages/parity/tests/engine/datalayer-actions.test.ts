import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { actionsToProbe, probeActions } from "../../src/engine/datalayer-actions.ts";
import { installDataLayerRecorder } from "../../src/engine/datalayer.ts";
import { loadParityRc } from "../../src/ignore/parser.ts";
import type { Side } from "../../src/types/schema.ts";

/** The actions, in a real Chromium on local pages. */
const sizes = `<label><input type="radio" name="s" data-size="P" checked>P</label>
  <label><input type="radio" name="s" data-size="M" onchange="dataLayer.push({event:'acmeVariant',sku:'secret-value'})">M</label>`;
const buy = `<button data-buy-button onclick="dataLayer.push({event:'acmeAdd'});BUY">Comprar</button>`;
const cart = `<button data-minicart-trigger onclick="document.querySelector('aside').hidden=false;dataLayer.push({event:'acmeCart'})">c</button>
  <aside hidden data-minicart-drawer>Sacola</aside>`;
const html = (body: string) => `<script>dataLayer=[{event:'acmeView'}]</script>${body}`;
const PAGES: Record<string, string> = {
  "/shoe/p": html(sizes + buy.replace("BUY", "setTimeout(()=>dataLayer.push({event:'acmeLate'}),800);location='/checkout'") + cart),
  // Nothing tracked; the size has to be chosen and none is offered; the cart's button does nothing.
  "/mute/p": html(`<button data-buy-button onclick="t.hidden=false">Comprar</button><p id="t" hidden>Selecione um tamanho</p>
    <button data-minicart-trigger>c</button>`),
  "/silent/p": html(`${sizes.replace(/onchange="[^"]*"/, "")}<button data-buy-button>Comprar</button>`),
  "/list": html(`<div data-product-card onclick="dataLayer.push({event:'acmeClick'})"><a href="/shoe/p"><img alt="" width="50" height="50"></a></div>`),
  // The site's own router: the product page's view is pushed in the same document, after the address changed.
  "/spa": html(`<div data-product-card><a href="/shoe/p" onclick="event.preventDefault();dataLayer.push({event:'acmeClick'});
    history.pushState({},'','/shoe/p');dataLayer.push({event:'acmeProductView'})">Shoe</a></div>`),
  // The address changes before the site tracks the click.
  "/spa-late": html(`<div data-product-card><a href="/shoe/p" onclick="event.preventDefault();history.pushState({},'','/shoe/p');
    setTimeout(()=>dataLayer.push({event:'acmeClick'}),100)">Shoe</a></div>`),
  // A variant that fetches first, then pushes two events apart.
  "/slow/p": html(`${sizes.replace("dataLayer.push(", "setTimeout(()=>dataLayer.push({event:'acmeMore'}),1700);setTimeout(()=>dataLayer.push(").replace("'secret-value'})", "1}),1400)")}<button data-buy-button>Comprar</button>`),
  "/empty": html("<h1>Acme</h1>"),
};
let server: Server;
let base = "";
let browser: Browser;
const asked: string[] = [];
beforeAll(async () => {
  server = createServer((req, res) => {
    asked.push(req.url ?? "");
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

const probe = async (
  path: string,
  o: Partial<Parameters<typeof probeActions>[2]> & { side?: Side } = {},
) => {
  const ctx = await browser.newContext();
  try {
    await installDataLayerRecorder(ctx);
    const page = await ctx.newPage();
    await page.goto(base + path);
    // The recorder looks for the page's array every 50 ms; a capture has long read it when the probe starts.
    await page.waitForTimeout(200);
    asked.length = 0;
    const flow = { baseUrl: base, side: o.side ?? "prod", viewport: "desktop", rc: loadParityRc(""), ctx, outDir: "" };
    const got = await probeActions(page, flow as never, { product: path.endsWith("/p"), buy: true, ...o });
    return {
      got,
      said: got.map((a) => [a.action, a.done ? a.dataLayer.map((e) => e.event) : a.reason]),
      left: asked.filter((u) => !u.includes("favicon")),
    };
  } finally {
    await ctx.close();
  }
};

describe("probeActions", () => {
  it("a product page: another size, the buy button and the cart, as shapes, and the checkout is not reached", async () => {
    const { got, said, left } = await probe("/shoe/p");
    expect(said).toEqual([
      ["variant", ["acmeVariant"]],
      ["buy", ["acmeAdd", "acmeLate"]],
      ["cart", ["acmeCart"]],
    ]);
    expect(JSON.stringify(got)).not.toContain("secret-value");
    expect(got[0]?.dataLayer[0]?.keys).toEqual(["sku"]);
    expect(left).toEqual([]);
  }, 60_000);

  it("made with nothing pushed is not the same as not made, which has a reason", async () => {
    expect((await probe("/silent/p")).said).toEqual([
      ["variant", []],
      ["buy", []],
      ["cart", "no cart button was found"],
    ]);
    expect((await probe("/mute/p")).said).toEqual([
      ["variant", "no other variant to choose was found"],
      ["buy", "the page asks for a variant first, and none could be chosen"],
      ["cart", "the cart did not open when its button was pressed"],
    ]);
  }, 60_000);

  it("a list: the click's own events, without loading the product or taking its page's events for production's", async () => {
    const list = await probe("/list");
    expect(list.said).toEqual([["product-click", ["acmeClick"]]]);
    expect(list.left).toEqual([]);
    expect((await probe("/spa")).said).toEqual([["product-click", ["acmeClick"]]]);
    expect((await probe("/spa", { side: "cand" })).said).toEqual([
      ["product-click", ["acmeClick", "acmeProductView"]],
    ]);
    expect((await probe("/empty")).said).toEqual([["product-click", "no product link was found on the page"]]);
  }, 60_000);

  it("waits for a slow push, and does not give production's click an event it cannot place", async () => {
    expect((await probe("/slow/p", { buy: false })).said).toEqual([["variant", ["acmeVariant", "acmeMore"]]]);
    expect((await probe("/spa-late")).said).toEqual([
      ["product-click", "the click's events could not be told from those of the page it opens"],
    ]);
    expect((await probe("/spa-late", { side: "cand" })).said).toEqual([["product-click", ["acmeClick"]]]);
  }, 60_000);

  it("clicks production only while it is recorded, the candidate only where there is something to compare", () => {
    const o = {
      ...{ held: undefined, hasEvents: false, recording: true, isProduct: true },
      ...{ tagsBlocked: true, writesBlocked: false, purchaseOff: false },
    };
    const list = { dataLayerActions: [{ action: "product-click" as const, done: true, dataLayer: [] }] };
    expect(actionsToProbe(o)).toEqual({ product: true, buy: true });
    expect(actionsToProbe({ ...o, recording: false })).toBeNull();
    expect(actionsToProbe({ ...o, tagsBlocked: false })).toBeNull();
    expect(actionsToProbe({ ...o, writesBlocked: true })).toEqual({ product: true, buy: false });
    expect(actionsToProbe({ ...o, purchaseOff: true })).toEqual({ product: true, buy: false });
    // Against a recording: a page it has not, one with no event, and a list (whatever the candidate looks like).
    expect(actionsToProbe({ ...o, held: null, hasEvents: true })).toBeNull();
    expect(actionsToProbe({ ...o, held: list })).toBeNull();
    expect(actionsToProbe({ ...o, held: list, hasEvents: true })).toEqual({ product: false, buy: true });
  });

  it("stays in scope, buys nothing when told not to, and ends in its time", async () => {
    const scope = { version: 1, allow: ["/list"], deny: [] } as never;
    expect((await probe("/list", { scope })).said[0]?.[1]).toMatch(/outside the routes/);
    expect((await probe("/shoe/p", { buy: false })).said).toEqual([["variant", ["acmeVariant"]]]);
    const late = await probe("/shoe/p", { budgetMs: 2_000 });
    expect(late.said.slice(1).map((a) => a[1])).toEqual(
      Array(2).fill("not done in the 2 s all actions have"),
    );
  }, 60_000);
});
