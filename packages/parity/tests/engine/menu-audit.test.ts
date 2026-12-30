import { describe, expect, it } from "vitest";
import {
  type MenuLinkVisit,
  isNotFoundText,
  menuLinkIssues,
  productPathsOnPage,
} from "../../src/engine/menu-audit.ts";

const visit = (o: Partial<MenuLinkVisit> & { text: string; path: string }): MenuLinkVisit => ({
  link: { href: `https://shop.example${o.path}`, text: o.text, menu: o.link?.menu ?? "desktop" },
  status: 200,
  finalPath: o.path,
  title: "",
  heading: "",
  breadcrumb: "",
  products: 12,
  errorPage: false,
  softNotFound: false,
  listingUi: true,
  textLength: 5000,
  cards: [],
  ...o,
});

describe("menuLinkIssues", () => {
  it("files the facts a shopper hits on one tap: 404, error screen, redirect to home, empty category", () => {
    const issues = menuLinkIssues([
      visit({ text: "Bolsas", path: "/bolsas", status: 404 }),
      visit({ text: "Sapatos", path: "/sapatos", errorPage: true }),
      visit({ text: "Verão", path: "/verao", finalPath: "/" }),
      visit({ text: "Women", path: "/women", products: 0 }),
      visit({ text: "Deals", path: "/deals", products: 0, listingUi: false, softNotFound: true }),
      visit({
        text: "Vestidos",
        path: "/c/123",
        finalPath: "/c/123",
        heading: "Calçados",
        title: "Calçados | Loja",
      }),
    ]);
    expect(issues.map((i) => [i.id, i.severity])).toEqual([
      ["sweep:menu:/bolsas:broken", "high"],
      ["sweep:menu:/sapatos:broken", "high"],
      ["sweep:menu:/verao:to-home", "medium"],
      ["sweep:menu:/women:empty", "high"],
      ["sweep:menu:/deals:soft-404", "high"],
    ]);
  });

  it("content site: a listing page with no product links is not an empty category; a broken link still is a finding", () => {
    const visits = [
      visit({ text: "Especialidades", path: "/especialidades", products: 0 }),
      visit({ text: "Blog", path: "/blog", status: 404 }),
    ];
    expect(visits).toHaveLength(2); // floor: the fixture is in this file, but say what is compared
    expect(menuLinkIssues(visits, { store: false }).map((i) => i.id)).toEqual([
      "sweep:menu:/blog:broken",
    ]);
    // FALSE-POSITIVE guard runs the other way too: on a store the same page IS an empty category.
    expect(menuLinkIssues(visits).map((i) => i.id)).toEqual([
      "sweep:menu:/especialidades:empty",
      "sweep:menu:/blog:broken",
    ]);
  });

  it("does not judge meaning: a working page under any label is the sweeper's call, not a finding", () => {
    const issues = menuLinkIssues([
      visit({ text: "Vestidos", path: "/vestidos", heading: "Vestidos" }),
      // Synonym, and even a page that looks wrong: no word-matching verdict here.
      visit({ text: "Ofertas", path: "/promocoes", heading: "Promoções" }),
      visit({ text: "Vestidos", path: "/c/123", heading: "Calçados" }),
      // Plural/accents/case differ — still the same thing.
      visit({ text: "Calçado", path: "/c/9", finalPath: "/c/9", breadcrumb: "Calçados" }),
      // Institutional pages have no products and a heading unrelated to "Sign in".
      visit({
        text: "Sign in",
        path: "/login",
        heading: "Welcome back",
        products: 0,
        listingUi: false,
      }),
      visit({ text: "Nossas lojas", path: "/lojas", products: 0, listingUi: false }),
      // A landing page without filters/sort is not a listing, so 0 product links is not "empty".
      visit({ text: "Activities", path: "/activities", products: 0, listingUi: false }),
      // Icon-only link promises no text to match.
      visit({
        text: "",
        path: "/wishlist",
        products: 0,
        listingUi: false,
        link: { href: "https://shop.example/wishlist", text: "", menu: "mobile" },
      }),
    ]);
    expect(issues).toEqual([]);
  });

  it("a link that never answered is inconclusive, not broken", () => {
    const [i] = menuLinkIssues([visit({ text: "Outlet", path: "/outlet", status: 0 })]);
    expect(i?.inconclusive).toBe(true);
  });
});

describe("which links of a menu page are products", () => {
  it("the menu's own /produtos/ categories do not fill an empty listing; its products do", () => {
    const menu = new Set(["/produtos/camisas", "/black-friday-2025", "/blue-shirt/p"]);
    const paths = ["/produtos/camisas/", "/black-friday-2025", "/shirts/p/2", "/products"];
    expect([...productPathsOnPage(paths, menu)]).toEqual([]);
    expect([
      ...productPathsOnPage([...paths, "/blue-shirt/p", "/produtos/camisa-azul"], menu),
    ]).toEqual(["/blue-shirt/p", "/produtos/camisa-azul"]);
  });

  it("no product recognised anywhere in the menu is 'could not tell', not N empty categories", () => {
    const visits = [
      visit({ text: "Camisas", path: "/camisas", products: 0 }),
      visit({ text: "Bolsas", path: "/bolsas", products: 0 }),
    ];
    const issues = menuLinkIssues(visits);
    expect(issues).toHaveLength(2);
    expect(issues.every((i) => i.inconclusive && i.severity === "low")).toBe(true);
    // One category that does show products proves the rule reads this store: the empty one is real.
    const known = menuLinkIssues([...visits, visit({ text: "Sapatos", path: "/sapatos" })]);
    expect(known.map((i) => [i.severity, i.inconclusive])).toEqual([
      ["high", undefined],
      ["high", undefined],
    ]);
  });
});

describe("isNotFoundText", () => {
  it("reads the store's 404 component, not a sentence that mentions not finding something later", () => {
    expect(isNotFoundText("Not Found! Get to the home")).toBe(true);
    expect(isNotFoundText("Página não encontrada. Voltar")).toBe(true);
    expect(isNotFoundText("Erro 404 — a página que você procura não existe")).toBe(true);
    expect(isNotFoundText("Vestidos 120 produtos Ordenar por relevância")).toBe(false);
    expect(
      isNotFoundText(`${"Coleção verão ".repeat(20)} não encontrou o que procurava? fale conosco`),
    ).toBe(false);
  });
});
