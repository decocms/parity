import { hash } from "../../src/engine/io.ts";
import type { Category, Product } from "../../src/model.ts";
import type { Catalog, Entity, Id, Source, Target } from "../../src/modules.ts";

export const category = (path: string): Category => {
  const parts = path.split("/");
  return {
    path,
    parentPath: parts.length > 1 ? parts.slice(0, -1).join("/") : null,
    name: parts[parts.length - 1]!,
    seo: { title: path, description: "" },
  };
};

export const product = (key: string, over: Partial<Product> = {}): Product => ({
  key,
  name: key,
  descriptionHtml: "",
  brand: "ACME",
  seo: { title: key, description: "" },
  categories: ["a", "a/b"],
  options: ["Cor", "Tamanho"],
  variants: [{ sku: `${key}-1`, optionValues: ["Preto", "P"], price: 80, listPrice: 100, stock: null, image: null }],
  images: [],
  published: true,
  legacyUrls: [`/${key}/p`],
  supersedes: [],
  source: { platform: "memory", ids: [key] },
  ...over,
});

/** A source that "extracts" a catalog handed to it. */
export function memorySource(get: () => Catalog): Source {
  return {
    name: "memory",
    description: "test source",
    options: [],
    extract: async () => {},
    toCanonical: async () => ({ catalog: get(), divergences: [] }),
  };
}

type Record = { type: string; key: string; data: unknown; parent?: Id; categories?: Id[] };

/** A store in a Map, behind the Target contract. Logs every write. */
export function memoryTarget() {
  const store = new Map<Id, Record>();
  const writes: string[] = [];
  let next = 1;
  const target: Target = {
    name: "memory",
    description: "test target",
    options: [],
    open: () => ({
      store: "memory:1",
      async prepare(catalog) {
        const byKey = new Map([...store].map(([id, r]) => [`${r.type}:${r.key}`, id]));
        const entities: Entity[] = catalog.categories.map((c) => ({
          type: "category",
          key: c.path,
          level: c.path.split("/").length - 1,
          id: byKey.get(`category:${c.path}`),
          hash: hash(c),
          data: c,
        }));
        for (const p of catalog.products) {
          const { variants, ...rest } = p;
          entities.push({
            type: "product",
            key: p.key,
            level: 100,
            id: byKey.get(`product:${p.key}`),
            hash: hash({ ...rest, variants: variants.map((v) => v.sku) }),
            commerceHash: hash(variants.map((v) => [v.price, v.listPrice, v.stock])),
            attach: catalog.meta.mode === "membership",
            supersedes: p.supersedes,
            data: p,
          });
        }
        return entities;
      },
      async apply(op, resolve) {
        writes.push(`${op.action} ${op.type}:${op.key}`);
        if (op.type === "category") {
          const c = op.data as Category;
          const parent = c.parentPath ? resolve("category", c.parentPath) : undefined;
          if (c.parentPath && parent == null) throw new Error(`parent ${c.parentPath} unresolved`);
          const id = op.id ?? next++;
          store.set(id, { type: "category", key: op.key, data: c, parent });
          return id;
        }
        const p = op.data as Product;
        const categories = p.categories.map((c) => resolve("category", c)!);
        if (op.action === "attach") {
          const r = store.get(op.id!)!;
          r.categories = [...new Set([...(r.categories ?? []), ...categories])];
          return op.id!;
        }
        const id = op.id ?? next++;
        store.set(id, { type: "product", key: op.key, data: p, categories });
        return id;
      },
      async remove(type, id) {
        writes.push(`remove ${type}:${id}`);
        store.delete(id);
      },
      async check(entity, id) {
        return store.get(id)?.key === entity.key ? [] : ["missing"];
      },
    }),
  };
  return { target, store, writes };
}
