import { describe, expect, it } from "vitest";
import { buildCell, exitOf } from "../../src/commands/inventory.ts";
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
    expect(cell(plp(), plp({ n: 2 })).findings[0]).toMatchObject({
      code: "card-count",
      severity: "high",
    });
    const o = buildCell("plp", { prod: cap(plp()), cand: cap(plp({ start: 50 })) }, true);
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
