import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { LOGIN_ADAPTERS } from "../../src/engine/platforms/index.ts";

const src = (rel: string) => readFileSync(new URL(`../../src/${rel}`, import.meta.url), "utf8");

/** Code without comments, and without the `vtexidUi` field name that the evidence type keeps. */
const code = (text: string) =>
  text
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "")
    .replace(/\bvtexidUi\b/g, "");

describe("platform adapters", () => {
  it("lists each platform's login once", () => {
    expect(LOGIN_ADAPTERS.length).toBeGreaterThanOrEqual(1);
    const names = LOGIN_ADAPTERS.map((a) => a.platform);
    expect(new Set(names).size).toBe(names.length);
  });

  // The generic login code reads platforms through the adapters; a literal here is one platform's
  // fact in a generic file again, applied to every site without asking which platform it has.
  it.each(["engine/login/mode.ts"])("%s names no platform in its code", (rel) => {
    const text = code(src(rel));
    expect(text).toContain("LOGIN_ADAPTERS");
    expect(text).not.toMatch(/vtex|shopify|nuvemshop|fbits|demandware/i);
  });

  it("intake's fetched-login reading names no platform either", () => {
    const text = code(src("intake/detect.ts"));
    const start = text.indexOf("export function loginModeFromFetch");
    expect(start).toBeGreaterThan(-1);
    const body = text.slice(start, text.indexOf("\n}\n", start));
    expect(body).toContain("LOGIN_ADAPTERS");
    expect(body).not.toMatch(/vtex|shopify|nuvemshop|fbits|demandware/i);
  });
});
