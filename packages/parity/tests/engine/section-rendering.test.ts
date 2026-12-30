// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { SECTION_RENDERING_SOURCE, renderingOf } from "../../src/engine/section-rendering.ts";

/** The exact text shipped to the page, on a DOM. */
function read(final: string, raw: string, selector = "#s") {
  document.body.innerHTML = final;
  const fn = new Function(`return ${SECTION_RENDERING_SOURCE}`)() as (a: unknown) => unknown;
  const arg = { raw: `<!doctype html><html><body>${raw}</body></html>`, selectors: [selector] };
  return renderingOf((fn(arg) as [number, number][])[0] as [number, number]);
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
