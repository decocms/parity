import * as cheerio from "cheerio";
import { describe, expect, it, vi } from "vitest";

// The real `load`, watched: which document it was handed says whether the fast path ran or the original was parsed.
vi.mock("cheerio", async (original) => {
  const real = await original<typeof import("cheerio")>();
  return { ...real, load: vi.fn(real.load) };
});
const { loadHtml } = await import("../../src/diff/load-html.ts");
const load = vi.mocked(cheerio.load);

/** A body long enough to be swapped, with what a store's serialized state carries: quotes, `<`, tags in strings. */
const state = (tag = "") =>
  `window.__STATE__ = ${JSON.stringify({ html: "<div class='x'>a < b && c > d</div>", tag, list: Array.from({ length: 80 }, (_, i) => ({ id: i, name: `produto ${i} "ação"` })) })};`;
const page = (head: string, body: string) =>
  `<!doctype html><html><head><title>T</title>${head}</head><body>${body}</body></html>`;

/** Parsed both ways: the tree must be the same, and `fast` says whether the swap was kept. */
function both(html: string): { fast: boolean } {
  load.mockClear();
  const mine = loadHtml(html);
  const calls = load.mock.calls.map((c) => c[0] as string);
  const theirs = cheerio.load(html);
  expect(mine.html()).toBe(theirs.html());
  expect(mine("*").length).toBe(theirs("*").length);
  expect(mine("script").text()).toBe(theirs("script").text());
  return { fast: calls.length === 1 && calls[0] !== html };
}

describe("loadHtml: cheerio's tree, without reading inline scripts a character at a time", () => {
  const fast: Array<[string, string]> = [
    [
      "several large scripts, JSON-LD among them",
      page(
        `<script>${state()}</script><script type="application/ld+json">${JSON.stringify({ "@type": "Product", pad: "x".repeat(2000) })}</script>`,
        `<p>x</p><script defer>${state("b")}</script>`,
      ),
    ],
    [
      "an attribute value holding `>`",
      page(`<script data-x="a>b" id='c>d'>${state()}</script>`, "<p>x</p>"),
    ],
    ["`</script` not followed by an end", page(`<script>${state("</scriptx>")}</script>`, "")],
    ["an upper-case end tag with a space", page(`<SCRIPT>${state()}</SCRIPT >`, "<p>x</p>")],
    ["a script inside a template", page("", `<template><script>${state()}</script></template>`)],
    [
      "a script in a table (foster-parented)",
      page("", `<table><tr><td>a</td></tr><script>${state()}</script></table>`),
    ],
  ];
  const kept: Array<[string, string]> = [
    [
      "`<!--` in the body (escaped states)",
      page(`<script>${state("<!--<script>")}</script>`, "<p>x</p></script><p>y</p>"),
    ],
    ["CRLF in the body", page(`<script>${state()}\r\nvar a = 1;</script>`, "")],
    ["NUL in the body", page(`<script>${state()}\u0000</script>`, "")],
    ["a script inside a comment", page(`<!-- <script>${state()}</script> -->`, "<p>x</p>")],
    ["a script inside a textarea", page("", `<textarea><script>${state()}</script></textarea>`)],
    ["an SVG script", page("", `<svg><script>${state("&amp;")}</script></svg>`)],
    ["a script never closed", page("", `<p>x</p><script>${state()}`)],
    [
      "the placeholder character already in the page",
      page(`<script>${state("\uE000")}</script>`, ""),
    ],
  ];

  it("swaps the plain ones and gives the same tree", () => {
    expect(fast.length).toBe(6);
    for (const [name, html] of fast) expect(both(html).fast, name).toBe(true);
  });

  it("parses the original wherever the swap could change the tree, and still gives the same tree", () => {
    expect(kept.length).toBe(8);
    for (const [name, html] of kept) expect(both(html).fast, name).toBe(false);
  });

  it("a small page is parsed as it is", () => {
    expect(both("<p>x</p><script>var a = 1</script>").fast).toBe(false);
  });
});
