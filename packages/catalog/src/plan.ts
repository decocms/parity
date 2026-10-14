/**
 * `plan`: compare the model with the target store and decide, per category and product, what load
 * will do. Read-only against the store. The plan is a file so a human can read it before `--yes`.
 */

import { join } from "node:path";
import type { Config } from "./config.ts";
import { knownProducts } from "./manifest.ts";
import type {
  CategoryPlan,
  ModelCategory,
  ModelProduct,
  Plan,
  ProductPlan,
  SourceCategories,
  Target,
  TargetCategory,
} from "./types.ts";
import { readJson, readJsonl, write } from "./util.ts";

export type PlanOptions = { updateOnly: boolean; rate: number };

const fill = (template: string, vars: Record<string, string>) =>
  template.replace(/\{(\w+)\}/g, (_, k: string) => vars[k] ?? "");

/**
 * Category handles are unique store-wide on the target, so `men/tees` and `women/tees` cannot both
 * be `tees`: a taken handle becomes `<parent handle>-<handle>` (root: `vtex-<handle>`), then `-2`,
 * `-3`… A category already under the same parent with the same name is ours from an earlier run,
 * whatever handle it ended up with.
 */
export function planCategories(
  cats: ModelCategory[],
  store: TargetCategory[],
  locale: string,
): CategoryPlan[] {
  const byId = new Map(store.map((c) => [c.id, c]));
  const pathOf = (c: TargetCategory): string => {
    const parent = c.parent ? byId.get(c.parent) : undefined;
    return (parent ? `${pathOf(parent)}/` : "") + (c.handle[locale] ?? "");
  };
  const existing = new Map(store.map((c) => [pathOf(c), c]));
  const taken = new Set(store.map((c) => c.handle[locale] ?? ""));
  const eff = new Map<string, { path: string; handle: string; id?: number }>();
  return cats.map((c) => {
    const parent = c.parentPath ? eff.get(c.parentPath) : undefined;
    const own = c.handle[locale] ?? "";
    const prefixed = `${parent ? parent.handle : "vtex"}-${own}`;
    const under = (h: string) => (parent ? `${parent.path}/` : "") + h;
    // A parent that is still to be created has no children on the store yet.
    const sameName =
      parent && parent.id === undefined
        ? undefined
        : store.find(
            (x) => (x.parent || 0) === (parent?.id ?? 0) && x.name[locale] === c.name[locale],
          );
    let handle =
      sameName?.handle[locale] ??
      [own, prefixed].find((h) => existing.has(under(h))) ??
      [own, prefixed].find((h) => !taken.has(h));
    for (let i = 2; !handle; i++) if (!taken.has(`${prefixed}-${i}`)) handle = `${prefixed}-${i}`;
    taken.add(handle);
    const effPath = under(handle);
    const e = sameName ?? existing.get(effPath);
    eff.set(c.path, { path: effPath, handle, id: e?.id });
    const same =
      e &&
      e.name[locale] === c.name[locale] &&
      (e.seo_title?.[locale] ?? "") === c.seo_title[locale] &&
      (e.seo_description?.[locale] ?? "") === c.seo_description[locale];
    return {
      path: c.path,
      effPath,
      handle,
      action: !e ? "create" : same ? "skip" : "update",
      id: e?.id,
    };
  });
}

export async function planCatalog(
  model: { categories: ModelCategory[]; products: ModelProduct[]; scope: string },
  target: Target,
  config: Config,
  o: PlanOptions,
  cwd?: string,
): Promise<Plan> {
  const L = config.target.locale;
  const categories = planCategories(model.categories, await target.listCategories(), L);
  const { hashes, live } = knownProducts(target.storeId, cwd);
  const collections = model.scope === "collections";
  const products: ProductPlan[] = [];
  for (const p of model.products) {
    // Looked up by handle, not trusted from the manifest: the store is the truth, the manifest
    // only says whether the content there is ours and current.
    const e = await target.findProductByHandle(p.key);
    if (o.updateOnly && !e) {
      products.push({ key: p.key, action: "missing", replaces: [] });
      continue;
    }
    if (collections && !o.updateOnly) {
      // Existing products only get the collection categories attached; content untouched.
      products.push({ key: p.key, action: e ? "attach" : "create", id: e?.id, replaces: [] });
      continue;
    }
    const k = hashes.get(p.key);
    const sameHash = !!e && k?.hash === p.hash && k.id === e.id;
    // Per-colour products of earlier runs this grouped product replaces. Update-only never deletes.
    const replaces = o.updateOnly
      ? []
      : [
          ...new Set(
            p.members.map((m) => live.get(m)).filter((id): id is number => !!id && id !== e?.id),
          ),
        ];
    products.push({
      key: p.key,
      action: !e ? "create" : sameHash ? (replaces.length ? "cleanup" : "skip") : "update",
      id: e?.id,
      replaces,
    });
  }
  const count = (rows: { action: string }[]) =>
    rows.reduce<Record<string, number>>((a, r) => {
      a[r.action] = (a[r.action] ?? 0) + 1;
      return a;
    }, {});
  const perCategory: Record<string, number> = {};
  for (const p of model.products)
    for (const c of p.categoryPaths) perCategory[c] = (perCategory[c] ?? 0) + 1;
  const leaves = model.categories.filter(
    (c) => !model.categories.some((x) => x.parentPath === c.path),
  );
  const writes =
    categories.filter((c) => c.action !== "skip").length +
    products.filter((p) => !["skip", "missing"].includes(p.action)).length;
  return {
    store: target.storeId,
    scope: model.scope,
    summary: {
      handleCollisions: categories
        .filter((c) => c.path !== c.effPath)
        .map((c) => `${c.path} -> ${c.effPath}`),
      categories: count(categories),
      products: count(products),
      leaves: leaves.length,
      leavesWithoutPagination: leaves.filter(
        (l) => (perCategory[l.path] ?? 0) <= config.target.plpPageSize,
      ).length,
      // Lower bound: one request per write at the configured rate; creates with images take longer.
      estimatedLoadMinutes: Math.round((writes / o.rate / 60) * 10) / 10,
    },
    categories,
    products,
  };
}

/** `plan` phase: model/ + the store → plan.json and the URL maps a storefront needs. */
export async function plan(
  dir: string,
  target: Target,
  config: Config,
  o: PlanOptions,
  cwd?: string,
): Promise<Plan> {
  const categories = readJson<ModelCategory[]>(join(dir, "model", "categories.json"));
  const products = readJsonl<ModelProduct>(join(dir, "model", "products.jsonl"));
  const src = readJson<SourceCategories>(join(dir, "source", "categories.json"));
  const p = await planCatalog({ categories, products, scope: src.scope }, target, config, o, cwd);
  const t = config.target;
  write(join(dir, "plan.json"), p);
  // Source path → target path/id; handles differ where they collided, so a storefront resolver needs this.
  write(
    join(dir, "catalog-aliases.json"),
    p.categories.map((c) => ({
      sourcePath: c.path,
      targetPath: c.effPath,
      id: c.id ?? null,
      handleCollision: c.path !== c.effPath,
    })),
  );
  write(join(dir, "redirects.json"), [
    ...products.flatMap((m) =>
      m.legacy.map((l) => ({ from: `/${l}/p`, to: fill(t.productPath, { handle: m.key }) })),
    ),
    ...p.categories.map((c) => ({
      from: `/${c.path}`,
      to: fill(t.categoryPath, { path: c.effPath }),
    })),
  ]);
  if (src.collections) {
    const perCategory: Record<string, number> = {};
    for (const m of products)
      for (const c of m.categoryPaths) perCategory[c] = (perCategory[c] ?? 0) + 1;
    write(
      join(dir, "collections-map.json"),
      Object.fromEntries(
        src.collections.map((c) => {
          const cp = p.categories.find((x) => x.path === c.path);
          return [
            `/${c.path}`,
            {
              storefront: fill(t.categoryPath, { path: cp?.effPath ?? c.path }),
              name: c.name,
              products: perCategory[c.path] ?? 0,
              categoryId: cp?.id ?? null,
            },
          ];
        }),
      ),
    );
  }
  return p;
}
