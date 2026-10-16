import { describe, expect, it } from "vitest";
import { DEFAULT_EXCLUDES, normalizeCrawlPath, underCap } from "../../src/engine/crawl.ts";

const base = "https://shop.example/";

describe("normalizeCrawlPath", () => {
  it("keeps same-origin paths, drops hash, trailing slash and tracking params", () => {
    expect(normalizeCrawlPath("https://shop.example/vestidos/?utm_source=x#top", base)).toBe(
      "/vestidos",
    );
    expect(normalizeCrawlPath("/vestidos?sort=price&page=2", base)).toBe("/vestidos?page=2");
    expect(normalizeCrawlPath("/s?q=camisa&utm=1", base)).toBe("/s?q=camisa");
  });

  it("treats page=1 as the page itself so a PLP is not visited twice", () => {
    expect(normalizeCrawlPath("/vestidos?page=1", base)).toBe("/vestidos");
  });

  it("ignores other origins, binaries, mailto and excluded prefixes", () => {
    expect(normalizeCrawlPath("https://other.example/x", base)).toBeNull();
    expect(normalizeCrawlPath("mailto:a@b.c", base)).toBeNull();
    expect(normalizeCrawlPath("/catalogo.pdf", base)).toBeNull();
    expect(normalizeCrawlPath("/api/products", base)).toBeNull();
    expect(normalizeCrawlPath("/checkout", base)).toBeNull();
    expect(normalizeCrawlPath("/logout", base)).toBeNull();
  });

  it("honours extra excludes on top of the defaults", () => {
    expect(normalizeCrawlPath("/blog/post", base, [...DEFAULT_EXCLUDES, "/blog"])).toBeNull();
    expect(normalizeCrawlPath("/blog/post", base)).toBe("/blog/post");
  });
});

describe("underCap", () => {
  const opts = { maxPages: 10, sample: { pdp: 2, plp: 1 } };
  const visited = { home: 1, plp: 1, pdp: 2, search: 1, auth: 0, other: 3 };

  it("caps PDP/PLP by sample, search/auth at one, and everything by maxPages", () => {
    expect(underCap("pdp", visited, 8, opts)).toBe(false);
    expect(underCap("plp", visited, 8, opts)).toBe(false);
    expect(underCap("search", visited, 8, opts)).toBe(false);
    expect(underCap("auth", visited, 8, opts)).toBe(true);
    expect(underCap("other", visited, 8, opts)).toBe(true);
    expect(underCap("other", visited, 10, opts)).toBe(false);
  });
});
