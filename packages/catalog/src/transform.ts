/**
 * Source products → target model. Pure: every rule here is a function of the extracted files and
 * the config, so the whole mapping is testable without a network and a re-run is byte-identical.
 */

import { join } from "node:path";
import type { Config } from "./config.ts";
import type {
  Divergence,
  ModelCategory,
  ModelPayload,
  ModelProduct,
  ModelVariant,
  SourceCategories,
  VtexCategory,
  VtexItem,
  VtexProduct,
} from "./types.ts";
import { hash, readJson, readJsonl, slugify, write, writeJsonl } from "./util.ts";

export type TransformContext = { run: string; config: Config; maxImages: number };

const money = (n: number) => n.toFixed(2);
const firstOf = (v: unknown): string | undefined =>
  Array.isArray(v) && v.length && v[0] != null && String(v[0]) !== "" ? String(v[0]) : undefined;
const cleanSrc = (url: string) => encodeURI(decodeURI(String(url).split("?")[0]!));
const fileOf = (url: string) => String(url).split("?")[0]!.split("/").pop()!;

export function sanitize(html: string | undefined): string {
  return (html ?? "")
    .replace(/<(script|style|iframe|object|embed)\b[\s\S]*?(<\/\1>|$)/gi, "")
    .replace(/\son\w+\s*=\s*("[^"]*"|'[^']*'|[^\s>]+)/gi, "")
    .replace(/(href|src)\s*=\s*(["'])\s*javascript:[^"']*\2/gi, "")
    .replace(/\r?\n/g, " ")
    .trim();
}

const esc = (t: string) => t.replace(/&/g, "&amp;").replace(/</g, "&lt;");
const norm = (t: string) =>
  t
    .replace(/<[^>]+>/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();

/**
 * Specs first (one heading each), then the product code, then the real description. VTEX stores
 * often fill `description` with the product name or an internal ALL-CAPS label; neither is copy,
 * and importing it verbatim gives every PDP a description that just repeats its title.
 */
export function buildDescription(p: VtexProduct, config: Config): string {
  const { source, copy } = config;
  const html: string[] = [];
  const specs = Array.isArray(p[source.specsField]) ? (p[source.specsField] as string[]) : [];
  for (const spec of specs) {
    const v = Array.isArray(p[spec]) ? (p[spec] as string[]).join(", ") : "";
    if (v) html.push(`<h3>${esc(spec)}</h3><p>${esc(v)}</p>`);
  }
  const ref = p.items?.[0]?.referenceId?.[0]?.Value ?? p.productReference;
  if (ref) html.push(`<p><strong>${esc(copy.productCode)}:</strong> ${esc(String(ref))}</p>`);
  const desc = sanitize(p.description);
  const label =
    !/<[^>]+>/.test(desc) &&
    desc === desc.toUpperCase() &&
    desc.length < source.internalLabelMaxLength;
  const repeatsName = [
    p.productName,
    p.productTitle,
    ...(p.items ?? []).map((i) => i.complementName),
  ]
    .filter((n): n is string => !!n)
    .some((n) => norm(n) === norm(desc));
  if (desc && !label && !repeatsName) html.push(`<h3>${esc(copy.description)}</h3>${desc}`);
  return html.join("");
}

/** The model a colour product belongs to: the grouping spec, else the leading chars of its reference. */
export const styleOf = (p: VtexProduct, source: Config["source"]) =>
  firstOf(p[source.groupSpec]) ?? String(p.productReference ?? "").slice(0, source.styleRefLength);

type Draft = ModelProduct & { divergences: Divergence[] };

/** One VTEX product (one colour, in most stores) → one draft target product. */
export function transformProduct(
  p: VtexProduct,
  categoryPaths: string[],
  ctx: TransformContext,
): Draft {
  const { config, run, maxImages } = ctx;
  const L = config.target.locale;
  const loc = (s: string | null | undefined) => ({ [L]: s ?? "" });
  const div: Divergence[] = [];
  const key = slugify(String(p.linkText));
  const variants: ModelVariant[] = [];
  const seenVariant = new Set<string>();
  const images: { src: string; position: number }[] = [];
  const srcOfFile = new Map<string, string>();

  const offers = (p.items ?? []).flatMap((i) => i.sellers ?? []).map((s) => s.commertialOffer);
  const priced = offers.filter((o) => o?.Price || o?.ListPrice);
  const fallback = priced.find((o) => (o?.AvailableQuantity ?? 0) > 0) ?? priced[0];
  for (const it of p.items ?? []) {
    for (const im of it.images ?? []) {
      // Every size SKU carries its own copy of the colour's photos under a new image id; the file
      // name is the photo's identity. Two different photos sharing a name would collapse.
      const file = fileOf(im.imageUrl);
      if (srcOfFile.has(file)) continue;
      srcOfFile.set(file, cleanSrc(im.imageUrl));
      images.push({ src: cleanSrc(im.imageUrl), position: images.length + 1 });
    }
    const values = config.source.variantAttributes.map(
      (a) =>
        a.fields.map((f) => firstOf((it as VtexItem)[f])).find(Boolean) ?? config.copy.singleValue,
    );
    const vk = values.join("|");
    if (seenVariant.has(vk)) {
      div.push({ key, kind: "duplicate-variant", detail: `${vk} (item ${it.itemId}) dropped` });
      continue;
    }
    const sellers = it.sellers ?? [];
    const offer = (
      sellers.find((s) => (s.commertialOffer?.AvailableQuantity ?? 0) > 0) ?? sellers[0]
    )?.commertialOffer;
    let list = offer?.ListPrice ?? 0;
    let price = offer?.Price ?? 0;
    if (!price && !list) {
      // VTEX answers 0/0 for many sold-out SKUs. Dropping them loses the colour/size; borrowing a
      // priced sibling's price keeps it, sold out, at a believable price.
      if (!fallback) {
        div.push({
          key,
          kind: "no-price",
          detail: `item ${it.itemId} dropped (no priced sibling)`,
        });
        continue;
      }
      list = fallback.ListPrice ?? 0;
      price = fallback.Price ?? 0;
      div.push({
        key,
        kind: "price-from-sibling",
        detail: `item ${it.itemId} uses ${money(price || list)}`,
      });
    }
    seenVariant.add(vk);
    const onSale = price > 0 && price < list;
    // Any positive quantity counts as unlimited: VTEX public quantities are placeholders (99999).
    const available = (offer?.AvailableQuantity ?? 0) > 0;
    const firstImage = it.images?.[0];
    variants.push({
      sku: String(it.referenceId?.[0]?.Value || it.itemId),
      price: money(onSale ? list : price || list),
      promotional_price: onSale ? money(price) : null,
      stock_management: !available,
      stock: available ? null : 0,
      values: values.map(loc),
      imageSrc: firstImage ? (srcOfFile.get(fileOf(firstImage.imageUrl)) ?? null) : null,
    });
  }

  // The target downloads every image synchronously inside the create call (~2s each).
  if (images.length > maxImages) {
    div.push({ key, kind: "images-capped", detail: `${images.length} -> ${maxImages}` });
    images.length = maxImages;
  }
  if (!p.metaTagDescription)
    div.push({
      key,
      kind: "no-meta-description",
      detail: "seo_description derived from description",
    });
  const description = buildDescription(p, config);
  const base: Omit<ModelPayload, "tags"> = {
    name: loc(p.productName),
    description: loc(description),
    handle: loc(key),
    brand: p.brand ?? "",
    seo_title: loc(p.productTitle || p.productName),
    seo_description: loc(p.metaTagDescription || description.replace(/<[^>]+>/g, "").slice(0, 160)),
    attributes: config.source.variantAttributes.map((a) => loc(a.name)),
    variants,
    images,
    published: variants.some((v) => v.stock === null),
  };
  if (!variants.length) div.push({ key, kind: "no-variants", detail: "product skipped" });
  if (!base.published && variants.length)
    div.push({ key, kind: "unpublished", detail: "no available SKU" });
  return {
    key,
    legacy: [String(p.linkText)],
    members: [key],
    groupKey: styleOf(p, config.source) || key,
    categoryPaths,
    // Tags are merchant-visible, so the hash lives in the manifest; it excludes the run tag so an
    // identical re-run plans `skip`.
    hash: hash(base),
    payload: { ...base, tags: `${config.target.tagPrefix}${run}` },
    divergences: div,
  };
}

/** Colour siblings → one target product: variants = colour × size, images in sibling order. */
export function mergeGroup(members: Draft[], ctx: TransformContext, used: Set<string>): Draft {
  const L = ctx.config.target.locale;
  const main = members[0]!;
  const stripped = main.key.replace(new RegExp(ctx.config.source.colourSuffix), "");
  let key = stripped && !used.has(stripped) ? stripped : main.key;
  const extra: Divergence[] = [];
  // Two groups can still land on one handle (a model slug equal to another product's own slug);
  // the target would reject or, worse, overwrite. Suffix deterministically and say so.
  if (used.has(key)) {
    let n = 2;
    while (used.has(`${key}-${n}`)) n++;
    extra.push({ key, kind: "handle-collision", detail: `-> ${key}-${n}` });
    key = `${key}-${n}`;
  }
  used.add(key);
  const variants: ModelVariant[] = [];
  const seenV = new Set<string>();
  const images: { src: string; position: number }[] = [];
  const seenI = new Set<string>();
  for (const m of members) {
    for (const im of m.payload.images)
      if (!seenI.has(im.src) && images.length < ctx.maxImages) {
        seenI.add(im.src);
        images.push({ src: im.src, position: images.length + 1 });
      }
    for (const v of m.payload.variants) {
      const vk = v.values.map((x) => x[L]).join("|");
      if (!seenV.has(vk)) {
        seenV.add(vk);
        variants.push(v);
      }
    }
  }
  // Majority rule: a category held by every sibling, or by more than half, is the product's; one
  // held by a few (a promotion that tagged two colours) is recorded and dropped.
  const count = new Map<string, number>();
  for (const m of members) for (const c of m.categoryPaths) count.set(c, (count.get(c) ?? 0) + 1);
  const categoryPaths = [...count]
    .filter(([, n]) => n * 2 > members.length || n === members.length)
    .map(([c]) => c)
    .sort((a, b) => a.length - b.length || a.localeCompare(b));
  for (const [c, n] of count)
    if (n !== members.length)
      extra.push({
        key,
        kind: "category-partial",
        detail: `${c} held by ${n}/${members.length} -> ${categoryPaths.includes(c) ? "kept" : "dropped"}`,
      });
  if (members.some((m) => m.payload.description[L] !== main.payload.description[L]))
    extra.push({ key, kind: "description-differs", detail: "kept main sibling's" });
  const minPrice = (m: Draft) =>
    Math.min(...m.payload.variants.map((v) => Number(v.promotional_price ?? v.price)));
  if (new Set(members.map(minPrice)).size > 1)
    extra.push({ key, kind: "price-differs-between-colors", detail: "per-variant prices kept" });
  const { tags, ...rest } = main.payload;
  const base = {
    ...rest,
    handle: { [L]: key },
    variants,
    images,
    published: variants.some((v) => v.stock === null),
  };
  const capped = members.some((m) => m.divergences.some((d) => d.kind === "images-capped"));
  const total = new Set(members.flatMap((m) => m.payload.images.map((i) => i.src))).size;
  return {
    key,
    legacy: members.flatMap((m) => m.legacy),
    members: members.flatMap((m) => m.members),
    groupKey: main.groupKey,
    categoryPaths,
    hash: hash(base),
    payload: { ...base, tags },
    divergences: [
      ...members.flatMap((m) => m.divergences).filter((d) => d.kind !== "images-capped"),
      ...(capped || total > images.length
        ? [{ key, kind: "images-capped", detail: `max ${ctx.maxImages}` }]
        : []),
      ...extra,
    ],
  };
}

const pathOf = (url: string) => new URL(url).pathname.split("/").filter(Boolean).join("/");

export type TransformResult = {
  categories: ModelCategory[];
  products: ModelProduct[];
  divergences: Divergence[];
  perCategory: Record<string, number>;
  /** Source products in, including the ones dropped for having no variant. */
  sourceProducts: number;
};

/** The whole mapping, in memory. */
export function transformCatalog(
  src: SourceCategories,
  products: VtexProduct[],
  ctx: TransformContext,
): TransformResult {
  const L = ctx.config.target.locale;
  const loc = (s: string) => ({ [L]: s });
  const nodes = new Map<number, VtexCategory>();
  const walk = (n: VtexCategory) => {
    nodes.set(n.id, n);
    n.children.forEach(walk);
  };
  src.tree.forEach(walk);
  const idsOf = (p: VtexProduct) =>
    (p.categoriesIds ?? []).flatMap((c) => c.split("/").filter(Boolean).map(Number));
  // Scope mode: the chain. Sample modes: every category a product's chain touches.
  const use = new Set<number>(src.selected.length ? src.selected : products.flatMap(idsOf));
  const depth = (id: number) => pathOf(nodes.get(id)!.url).split("/").length;
  const ids = [...use].filter((id) => nodes.has(id)).sort((a, b) => depth(a) - depth(b) || a - b);
  const all: ModelCategory[] = ids.map((id) => {
    const c = nodes.get(id)!;
    const path = pathOf(c.url);
    const parts = path.split("/");
    return {
      path,
      parentPath: parts.length > 1 ? parts.slice(0, -1).join("/") : null,
      name: loc(c.name),
      handle: loc(parts[parts.length - 1]!),
      seo_title: loc(c.Title || c.name),
      seo_description: loc(c.MetaTagDescription || ""),
    };
  });
  // The VTEX tree can hold two nodes with one URL path; on the target they are one category.
  const categories = all.filter((c, i) => all.findIndex((x) => x.path === c.path) === i);
  const known = new Set(categories.map((c) => c.path));

  const drafts = products.map((p) => {
    const cats = new Set<string>();
    for (const id of idsOf(p)) {
      const n = nodes.get(id);
      if (n && use.has(id) && known.has(pathOf(n.url))) cats.add(pathOf(n.url));
    }
    return transformProduct(
      p,
      [...cats].sort((a, b) => a.length - b.length || a.localeCompare(b)),
      ctx,
    );
  });

  // Siblings group only when brand, name and root categories agree: anything else cannot honestly
  // be one product, whatever the grouping spec says.
  const groups = new Map<string, Draft[]>();
  const rootsOf = (m: Draft) =>
    [...new Set(m.categoryPaths.map((c) => c.split("/")[0]))].sort().join(",");
  for (const m of drafts.filter((d) => d.payload.variants.length)) {
    const k = [
      m.groupKey,
      m.payload.brand,
      m.payload.name[L]?.trim().toLowerCase(),
      rootsOf(m),
    ].join("|");
    groups.set(k, [...(groups.get(k) ?? []), m]);
  }
  const splits: Divergence[] = [];
  const perGroupKey = new Map<string, number>();
  for (const g of groups.values())
    perGroupKey.set(g[0]!.groupKey, (perGroupKey.get(g[0]!.groupKey) ?? 0) + 1);
  for (const [gk, n] of perGroupKey)
    if (n > 1)
      splits.push({
        key: gk,
        kind: "group-split",
        detail: `${n} subgroups: brand, name or category tree differ`,
      });
  // Main sibling = first available one: its description and SEO win.
  for (const g of groups.values())
    g.sort((a, b) => Number(b.payload.published) - Number(a.payload.published));
  const used = new Set<string>();
  const merged = [...groups.values()].map((g) => mergeGroup(g, ctx, used));

  // Collections mode: the VTEX chains above only drove grouping; the model's categories are the
  // collections, the union over the colour siblings.
  if (src.collections) {
    const colOf = new Map(products.map((p) => [slugify(String(p.linkText)), p._collections ?? []]));
    for (const m of merged)
      m.categoryPaths = [...new Set(m.members.flatMap((k) => colOf.get(k) ?? []))].sort();
  }
  const modelCategories: ModelCategory[] = src.collections
    ? src.collections.map((c) => ({
        path: c.path,
        parentPath: null,
        name: loc(c.name),
        handle: loc(c.path),
        seo_title: loc(c.name),
        seo_description: loc(""),
      }))
    : categories;
  const perCategory: Record<string, number> = {};
  for (const p of merged)
    for (const c of p.categoryPaths) perCategory[c] = (perCategory[c] ?? 0) + 1;
  return {
    categories: modelCategories,
    products: merged.map(({ divergences: _d, ...m }) => m),
    divergences: [...merged.flatMap((m) => m.divergences), ...splits],
    perCategory,
    sourceProducts: products.length,
  };
}

/** `transform` phase: source/ → model/. */
export function transform(dir: string, ctx: TransformContext): TransformResult {
  const src = readJson<SourceCategories>(join(dir, "source", "categories.json"));
  const products = readJsonl<VtexProduct>(join(dir, "source", "products.jsonl"));
  const r = transformCatalog(src, products, ctx);
  const m = join(dir, "model");
  write(join(m, "categories.json"), r.categories);
  writeJsonl(join(m, "products.jsonl"), r.products);
  writeJsonl(join(m, "divergences.jsonl"), r.divergences);
  write(join(m, "per-category.json"), r.perCategory);
  return r;
}
