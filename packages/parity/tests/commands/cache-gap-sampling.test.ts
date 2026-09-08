import { describe, expect, it } from "vitest";
import { quotaSample } from "../../src/commands/cache-gap.ts";

// A VTEX sitemap is overwhelmingly `/slug/p`. Sampling by first path segment
// degenerates into a PDP list and the report then says nothing about listings,
// which is where the cache problems usually are.
describe("quotaSample", () => {
  const sitemap = [
    "/",
    ...Array.from({ length: 200 }, (_, i) => `/produto-${i}/p`),
    ...Array.from({ length: 30 }, (_, i) => `/categoria-${i}`),
    "/s?q=anel",
    "/account",
    "/login",
  ];

  it("keeps listings in the sample instead of drowning in PDPs", () => {
    const out = quotaSample(sitemap, 20);
    const pdps = out.filter((p) => p.endsWith("/p")).length;
    expect(pdps).toBeLessThan(out.length);
    expect(out.some((p) => p.startsWith("/categoria-"))).toBe(true);
  });

  it("excludes auth routes — they BYPASS by design and would skew the rate", () => {
    const out = quotaSample(sitemap, 40);
    expect(out).not.toContain("/account");
    expect(out).not.toContain("/login");
  });

  it("respects the cap", () => {
    expect(quotaSample(sitemap, 10).length).toBeLessThanOrEqual(10);
  });
});
