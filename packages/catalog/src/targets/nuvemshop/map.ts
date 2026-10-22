import { hash } from "../../engine/io.ts";
import type { Category, Divergence, Product } from "../../model.ts";
import type { Pt, StoreCategory } from "./client.ts";

const pt = (s: string | null | undefined): Pt => ({ pt: s ?? "" });
const money = (n: number) => n.toFixed(2);
/** Nuvemshop allows up to three variant attributes. */
const MAX_OPTIONS = 3;

export type NsVariant = {
  sku: string;
  price: string;
  promotional_price: string | null;
  stock_management: boolean;
  stock: number | null;
  values: Pt[];
  /** The variant's image; resolved to an image_id at load (ids exist only after upload). */
  imageSrc: string | null;
};
export type NsProduct = {
  name: Pt;
  description: Pt;
  handle: Pt;
  brand: string;
  seo_title: Pt;
  seo_description: Pt;
  attributes: Pt[];
  variants: NsVariant[];
  images: { src: string; position: number }[];
  published: boolean;
  /** Canonical category paths; resolved to ids at load. */
  categories: string[];
};

/**
 * Canonical product → Nuvemshop payload. Price: Nuvemshop's `price` is the "from" price and
 * `promotional_price` what the shopper pays, so a sale maps to (listPrice, price) and a regular
 * variant to (price, null).
 */
export function toPayload(p: Product, maxImages: number, div: (d: Divergence) => void): NsProduct {
  let options = p.options;
  let variants = p.variants;
  if (options.length > MAX_OPTIONS) {
    div({ key: p.key, kind: "options-truncated", detail: `${options.join(", ")} -> first ${MAX_OPTIONS}` });
    options = options.slice(0, MAX_OPTIONS);
    const seen = new Set<string>();
    variants = variants.filter((v) => {
      const k = v.optionValues.slice(0, MAX_OPTIONS).join("|");
      return !seen.has(k) && seen.add(k);
    });
  }
  // Nuvemshop downloads every image synchronously inside the POST (~2s each): cap them
  const images = p.images.slice(0, maxImages);
  if (p.images.length > maxImages)
    div({ key: p.key, kind: "images-capped", detail: `${p.images.length} -> ${maxImages}` });
  const kept = new Set(images.map((i) => i.src));
  return {
    name: pt(p.name),
    description: pt(p.descriptionHtml),
    handle: pt(p.key),
    brand: p.brand,
    seo_title: pt(p.seo.title),
    seo_description: pt(p.seo.description),
    attributes: options.map(pt),
    variants: variants.map((v) => {
      const onSale = v.price > 0 && v.price < v.listPrice;
      return {
        sku: v.sku,
        price: money(onSale ? v.listPrice : v.price),
        promotional_price: onSale ? money(v.price) : null,
        stock_management: v.stock !== null,
        stock: v.stock,
        values: v.optionValues.slice(0, MAX_OPTIONS).map(pt),
        imageSrc: v.image && kept.has(v.image) ? v.image : null,
      };
    }),
    images: images.map((im, i) => ({ src: im.src, position: i + 1 })),
    published: p.published,
    categories: p.categories,
  };
}

/** Content hash (everything but price/stock) and commerce hash (price/stock alone). */
export function hashes(payload: NsProduct) {
  const commerce = payload.variants.map((v) => [v.sku, v.price, v.promotional_price, v.stock]);
  const content = {
    ...payload,
    variants: payload.variants.map(({ price: _p, promotional_price: _pp, stock: _s, stock_management: _sm, ...v }) => v),
  };
  return { hash: hash(content), commerceHash: hash(commerce) };
}

export type CategoryPlan = { path: string; effPath: string; handle: string; id?: number; data: NsCategory };
export type NsCategory = { name: Pt; handle: Pt; seo_title: Pt; seo_description: Pt; parentPath: string | null };

/**
 * Nuvemshop category handles are unique store-wide ("men" can exist once), so a taken handle becomes
 * `<parent handle>-<handle>` (root collisions: `c-<handle>`). A category already under the same
 * parent with the same name is reused, whatever handle it ended up with.
 */
export function planCategories(cats: Category[], store: StoreCategory[]): CategoryPlan[] {
  const byId = new Map(store.map((c) => [c.id, c]));
  const pathOf = (c: StoreCategory): string => {
    const parent = c.parent ? byId.get(c.parent) : undefined;
    return (parent ? `${pathOf(parent)}/` : "") + c.handle.pt;
  };
  const byPath = new Map(store.map((c) => [pathOf(c), c]));
  const taken = new Set(store.map((c) => c.handle.pt));
  const eff = new Map<string, { path: string; handle: string; id?: number }>();
  return cats.map((c) => {
    const parent = c.parentPath ? eff.get(c.parentPath) : undefined;
    const prefix = parent ? `${parent.path}/` : "";
    const own = c.path.split("/").pop()!;
    const cand = [own, `${parent ? parent.handle : "c"}-${own}`];
    // a parent still to be created has no children in the store yet
    const sameName =
      parent && parent.id === undefined
        ? undefined
        : store.find((x) => (x.parent || 0) === (parent?.id ?? 0) && x.name.pt === c.name);
    let handle =
      sameName?.handle.pt ?? cand.find((h) => byPath.has(prefix + h)) ?? cand.find((h) => !taken.has(h));
    for (let i = 2; !handle; i++) if (!taken.has(`${cand[1]}-${i}`)) handle = `${cand[1]}-${i}`;
    taken.add(handle);
    const effPath = prefix + handle;
    const e = sameName ?? byPath.get(effPath);
    eff.set(c.path, { path: effPath, handle, id: e?.id });
    return {
      path: c.path,
      effPath,
      handle,
      id: e?.id,
      data: {
        name: pt(c.name),
        handle: pt(handle),
        seo_title: pt(c.seo.title),
        seo_description: pt(c.seo.description),
        parentPath: c.parentPath,
      },
    };
  });
}
