import { join } from "node:path";
import { write, writeJsonl } from "../../engine/io.ts";
import type { Ctx } from "../../modules.ts";
import { type VtexCat, type VtexProduct, isAvailable, setCachePolicy, vtexGet, vtexHtml } from "./api.ts";

/** This source's options, unprefixed (exposed as --from-<name>). */
export type VtexOpts = {
  url: string;
  scope: string;
  limit: number;
  perCategory: number;
  maxProducts: number;
  perCollection: number;
  collectionPrefix: string;
  collectionPaths: string[];
  colorSpec: string[];
  sizeSpec: string;
  groupSpec: string;
  styleRefLength: number;
  cacheTtl: number;
  refresh: boolean;
};
export function optsOf(ctx: Ctx): VtexOpts {
  const o = ctx.opts as VtexOpts;
  if (!o.url) throw new Error("vtex: --from-url <storefront origin> is required");
  setCachePolicy(o);
  return o;
}

type Collection = { path: string; name: string; clusterId: string; products: number };
export type SourceCategories = {
  scope: string;
  selected: number[];
  tree: VtexCat[];
  collections?: Collection[];
  skipped?: string[];
};

const seg = (url: string) => new URL(url).pathname.split("/").filter(Boolean).pop() ?? "";

/** Walk the tree by URL segments: `brand/men/t-shirts` → the three category nodes. */
function resolveScope(tree: VtexCat[], scope: string): VtexCat[] {
  const chain: VtexCat[] = [];
  let level = tree;
  for (const s of scope.split("/").filter(Boolean)) {
    const node = level.find((n) => seg(n.url) === s);
    if (!node) throw new Error(`scope segment "${s}" not found in the VTEX category tree`);
    chain.push(node);
    level = node.children;
  }
  return chain;
}

// The full chain of ids: `C:/<leaf id>/` alone returns nothing for a subcategory.
const fqOf = (ids: number[]) => `C:/${ids.join("/")}/`;

/** Stratified sample: up to N products per LEAF category (available first), deduped, capped round-robin at max. */
async function sampleTree(o: VtexOpts, tree: VtexCat[]) {
  const search = async (ids: number[], from: number, to: number, onlyAvailable: boolean) =>
    (
      await vtexGet<VtexProduct[]>(
        o.url,
        `/api/catalog_system/pub/products/search?fq=${fqOf(ids)}${onlyAvailable ? "&fq=isAvailablePerSalesChannel_1:1" : ""}&_from=${from}&_to=${to}`,
      )
    ).body;
  const leaves: number[][] = [];
  const walk = (n: VtexCat, ids: number[]) => {
    const here = [...ids, n.id];
    if (n.children.length) for (const c of n.children) walk(c, here);
    else leaves.push(here);
  };
  for (const n of tree) walk(n, []);
  const picks: VtexProduct[][] = [];
  for (const ids of leaves) {
    const found: VtexProduct[] = [];
    for (const onlyAvailable of [true, false]) {
      // VTEX serves at most 50 per call
      for (let from = 0; from < o.perCategory * 2 && found.length < o.perCategory * 2; from += 50) {
        const to = Math.min(from + 49, o.perCategory * 2 - 1);
        const page = await search(ids, from, to, onlyAvailable).catch(() => []);
        found.push(...page.filter((p) => !found.some((f) => f.productId === p.productId)));
        if (page.length < 50) break;
      }
      if (found.length >= o.perCategory) break;
    }
    if (found.length) picks.push([...found.filter(isAvailable), ...found.filter((p) => !isAvailable(p))]);
  }
  const chosen = new Map<string, VtexProduct>();
  // one product per leaf per round, so the cap stays fair across leaves
  for (let round = 0; round < o.perCategory; round++)
    for (const list of picks) {
      const p = list.find((x) => !chosen.has(x.productId));
      if (p && chosen.size < o.maxProducts) chosen.set(p.productId, p);
    }
  return { products: [...chosen.values()], leaves: picks.length };
}

/** Collection pages linked from the home (FastStore embeds the whole mega-menu), plus any named explicitly. */
async function collectionPaths(o: VtexOpts): Promise<string[]> {
  const html = (await vtexHtml(o.url, "/")) ?? "";
  const prefix = o.collectionPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const linked = [...html.matchAll(new RegExp(`"/(${prefix}[a-z0-9-]+)`, "g"))].map((m) => m[1]!);
  return [...new Set([...linked, ...o.collectionPaths])].sort();
}

/** Every collection → up to `perCollection` products of its product cluster, available first. */
async function sampleCollections(o: VtexOpts) {
  const collections: Collection[] = [];
  const skipped: string[] = [];
  const chosen = new Map<string, VtexProduct>();
  const inColl = new Map<string, string[]>();
  for (const path of await collectionPaths(o)) {
    const html = (await vtexHtml(o.url, `/${path}`)) ?? "";
    // FastStore collection page: the cluster id is in `collection.meta.selectedFacets`
    const clusterId =
      /"collection":\{[\s\S]*?"selectedFacets":\[\{"key":"productclusterids","value":"(\d+)"/.exec(html)?.[1];
    const title = /<title[^>]*>([^<]*)/
      .exec(html)?.[1]
      ?.replace(/\s*\|\s*/g, " ")
      .replace(/&amp;/g, "&")
      .replace(/\s*FastStore PLP$/i, "")
      .trim();
    // A cluster search answers 500 without an `O=` order (and with the availability fq), so order by
    // sales and put purchasable products first here instead.
    const list = clusterId
      ? (
          await vtexGet<VtexProduct[]>(
            o.url,
            `/api/catalog_system/pub/products/search?fq=productClusterIds:${clusterId}&_from=0&_to=49&O=OrderByTopSaleDESC`,
          )
        ).body.sort((a, b) => +isAvailable(b) - +isAvailable(a))
      : [];
    const picked = list.slice(0, o.perCollection);
    if (!clusterId || !picked.length) {
      skipped.push(path);
      continue;
    }
    for (const p of picked) {
      chosen.set(p.productId, p);
      inColl.set(p.productId, [...(inColl.get(p.productId) ?? []), path]);
    }
    collections.push({ path, name: title || path, clusterId, products: picked.length });
  }
  const products = [...chosen.values()].map((p) => ({ ...p, _collections: inColl.get(p.productId) }));
  return { collections, skipped, products };
}

export const styleOf = (p: VtexProduct, o: Pick<VtexOpts, "groupSpec" | "styleRefLength">): string =>
  String(
    (p[o.groupSpec] as string[] | undefined)?.[0] ||
      (o.styleRefLength ? String(p.productReference ?? "").slice(0, o.styleRefLength) : ""),
  );

/**
 * Sampling picks single colour-products; pull in the rest of each style, including sold-out colours,
 * which an availability-filtered search never returns (the grouped product would lose them).
 */
async function withSiblings(o: VtexOpts, products: VtexProduct[]): Promise<VtexProduct[]> {
  const all = new Map(products.map((p) => [p.productId, p]));
  const styles = new Map<string, VtexProduct>();
  for (const p of products) {
    const s = styleOf(p, o);
    if (s && !styles.has(s)) styles.set(s, p);
  }
  for (const [style, src] of styles) {
    const sibs = await vtexGet<VtexProduct[]>(
      o.url,
      `/api/catalog_system/pub/products/search?fq=alternateIds_RefId:${style}*&_from=0&_to=49`,
    )
      .then((r) => r.body)
      .catch((e: Error) => {
        console.error(`extract: sibling fetch failed for style ${style}: ${e.message}`);
        return [];
      });
    for (const s of sibs)
      if (!all.has(s.productId) && styleOf(s, o) === style)
        all.set(s.productId, src._collections ? { ...s, _collections: src._collections } : s);
  }
  const added = all.size - products.length;
  if (added) console.log(`extract: +${added} colour siblings of already-picked styles`);
  return [...all.values()];
}

export async function extract(ctx: Ctx) {
  const o = optsOf(ctx);
  if (!o.scope) throw new Error("vtex: --from-scope <category path | all | collections> is required");
  const { body: tree } = await vtexGet<VtexCat[]>(o.url, "/api/catalog_system/pub/category/tree/4");
  let products: VtexProduct[];
  let meta: SourceCategories;
  if (o.scope === "collections") {
    const r = await sampleCollections(o);
    console.log(
      `extract: ${r.collections.length} collections (${r.skipped.length} empty/unresolved${r.skipped.length ? `: ${r.skipped.join(", ")}` : ""}), ${r.products.length} distinct products`,
    );
    products = r.products;
    meta = { scope: o.scope, selected: [], tree, collections: r.collections, skipped: r.skipped };
  } else if (o.scope === "all") {
    const r = await sampleTree(o, tree);
    products = r.products;
    meta = { scope: o.scope, selected: [], tree };
    console.log(`extract: ${products.length} products from ${r.leaves} non-empty leaf categories`);
  } else {
    const selected = resolveScope(tree, o.scope).map((c) => c.id);
    products = [];
    for (let from = 0; products.length < o.limit; from += 50) {
      const to = Math.min(from + 49, o.limit - 1);
      const { body } = await vtexGet<VtexProduct[]>(
        o.url,
        `/api/catalog_system/pub/products/search?fq=${fqOf(selected)}&_from=${from}&_to=${to}`,
      );
      products.push(...body);
      if (body.length < to - from + 1) break;
    }
    const seen = new Set<string>();
    products = products.filter((p) => !seen.has(p.productId) && seen.add(p.productId)).slice(0, o.limit);
    meta = { scope: o.scope, selected, tree };
    console.log(`extract: ${products.length} products, fq=${fqOf(selected)}`);
  }
  if (!products.length) throw new Error(`extract: scope "${o.scope}" returned no products`);
  write(join(ctx.home, "categories.json"), meta);
  writeJsonl(join(ctx.home, "products.jsonl"), await withSiblings(o, products));
}
