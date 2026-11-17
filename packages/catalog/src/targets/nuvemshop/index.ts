import { join } from "node:path";
import { hash, write } from "../../engine/io.ts";
import type { Ctx, Entity, Id, Op, Target, TargetSession } from "../../modules.ts";
import {
  type StoreCategory,
  type StoreProduct,
  type StoreVariant,
  client,
  listAll,
} from "./client.ts";
import { linkVariantImages, syncImages } from "./images.ts";
import { type NsCategory, type NsProduct, type NsVariant, hashes, planCategories, toPayload } from "./map.ts";

/** Products come after every category level (a category tree is never this deep). */
const PRODUCT_LEVEL = 100;
const productPath = (key: string) => `/produtos/${key}`;
const num = (x: unknown) => (x == null ? "" : Number(x).toFixed(2));
const withoutImageSrc = ({ imageSrc: _i, ...v }: NsVariant) => v;

function open(ctx: Ctx): TargetSession {
  const store = String(ctx.opts.store ?? process.env.NUVEMSHOP_STORE_ID ?? "");
  if (!store) throw new Error("nuvemshop: pass --to-store <id> or set NUVEMSHOP_STORE_ID");
  const maxImages = Number(ctx.opts.maxImages ?? 100);
  let api: ReturnType<typeof client> | undefined;
  // opened lazily: a dry load or a rollback listing never needs the token
  const nuvem = () => {
    api ??= client(store, Number(ctx.opts.rate ?? 4));
    return api;
  };
  const tag = `import:catalog:${ctx.run}`;

  /** Make the store's variants match the model's: PUT what differs, POST what is missing. */
  const syncVariants = async (id: Id, variants: NsVariant[]) => {
    const cur = await listAll<StoreVariant>(nuvem(), `/products/${id}/variants`);
    for (const v of variants) {
      const e = cur.find((x) => x.sku === v.sku);
      const same =
        e &&
        num(e.price) === num(v.price) &&
        num(e.promotional_price) === num(v.promotional_price) &&
        (e.stock ?? null) === v.stock &&
        JSON.stringify(e.values?.map((x) => x.pt)) === JSON.stringify(v.values.map((x) => x.pt));
      if (same) continue;
      if (e)
        await nuvem().call("PUT", `/products/${id}/variants/${e.id}`, {
          price: v.price,
          promotional_price: v.promotional_price,
          stock_management: v.stock_management,
          stock: v.stock,
          values: v.values,
        });
      else await nuvem().call("POST", `/products/${id}/variants`, withoutImageSrc(v));
    }
  };

  const applyProduct = async (op: Op, resolve: (t: string, k: string) => Id | undefined): Promise<Id> => {
    const p = op.data as NsProduct;
    const categories = p.categories.map((c) => resolve("category", c)).filter((x) => x != null);
    if (op.action === "attach") {
      const cur = (await nuvem().call<StoreProduct>("GET", `/products/${op.id}?fields=id,categories`)).json;
      const have = (cur.categories ?? []).map((c) => (typeof c === "number" ? c : c.id));
      const want = [...new Set([...have, ...categories])];
      if (want.length !== have.length) await nuvem().call("PUT", `/products/${op.id}`, { categories: want });
      return op.id!;
    }
    if (op.action === "update-commerce") {
      await syncVariants(op.id!, p.variants);
      return op.id!;
    }
    const { variants, images, attributes: _a, categories: _c, ...fields } = p;
    if (op.action === "update") {
      await nuvem().call("PUT", `/products/${op.id}`, { ...fields, tags: tag, categories });
      await syncVariants(op.id!, variants);
      await syncImages(nuvem(), Number(op.id), images, variants); // throws → recorded failed, never updated
      return op.id!;
    }
    // create. Images dead on the source CDN make Nuvemshop answer 422 and create nothing: drop exactly those and retry
    let sent = images;
    for (let attempt = 0; ; attempt++) {
      try {
        const created = (
          await nuvem().call<StoreProduct>("POST", "/products", {
            ...p,
            tags: tag,
            categories,
            variants: variants.map(withoutImageSrc),
            images: sent,
          })
        ).json;
        await linkVariantImages(nuvem(), created, sent, variants);
        return created.id;
      } catch (e) {
        const msg = (e as Error).message;
        const idx = /images\[(\d+)\]\.src/.exec(msg)?.[1];
        const bad = /Remote image not found: (\S+?)["\\]/.exec(msg)?.[1] ?? (idx ? sent[Number(idx)]?.src : undefined);
        if (!bad || attempt >= 5) throw e;
        sent = sent.filter((i) => i.src !== bad).map((i, n) => ({ ...i, position: n + 1 }));
      }
    }
  };

  return {
    store: `nuvemshop:${store}`,

    async prepare(catalog, divergence) {
      const cats = planCategories(catalog.categories, await listAll<StoreCategory>(nuvem(), "/categories"));
      const entities: Entity[] = cats.map((c) => ({
        type: "category",
        key: c.path,
        level: c.path.split("/").length - 1,
        id: c.id,
        hash: hash(c.data),
        data: c.data,
      }));
      // one paged read of the whole store instead of a GET per product (44k → ~220 requests)
      const existing = new Map(
        (await listAll<StoreProduct>(nuvem(), "/products?fields=id,handle")).map((x) => [x.handle?.pt, x.id]),
      );
      for (const p of catalog.products) {
        const data = toPayload(p, maxImages, divergence);
        entities.push({
          type: "product",
          key: p.key,
          level: PRODUCT_LEVEL,
          id: existing.get(p.key),
          ...hashes(data),
          attach: catalog.meta.mode === "membership",
          supersedes: p.supersedes,
          data,
        });
      }
      // handles are store-unique, so some category paths differ from the source: a storefront resolver reads this
      write(
        join(ctx.home, "catalog-aliases.json"),
        cats.map((c) => ({ path: c.path, storePath: c.effPath, id: c.id ?? null, handleCollision: c.path !== c.effPath })),
      );
      // source path → store path; also the pagePairs for `parity run`
      write(join(ctx.home, "redirects.json"), [
        ...catalog.products.flatMap((p) => p.legacyUrls.map((from) => ({ from, to: productPath(p.key) }))),
        ...cats.map((c) => ({ from: `/${c.path}`, to: `/${c.effPath}` })),
      ]);
      const collisions = cats.filter((c) => c.path !== c.effPath);
      if (collisions.length) console.log(`nuvemshop: ${collisions.length} category handles renamed (catalog-aliases.json)`);
      return entities;
    },

    async apply(op, resolve) {
      if (op.type === "product") return applyProduct(op, resolve);
      const c = op.data as NsCategory;
      const { parentPath, ...body } = c;
      const payload = { ...body, ...(parentPath ? { parent: resolve("category", parentPath) } : {}) };
      if (op.action === "create") return (await nuvem().call<{ id: number }>("POST", "/categories", payload)).json.id;
      await nuvem().call("PUT", `/categories/${op.id}`, payload);
      return op.id!;
    },

    async remove(type, id) {
      await nuvem().call("DELETE", `/${type === "product" ? "products" : "categories"}/${id}`);
    },

    async find(op) {
      if (op.type !== "product") return undefined;
      const r = await nuvem().call<StoreProduct[]>("GET", `/products?handle=${encodeURIComponent(op.key)}&fields=id,handle,tags`);
      return Array.isArray(r.json)
        ? r.json.find((x) => x.handle?.pt === op.key && String(x.tags).includes(tag))?.id
        : undefined;
    },

    async check(entity, id) {
      if (entity.type !== "product") {
        const { json } = await nuvem().call<StoreCategory>("GET", `/categories/${id}`);
        const want = (entity.data as NsCategory).name.pt;
        return json?.name?.pt === want ? [] : [`name "${json?.name?.pt}" != "${want}"`];
      }
      const p = entity.data as NsProduct;
      const { json } = await nuvem().call<StoreProduct>("GET", `/products/${id}`);
      const diff: string[] = [];
      if (json.variants?.length !== p.variants.length) diff.push(`variants ${json.variants?.length}/${p.variants.length}`);
      const key = (a: unknown, b: unknown) => `${num(a)}|${num(b)}`;
      const store = (json.variants ?? []).map((v) => key(v.price, v.promotional_price)).sort().join();
      const model = p.variants.map((v) => key(v.price, v.promotional_price)).sort().join();
      if (store !== model) diff.push("prices");
      if (json.images?.length !== p.images.length) diff.push(`images ${json.images?.length}/${p.images.length}`);
      return diff;
    },

    productPath,
    stats: () => (api ? `requests=${api.stats.requests} 429=${api.stats.r429} throttleSleeps=${api.stats.throttleSleeps}` : ""),
  };
}

export const nuvemshop: Target = {
  name: "nuvemshop",
  description:
    "Nuvemshop (Tiendanube) Admin API. Credentials: NUVEMSHOP_ADMIN_TOKEN, store from --to-store or NUVEMSHOP_STORE_ID. About 4 req/s per store.",
  options: [
    { name: "store", arg: "<id>", description: "nuvemshop: store id (default: NUVEMSHOP_STORE_ID)" },
    { name: "rate", arg: "<n>", description: "nuvemshop: requests per second", default: 4, parse: Number },
    {
      name: "max-images",
      arg: "<n>",
      description: "nuvemshop: images per product (each is fetched synchronously inside the POST, ~2s)",
      default: 100,
      parse: Number,
    },
  ],
  open,
};
