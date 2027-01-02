import { type Browser, chromium } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  type RawTrigger,
  classifyOpener,
  openOne,
  rankTriggers,
  scanRawTriggers,
} from "../../src/engine/open-states.ts";
import { serveStore } from "../helpers/open-states-page.ts";

const raw = (over: Partial<RawTrigger>): RawTrigger => ({
  path: "html > body > button",
  selector: "button",
  tag: "button",
  label: "",
  hint: "",
  href: null,
  submits: false,
  hasPopup: null,
  expanded: null,
  controls: null,
  togglesCheckbox: false,
  summary: false,
  hoverPanel: false,
  inHeader: true,
  ...over,
});

describe("classifyOpener", () => {
  it("opens what declares it opens, by the words of what it opens", () => {
    expect(
      classifyOpener(raw({ label: "Abrir menu", hint: "abrir menu", expanded: "false" })),
    ).toEqual({
      opener: true,
      kind: "menu",
      action: "click",
    });
    expect(classifyOpener(raw({ hint: "sacola vtex-minicart-open" }))).toMatchObject({
      kind: "minicart",
    });
    expect(classifyOpener(raw({ hint: "guia de tamanhos" }))).toMatchObject({ kind: "size-guide" });
    expect(classifyOpener(raw({ hint: "", hasPopup: "dialog" }))).toMatchObject({ kind: "modal" });
    expect(classifyOpener(raw({ tag: "label", togglesCheckbox: true, hint: "" }))).toMatchObject({
      kind: "disclosure",
    });
  });

  it("hovers a mega menu's item even when it is a link, and never clicks it", () => {
    expect(classifyOpener(raw({ tag: "li", hoverPanel: true, href: null }))).toEqual({
      opener: true,
      kind: "megamenu",
      action: "hover",
    });
  });

  it("never exercises a buy, a submit, a login or a link that leaves, even with an opener's word", () => {
    // "carrinho" is the minicart's word too: the refusal comes first.
    expect(classifyOpener(raw({ hint: "adicionar ao carrinho" }))).toEqual({
      opener: false,
      why: "buys",
    });
    expect(classifyOpener(raw({ hint: "buscar", submits: true }))).toEqual({
      opener: false,
      why: "submits",
    });
    expect(classifyOpener(raw({ tag: "a", hint: "entrar /login", href: "/login" }))).toEqual({
      opener: false,
      why: "logs-in",
    });
    expect(classifyOpener(raw({ tag: "a", hint: "menu do blog", href: "/blog" }))).toEqual({
      opener: false,
      why: "navigates",
    });
    // A panel's close button carries the panel's word: it is not an opening.
    expect(classifyOpener(raw({ label: "Fechar", hint: "fechar close-cart" }))).toMatchObject({
      opener: false,
    });
    // A `#` link is a script's handle: it may open.
    expect(classifyOpener(raw({ tag: "a", hint: "menu", href: "#" }))).toMatchObject({
      opener: true,
    });
  });
});

describe("rankTriggers", () => {
  it("puts the menu first, bounds disclosures, and says it cut the rest", () => {
    const many = Array.from({ length: 6 }, (_, i) =>
      raw({ path: `p${i}`, label: `faq ${i}`, expanded: "false" }),
    );
    const out = rankTriggers([...many, raw({ label: "Menu", hint: "menu", path: "m" })], 2);
    expect(out.openers).toHaveLength(2);
    expect(out.openers[0]?.kind).toBe("menu");
    expect(out.truncated).toBe(true);
  });
});

describe("scanRawTriggers on a store page", () => {
  let browser: Browser;
  let store: Awaited<ReturnType<typeof serveStore>>;
  beforeAll(async () => {
    browser = await chromium.launch();
    store = await serveStore();
  });
  afterAll(async () => {
    await browser?.close();
    await store?.close();
  });

  it("finds the drawer, the mega menu and the minicart, and refuses the rest", async () => {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    await page.goto(store.origin);
    const scan = rankTriggers(await scanRawTriggers(page), 12);
    const kinds = scan.openers.map((o) => `${o.kind}:${o.action}:${o.raw.label}`);
    expect(scan.openers.length).toBeGreaterThanOrEqual(3);
    expect(kinds).toContain("menu:click:Abrir menu");
    expect(kinds).toContain("megamenu:hover:Novidades");
    expect(kinds).toContain("minicart:click:Sacola");
    const refused = scan.refused.map((r) => `${r.why}:${r.raw.label}`);
    expect(refused).toContain("buys:Adicionar ao carrinho");
    expect(refused).toContain("submits:Buscar");
    // Neither ever offered as an opening.
    expect(kinds.join()).not.toMatch(/Adicionar|Buscar|Entrar|Ofertas/);
    await page.close();
  });
});

describe("openOne", () => {
  let browser: Browser;
  let store: Awaited<ReturnType<typeof serveStore>>;
  beforeAll(async () => {
    browser = await chromium.launch();
    store = await serveStore();
  });
  afterAll(async () => {
    await browser?.close();
    await store?.close();
  });

  const open = async (selector: string, action: "click" | "hover", width = 1440) => {
    const page = await browser.newPage({ viewport: { width, height: 900 } });
    const reload = async () => {
      await page.goto(store.origin);
    };
    await reload();
    const out = await openOne(page, store.origin, { selector, action }, { reload });
    await page.close();
    return out;
  };

  it("opens a portal drawer that was an empty shell, with its second level, and says how it closes", async () => {
    const r = await open("#hamburger", "click", 390);
    expect(r.status).toBe("open");
    if (r.status !== "open") return;
    expect(r.links.filter((l) => l.level === 1).map((l) => l.href)).toEqual([
      "/roupas",
      "/calcados",
      "/acessorios",
    ]);
    expect(r.levels).toHaveLength(1);
    expect(r.levels[0]?.links.map((l) => l.href)).toEqual(["/roupas/camisetas", "/roupas/calcas"]);
    expect(r.emptyWhenClosed).toBe(true);
    expect(r.facts.escapeCloses).toBe(true);
    expect(r.boxTree?.length).toBeGreaterThan(0);
  });

  it("opens a mega menu on hover", async () => {
    const r = await open("html > body > header > ul > li", "hover");
    expect(r.status).toBe("open");
    if (r.status !== "open") return;
    expect(r.links.map((l) => l.text)).toEqual(["Linha A", "Linha B", "Linha C"]);
    // The store's panel opens on :hover only: the keyboard does not reach it, on every read.
    expect(r.facts.focusOpens).toBe(false);
  });

  it("says when the keyboard opens a hover panel too", async () => {
    const kb = await serveStore({ megaKeyboard: true });
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
    const reload = async () => void (await page.goto(kb.origin));
    await reload();
    const r = await openOne(
      page,
      kb.origin,
      { selector: "html > body > header > ul > li", action: "hover" },
      { reload },
    );
    await page.close();
    await kb.close();
    expect(r.status === "open" && r.facts.focusOpens).toBe(true);
  });

  it("opens the minicart", async () => {
    const r = await open("#cart", "click");
    expect(r.status).toBe("open");
    if (r.status !== "open") return;
    expect(r.text).toContain("Sua sacola está vazia");
    expect(r.emptyWhenClosed).toBe(false);
  });

  it("a trigger that leaves the page is not an opening", async () => {
    const r = await open("#promo", "click");
    expect(r).toMatchObject({ status: "navigates" });
  });
});

// Shapes read on a real VTEX IO store, each of which the first version got wrong.
describe("a storefront that declares nothing", () => {
  let browser: Browser;
  beforeAll(async () => {
    browser = await chromium.launch();
  });
  afterAll(async () => {
    await browser?.close();
  });
  const HTML = `<body style="margin:0">
    <button id="wdg" aria-haspopup="true">Acessibilidade</button>
    <header><div class="sideToggle" style="cursor:pointer;width:30px;height:20px">menu</div>
      <a href="#" class="minicart">2Carrinho</a></header>
    <div style="width:0;height:0"><div id="drawer" style="position:fixed;top:0;left:-400px;width:300px;height:600px;background:#fff">
      <button class="closeIconButton--minicart">x</button><a href="/a">A</a><a href="/b">B</a></div></div>
    <div style="height:2000px"></div><p style="height:300px">Lazy text far below</p>
    <nav><ul><li class="col" style="height:40px"><span>Produtos</span><ul style="display:none"><li><a href="/p">P</a></li><li><a href="/q">Q</a></li></ul></li>
      <li style="height:40px"><a href="/leave">Ofertas</a><ul style="display:none"><li><a href="/p">P</a></li><li><a href="/q">Q</a></li></ul></li></ul></nav>
    <script>
      document.querySelector(".sideToggle").addEventListener("click", () => { drawer.style.left = "0" });
      document.querySelector(".col span").addEventListener("click", (e) => { e.target.nextElementSibling.style.display = "block" });
    </script></body>`;
  const open = async (label: string) => {
    const page = await browser.newPage({ viewport: { width: 412, height: 839 } });
    const reload = () => page.setContent(HTML);
    await reload();
    const { openers } = rankTriggers(await scanRawTriggers(page), 12);
    const t = openers.find((o) => o.raw.label === label);
    const out = t
      ? await openOne(page, page.url(), { selector: t.raw.selector, action: t.action }, { reload })
      : null;
    await page.close();
    return { out, labels: openers.map((o) => o.raw.label) };
  };

  it("opens a bare-div hamburger whose drawer sits in a 0x0 wrapper, and offers no widget nor parked close button", async () => {
    const { out, labels } = await open("menu");
    expect(labels).toEqual(["menu", "Carrinho", "Produtos", "Ofertas"]);
    if (out?.status !== "open") throw new Error(JSON.stringify(out));
    expect(out.links.map((l) => l.href)).toEqual(["/a", "/b"]);
  });

  it("taps a hover item that only opens by a tap, and says it was a click", async () => {
    const { out } = await open("Produtos");
    if (out?.status !== "open") throw new Error(JSON.stringify(out));
    expect(out.action).toBe("click");
    expect(out.links.map((l) => l.href)).toEqual(["/p", "/q"]);
  });

  it("does not read what a scroll brought in as opened, nor tap a link that leaves", async () => {
    const { out } = await open("Ofertas");
    expect(out?.status).toBe("did-not-open");
  });
});
