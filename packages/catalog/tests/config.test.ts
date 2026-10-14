import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadConfig, parseConfig } from "../src/config.ts";

describe("config", () => {
  it("fills every default from an empty object", () => {
    const c = parseConfig({});
    expect(c.source.groupSpec).toBe("Grupo de Produtos Similares");
    expect(c.source.variantAttributes.map((a) => a.name)).toEqual(["Cor", "Tamanho"]);
    expect(c.source.collections.sort).toBe("OrderByTopSaleDESC");
    expect(c.target.locale).toBe("pt");
    expect(c.source.host).toBeUndefined();
    expect(c.target.storeId).toBeUndefined();
  });

  it("rejects an unknown key at any depth instead of silently ignoring a typo", () => {
    expect(() => parseConfig({ source: { grupSpec: "x" } })).toThrow(/source/);
    expect(() => parseConfig({ targte: {} })).toThrow(/invalid catalog config/);
  });

  it("rejects an invalid regex and a non-URL host, naming the path", () => {
    expect(() => parseConfig({ source: { colourSuffix: "(" } })).toThrow(/source\.colourSuffix/);
    expect(() => parseConfig({ source: { host: "not a url" } })).toThrow(/source\.host/);
  });

  it("a missing default file is all defaults; a missing explicit file is an error", () => {
    expect(loadConfig().source.treeDepth).toBe(4);
    expect(() => loadConfig("/nonexistent/catalog.config.json")).toThrow(/not found/);
  });

  it("reads an explicit file", () => {
    const f = join(mkdtempSync(join(tmpdir(), "catalog-cfg-")), "c.json");
    writeFileSync(f, JSON.stringify({ target: { storeId: "123" } }));
    expect(loadConfig(f).target.storeId).toBe("123");
  });
});
