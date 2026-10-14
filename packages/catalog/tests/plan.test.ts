import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.ts";
import { recorder } from "../src/manifest.ts";
import { plan, planCatalog, planCategories } from "../src/plan.ts";
import { transformCatalog } from "../src/transform.ts";
import type { ModelCategory, TargetCategory } from "../src/types.ts";
import { readJson, write } from "../src/util.ts";
import { fakeTarget } from "./fixtures/target.ts";
import { item, product, tree } from "./fixtures/vtex.ts";

const config = parseConfig({});
const cat = (path: string, name: string): ModelCategory => {
  const parts = path.split("/");
  const pt = (s: string) => ({ pt: s });
  return {
    path,
    parentPath: parts.length > 1 ? parts.slice(0, -1).join("/") : null,
    name: pt(name),
    handle: pt(parts[parts.length - 1]!),
    seo_title: pt(name),
    seo_description: pt(""),
  };
};
const storeCat = (id: number, handle: string, name: string, parent?: number): TargetCategory => ({
  id,
  parent: parent ?? 0,
  handle: { pt: handle },
  name: { pt: name },
  seo_title: { pt: name },
  seo_description: { pt: "" },
});

describe("planCategories", () => {
  it("handles are store-unique: a taken handle gets the parent's as prefix, a root one `vtex-`", () => {
    const store = [storeCat(1, "tees", "Tees elsewhere"), storeCat(2, "men", "Menswear")];
    const p = planCategories([cat("men", "Men"), cat("men/tees", "Tees")], store, "pt");
    expect(p.map((c) => [c.path, c.effPath, c.action])).toEqual([
      ["men", "men", "update"], // same path on the store, other name → update in place
      ["men/tees", "men/men-tees", "create"],
    ]);
  });

  it("falls back to -2, -3 when the prefixed handle is taken too", () => {
    // All three taken under another parent, so none is "the same category at the same path".
    const store = [
      storeCat(9, "x", "X"),
      storeCat(1, "tees", "A", 9),
      storeCat(2, "vtex-tees", "B", 9),
      storeCat(3, "vtex-tees-2", "C", 9),
    ];
    expect(planCategories([cat("tees", "Tees")], store, "pt")[0]!.effPath).toBe("vtex-tees-3");
  });

  it("re-uses a category with the same parent and name from an earlier run, whatever its handle", () => {
    const store = [
      storeCat(1, "men", "Men"),
      storeCat(5, "men-tees", "Tees", 1),
      storeCat(9, "tees", "Other"),
    ];
    const p = planCategories([cat("men", "Men"), cat("men/tees", "Tees")], store, "pt");
    expect(p.map((c) => [c.effPath, c.action, c.id])).toEqual([
      ["men", "skip", 1],
      ["men/men-tees", "skip", 5],
    ]);
  });

  it("false-positive guard: an empty store plans plain creates with the source handles", () => {
    const p = planCategories([cat("men", "Men"), cat("men/tees", "Tees")], [], "pt");
    expect(p.map((c) => [c.effPath, c.action])).toEqual([
      ["men", "create"],
      ["men/tees", "create"],
    ]);
  });
});

/** A run dir with a transformed model of two models (one per-colour pair, one single). */
function runWithModel(cwd: string, scope = "men/tees") {
  const dir = join(cwd, ".parity", "catalog", "r1");
  const G = "Grupo de Produtos Similares";
  const products = [
    product({
      id: "1",
      slug: "tee-1234567-040",
      [G]: ["1234567"],
      items: [item({ id: "a", colour: "Black", size: "M" })],
    }),
    product({
      id: "2",
      slug: "tee-1234567-010",
      [G]: ["1234567"],
      items: [item({ id: "b", colour: "White", size: "M" })],
    }),
    product({
      id: "3",
      slug: "polo",
      productName: "Polo",
      productReference: "7654321001",
      items: [item({ id: "c" })],
    }),
  ];
  const src = { scope, selected: scope === "men/tees" ? [1, 2] : [], tree };
  const r = transformCatalog(src, products, { run: "r1", config, maxImages: 10 });
  write(join(dir, "source", "categories.json"), src);
  write(join(dir, "model", "categories.json"), r.categories);
  write(
    join(dir, "model", "products.jsonl"),
    r.products.map((p) => `${JSON.stringify(p)}\n`).join(""),
  );
  return { dir, model: r };
}

describe("planCatalog", () => {
  it("creates what the store lacks; skips what an earlier run loaded with the same hash", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "catalog-plan-"));
    const { model } = runWithModel(cwd);
    const tee = model.products.find((p) => p.key === "tee-1234567")!;
    const { target } = fakeTarget({ products: [{ id: 7, handle: { pt: "tee-1234567" } }] });
    recorder(
      join(cwd, "x"),
      "r0",
      "S1",
      cwd,
    )({ type: "product", key: tee.key, action: "created", id: 7, hash: tee.hash });
    const p = await planCatalog(
      { ...model, scope: "men/tees" },
      target,
      config,
      { updateOnly: false, rate: 4 },
      cwd,
    );
    expect(p.products.map((x) => [x.key, x.action, x.id])).toEqual([
      ["tee-1234567", "skip", 7],
      ["polo", "create", undefined],
    ]);
    expect(p.store).toBe("S1");
  });

  it("a hash recorded for another store does not count", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "catalog-plan-"));
    const { model } = runWithModel(cwd);
    const tee = model.products.find((p) => p.key === "tee-1234567")!;
    const { target } = fakeTarget({ products: [{ id: 7, handle: { pt: "tee-1234567" } }] });
    recorder(
      join(cwd, "x"),
      "r0",
      "OTHER",
      cwd,
    )({ type: "product", key: tee.key, action: "created", id: 7, hash: tee.hash });
    const p = await planCatalog(
      { ...model, scope: "men/tees" },
      target,
      config,
      { updateOnly: false, rate: 4 },
      cwd,
    );
    expect(p.products[0]!.action).toBe("update");
  });

  it("per-colour products an earlier run created are replaced (cleanup when content is current)", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "catalog-plan-"));
    const { model } = runWithModel(cwd);
    const tee = model.products.find((p) => p.key === "tee-1234567")!;
    const { target } = fakeTarget({ products: [{ id: 7, handle: { pt: "tee-1234567" } }] });
    const rec = recorder(join(cwd, "x"), "r0", "S1", cwd);
    rec({ type: "product", key: "tee-1234567-040", action: "created", id: 3 });
    rec({ type: "product", key: "tee-1234567-010", action: "created", id: 4 });
    rec({ type: "product", key: "tee-1234567-010", action: "deleted", id: 4 });
    rec({ type: "product", key: tee.key, action: "created", id: 7, hash: tee.hash });
    const p = await planCatalog(
      { ...model, scope: "men/tees" },
      target,
      config,
      { updateOnly: false, rate: 4 },
      cwd,
    );
    expect(p.products[0]).toEqual({ key: "tee-1234567", action: "cleanup", id: 7, replaces: [3] });
    const u = await planCatalog(
      { ...model, scope: "men/tees" },
      target,
      config,
      { updateOnly: true, rate: 4 },
      cwd,
    );
    expect(u.products.map((x) => [x.action, x.replaces])).toEqual([
      ["skip", []],
      ["missing", []],
    ]);
  });

  it("collections: existing products are attached, never updated", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "catalog-plan-"));
    const { model } = runWithModel(cwd);
    const { target } = fakeTarget({ products: [{ id: 7, handle: { pt: "tee-1234567" } }] });
    const p = await planCatalog(
      { ...model, scope: "collections" },
      target,
      config,
      { updateOnly: false, rate: 4 },
      cwd,
    );
    expect(p.products.map((x) => x.action)).toEqual(["attach", "create"]);
  });

  it("writes plan.json, aliases and redirects in the configured URL shapes", async () => {
    const cwd = mkdtempSync(join(tmpdir(), "catalog-plan-"));
    const { dir } = runWithModel(cwd);
    const { target } = fakeTarget({ categories: [storeCat(1, "tees", "Other")] });
    const cfg = parseConfig({ target: { productPath: "/p/{handle}", categoryPath: "/c/{path}" } });
    await plan(dir, target, cfg, { updateOnly: false, rate: 4 }, cwd);
    expect(readJson<{ products: unknown[] }>(join(dir, "plan.json")).products).toHaveLength(2);
    const redirects = readJson<{ from: string; to: string }[]>(join(dir, "redirects.json"));
    expect(redirects).toContainEqual({ from: "/tee-1234567-040/p", to: "/p/tee-1234567" });
    expect(redirects).toContainEqual({ from: "/men/tees", to: "/c/men/men-tees" });
    expect(
      readJson<{ handleCollision: boolean }[]>(join(dir, "catalog-aliases.json")).map(
        (a) => a.handleCollision,
      ),
    ).toEqual([false, true]);
  });
});
