import { join } from "node:path";
import { readJson, readJsonl, slug } from "../../engine/io.ts";
import type { Category, Divergence, Image, Product, Variant } from "../../model.ts";
import type { Catalog, Ctx } from "../../modules.ts";
import { type VtexCat, type VtexItem, type VtexOffer, type VtexProduct, skuOf } from "./api.ts";
import { type SourceCategories, type VtexOpts, styleOf } from "./extract.ts";

const COLOR = "Cor";

export function sanitize(html: string | undefined): string {
  return (html ?? "")
    .replace(/<(script|style|iframe|object|embed)\b[\s\S]*?(<\/\1>|$)/gi, "")
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/(href|src)\s*=\s*(["'])\s*javascript:[^"']*\2/gi, "")
    .replace(/\r?\n/g, " ")
    .trim();
}

const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;");
/** Visible text of an HTML fragment: tags become spaces, so adjacent blocks keep a word break. */
const textOf = (t: string) =>
  t
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim();
const norm = (t: string) => textOf(t).toLowerCase();
const specList = (v: unknown) => (Array.isArray(v) ? (v as string[]) : []);

/**
 * Mirrors the source PDP description block: the `Especificações_` specs, the product code, then the
 * rich description. VTEX descriptions are often the product name again (or an ALL-CAPS internal
 * label); copied as-is every PDP repeats its title, so those are dropped.
 */
export function buildDescription(p: VtexProduct): string {
  const html: string[] = [];
  for (const spec of specList(p.Especificações_)) {
    const v = specList(p[spec]).join(", ");
    if (v) html.push(`<h3>${esc(spec)}</h3><p>${esc(v)}</p>`);
  }
  const ref = p.items?.[0]?.referenceId?.[0]?.Value ?? p.productReference;
  if (ref) html.push(`<p><strong>Código de Produto:</strong> ${esc(String(ref))}</p>`);
  const desc = sanitize(p.description);
  const label = !/<[^>]+>/.test(desc) && desc === desc.toUpperCase() && desc.length < 90;
  const names = [p.productName, p.productTitle, ...(p.items ?? []).map((i) => i.complementName)];
  if (desc && !label && !names.some((n) => n && norm(n) === norm(desc)))
    html.push(`<h3>Descrição</h3>${desc}`);
  return html.join("");
}

const fileOf = (url: string) => String(url).split("?")[0]!.split("/").pop()!;
const cleanSrc = (url: string) => encodeURI(decodeURI(String(url).split("?")[0]!));
const specOf = (it: VtexItem, names: string[]) => names.map((n) => specList(it[n])[0]).find(Boolean);

/** A colour-product before grouping, with the key its siblings share. */
export type Member = { product: Product; groupKey: string; divergences: Divergence[] };

/** One VTEX product (one colour) → a canonical product. Pure. */
export function toMember(p: VtexProduct, categories: string[], o: VtexOpts): Member {
  const div: Divergence[] = [];
  const key = slug(String(p.linkText));
  const variants: Variant[] = [];
  const seenVariant = new Set<string>();
  const images: Image[] = [];
  const srcOfFile = new Map<string, string>();

  const priced = (p.items ?? [])
    .flatMap((i) => i.sellers ?? [])
    .map((s) => s.commertialOffer)
    .filter((x): x is VtexOffer => !!(x?.Price || x?.ListPrice));
  const fallback = priced.find((x) => (x.AvailableQuantity ?? 0) > 0) ?? priced[0];
  for (const it of p.items ?? []) {
    for (const im of it.images ?? []) {
      // Every size SKU carries its own copy of the colour's photos under a new imageId: the file name
      // (<styleColour>_NN.jpg) is the photo's identity. Two photos sharing a name inside one colour
      // product would collapse.
      const file = fileOf(im.imageUrl);
      if (srcOfFile.has(file)) continue;
      srcOfFile.set(file, cleanSrc(im.imageUrl));
      images.push({ src: cleanSrc(im.imageUrl) });
    }
    const cor = specOf(it, o.colorSpec) ?? "Única";
    const tam = specOf(it, [o.sizeSpec]) ?? "Única";
    const vk = `${cor}|${tam}`;
    if (seenVariant.has(vk)) {
      div.push({ key, kind: "duplicate-variant", detail: `${vk} (item ${it.itemId}) dropped` });
      continue;
    }
    const sellers = it.sellers ?? [];
    const offer = (sellers.find((s) => (s.commertialOffer?.AvailableQuantity ?? 0) > 0) ?? sellers[0])
      ?.commertialOffer;
    let list = offer?.ListPrice ?? 0;
    let price = offer?.Price ?? 0;
    if (!price && !list) {
      // VTEX answers 0/0 for some unavailable SKUs. Imported as-is the variant is free, so borrow a
      // priced sibling SKU's price rather than drop the colour/size.
      if (!fallback) {
        div.push({ key, kind: "no-price", detail: `item ${it.itemId} dropped (no priced sibling)` });
        continue;
      }
      list = fallback.ListPrice ?? 0;
      price = fallback.Price ?? 0;
      div.push({ key, kind: "price-from-sibling", detail: `item ${it.itemId} uses ${(price || list).toFixed(2)}` });
    }
    seenVariant.add(vk);
    const first = it.images?.[0];
    variants.push({
      sku: skuOf(it),
      optionValues: [cor, tam],
      price: price || list,
      listPrice: Math.max(list, price),
      // VTEX quantities are placeholders (99999): an available SKU is imported without stock tracking
      stock: (offer?.AvailableQuantity ?? 0) > 0 ? null : 0,
      image: first ? (srcOfFile.get(fileOf(first.imageUrl)) ?? null) : null,
    });
  }
  if (!p.metaTagDescription)
    div.push({ key, kind: "no-meta-description", detail: "seo description derived from the description" });
  if (!variants.length) div.push({ key, kind: "no-variants", detail: "product skipped" });
  const descriptionHtml = buildDescription(p);
  const published = variants.some((v) => v.stock === null);
  if (!published && variants.length) div.push({ key, kind: "unpublished", detail: "no available SKU" });
  return {
    groupKey: styleOf(p, o) || key,
    divergences: div,
    product: {
      key,
      name: p.productName,
      descriptionHtml,
      brand: p.brand ?? "",
      seo: {
        title: p.productTitle || p.productName,
        description: p.metaTagDescription || textOf(descriptionHtml).slice(0, 160),
      },
      categories,
      options: [COLOR, o.sizeSpec],
      variants,
      images,
      published,
      legacyUrls: [`/${p.linkText}/p`],
      supersedes: [],
      source: { platform: "vtex", ids: [p.productId] },
    },
  };
}

/** Colour siblings → ONE product: variants = colour × size, images of every colour in order. */
export function mergeGroup(members: Member[], usedKeys: Set<string>): Member {
  const main = members[0]!.product;
  const stripped = main.key.replace(/-\d{3}$/, ""); // shared model slug: drop a trailing colour code
  const key =
    (members.length > 1 || stripped !== main.key) && !usedKeys.has(stripped) ? stripped : main.key;
  usedKeys.add(key);
  const variants: Variant[] = [];
  const seenV = new Set<string>();
  const images: Image[] = [];
  const seenI = new Set<string>();
  for (const { product: m } of members) {
    for (const im of m.images)
      if (!seenI.has(im.src)) {
        seenI.add(im.src);
        images.push(im);
      }
    for (const v of m.variants) {
      const vk = v.optionValues.join("|");
      if (!seenV.has(vk)) {
        seenV.add(vk);
        variants.push(v);
      }
    }
  }
  // categories: held by ALL siblings, or by a majority; partial ones (e.g. a sale category) are recorded
  const count = new Map<string, number>();
  for (const { product: m } of members) for (const c of m.categories) count.set(c, (count.get(c) ?? 0) + 1);
  const categories = [...count]
    .filter(([, n]) => n * 2 > members.length || n === members.length)
    .map(([c]) => c)
    .sort((a, b) => a.length - b.length);
  const extra: Divergence[] = [];
  for (const [c, n] of count)
    if (n !== members.length)
      extra.push({
        key,
        kind: "category-partial",
        detail: `${c} held by ${n}/${members.length} -> ${categories.includes(c) ? "kept" : "dropped"}`,
      });
  if (members.some(({ product: m }) => m.descriptionHtml !== main.descriptionHtml))
    extra.push({ key, kind: "description-differs", detail: "kept main sibling's" });
  const minPrice = (m: Product) => Math.min(...m.variants.map((v) => v.price));
  if (new Set(members.map(({ product: m }) => minPrice(m))).size > 1)
    extra.push({ key, kind: "price-differs-between-colors", detail: "per-variant prices kept" });
  const keys = members.map(({ product: m }) => m.key);
  return {
    groupKey: members[0]!.groupKey,
    divergences: [...members.flatMap((m) => m.divergences), ...extra],
    product: {
      ...main,
      key,
      categories,
      variants,
      images,
      published: variants.some((v) => v.stock === null),
      legacyUrls: members.flatMap(({ product: m }) => m.legacyUrls),
      // an earlier run may have loaded one product per colour under these keys
      supersedes: keys.filter((x) => x !== key),
      source: { platform: "vtex", ids: members.flatMap(({ product: m }) => m.source.ids) },
    },
  };
}

const pathOf = (url: string) => new URL(url).pathname.split("/").filter(Boolean).join("/");

export async function toCanonical(ctx: Ctx): Promise<{ catalog: Catalog; divergences: Divergence[] }> {
  // grouping rules only: transform reads raw files, never the source
  const o = ctx.opts as VtexOpts;
  const { tree, selected, collections, scope } = readJson<SourceCategories>(join(ctx.home, "categories.json"));
  const raw = readJsonl<VtexProduct>(join(ctx.home, "products.jsonl"));
  const nodes = new Map<number, VtexCat>();
  const walk = (n: VtexCat) => {
    nodes.set(n.id, n);
    n.children.forEach(walk);
  };
  tree.forEach(walk);
  const chainIds = (p: VtexProduct) =>
    (p.categoriesIds ?? []).flatMap((c) => c.split("/").filter(Boolean).map(Number));
  // category scope: the chain; sample scope: every category any product chain touches
  const use = new Set<number>(selected.length ? selected : raw.flatMap(chainIds));
  const depth = (id: number) => pathOf(nodes.get(id)!.url).split("/").length;
  const ids = [...use].filter((id) => nodes.has(id)).sort((a, b) => depth(a) - depth(b) || a - b);
  const all: Category[] = ids.map((id) => {
    const c = nodes.get(id)!;
    const path = pathOf(c.url);
    const parts = path.split("/");
    return {
      path,
      parentPath: parts.length > 1 ? parts.slice(0, -1).join("/") : null,
      name: c.name,
      seo: { title: c.Title || c.name, description: c.MetaTagDescription || "" },
    };
  });
  // the VTEX tree can hold two nodes with the same URL path; they are one category here
  const treeCategories = all.filter((c, i) => all.findIndex((x) => x.path === c.path) === i);
  const known = new Set(treeCategories.map((c) => c.path));
  const members = raw.map((p) => {
    const cats = new Set<string>();
    for (const id of chainIds(p)) {
      const n = nodes.get(id);
      if (n && use.has(id) && known.has(pathOf(n.url))) cats.add(pathOf(n.url));
    }
    return toMember(p, [...cats].sort((a, b) => a.length - b.length), o);
  });
  // siblings group only when brand, name and top-level tree agree (anything else cannot be one product)
  const groups = new Map<string, Member[]>();
  const rootsOf = (m: Member) => [...new Set(m.product.categories.map((c) => c.split("/")[0]))].sort().join(",");
  for (const m of members.filter((m) => m.product.variants.length)) {
    const gk = [m.groupKey, m.product.brand, m.product.name.trim().toLowerCase(), rootsOf(m)].join("|");
    groups.set(gk, [...(groups.get(gk) ?? []), m]);
  }
  const splits: Divergence[] = [];
  const perKey = new Map<string, number>();
  for (const gk of groups.keys()) {
    const g = gk.split("|")[0]!;
    perKey.set(g, (perKey.get(g) ?? 0) + 1);
  }
  for (const [g, n] of perKey)
    if (n > 1) splits.push({ key: g, kind: "group-split", detail: `${n} subgroups: brand, name or category tree differ` });
  // main sibling = first AVAILABLE one (its description/SEO win)
  for (const g of groups.values()) g.sort((a, b) => Number(b.product.published) - Number(a.product.published));
  const used = new Set<string>();
  const merged = [...groups.values()].map((g) => mergeGroup(g, used));

  let categories = treeCategories;
  if (collections) {
    // collections scope: the VTEX tree only drove grouping; the catalog's categories are the collections
    const colOf = new Map(raw.map((p) => [slug(String(p.linkText)), p._collections ?? []]));
    for (const m of merged)
      m.product.categories = [
        ...new Set([m.product.key, ...m.product.supersedes].flatMap((x) => colOf.get(x) ?? [])),
      ].sort();
    categories = collections.map((c) => ({
      path: c.path,
      parentPath: null,
      name: c.name,
      seo: { title: c.name, description: "" },
    }));
  }
  return {
    catalog: {
      meta: { source: "vtex", mode: collections ? "membership" : "full", scope },
      categories,
      products: merged.map((m) => m.product),
    },
    divergences: [...merged.flatMap((m) => m.divergences), ...splits],
  };
}
