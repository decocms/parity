import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseIntake } from "../../src/intake/schema.ts";
import {
  commerceBrief,
  setStoreId,
  vtexAccountOf,
  vtexPublicCommerce,
} from "../../src/migrate/vtex/public-commerce.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let tmp: ReturnType<typeof makeTmpDir>;
beforeEach(() => {
  tmp = makeTmpDir();
});
afterEach(() => tmp.cleanup());
const prod = { prodUrl: "https://shop.example.com" };

describe("vtexAccountOf", () => {
  it("takes the state's, then the intake's, then the capture's, and says which", () => {
    const blocks = join(tmp.path, "migrate", "shop.example.com", "blocks.json");
    mkdirSync(join(blocks, ".."), { recursive: true });
    writeFileSync(
      blocks,
      '[{"props":{"src":"https://store-a.vtexassets.com/arquivos/ids/1/x.jpg"}}]',
    );
    expect(vtexAccountOf(tmp.path, { source: prod })).toEqual({
      account: "store-a",
      from: "capture",
    });
    writeFileSync(
      join(tmp.path, "intake.json"),
      JSON.stringify({ source: { vtexAccount: "store-b" } }),
    );
    expect(vtexAccountOf(tmp.path, { source: prod })).toEqual({
      account: "store-b",
      from: "intake",
    });
    expect(vtexAccountOf(tmp.path, { source: { ...prod, vtexAccount: "acme" } })).toEqual({
      account: "acme",
      from: "state",
    });
  });

  it("false positive: no account anywhere is null, and a name that is no account is not taken", () => {
    expect(vtexAccountOf(tmp.path, { source: prod })).toBeNull();
    expect(vtexAccountOf(tmp.path, { source: { ...prod, vtexAccount: "../etc" } })).toBeNull();
  });
});

describe("the public commerce", () => {
  it("reaches product, listing, search and cart on the account's public endpoints, with no secret", () => {
    const c = vtexPublicCommerce("acme");
    expect(Object.keys(c.endpoints).length).toBe(6);
    for (const url of Object.values(c.endpoints)) {
      expect(url).toMatch(
        /^https:\/\/acme\.vtexcommercestable\.com\.br\/api\/(catalog_system|checkout)\/pub\//,
      );
      expect(url).not.toMatch(/appKey|appToken|token/i);
    }
    expect(c.open.map((o) => o.split(":")[0])).toEqual(["login", "order history"]);
    expect(commerceBrief({ account: "acme", from: "intake" })).toContain(
      "account acme (from intake), no secret",
    );
  });

  it("sets the storeId the template's config falls back to, once", () => {
    const text = "  storeId: process.env.VTEX_STORE_ID || 'your-vtex-account',\n";
    const set = setStoreId(text, "acme");
    expect(set).toEqual({
      text: "  storeId: process.env.VTEX_STORE_ID || 'acme',\n",
      changed: true,
    });
    expect(setStoreId("text" in set ? set.text : "", "acme")).toMatchObject({ changed: false });
    expect(setStoreId("module.exports = {}", "acme")).toHaveProperty("error");
  });

  it("is a field of the intake the form fills from the detection", () => {
    const ok = parseIntake({ site: prod, source: { vtexAccount: "acme" } });
    expect(ok.intake?.source?.vtexAccount).toBe("acme");
    expect(
      parseIntake({ site: prod, source: { vtexAccount: "Not An Account" } }).intake,
    ).toBeFalsy();
  });
});
