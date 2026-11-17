// @vitest-environment happy-dom
import { beforeEach, describe, expect, it } from "vitest";
import { FIRST_VIEWPORT_PROBE_SOURCE } from "../../src/engine/first-viewport-probe.ts";
import type { FirstViewportProbe } from "../../src/types/schema.ts";

/**
 * The probe's DOM measurement, run against the exact shipped source text. happy-dom has no
 * layout, so boxes come from `data-rect="left,top,width,height"` (children inherit their
 * parent's); what this proves is the section discovery, the content counting, the server/final
 * matching and the viewport share. Real layout is covered by the Chromium run in the PR.
 */
const VW = 1000;
const VH = 1000;

function rectOf(el: Element): [number, number, number, number] {
  for (let e: Element | null = el; e; e = e.parentElement) {
    const r = e.getAttribute("data-rect");
    if (r) return r.split(",").map(Number) as [number, number, number, number];
  }
  return [0, 0, VW, VH];
}

function probe(finalHtml: string, raw: string, maxSections = 40): FirstViewportProbe {
  document.body.innerHTML = finalHtml;
  Object.defineProperty(window, "innerWidth", { value: VW, configurable: true });
  Object.defineProperty(window, "innerHeight", { value: VH, configurable: true });
  for (const el of [document.documentElement, ...Array.from(document.querySelectorAll("*"))]) {
    el.getBoundingClientRect = () => {
      const [l, t, w, h] = rectOf(el);
      return { left: l, top: t, right: l + w, bottom: t + h, width: w, height: h } as DOMRect;
    };
  }
  const fn = new Function(`return ${FIRST_VIEWPORT_PROBE_SOURCE}`)() as (a: unknown) => unknown;
  return fn({ raw, maxSections }) as FirstViewportProbe;
}

const LINKS = (n: number) =>
  Array.from({ length: n }, (_, i) => `<a href="/c/${i}">Category number ${i}</a>`).join("");
const HEADER_BODY = `<input type="search"><img src="/logo.png">${LINKS(12)}`;
const doc = (body: string) => `<!doctype html><html><body>${body}</body></html>`;
const sec = (key: string, rect: string, inner: string, tag = "section") =>
  `<${tag} data-manifest-key="${key}" data-rect="${rect}">${inner}</${tag}>`;

describe("first-viewport probe source", () => {
  beforeEach(() => {
    document.body.innerHTML = "";
  });

  it("server-rendered header: server counts equal the final counts, share is its viewport area", () => {
    const html = sec("site/sections/Header.tsx", "0,0,1000,140", HEADER_BODY, "header");
    const p = probe(html, doc(html));
    expect(p.serverChars).toBeGreaterThan(0);
    expect(p.sections).toHaveLength(1);
    const s = p.sections[0];
    expect(s).toMatchObject({ name: "Header", keys: ["site/sections/Header.tsx"], landmark: "header", share: 0.14 });
    expect(s?.final).toMatchObject({ links: 12, images: 1, inputs: 1 });
    expect(s?.server).toEqual(s?.final);
  });

  it("(3) text only inside a <script> JSON payload is NOT server-rendered content", () => {
    const final = sec("site/sections/Header.tsx", "0,0,1000,140", HEADER_BODY, "header");
    const payload = `{"menu":"${"Category number ".repeat(30)}"}`;
    const raw = doc(
      `<header data-manifest-key="site/sections/Header.tsx"><script type="application/json">${payload}</script></header>`,
    );
    const s = probe(final, raw).sections[0];
    expect(s?.server).toEqual({ text: 0, links: 0, images: 0, inputs: 0 });
    expect(s?.final.links).toBe(12);
  });

  it("(3b) the reverse: real markup next to a payload counts the markup only", () => {
    const final = sec("site/sections/Header.tsx", "0,0,1000,140", HEADER_BODY, "header");
    const raw = doc(
      `<header data-manifest-key="site/sections/Header.tsx" data-rect="0,0,1000,140">${HEADER_BODY}<script type="application/json">{"menu":"${"x".repeat(5000)}"}</script></header>`,
    );
    const s = probe(final, raw).sections[0];
    expect(s?.server).toEqual(s?.final);
  });

  it("noscript and template content never counts as server text", () => {
    const final = sec("a/Hero.tsx", "0,100,1000,500", "<h1>Big sale starts now for everybody</h1>");
    const raw = doc(
      `<section data-manifest-key="a/Hero.tsx"><noscript>Big sale starts now for everybody</noscript><template><a href="/x">x</a></template></section>`,
    );
    expect(probe(final, raw).sections[0]?.server).toEqual({ text: 0, links: 0, images: 0, inputs: 0 });
  });

  it("(6) a lazy wrapper keeps its key in both documents: skeleton -> deferred, rendered -> rendered, key pairing uses the inner key", () => {
    const wrapped = (wrapper: string) =>
      `<section data-manifest-key="${wrapper}" data-rect="0,0,1000,140"><header data-manifest-key="site/sections/Header.tsx">${HEADER_BODY}</header></section>`;
    // skeleton in the server HTML
    const skeleton = probe(
      wrapped("site/sections/Rendering/Lazy.tsx"),
      doc(`<section data-manifest-key="site/sections/Rendering/Lazy.tsx"><div class="skeleton"></div></section>`),
    ).sections[0];
    expect(skeleton?.keys).toEqual(["site/sections/Header.tsx"]);
    expect(skeleton?.name).toBe("Header");
    expect(skeleton?.server).toEqual({ text: 0, links: 0, images: 0, inputs: 0 });
    // the same header behind a differently named wrapper, server-rendered
    const renamed = probe(wrapped("lib/Deferred.tsx"), doc(wrapped("lib/Deferred.tsx"))).sections[0];
    expect(renamed?.keys).toEqual(["site/sections/Header.tsx"]);
    expect(renamed?.server).toEqual(renamed?.final);
  });

  it("an unmatched server counterpart is null (SPA shell), never zero-from-nothing-found-by-accident", () => {
    const final = `<header data-rect="0,0,1000,140">${HEADER_BODY}</header><main data-rect="0,140,1000,860">${LINKS(30)}</main>`;
    const p = probe(final, doc(`<div id="root"></div>`));
    expect(p.sections.map((s) => [s.name, s.landmark, s.server])).toEqual([
      ["header", "header", null],
      ["main", "main", null],
    ]);
  });

  it("keyless landmarks pair with the server's landmark; a keyed section holds its landmark", () => {
    const final = `<header data-rect="0,0,1000,100">${HEADER_BODY}</header>`;
    const s = probe(final, doc(`<header>${HEADER_BODY}</header>`)).sections[0];
    expect(s?.server).toEqual(s?.final);
  });

  it("repeated keys pair in order (n-th with the n-th), so two shelves are not swapped or lost", () => {
    const shelf = (rect: string, n: number) =>
      sec("site/Shelf.tsx", rect, `<a href="/p">${"p".repeat(n)}</a>`);
    const final = shelf("0,0,1000,300", 40) + shelf("0,300,1000,300", 80);
    const raw = doc(
      `<section data-manifest-key="site/Shelf.tsx"><a href="/p">${"p".repeat(40)}</a></section><section data-manifest-key="site/Shelf.tsx"></section>`,
    );
    const [a, b] = probe(final, raw).sections;
    expect(a?.server).toEqual(a?.final);
    expect(b?.server).toEqual({ text: 0, links: 0, images: 0, inputs: 0 });
  });

  it("(4) a fixed layer (bottom consent bar, chat bubble) is not a section; a fixed TOP header is", () => {
    const consent = `<div data-manifest-key="site/Consent.tsx" data-rect="0,900,1000,100" style="position:fixed">We use cookies for a good experience here</div>`;
    const final = `${consent}<header data-rect="0,0,1000,100" style="position:fixed">${HEADER_BODY}</header>`;
    const p = probe(final, doc(`<div id="root"></div>`));
    expect(p.sections.map((s) => s.name)).toEqual(["header"]);
  });

  it("hidden and below-the-fold sections are recorded with share 0; in-viewport ones come first and survive the cap", () => {
    const final =
      sec("a/Below.tsx", "0,1500,1000,300", "<a href='/x'>below the fold link</a>") +
      sec("a/Hidden.tsx", "0,0,1000,100", "<a href='/x'>hidden link text</a>").replace("data-rect", 'style="display:none" data-rect') +
      sec("a/Top.tsx", "0,0,1000,200", "<a href='/x'>top section link text</a>");
    const p = probe(final, doc(""), 2);
    expect(p.sections.map((s) => [s.name, s.share])).toEqual([
      ["Top", 0.2],
      ["Below", 0],
    ]);
  });

  it("a keyed section nested in a main landmark makes the keyed children the sections", () => {
    const final = `<main>${sec("a/One.tsx", "0,0,1000,200", "<a href='/1'>one</a>")}${sec("a/Two.tsx", "0,200,1000,200", "<a href='/2'>two</a>")}</main>`;
    expect(probe(final, doc("")).sections.map((s) => s.name)).toEqual(["One", "Two"]);
  });

  it("a 0px-tall wrapper whose header is positioned out of flow takes the header's box", () => {
    const final = `<section data-manifest-key="site/sections/Header.tsx" data-rect="0,0,1000,0"><header data-rect="0,0,1000,134" style="position:absolute">${HEADER_BODY}</header></section>`;
    expect(probe(final, doc("")).sections[0]?.share).toBe(0.134);
  });

  it("a full-viewport fixed dialog (consent modal) wrapped in a 0px keyed section is not a section with share", () => {
    const final = `<section data-manifest-key="site/Lgpd.tsx" data-rect="0,900,1000,0"><dialog open data-rect="0,0,1000,1000" style="position:fixed"><p>We use cookies to improve your experience</p></dialog></section>`;
    expect(probe(final, doc("")).sections[0]?.share).toBe(0);
  });

  it("an empty page yields no sections rather than throwing", () => {
    expect(probe("", doc("")).sections).toEqual([]);
  });
});
