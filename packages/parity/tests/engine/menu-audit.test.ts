import { describe, expect, it } from "vitest";
import { type MenuLinkVisit, labelMatches, menuLinkIssues } from "../../src/engine/menu-audit.ts";

const visit = (o: Partial<MenuLinkVisit> & { text: string; path: string }): MenuLinkVisit => ({
  link: { href: `https://shop.example${o.path}`, text: o.text, menu: o.link?.menu ?? "desktop" },
  status: 200,
  finalPath: o.path,
  title: "",
  heading: "",
  breadcrumb: "",
  products: 12,
  errorPage: false,
  listingUi: true,
  textLength: 5000,
  ...o,
});

describe("menuLinkIssues", () => {
  it("flags what a shopper hits on one tap: 404, error screen, redirect to home, empty category, wrong page", () => {
    const issues = menuLinkIssues([
      visit({ text: "Bolsas", path: "/bolsas", status: 404 }),
      visit({ text: "Sapatos", path: "/sapatos", errorPage: true }),
      visit({ text: "Verão", path: "/verao", finalPath: "/" }),
      visit({ text: "Women", path: "/women", products: 0 }),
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
      ["sweep:menu:/c/123:mismatch", "medium"],
    ]);
  });

  it("does not file a working menu: real categories, institutional links, landing pages, icon links", () => {
    const issues = menuLinkIssues([
      visit({ text: "Vestidos", path: "/vestidos", heading: "Vestidos" }),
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

describe("labelMatches", () => {
  it("the path counts as evidence when the page has no heading", () => {
    expect(labelMatches(visit({ text: "Deals", path: "/deals" }))).toBe(true);
    expect(labelMatches(visit({ text: "Masculino", path: "/feminino", heading: "Feminino" }))).toBe(
      false,
    );
  });
});
