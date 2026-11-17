import { describe, expect, it } from "vitest";
import {
  imageInventory,
  linkInventory,
  multisetDiff,
  normalizeHref,
  textInventory,
} from "../../src/diff/inventory.ts";

const own = ["shop.test", "localhost:5240"];
const page = (body: string) => `<html><body>${body}</body></html>`;

describe("normalizeHref", () => {
  it("drops own host, hash, trailing slash and tracking params; keeps real params sorted", () => {
    expect(normalizeHref("https://shop.test/a/?utm_source=x&b=2&a=1#top", own)).toBe("/a?a=1&b=2");
    expect(normalizeHref("http://localhost:5240/", own)).toBe("/");
    expect(normalizeHref("https://other.test/x", own)).toBe("other.test/x");
    expect(normalizeHref("#", own)).toBeNull();
    expect(normalizeHref("javascript:void(0)", own)).toBeNull();
  });
});

describe("multisetDiff (false positives)", () => {
  it("a reordered list, tracking params and trailing slashes are not a difference", () => {
    const prod = linkInventory(page("<a href='/a'>a</a><a href='/b/'>b</a><a href='/c?utm_x=1'>c</a>"), { ownHosts: own });
    const cand = linkInventory(page("<a href='https://shop.test/c'>c</a><a href='/b'>b</a><a href='/a#x'>a</a>"), { ownHosts: own });
    expect(multisetDiff(prod.items, cand.items).same).toBe(true);
  });
  it("the same href twice on both sides is a match; twice vs once is a difference", () => {
    expect(multisetDiff(["/a", "/a"], ["/a", "/a"]).same).toBe(true);
    const d = multisetDiff(["/a", "/a"], ["/a"]);
    expect(d.missingOnCand).toEqual([{ item: "/a", prod: 2, cand: 1 }]);
  });
  it("names which links are missing and extra", () => {
    const d = multisetDiff(["/a", "/b"], ["/b", "/c"]);
    expect(d.missingOnCand.map((x) => x.item)).toEqual(["/a"]);
    expect(d.extraOnCand.map((x) => x.item)).toEqual(["/c"]);
  });
});

describe("inventories", () => {
  it("scopes with within, and reports a scope that matched nothing", () => {
    const html = page("<nav><a href='/n'>n</a></nav><main><a href='/m'>m</a></main>");
    expect(linkInventory(html, { within: "nav" }).items).toEqual(["/n"]);
    expect(linkInventory(html, { within: ".nope" })).toEqual({ items: [], scopeMatches: 0 });
  });
  it("images: distinct sources, query ignored, data URIs skipped", () => {
    const html = page("<img src='/i.jpg?w=100'><img src='/i.jpg?w=400'><img src='data:image/gif;base64,AA'>");
    expect(imageInventory(html).items).toEqual(["/i.jpg"]);
  });
  it("text: leaf blocks, scripts skipped, cut at the cap", () => {
    const html = page("<p>hello world</p><script>var secret = 1</script><div><span>x</span>abcdefghij</div>");
    expect(textInventory(html, { textMax: 5 }).items).toEqual(["hello", "abcde"]);
  });
});
