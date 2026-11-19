import { describe, expect, it, vi } from "vitest";
import { buildCell, exitOf, inventoryCommand } from "../../src/commands/inventory.ts";
import { readInventory } from "../../src/diff/page-inventory.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";

interface Opts {
  n?: number;
  start?: number;
  price?: string;
  installment?: boolean;
  banner?: boolean;
  tag?: "article" | "div";
}
// The candidate's card is a `div.card`: the class-name guess that scored a healthy page 7 (#483).
const plp = (o: Opts = {}) => {
  const {
    n = 4,
    start = 1,
    price = "R$ 100,00",
    installment = true,
    banner = true,
    tag = "div",
  } = o;
  const cards = Array.from(
    { length: n },
    (
      _,
      i,
    ) => `<${tag} class="card"><a href="/p${start + i}/p"><img src="/i${start + i}.jpg"><span>Camisa modelo ${start + i}</span></a>
      <span>${price}</span>${installment ? "<span>3x de R$ 33,33 sem juros</span>" : ""}<span>-20%</span></${tag}>`,
  ).join("");
  return `<html><body><header><nav><a href="/x"><img src="/logo.png"></a></nav></header><main>
    <nav aria-label="breadcrumb"><a href="/">Home</a></nav><h1>Camisas</h1>
    ${banner ? '<div class="hero"><img src="/campaign.jpg"></div>' : ""}
    <aside><details><summary>Tamanho</summary><label><input type="checkbox">P</label><label><input type="checkbox">M</label></details></aside>
    <select name="sort"><option>Relevância</option><option>Menor preço</option></select>
    <ul>${cards}</ul><nav class="pagination"><a href="?page=2">2</a></nav></main></body></html>`;
};
const cap = (html: string, status = 200) => makePageCapture({ html, status });
const cell = (p: string, c: string) => buildCell("plp", { prod: cap(p), cand: cap(c) });

describe("plp inventory", () => {
  it("finds div.card cards by image + link + text, and reads the anatomy", () => {
    const inv = readInventory(plp(), "plp");
    if (inv.kind !== "plp") throw new Error("kind");
    expect(inv.cards).toHaveLength(4);
    expect(inv.cards[0]).toMatchObject({
      key: "/p1/p",
      price: true,
      installment: true,
      badge: true,
    });
    expect(inv.facets).toEqual([{ name: "tamanho", options: 2 }]);
    expect(inv.sort).toEqual(["relevancia", "menor preco"]);
    expect(inv.pagination.mode).toBe("pager");
    expect(inv.aboveGridImages).toBe(1);
    expect(inv.breadcrumb && inv.h1).toBe(true);
  });
  it("false positive: same structure, other catalog values (tag, ids, prices) is clean", () => {
    const c = cell(plp(), plp({ tag: "article", start: 50, price: "R$ 259,90" }));
    expect(c.findings).toEqual([]);
    expect(exitOf([c])).toBe(0);
  });
  it("cand cards without installments are reported", () => {
    const c = cell(plp(), plp({ installment: false }));
    expect(c.findings.map((f) => f.code)).toEqual(["card-installment"]);
    expect(exitOf([c])).toBe(1);
  });
  it("a banner on prod and none on cand is high severity", () => {
    const c = cell(plp(), plp({ banner: false }));
    expect(c.findings).toMatchObject([{ code: "banner", severity: "high" }]);
  });
  it("fewer cards is reported; order only with ordered", () => {
    expect(cell(plp({ n: 12 }), plp({ n: 4 })).findings[0]).toMatchObject({
      code: "card-count",
      severity: "high",
    });
    const o = buildCell("plp", { prod: cap(plp()), cand: cap(plp({ start: 50 })) }, {
      ordered: true,
    });
    expect(o.findings.map((f) => f.code)).toEqual(["card-order"]);
  });
  it("zero cards on both sides is inconclusive, never clean", () => {
    const empty = "<html><body><main><h1>x</h1></main></body></html>";
    const c = cell(empty, empty);
    expect(c.inconclusive).toHaveLength(2);
    expect(exitOf([c])).toBe(2);
  });
  it("a side that did not answer is inconclusive", () => {
    const c = buildCell("plp", { prod: cap(plp()), cand: cap("", 0) });
    expect(c.inconclusive[0]).toMatch(/^cand:/);
  });
});

const pdp = (o: { installment?: boolean; buy?: boolean; ship?: boolean; price?: string } = {}) => {
  const { installment = true, buy = true, ship = true, price = "R$ 199,00" } = o;
  return `<html><body><main><h1>Camisa</h1><div><span>${price}</span>${installment ? "<span>6x de R$ 33,16</span>" : ""}
  <select name="size"><option value="">Escolha</option><option value="p">P</option><option value="m">M</option></select>
  ${buy ? "<button>Comprar</button>" : ""}${ship ? '<input placeholder="Digite seu CEP">' : ""}</div></main></body></html>`;
};

describe("pdp inventory", () => {
  it("other price, same structure: clean", () => {
    const c = buildCell("pdp", { prod: cap(pdp()), cand: cap(pdp({ price: "R$ 89,00" })) });
    expect(c.findings).toEqual([]);
    expect(c.prod).toMatchObject({
      variants: [{ name: "size", options: 2 }],
      buy: ["comprar"],
      shipping: true,
    });
  });
  it("missing installments, buy button and shipping widget are reported", () => {
    const c = buildCell("pdp", {
      prod: cap(pdp()),
      cand: cap(pdp({ installment: false, buy: false, ship: false })),
    });
    expect(c.findings.map((f) => f.code).sort()).toEqual([
      "buy-missing",
      "installment",
      "shipping",
    ]);
  });
});

const capAt = (html: string, url: string, status = 200) =>
  makePageCapture({ html, status, url, finalUrl: url });
const lazyPlp = (o: Opts) => plp(o).replace(/<nav class="pagination">.*?<\/nav>/, "");

describe("card-count (finding 10)", () => {
  it("a localhost cand that is not scrolled to the end is inconclusive, not a finding", () => {
    const c = buildCell("plp", {
      prod: capAt(plp({ n: 12 }), "https://shop.com/c"),
      cand: capAt(lazyPlp({ n: 4 }), "http://localhost:3000/c"),
    });
    expect(c.findings.map((f) => f.code)).not.toContain("card-count");
    expect(c.inconclusive.join()).toMatch(/card-count.*localhost/);
  });
  it("both full (--scroll full) and the gap beyond tolerance flags, with why", () => {
    const c = buildCell(
      "plp",
      {
        prod: capAt(lazyPlp({ n: 20 }), "https://shop.com/c"),
        cand: capAt(lazyPlp({ n: 4 }), "http://localhost:3000/c"),
      },
      { scrollFull: true },
    );
    expect(c.findings[0]).toMatchObject({ code: "card-count", severity: "high" });
    expect(c.findings[0]?.message).toMatch(/tolerance/);
  });
  it("false positive: a gap inside the tolerance on full reads is clean", () => {
    const c = buildCell(
      "plp",
      { prod: cap(lazyPlp({ n: 20 })), cand: cap(lazyPlp({ n: 19 })) },
      { scrollFull: true },
    );
    expect(c.findings).toEqual([]);
    expect(c.inconclusive).toEqual([]);
  });
  it("a partial read (no pager, not scrolled) is inconclusive on both hosts", () => {
    const c = buildCell("plp", { prod: cap(lazyPlp({ n: 12 })), cand: cap(lazyPlp({ n: 4 })) });
    expect(c.findings).toEqual([]);
    expect(c.inconclusive.join()).toMatch(/not read to the end/);
  });
});

describe("status and soft 404 (finding 3)", () => {
  it("non-2xx is unreadable", () => {
    const c = buildCell("plp", { prod: cap(plp()), cand: cap(plp(), 404) });
    expect(c.inconclusive[0]).toMatch(/^cand: HTTP 404/);
    expect(c.cand).toBeUndefined();
  });
  it("a 200 not-found template (title or h1) is unreadable", () => {
    const soft = plp().replace("<h1>Camisas</h1>", "<h1>Página não encontrada</h1>");
    expect(buildCell("plp", { prod: cap(plp()), cand: cap(soft) }).inconclusive[0]).toMatch(
      /soft 404/,
    );
    const t = plp().replace("<html>", "<html><head><title>404 | Loja</title></head>");
    expect(buildCell("plp", { prod: cap(t) }).inconclusive[0]).toMatch(/soft 404/);
  });
  it("noindex not-found template is unreadable; a healthy noindex page is not", () => {
    const tpl =
      '<html><head><meta name="robots" content="noindex"></head><body><main><p>Nothing here, not found</p></main></body></html>';
    expect(buildCell("plp", { cand: cap(tpl) }).inconclusive[0]).toMatch(/soft 404/);
    const ok = plp().replace("<html>", '<html><head><meta name="robots" content="noindex"></head>');
    expect(buildCell("plp", { cand: cap(ok) }).inconclusive).toEqual([]);
  });
});

describe("links and text (findings 4, 5)", () => {
  it("absolute same-site links share a key with relative ones", () => {
    const abs = plp().replace(/href="\/p(\d)\/p"/g, 'href="https://shop.com/p$1/p"');
    const c = buildCell(
      "plp",
      { prod: capAt(abs, "https://shop.com/c"), cand: capAt(plp(), "http://localhost:3000/c") },
      { ordered: true, scrollFull: true },
    );
    expect(c.prod && c.prod.kind === "plp" && c.prod.cards[0]?.key).toBe("/p1/p");
    expect(c.findings).toEqual([]);
  });
  it("script/style/noscript text is not read (a price in inline JSON is not on the page)", () => {
    const html = pdp({ price: "", installment: false }).replace(
      "</body>",
      '<script>var x="R$ 99,00 6x de R$ 10,00 digite o cep"</script><noscript>Comprar R$ 5,00</noscript></body>',
    );
    const inv = readInventory(html, "pdp");
    expect(inv).toMatchObject({ price: false, installment: false });
  });
});

describe("pdp scope and variants (findings 1, 2, 6)", () => {
  const vtexIo = `<html><body><main><div class="vtex-product-details"><div class="gal"><img src="/a.jpg"><img src="/b.jpg"></div>
    <div class="wrap1"><div class="wrap2"><div class="wrap3"><div class="wrap4"><div class="wrap5"><div class="wrap6"><div class="wrap7">
    <h1>Camisa</h1></div></div></div></div></div></div></div>
    <div class="vtex-store-components-3-x-skuSelectorContainer">
      <div class="vtex-store-components-3-x-skuSelectorItem" role="radio">P</div>
      <div class="vtex-store-components-3-x-skuSelectorItem" role="radio">M</div>
      <div class="vtex-store-components-3-x-skuSelectorItem" role="radio">G</div></div>
    <span>R$ 199,00</span><button>Comprar</button></div>
    <section class="shelf"><img src="/r.jpg"><div class="rating">4.5</div></section></main></body></html>`;
  const deco = `<html><body><main><div><div class="gal"><img src="/a.jpg"><img src="/b.jpg"></div><div>
    <h1>Camisa</h1><span>R$ 89,00</span>
    <fieldset><label><input type="radio" name="tamanho" value="P">P</label><label><input type="radio" name="tamanho" value="M">M</label>
    <label><input type="radio" name="tamanho" value="G">G</label></fieldset><button>Comprar</button></div></div></main></body></html>`;
  it("false positive: VTEX IO swatch classes vs Deco radios, both size, is clean", () => {
    const c = buildCell("pdp", { prod: cap(vtexIo), cand: cap(deco) });
    expect(c.prod).toMatchObject({ variants: [{ name: "size", options: 3 }], buy: ["comprar"] });
    expect(c.cand).toMatchObject({ variants: [{ name: "size", options: 3 }] });
    expect(c.findings).toEqual([]);
  });
  it("a missing role is reported by role", () => {
    const noVariant = deco.replace(/<fieldset>.*<\/fieldset>/s, "");
    expect(buildCell("pdp", { prod: cap(vtexIo), cand: cap(noVariant) }).findings).toMatchObject([
      { code: "variant-missing", message: expect.stringContaining("(size)") },
    ]);
  });
  it("roles come from labels: voltage and color", () => {
    const html = `<html><body><main><h1>Fogao</h1><span>R$ 9,00</span><button>Comprar</button>
      <select name="a"><option value="1">110V</option><option value="2">220V</option></select>
      <select name="b"><option value="1">Preto</option><option value="2">Branco</option></select></main></body></html>`;
    expect(readInventory(html, "pdp")).toMatchObject({
      variants: [
        { name: "voltage", options: 2 },
        { name: "color", options: 2 },
      ],
    });
  });
  it("buy-box climb is not capped at 6 levels, and rating/gallery ignore related shelves", () => {
    const inv = readInventory(vtexIo, "pdp");
    expect(inv).toMatchObject({ price: true, gallery: 2, rating: false });
    expect(inv.kind === "pdp" && inv.buy).toEqual(["comprar"]);
  });
  it("neither side with a price or CTA in scope is inconclusive, not clean", () => {
    const bare = "<html><body><main><h1>Camisa</h1><p>texto</p></main></body></html>";
    const c = buildCell("pdp", { prod: cap(bare), cand: cap(bare) });
    expect(c.findings).toEqual([]);
    expect(exitOf([c])).toBe(2);
    expect(c.inconclusive.join()).toMatch(/neither side/);
  });
});

describe("command: scroll, concurrency, errors (findings 7, 8)", () => {
  const logs = () => vi.spyOn(console, "log").mockImplementation(() => undefined);
  const base = { kind: "plp", cand: "http://localhost:3000", page: "/c" };
  it("a bad --scroll exits 2 with bad_scroll", async () => {
    const spy = logs();
    const code = await inventoryCommand({ ...base, scroll: "depth:0" });
    expect(code).toBe(2);
    expect(spy.mock.calls[0]?.[0]).toMatch(/bad_scroll/);
    spy.mockRestore();
  });
  it("runs at most 2 reads at once and keeps the error message", async () => {
    const spy = logs();
    let live = 0;
    let peak = 0;
    const code = await inventoryCommand(
      { ...base, prod: "https://shop.com", page: "/a,/b,/c", json: true },
      {
        launch: async () => ({ close: async () => undefined }) as never,
        live: async (a) => {
          live++;
          peak = Math.max(peak, live);
          await new Promise((r) => setTimeout(r, 5));
          live--;
          if (a.side === "cand") throw new Error("boom: net::ERR_CONNECTION_REFUSED");
          return { from: "live", url: a.url, cap: cap(plp()), ms: 0 };
        },
      },
    );
    expect(peak).toBeLessThanOrEqual(2);
    expect(code).toBe(2);
    expect(String(spy.mock.calls[0]?.[0])).toMatch(/ERR_CONNECTION_REFUSED/);
    spy.mockRestore();
  });
});
