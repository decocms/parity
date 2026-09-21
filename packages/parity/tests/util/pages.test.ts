import { describe, expect, it, vi } from "vitest";
import {
  PLP_PDP_AUTO_TOKENS,
  parsePageList,
  resolveDeprecatedPagesLimit,
  validatePageEntry,
} from "../../src/util/pages.ts";

/**
 * Issue #413: `--pages` meant three incompatible things across the CLI
 * (a path list on `audit`/`extract`/`migrate`/`run`, a count on
 * `cache`/`cache-gap`). `audit --pages 20` silently audited the literal path
 * `/20` and returned a plausible-looking report about a 404. These tests fail
 * without the fix: before it, a bare-digits entry was accepted as a path.
 */
describe("parsePageList", () => {
  it("rejects a bare number with a message naming --limit", () => {
    expect(() => parsePageList("20")).toThrow(/--limit 20/);
  });

  it("rejects a bare number even mixed into a longer list", () => {
    expect(() => parsePageList("/,20")).toThrow(/--limit 20/);
  });

  it("parses a normal comma-separated path list", () => {
    expect(parsePageList("/,/account,/p/some-product")).toEqual([
      "/",
      "/account",
      "/p/some-product",
    ]);
  });

  it("accepts known tokens alongside literal paths", () => {
    expect(
      parsePageList("/,category-auto,pdp-auto", { tokens: PLP_PDP_AUTO_TOKENS }),
    ).toEqual(["/", "category-auto", "pdp-auto"]);
  });

  it("falls back to the default when empty/undefined", () => {
    expect(parsePageList(undefined)).toEqual(["/"]);
    expect(parsePageList("   ")).toEqual(["/"]);
    expect(parsePageList("", { fallback: [] })).toEqual([]);
  });

  it("trims whitespace and drops blank entries", () => {
    expect(parsePageList(" /a , , /b ")).toEqual(["/a", "/b"]);
  });

  it("validates each side of a prod->cand pair when pairs are allowed", () => {
    expect(parsePageList("/a->/b", { allowPairs: true })).toEqual(["/a->/b"]);
    expect(() => parsePageList("/a->20", { allowPairs: true })).toThrow(/--limit 20/);
  });

  it("does not special-case pairs when the caller disallows them", () => {
    // No arrow handling requested — "20" on either side of "->" is still just
    // one opaque string, and it isn't purely digits, so it's accepted as-is.
    expect(parsePageList("/a->20")).toEqual(["/a->20"]);
  });
});

describe("validatePageEntry", () => {
  it("throws for a bare count", () => {
    expect(() => validatePageEntry("20")).toThrow(/--limit 20/);
  });

  it("passes through a normal path", () => {
    expect(() => validatePageEntry("/checkout")).not.toThrow();
  });

  it("passes through an allow-listed token", () => {
    expect(() => validatePageEntry("category-auto", PLP_PDP_AUTO_TOKENS)).not.toThrow();
  });
});

describe("resolveDeprecatedPagesLimit", () => {
  it("uses --limit when --pages is absent", () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(resolveDeprecatedPagesLimit({ limit: 15 }, 30)).toBe(15);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("falls back to the default when neither is given", () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(resolveDeprecatedPagesLimit({}, 30)).toBe(30);
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });

  it("--pages still works but warns and names --limit", () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(resolveDeprecatedPagesLimit({ pages: 30 }, 20)).toBe(30);
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy.mock.calls[0]?.[0]).toMatch(/--limit/);
    spy.mockRestore();
  });

  it("--pages wins over --limit when both are somehow given", () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    expect(resolveDeprecatedPagesLimit({ pages: 5, limit: 99 }, 20)).toBe(5);
    spy.mockRestore();
  });
});
