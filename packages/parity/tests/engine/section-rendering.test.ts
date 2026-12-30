// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import {
  type RenderingCounts,
  SECTION_RENDERING_SOURCE,
  renderingOf,
} from "../../src/engine/section-rendering.ts";

/** The exact text shipped to the page, on a DOM. */
function read(final: string, raw: string, selector = "#s") {
  document.body.innerHTML = final;
  const fn = new Function(`return ${SECTION_RENDERING_SOURCE}`)() as (a: unknown) => unknown;
  const arg = { raw: `<!doctype html><html><body>${raw}</body></html>`, selectors: [selector] };
  return renderingOf((fn(arg) as RenderingCounts[])[0] as RenderingCounts);
}

const CARDS = (n: number) =>
  Array.from(
    { length: n },
    (_, i) =>
      `<a href="/p/${i}"><img src="/img/${i}.jpg"><span>Product number ${i}</span><b>Buy</b></a>`,
  ).join("");
const section = (body: string) => `<section id="s"><h2>Best sellers</h2>${body}</section>`;

describe("where a section's content comes from", () => {
  it("is the server when the response has it, and later when it only has the wrapper", () => {
    expect(read(section(CARDS(6)), section(CARDS(6)))).toBe("server");
    expect(read(section(CARDS(6)), section('<div class="skeleton"></div>'))).toBe("deferred");
  });

  it.each([
    [
      "its state is in a script, a template and a noscript",
      `<script type="application/json">${CARDS(6)}</script><template>${CARDS(6)}</template><noscript>${CARDS(6)}</noscript>`,
    ],
    ["other sections share its links to the menu", `<nav><a href="/p/0">Menu entry</a></nav>`],
  ])("is later when %s", (_, raw) => {
    expect(read(section(CARDS(6)), raw)).toBe("deferred");
  });

  describe("when the menu has the section's links too", () => {
    const LINKS = `<a href="/shoes">Shoes</a><a href="/bags">Bags and more</a>`;
    const MENU = `<header>${LINKS}</header>`;
    const tiles = (body: string) => `<section id="s">${body}</section>`;

    it("a section filled later is never the server's", () => {
      expect(read(MENU + tiles(LINKS), MENU + tiles(""))).toBe("unknown");
      // Its heading was sent, its content was not: the menu does not make up for it.
      const h2 = "<h2>Shop by category</h2><p>All of them</p>";
      expect(read(MENU + tiles(h2 + LINKS), MENU + tiles(h2))).toBe("unknown");
      // What only it has still tells.
      expect(read(MENU + section(CARDS(6) + LINKS), MENU + tiles(""))).toBe("deferred");
    });

    it("a section the server sent stays the server's", () => {
      expect(read(MENU + tiles(LINKS), MENU + tiles(LINKS))).toBe("server");
      // Under a selector that finds nothing in the response: a script put a banner before the section.
      const sent = section(CARDS(6) + LINKS);
      const screen = `${MENU}<section>Cookies?</section>${sent}`;
      expect(read(screen, MENU + sent, "section:nth-of-type(2)")).toBe("server");
    });
  });

  // What differs between the response and the screen on a section the server did render.
  it.each([
    ["lazy images", (h: string) => h.replaceAll(" src=", " data-src=")],
    ["a wrapper with other classes and ids", (h: string) => `<div class="x1" id="r-7">${h}</div>`],
    ["framework comments inside the text", (h: string) => h.replaceAll("number", "<!-- -->number")],
    ["a price that changed", (h: string) => h.replace("Product number 3", "Product number three")],
    ["absolute links", (h: string) => h.replaceAll('href="/', `href="${location.origin}/`)],
  ])("stays the server's with %s", (_, change) => {
    expect(read(section(CARDS(6)), change(section(CARDS(6))))).toBe("server");
  });

  it("is unknown when half is there, when there is too little to look up, and when it is gone", () => {
    expect(read(section(CARDS(6)), section(CARDS(3)))).toBe("unknown");
    expect(read('<div id="s"><i>Hello</i></div>', "")).toBe("unknown");
    expect(read("<p>nothing</p>", section(CARDS(6)))).toBe("unknown");
    expect(read("<p>nothing</p>", "", "a[[")).toBe("unknown");
  });
});
