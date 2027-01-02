// @vitest-environment happy-dom
//
// Purchase-journey calibration against a deco/VTEX storefront (acme.com),
// where every step up to add-to-cart reported ok while nothing was selected
// or added. Each fixture is the real markup pattern, with a false-positive
// twin that must keep working.
import type { Page } from "playwright";
import { beforeEach, describe, expect, it } from "vitest";
import { isCartMutationRequest } from "../../../src/engine/flows/cart-helpers.ts";
import { readChoiceState } from "../../../src/engine/flows/purchase-journey.ts";
import {
  type FlowContext,
  findCategoryUrl,
  findProductUrl,
  firstVisibleLocator,
  isFloating,
} from "../../../src/engine/flows/shared.ts";

/**
 * A Playwright-shaped page over happy-dom's `document`: enough of `locator`
 * for the helpers under test, with `evaluate` running the real in-page
 * function against the real fixture element. `[hidden]` subtrees are invisible.
 */
function domPage(): Page {
  const visible = (e: Element) => !e.closest("[hidden]");
  const one = (get: () => Element | undefined) => ({
    isVisible: async () => {
      const e = get();
      return !!e && visible(e);
    },
    scrollIntoViewIfNeeded: async () => undefined,
    evaluate: async (fn: (e: Element, a?: unknown) => unknown, arg?: unknown) => fn(get()!, arg),
    getAttribute: async (n: string) => get()?.getAttribute(n) ?? null,
    innerText: async () => get()?.textContent ?? "",
  });
  const many = (all: () => Element[]) => ({
    filter: () => many(() => all().filter(visible)),
    count: async () => all().length,
    nth: (i: number) => one(() => all()[i]),
    first: () => one(() => all()[0]),
  });
  return {
    locator: (sel: string) => many(() => Array.from(document.querySelectorAll(sel))),
    url: () => "https://www.acme.com/",
  } as unknown as Page;
}

function at(el: Element, top: number, height = 40) {
  el.getBoundingClientRect = () =>
    ({ top, bottom: top + height, left: 10, right: 110, width: 100, height }) as DOMRect;
}

beforeEach(() => {
  document.body.innerHTML = "";
});

describe("readChoiceState — variant radio under/over its label", () => {
  it("a label[for] resolves to its radio; checking it is a visible state change", () => {
    document.body.innerHTML = `
      <div><input type="radio" name="size" id="20041" class="opacity-0 absolute peer">
      <label for="20041">M</label></div>`;
    const label = document.querySelector("label")!;
    const before = readChoiceState(label);
    expect(before).toMatchObject({ control: "20041", checked: false, text: "M" });
    (document.getElementById("20041") as HTMLInputElement).checked = true;
    const after = readChoiceState(label);
    expect(after.checked).toBe(true);
    expect(after.state).not.toBe(before.state);
  });

  it("the radio itself reads its size from the label next to it", () => {
    document.body.innerHTML = `
      <div><input type="radio" name="size" id="20041"><label for="20041">M</label></div>`;
    expect(readChoiceState(document.querySelector("input")!)).toMatchObject({
      control: "self",
      text: "M",
    });
  });

  it("duplicate ids (store-d mobile renders the picker 3×) resolve to the copy next to the label", () => {
    const copy = `<div class="copy"><input type="radio" name="size" id="20041"><label for="20041">M</label></div>`;
    document.body.innerHTML = copy + copy + copy;
    const inputs = document.querySelectorAll<HTMLInputElement>("input");
    expect(inputs).toHaveLength(3);
    inputs[2]!.checked = true;
    // getElementById would answer for copy 0 (unchecked) — the wrong radio.
    expect(readChoiceState(document.querySelectorAll("label")[2]!).checked).toBe(true);
    expect(readChoiceState(document.querySelectorAll("label")[0]!).checked).toBe(false);
  });

  it("false positive: a plain swatch button has no control and verifies by aria state", () => {
    document.body.innerHTML = `<button aria-pressed="false">M</button>`;
    const btn = document.querySelector("button")!;
    const before = readChoiceState(btn);
    expect(before.control).toBeNull();
    btn.setAttribute("aria-pressed", "true");
    expect(readChoiceState(btn).state).not.toBe(before.state);
  });

  it("a click that changed nothing reads the same state — not a selection", () => {
    document.body.innerHTML = `<button class="size-5">♡</button>`;
    const btn = document.querySelector("button")!;
    expect(readChoiceState(btn).state).toBe(readChoiceState(btn).state);
    expect(readChoiceState(btn).checked).toBe(false);
  });
});

describe("firstVisibleLocator — on-screen twin wins", () => {
  it("skips the sticky-bar add-to-cart parked at y=-48 for the real one", async () => {
    document.body.innerHTML = `
      <header><button data-deco="add-to-cart" id="sticky">Comprar</button></header>
      <main><button data-deco="add-to-cart" id="real">Comprar</button></main>`;
    at(document.getElementById("sticky")!, -48);
    at(document.getElementById("real")!, 484);
    const hit = await firstVisibleLocator(domPage(), ["[data-deco='add-to-cart']"]);
    expect(hit).not.toBeNull();
    expect(await hit!.locator.getAttribute("id")).toBe("real");
  });

  it("false positive: a single ordinary visible button is still returned", async () => {
    document.body.innerHTML = `<button id="buy">Adicionar</button>`;
    at(document.getElementById("buy")!, 300);
    const hit = await firstVisibleLocator(domPage(), ["#buy"]);
    expect(await hit!.locator.getAttribute("id")).toBe("buy");
  });

  it("nothing on screen falls back to the first visible match instead of returning null", async () => {
    document.body.innerHTML = `<button id="a">Comprar</button><button id="b">Comprar</button>`;
    at(document.getElementById("a")!, -200);
    at(document.getElementById("b")!, 5_000);
    const hit = await firstVisibleLocator(domPage(), ["button"]);
    expect(await hit!.locator.getAttribute("id")).toBe("a");
  });

  it("selector priority is unchanged: an off-screen match of the first selector beats a later one", async () => {
    document.body.innerHTML = `<button id="deco" data-deco="add-to-cart">Comprar</button><button id="other">Comprar</button>`;
    at(document.getElementById("deco")!, -48);
    at(document.getElementById("other")!, 300);
    const hit = await firstVisibleLocator(domPage(), ["[data-deco='add-to-cart']", "#other"]);
    expect(hit!.selector).toBe("[data-deco='add-to-cart']");
  });
});

describe("findCategoryUrl — footer links are not categories", () => {
  const ctx = (selector: string) =>
    ({
      rc: { selectors: { categoryLink: selector } },
      viewport: "desktop",
      side: "prod",
    }) as unknown as FlowContext;

  it("a learned `footer a[...]` selector no longer sends step 2 to /sobre", async () => {
    document.body.innerHTML = `
      <header><a href="/">Acme</a></header>
      <footer><a href="/sobre">Sobre</a><a href="/prime">Prime</a></footer>`;
    const hit = await findCategoryUrl(
      domPage(),
      ctx("footer a[href='/sobre'], footer a[href='/prime']"),
    );
    // No category is a skip; an institutional page measured as a PLP is a wrong answer.
    expect(hit).toBeNull();
  });

  it("[role=contentinfo] is a footer too", async () => {
    document.body.innerHTML = `<div role="contentinfo"><a href="/trocas">Trocas</a></div>`;
    expect(await findCategoryUrl(domPage(), ctx("a[href='/trocas']"))).toBeNull();
  });

  it("false positive: a header nav category link is still accepted", async () => {
    document.body.innerHTML = `
      <header><nav><a href="/masculino/camisetas">Camisetas</a></nav></header>
      <footer><a href="/sobre">Sobre</a></footer>`;
    const hit = await findCategoryUrl(domPage(), ctx("footer a[href='/sobre']"));
    expect(hit?.url).toBe("https://www.acme.com/masculino/camisetas");
  });
});

describe("findCategoryUrl — a menu no trigger opens", () => {
  const ctx = (viewport: string) => ({ rc: {}, viewport, side: "prod" }) as unknown as FlowContext;
  const closed = `
    <header><a href="/login">Entrar</a>
      <div hidden><a href="/">Início</a><a href="/produto-exemplo/p">Produto</a><a href="https://other.example.com/x">Fora</a>
        <a href="/celulares">Celulares</a></div></header>
    <footer><a href="/sobre">Sobre</a></footer>`;

  it("takes the category from the closed menu, never the home, a product, another site or the login", async () => {
    document.body.innerHTML = closed;
    for (const v of ["mobile", "desktop"])
      expect((await findCategoryUrl(domPage(), ctx(v)))?.url).toBe("https://www.acme.com/celulares");
  });

  it("prefers the one whose sub-categories are in the same menu to a campaign listed first", async () => {
    document.body.innerHTML = `<header><div hidden><a href="/novidades">Cadastre-se</a><a href="/celulares?order=new">Celulares</a>
      <a href="/celulares/linha-a">Linha A</a></div></header>`;
    expect((await findCategoryUrl(domPage(), ctx("mobile")))?.url).toBe("https://www.acme.com/celulares?order=new");
  });

  it("false positive: a visible category still wins over the hidden ones", async () => {
    document.body.innerHTML = `<header><div hidden><a href="/celulares">Celulares</a></div>
      <nav><a href="/fones">Fones</a></nav></header>`;
    expect((await findCategoryUrl(domPage(), ctx("desktop")))?.url).toBe("https://www.acme.com/fones");
  });

  it("no link but the login and the footer's is still no category", async () => {
    document.body.innerHTML = `<header><a href="/login">Entrar</a></header><footer><a href="/sobre">Sobre</a></footer>`;
    expect(await findCategoryUrl(domPage(), ctx("mobile"))).toBeNull();
  });
});

describe("isCartMutationRequest", () => {
  const yes: Array<[string, string]> = [
    ["POST", "https://www.acme.com/live/invoke/vtex/actions/cart/addItems.ts"],
    ["POST", "https://loja.com/api/checkout/pub/orderForm/abc123/items"],
    ["POST", "https://loja.myshopify.com/cart/add.js"],
    ["POST", "https://loja.com/api/addToCart"],
  ];
  const no: Array<[string, string]> = [
    // Fired on every deco PDP load, before any click.
    ["POST", "https://www.acme.com/live/invoke/vtex/loaders/cart.ts"],
    ["POST", "https://www.acme.com/live/invoke/vtex/actions/cart/updateAttachment.ts"],
    ["POST", "https://www.acme.com/live/invoke/site/loaders/getAdditionalMinicartData.ts"],
    // Analytics carries the event name in the query, not the path.
    ["POST", "https://www.google.com/ccm/collect?en=add_to_cart&dl=x"],
    ["GET", "https://loja.com/api/checkout/pub/orderForm/abc123/items"],
  ];
  it("recognises cart writes", () => {
    expect(yes.length).toBeGreaterThan(0);
    for (const [m, u] of yes) expect(isCartMutationRequest(m, u), u).toBe(true);
  });
  it("false positive: page-load cart reads, attachments and analytics are not an add", () => {
    expect(no.length).toBeGreaterThan(0);
    for (const [m, u] of no) expect(isCartMutationRequest(m, u), u).toBe(false);
  });
});

describe("isFloating — what dismissOverlays may press Escape on", () => {
  it("an inline footer newsletter form is not an overlay (it closed store-d's cart drawer)", () => {
    document.body.innerHTML = `<footer><div class="group/newsletter"><input name="email"></div></footer>`;
    expect(isFloating(document.querySelector("[class*='newsletter']")!)).toBe(false);
  });

  it("a drawer's scroll lock (position:fixed on <body>) does not make everything float", () => {
    document.body.style.position = "fixed";
    document.body.innerHTML = `<div class="newsletter">inline</div>`;
    expect(isFloating(document.querySelector(".newsletter")!)).toBe(false);
    document.body.style.position = "";
  });

  it("false positive: a fixed newsletter popup and a dialog still count", () => {
    document.body.innerHTML = `
      <div id="popup" class="newsletter" style="position: fixed"></div>
      <div role="dialog"><div id="inside" class="newsletter"></div></div>`;
    expect(isFloating(document.getElementById("popup")!)).toBe(true);
    expect(isFloating(document.getElementById("inside")!)).toBe(true);
  });
});

describe("findProductUrl — a loose selector must not open a PLP as the PDP", () => {
  const ctx = (selector: string) =>
    ({ rc: { selectors: { productCard: selector } }, viewport: "desktop", side: "prod" }) as unknown as FlowContext;

  it("`a[href*=\"/p\"]` skips the menu link /roupas/polos for a real product card", async () => {
    document.body.innerHTML = `
      <nav><a href="/roupas/polos">Polos</a></nav>
      <main><a href="/polo-exemplo-azul-0100000001/p">Polo Exemplo</a></main>`;
    const hit = await findProductUrl(domPage(), ctx(`a[href*="/p"]`));
    expect(hit?.url).toBe("https://www.acme.com/polo-exemplo-azul-0100000001/p");
  });

  it("a store with no <main> still gives a product, and not the one in its menu", async () => {
    document.body.innerHTML = `<nav><a href="/lancamento/p">Lançamento</a></nav>
      <div><a href="/fone-exemplo/p">Fone</a></div>`;
    const hit = await findProductUrl(domPage(), { rc: {}, viewport: "desktop", side: "prod" } as unknown as FlowContext);
    expect(hit?.url).toBe("https://www.acme.com/fone-exemplo/p");
  });

  it("false positive: a store whose product URLs follow no known shape still gets its first card", async () => {
    document.body.innerHTML = `<main><a class="card" href="/camiseta-basica-123.html">Camiseta</a></main>`;
    const hit = await findProductUrl(domPage(), ctx("main a.card"));
    expect(hit?.url).toBe("https://www.acme.com/camiseta-basica-123.html");
  });
});
