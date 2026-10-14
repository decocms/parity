/**
 * `extract`: read the source catalog into `source/` of the run dir. Which products depends on the
 * scope: one category chain, a stratified sample of the whole tree, or the store's collections —
 * always plus every colour sibling of each picked model, sold-out ones included.
 */

import { join } from "node:path";
import type { Config } from "./config.ts";
import { styleOf } from "./transform.ts";
import type { Source, SourceCategories, Target, VtexCategory, VtexProduct } from "./types.ts";
import { write, writeJsonl } from "./util.ts";
import { isAvailable } from "./vtex.ts";

export type ExtractOptions = {
  scope: string;
  limit: number;
  perCategory: number;
  maxProducts: number;
  perCollection: number;
};

const seg = (url: string) => new URL(url).pathname.split("/").filter(Boolean).pop()!;

/** `masculino/camisetas` → the tree nodes along that URL path. */
export function resolveScope(tree: VtexCategory[], scope: string): VtexCategory[] {
  const chain: VtexCategory[] = [];
  let level = tree;
  for (const s of scope.split("/").filter(Boolean)) {
    const node = level.find((n) => seg(n.url) === s);
    if (!node) throw new Error(`scope segment "${s}" not found in the source category tree`);
    chain.push(node);
    level = node.children;
  }
  return chain;
}

/**
 * Up to N products per leaf (available first), then round-robin across leaves up to `maxProducts`,
 * so a cap cuts every leaf evenly instead of starving the last ones.
 */
async function sampleTree(source: Source, tree: VtexCategory[], o: ExtractOptions) {
  const leaves: number[][] = [];
  const walk = (n: VtexCategory, ids: number[]) => {
    const here = [...ids, n.id];
    if (n.children.length) for (const c of n.children) walk(c, here);
    else leaves.push(here);
  };
  for (const n of tree) walk(n, []);
  const picks: VtexProduct[][] = [];
  for (const chain of leaves) {
    const found = new Map<string, VtexProduct>();
    for (const onlyAvailable of [true, false]) {
      const page = await source
        .listProducts(chain, { max: o.perCategory * 2, onlyAvailable })
        .catch(() => []);
      for (const p of page) if (!found.has(p.productId)) found.set(p.productId, p);
      if (found.size >= o.perCategory) break;
    }
    const list = [...found.values()];
    if (list.length)
      picks.push([...list.filter(isAvailable), ...list.filter((p) => !isAvailable(p))]);
  }
  const chosen = new Map<string, VtexProduct>();
  for (let round = 0; round < o.perCategory && chosen.size < o.maxProducts; round++)
    for (const list of picks) {
      const p = list.find((x) => !chosen.has(x.productId));
      if (p && chosen.size < o.maxProducts) chosen.set(p.productId, p);
    }
  return { products: [...chosen.values()], leaves: picks.length };
}

/** Pull every colour product of each picked model; they inherit the pick's collections. */
async function withSiblings(
  source: Source,
  products: VtexProduct[],
  config: Config,
  log: (m: string) => void,
): Promise<VtexProduct[]> {
  const all = new Map(products.map((p) => [p.productId, p]));
  const styles = new Map<string, VtexProduct>();
  for (const p of products) {
    const s = styleOf(p, config.source);
    if (s && !styles.has(s)) styles.set(s, p);
  }
  for (const [style, pick] of styles) {
    const sibs = await source.siblings(style).catch((e: Error) => {
      log(`extract: sibling fetch failed for style ${style}: ${e.message}`);
      return [];
    });
    for (const s of sibs) {
      // The RefId search is a prefix match: another model can share the prefix.
      if (all.has(s.productId) || styleOf(s, config.source) !== style) continue;
      all.set(s.productId, pick._collections ? { ...s, _collections: pick._collections } : s);
    }
  }
  return [...all.values()];
}

export async function extract(
  dir: string,
  source: Source,
  config: Config,
  o: ExtractOptions,
  log: (m: string) => void = (m) => console.error(m),
  target?: Target,
): Promise<{ products: number; picked: number }> {
  const tree = await source.listCategories();
  let out: SourceCategories;
  let picked: VtexProduct[];
  if (o.scope === "collections") {
    const r = await source.collections(o.perCollection);
    const inColl = new Map<string, { p: VtexProduct; paths: string[] }>();
    for (const [path, list] of r.products)
      for (const p of list) {
        const e = inColl.get(p.productId) ?? { p, paths: [] };
        e.paths.push(path);
        inColl.set(p.productId, e);
      }
    picked = [...inColl.values()].map(({ p, paths }) => ({ ...p, _collections: paths }));
    out = { scope: o.scope, selected: [], tree, collections: r.collections, skipped: r.skipped };
    log(
      `extract: ${r.collections.length} collections (${r.skipped.length} empty/unresolved${r.skipped.length ? `: ${r.skipped.join(", ")}` : ""}), ${picked.length} distinct products`,
    );
  } else if (o.scope === "store") {
    // Refresh exactly what the store already has: the model ("style") is read off each handle's
    // trailing reference; handles without one (gift cards, hand-made products) are left alone.
    if (!target) throw new Error("--scope store needs the target store (NUVEMSHOP_* env)");
    const L = config.target.locale;
    const styleOfHandle = new RegExp(`-(\\d{${config.source.styleRefLength}})$`);
    const handles = (await target.listProducts()).map((p) => p.handle?.[L] ?? "");
    const styles = [
      ...new Set(handles.map((h) => styleOfHandle.exec(h)?.[1]).filter((s): s is string => !!s)),
    ];
    picked = [];
    for (const style of styles) {
      const mine = (await source.siblings(style)).filter(
        (p) => styleOf(p, config.source) === style,
      );
      if (!mine.length) log(`extract: style ${style} not found in the source`);
      picked.push(...mine);
    }
    out = { scope: o.scope, selected: [], tree };
    log(
      `extract: ${handles.length} store products, ${styles.length} styles, ${handles.length - handles.filter((h) => styleOfHandle.test(h)).length} without a style (left alone)`,
    );
  } else if (o.scope === "all") {
    const r = await sampleTree(source, tree, o);
    picked = r.products;
    out = { scope: o.scope, selected: [], tree };
    log(`extract: ${picked.length} products from ${r.leaves} non-empty leaf categories`);
  } else {
    const chain = resolveScope(tree, o.scope).map((c) => c.id);
    picked = await source.listProducts(chain, { max: o.limit });
    out = { scope: o.scope, selected: chain, tree };
    log(`extract: ${picked.length} products in ${o.scope}`);
  }
  const products = await withSiblings(source, picked, config, log);
  if (products.length > picked.length)
    log(`extract: +${products.length - picked.length} colour siblings of picked models`);
  write(join(dir, "source", "categories.json"), out);
  writeJsonl(join(dir, "source", "products.jsonl"), products);
  return { products: products.length, picked: picked.length };
}
