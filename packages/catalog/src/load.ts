/**
 * `load`: apply plan.json to the store. Every write is recorded in the run manifest the moment it
 * succeeds, so a crash loses at most the in-flight products and `--resume` picks up from there.
 */

import { join } from "node:path";
import type { Config } from "./config.ts";
import { type Recorder, manifestFile } from "./manifest.ts";
import type {
  ManifestRow,
  ModelCategory,
  ModelPayload,
  ModelProduct,
  ModelVariant,
  Plan,
  ProductPlan,
  Target,
  TargetProduct,
  TargetVariant,
} from "./types.ts";
import { readJson, readJsonl } from "./util.ts";

export type LoadOptions = {
  run: string;
  dryRun: boolean;
  resume: boolean;
  concurrency: number;
  keepReplaced: boolean;
  updateOnly: boolean;
  log?: (m: string) => void;
};

/** Ids a grouped product replaces that are still to delete. */
export const toDelete = (pl: { replaces?: number[] }, keep: boolean, gone: Set<number>) =>
  keep ? [] : (pl.replaces ?? []).filter((id) => !gone.has(id));

/**
 * Photo identity across source and target: the file stem up to the first "-". The source serves
 * `…/1234567040_01.jpg`; the target re-hosts it as `…/1234567040_01-<hash>-1024-1024.webp`.
 */
export const photoId = (src: string) =>
  (String(src).split("?")[0]!.split("/").pop() ?? "")
    .toLowerCase()
    .replace(/\.[a-z0-9]+$/, "")
    .split("-")[0]!;

const strip = (v: ModelVariant) => {
  const { imageSrc: _i, ...rest } = v;
  return rest;
};

const DEAD_IMAGE = /Remote image not found/;

/** Point each variant at its colour's image; image ids only exist once the images are uploaded. */
async function linkVariantImages(
  t: Target,
  id: number,
  idOfPhoto: Map<string, number>,
  variants: ModelVariant[],
  current: TargetVariant[],
) {
  const rows = current
    .map((cv) => {
      const src = variants.find((v) => v.sku === cv.sku)?.imageSrc;
      return { id: cv.id, image_id: src ? idOfPhoto.get(photoId(src)) : undefined };
    })
    .filter((x): x is { id: number; image_id: number } => !!x.image_id);
  if (rows.length) await t.patchVariants(id, rows);
}

/**
 * Make the store gallery match the model: upload what is missing FIRST, delete stale images only
 * after every upload succeeded — any failure throws with the old gallery intact. A gallery with
 * the same files in another order only gets position updates.
 */
export async function syncImages(
  t: Target,
  id: number,
  want: { src: string }[],
  variants: ModelVariant[],
) {
  const have = await t.listImages(id);
  const wantIds = new Set(want.map((w) => photoId(w.src)));
  const haveIds = new Set(have.map((h) => photoId(h.src)));
  const missing = want.filter((w) => !haveIds.has(photoId(w.src)));
  const stale = have.filter((h) => !wantIds.has(photoId(h.src)));
  if (!missing.length && !stale.length) {
    const order = [...have].sort((x, y) => x.position - y.position);
    for (const [i, w] of want.entries()) {
      const h = order.find((o) => photoId(o.src) === photoId(w.src))!;
      if (h.position !== i + 1) await t.updateImage(id, h.id, { position: i + 1 });
    }
    return;
  }
  const idOf = new Map(have.map((h) => [photoId(h.src), h.id]));
  for (const im of missing) {
    try {
      const r = await t.createImage(id, { src: im.src, position: want.indexOf(im) + 1 });
      idOf.set(photoId(im.src), r.id);
    } catch (e) {
      // Dead on the source CDN: skip it. Anything else aborts before a single delete.
      if (!DEAD_IMAGE.test((e as Error).message)) throw e;
    }
  }
  // Nothing wanted made it (empty model, every upload dead): never wipe the existing gallery.
  if (want.some((w) => idOf.get(photoId(w.src))))
    for (const h of stale) await t.deleteImage(id, h.id);
  await linkVariantImages(t, id, idOf, variants, await t.listVariants(id));
}

const norm = (x: unknown) =>
  String(x ?? "")
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .trim()
    .toLowerCase();
const num = (x: unknown) => (x == null || x === "" ? "" : Number(x).toFixed(2));

/**
 * Update an existing product. `updateOnly` (refreshing a live store) never sends product-level
 * fields — name, description, SEO, tags, published, categories — only variants (added or updated,
 * never deleted), prices, stock and images.
 */
export async function updateProduct(
  t: Target,
  id: number,
  p: Pick<ModelProduct, "payload">,
  categories: number[],
  updateOnly: boolean,
  locale: string,
) {
  const { variants, images, attributes: _a, ...fields } = p.payload as ModelPayload;
  if (!updateOnly) await t.updateProduct(id, { ...fields, categories });
  const valuesKey = (vals: Record<string, string>[] = []) =>
    vals.map((x) => norm(x[locale])).join("|");
  const cur = await t.listVariants(id);
  let firstErr: unknown;
  for (const v of variants) {
    // By SKU, then by option values: a store variant with the same colour/size but another (or no)
    // SKU is the same variant, and POSTing a second one fails.
    const e =
      cur.find((x) => x.sku === v.sku) ??
      cur.find((x) => valuesKey(x.values) === valuesKey(v.values));
    const same =
      e &&
      e.sku === v.sku &&
      num(e.price) === num(v.price) &&
      num(e.promotional_price) === num(v.promotional_price) &&
      (e.stock ?? null) === v.stock &&
      JSON.stringify(e.values?.map((x) => x[locale])) ===
        JSON.stringify(v.values.map((x) => x[locale]));
    if (same) continue;
    try {
      if (e) {
        await t.updateVariant(id, e.id, strip(v));
        e.sku = v.sku; // claimed: a later model variant must not match it again
      } else cur.push(await t.createVariant(id, strip(v)));
    } catch (err) {
      firstErr ??= err; // one bad variant must not skip the others or the image sync
    }
  }
  await syncImages(t, id, images, variants);
  if (firstErr) throw firstErr;
}

const isMine = (x: TargetProduct | undefined, key: string, tag: string, locale: string) =>
  !!x &&
  x.handle?.[locale] === key &&
  String(x.tags ?? "")
    .split(",")
    .map((s) => s.trim())
    .includes(tag);

/** POST with images; a dead source image makes the target answer 422 and create nothing, so drop exactly that image and retry. */
async function createWithImages(t: Target, p: ModelProduct, categories: number[]) {
  let images = p.payload.images;
  for (let attempt = 0; ; attempt++) {
    try {
      const body = { ...p.payload, variants: p.payload.variants.map(strip), images, categories };
      return { created: await t.createProduct(body), images };
    } catch (e) {
      const msg = (e as Error).message;
      const at = /images\[(\d+)\]\.src/.exec(msg)?.[1];
      const bad =
        /Remote image not found: (\S+?)["\\]/.exec(msg)?.[1] ??
        (at ? images[Number(at)]?.src : undefined);
      if (!bad || attempt >= 5) throw e;
      images = images.filter((i) => i.src !== bad).map((i, n) => ({ ...i, position: n + 1 }));
    }
  }
}

export type LoadResult = { tally: Record<string, number>; failures: Record<string, number> };

export async function load(
  dir: string,
  target: Target | undefined,
  config: Config,
  o: LoadOptions,
  record: Recorder,
): Promise<LoadResult> {
  const log = o.log ?? ((m: string) => console.error(m));
  const L = config.target.locale;
  const tag = `${config.target.tagPrefix}${o.run}`;
  const cats = readJson<ModelCategory[]>(join(dir, "model", "categories.json"));
  const products = readJsonl<ModelProduct>(join(dir, "model", "products.jsonl"));
  const plan = readJson<Plan>(join(dir, "plan.json"));
  const planCat = new Map(plan.categories.map((c) => [c.path, c]));
  const planProd = new Map(plan.products.map((p) => [p.key, p]));
  const rows = readJsonl<ManifestRow>(manifestFile(dir));
  // The latest row per key decides: a key whose last row is `failed` is retried by --resume.
  const latest = new Map(rows.map((r) => [`${r.type}:${r.key}`, r]));
  const done = new Map([...latest].filter(([, r]) => r.action !== "failed"));
  // plan.json is static: ids an earlier pass already deleted would otherwise be replayed as 404s.
  const gone = new Set(rows.filter((r) => r.action === "deleted").map((r) => r.id!));
  const tally: Record<string, number> = {};
  const failures: Record<string, number> = {};
  const rec: Recorder = (r) => {
    record(r);
    tally[`${r.type}:${r.action}`] = (tally[`${r.type}:${r.action}`] ?? 0) + 1;
    if (r.action === "failed") {
      const reason = (r.error ?? "")
        .replace(/^\w+ \S+: /, "")
        .replace(/\d{4,}/g, "N")
        .slice(0, 120);
      failures[reason] = (failures[reason] ?? 0) + 1;
    }
  };
  if (o.dryRun) {
    for (const c of o.updateOnly ? [] : cats)
      log(`[dry] category ${planCat.get(c.path)?.action} ${c.path}`);
    for (const p of products) log(`[dry] product ${planProd.get(p.key)?.action} ${p.key}`);
    const count: Record<string, number> = {};
    for (const p of plan.products)
      count[`product:${p.action}`] = (count[`product:${p.action}`] ?? 0) + 1;
    for (const c of plan.categories)
      count[`category:${c.action}`] = (count[`category:${c.action}`] ?? 0) + 1;
    return { tally: count, failures };
  }
  if (!target) throw new Error("load without --dry-run needs a target");
  if (plan.store !== target.storeId)
    throw new Error(
      `plan.json was made against store ${plan.store}, not ${target.storeId}; re-run plan`,
    );

  // Categories: sequential, parents first, abort on the first failure (children would dangle).
  const catId = new Map<string, number>();
  for (const c of o.updateOnly ? [] : cats) {
    const pl = planCat.get(c.path)!;
    const prior = done.get(`category:${c.path}`);
    if (o.resume && prior?.id) {
      catId.set(c.path, prior.id);
      continue;
    }
    try {
      const body = {
        name: c.name,
        handle: { [L]: pl.handle },
        seo_title: c.seo_title,
        seo_description: c.seo_description,
        ...(c.parentPath ? { parent: catId.get(c.parentPath) } : {}),
      };
      let id = pl.id;
      if (pl.action === "create") id = (await target.createCategory(body)).id;
      else if (pl.action === "update") await target.updateCategory(id!, body);
      catId.set(c.path, id!);
      rec({
        type: "category",
        key: c.path,
        action: pl.action === "create" ? "created" : pl.action === "update" ? "updated" : "reused",
        id,
      });
    } catch (e) {
      rec({ type: "category", key: c.path, action: "failed", error: (e as Error).message });
      throw new Error(`category ${c.path} failed, aborting: ${(e as Error).message}`);
    }
  }

  const deleteReplaced = async (pl: ProductPlan, key: string) => {
    for (const old of toDelete(pl, o.keepReplaced || o.updateOnly, gone)) {
      await target.deleteProduct(old);
      gone.add(old);
      rec({ type: "product", key: `replaced-by:${key}`, action: "deleted", id: old });
    }
  };

  const one = async (p: ModelProduct, pl: ProductPlan) => {
    if (pl.action === "missing") return;
    if (pl.action === "attach") {
      const cur = await target.getProduct(pl.id!);
      const have = (cur.categories ?? []).map((c) => (typeof c === "number" ? c : c.id));
      const want = [
        ...new Set([
          ...have,
          ...p.categoryPaths.map((x) => catId.get(x)).filter((x): x is number => !!x),
        ]),
      ];
      if (want.length !== have.length) await target.updateProduct(pl.id!, { categories: want });
      // No hash: the collection model must not claim the product's content.
      rec({ type: "product", key: p.key, action: "skipped", id: pl.id });
      return;
    }
    if (pl.action === "skip" || pl.action === "cleanup") {
      await deleteReplaced(pl, p.key);
      rec({ type: "product", key: p.key, action: "skipped", id: pl.id, hash: p.hash });
      return;
    }
    const categories = p.categoryPaths.map((x) => catId.get(x)).filter((x): x is number => !!x);
    if (pl.action === "update") {
      await updateProduct(target, pl.id!, p, categories, o.updateOnly, L);
      rec({ type: "product", key: p.key, action: "updated", id: pl.id, hash: p.hash });
    } else {
      // GET by handle before every POST: a crashed or concurrent earlier load may have created it
      // since the plan was made. Ours (tagged with this run) is adopted; anyone else's is not
      // overwritten — re-plan to decide.
      const existing = await target.findProductByHandle(p.key);
      if (existing && !isMine(existing, p.key, tag, L))
        throw new Error(
          `handle ${p.key} appeared on the store after plan (id ${existing.id}); re-run plan`,
        );
      if (existing)
        rec({ type: "product", key: p.key, action: "created", id: existing.id, hash: p.hash });
      else {
        let r: Awaited<ReturnType<typeof createWithImages>>;
        try {
          r = await createWithImages(target, p, categories);
        } catch (e) {
          // The POST is not retried, but a 5xx or a dropped connection can still have created it
          // (image downloads make creates slow): adopt it if it is ours instead of orphaning it.
          const found = await target.findProductByHandle(p.key).catch(() => undefined);
          if (!isMine(found, p.key, tag, L)) throw e;
          rec({ type: "product", key: p.key, action: "created", id: found!.id, hash: p.hash });
          await deleteReplaced(pl, p.key);
          return;
        }
        const { created, images } = r;
        rec({ type: "product", key: p.key, action: "created", id: created.id, hash: p.hash });
        const idOf = new Map(
          [...(created.images ?? [])]
            .sort((a, b) => a.position - b.position)
            .map((im, i) => [photoId(images[i]?.src ?? im.src), im.id] as const),
        );
        await linkVariantImages(
          target,
          created.id,
          idOf,
          p.payload.variants,
          created.variants ?? [],
        );
      }
    }
    // Only now that the grouped product exists.
    await deleteReplaced(pl, p.key);
  };

  let n = 0;
  const t0 = Date.now();
  const queue = [...products];
  const worker = async () => {
    for (let p = queue.shift(); p; p = queue.shift()) {
      n++;
      const pl = planProd.get(p.key)!;
      // --resume must not skip a product whose replaced ids are still to delete.
      if (
        o.resume &&
        done.has(`product:${p.key}`) &&
        toDelete(pl, o.keepReplaced || o.updateOnly, gone).length === 0
      )
        continue;
      try {
        await one(p, pl);
      } catch (e) {
        // Recorded as failed even when a "created" row precedes it (image linking or a replaced
        // delete failed afterwards): --resume retries it, and finds the product by handle.
        rec({ type: "product", key: p.key, action: "failed", error: (e as Error).message });
      }
      if (n % 25 === 0)
        log(`load: ${n}/${products.length} (${Math.round((Date.now() - t0) / 1000)}s)`);
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, o.concurrency) }, worker));
  return { tally, failures };
}
