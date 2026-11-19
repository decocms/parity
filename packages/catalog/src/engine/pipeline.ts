import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { CatalogMeta, Category, Divergence, Product } from "../model.ts";
import type { Action, Catalog, Ctx, Entity, Id, Op, Source, Target } from "../modules.ts";
import { acquireLock } from "./lock.ts";
import {
  append,
  catalogRoot,
  countBy,
  pool,
  readJson,
  readJsonl,
  write,
  writeJsonl,
} from "./io.ts";

export type ManifestRow = {
  ts: string;
  store: string;
  type: string;
  key: string;
  level: number;
  action: "created" | "updated" | "skipped" | "failed" | "deleted";
  id?: Id;
  hash?: string;
  commerceHash?: string;
  error?: string;
};

const canonical = (dir: string) => join(dir, "canonical");
const manifestOf = (ctx: Ctx) => join(ctx.home, "manifest.jsonl");
const k = (type: string, key: string) => `${type}:${key}`;
const same = (a: Id | undefined, b: Id | undefined) => a != null && b != null && String(a) === String(b);

export async function extract(source: Source, ctx: Ctx) {
  await source.extract(ctx);
}

/** Source raw files → `canonical/` (the only files a target ever reads). */
export async function transform(source: Source, ctx: Ctx) {
  const { catalog, divergences } = await source.toCanonical(ctx);
  // an empty catalog would plan "nothing to do", which reads exactly like "already in sync"
  if (!catalog.products.length) throw new Error(`transform: ${source.name} produced no product`);
  const dir = canonical(ctx.dir);
  write(join(dir, "meta.json"), catalog.meta);
  write(join(dir, "categories.json"), catalog.categories);
  writeJsonl(join(dir, "products.jsonl"), catalog.products);
  writeJsonl(join(dir, "divergences.jsonl"), divergences);
  console.log(
    `transform: ${catalog.products.length} products, ${catalog.categories.length} categories (${catalog.meta.mode}), divergences`,
    countBy(divergences, (d) => d.kind),
  );
}

export function readCatalog(dir: string): Catalog {
  const c = canonical(dir);
  if (!existsSync(join(c, "meta.json")))
    throw new Error(`no canonical catalog in ${c}: run extract + transform first`);
  return {
    meta: readJson<CatalogMeta>(join(c, "meta.json")),
    categories: readJson<Category[]>(join(c, "categories.json")),
    products: readJsonl<Product>(join(c, "products.jsonl")),
  };
}

/** Every run's manifest for this target and store: the latest good row per record, and the ids still alive. */
function known(target: string, store: string) {
  const rows: ManifestRow[] = [];
  const root = catalogRoot();
  for (const run of existsSync(root) ? readdirSync(root).sort() : [])
    rows.push(...readJsonl<ManifestRow>(join(root, run, "target", target, "manifest.jsonl")));
  const mine = rows.filter((r) => r.store === store);
  const deleted = new Set(mine.filter((r) => r.action === "deleted").map((r) => `${r.type}:${r.id}`));
  const latest = new Map<string, ManifestRow>();
  const live = new Map<string, Id>();
  for (const r of mine) {
    if (r.id == null || deleted.has(`${r.type}:${r.id}`)) continue;
    if (!["created", "updated", "skipped"].includes(r.action)) continue;
    live.set(k(r.type, r.key), r.id);
    if (r.hash) latest.set(k(r.type, r.key), r);
  }
  return { latest, live };
}

/**
 * The convergence rule. A record is `skip` only when the store holds the very id this tool last
 * wrote AND the content hash it wrote then: a record edited or recreated by anyone else is updated,
 * never assumed in sync. Hashes live in the manifest, not on the record, so nothing merchant-visible
 * carries them.
 */
function decide(
  e: Entity,
  latest: Map<string, ManifestRow>,
  live: Map<string, Id>,
): Op {
  const supersededIds = [
    ...new Set(
      (e.supersedes ?? [])
        .map((s) => live.get(k(e.type, s)))
        .filter((id): id is Id => id != null && !same(id, e.id)),
    ),
  ];
  const last = latest.get(k(e.type, e.key));
  let action: Action;
  if (e.attach) action = e.id == null ? "create" : "attach";
  else if (e.id == null) action = "create";
  else if (last && same(last.id, e.id) && last.hash === e.hash)
    action =
      last.commerceHash !== e.commerceHash ? "update-commerce" : supersededIds.length ? "cleanup" : "skip";
  else action = "update";
  return { ...e, action, supersededIds };
}

export async function plan(target: Target, ctx: Ctx) {
  const session = target.open(ctx);
  const catalog = readCatalog(ctx.dir);
  const divergences: Divergence[] = [];
  const entities = await session.prepare(catalog, (d) => divergences.push(d));
  const { latest, live } = known(target.name, session.store);
  const ops = entities.map((e) => decide(e, latest, live));
  const summary = {
    store: session.store,
    mode: catalog.meta.mode,
    ops: countBy(ops, (o) => `${o.type}:${o.action}`),
    superseded: ops.reduce((n, o) => n + o.supersededIds.length, 0),
    writes: ops.filter((o) => o.action !== "skip").length,
    divergences: countBy(divergences, (d) => d.kind),
  };
  writeJsonl(join(ctx.home, "plan.jsonl"), ops);
  writeJsonl(join(ctx.home, "divergences.jsonl"), divergences);
  write(join(ctx.home, "plan.json"), summary);
  console.log("plan:", JSON.stringify(summary), session.stats?.() ?? "");
}

/** Applies the plan level by level. Without `ctx.yes` it only prints. Returns the number of failed records. */
export async function load(target: Target, ctx: Ctx & { keepSuperseded: boolean }): Promise<number> {
  const planFile = join(ctx.home, "plan.jsonl");
  if (!existsSync(planFile)) throw new Error(`no plan in ${ctx.home}: run plan first`);
  const ops = readJsonl<Op>(planFile);
  const session = target.open(ctx);
  if (!ctx.yes) return applyPlan(target, session, ops, ctx);
  assertPlanStore(ctx, session.store);
  const release = acquireLock(target.name, session.store);
  try {
    return await applyPlan(target, session, ops, ctx);
  } finally {
    release();
  }
}

/**
 * The plan was computed against one store; writing it to another is how a catalog lands in the wrong
 * shop. `plan.json` records the store the plan read, so a changed `--to-store` fails before any write.
 */
function assertPlanStore(ctx: Ctx, store: string) {
  const file = join(ctx.home, "plan.json");
  if (!existsSync(file)) throw new Error(`no plan.json in ${ctx.home}: run plan again, it records the store the plan was made for`);
  const planned = readJson<{ store?: string }>(file).store;
  if (planned !== store)
    throw new Error(`refusing to write: the plan was made for store ${planned ?? "(unknown)"}, but this run targets ${store}. Re-run plan against ${store}.`);
}

async function applyPlan(
  target: Target,
  session: ReturnType<Target["open"]>,
  ops: Op[],
  ctx: Ctx & { keepSuperseded: boolean },
): Promise<number> {
  const rows = readJsonl<ManifestRow>(manifestOf(ctx));
  const done = new Map(rows.filter((r) => r.action !== "failed").map((r) => [k(r.type, r.key), r]));
  // ids deleted by an earlier pass: the plan is static, so a re-run would replay them as 404s
  const gone = new Set(rows.filter((r) => r.action === "deleted").map((r) => String(r.id)));
  const ids = new Map<string, Id>();
  for (const o of ops) if (o.id != null) ids.set(k(o.type, o.key), o.id);
  for (const [key, r] of done) if (r.id != null) ids.set(key, r.id);
  const resolve = (type: string, key: string) => ids.get(k(type, key));
  const record = (r: Omit<ManifestRow, "ts" | "store">) =>
    append(manifestOf(ctx), { ts: new Date().toISOString(), store: session.store, ...r });

  const tally: Record<string, number> = {};
  const failures: Record<string, number> = {};
  const t0 = Date.now();
  let failed = 0;
  let n = 0;
  const levels = [...new Set(ops.map((o) => o.level))].sort((a, b) => a - b);
  for (const level of levels) {
    const batch = ops.filter((o) => o.level === level);
    let levelFailed = 0;
    await pool(batch, ctx.concurrency, async (op) => {
      n++;
      const key = k(op.type, op.key);
      const pending = ctx.keepSuperseded ? [] : op.supersededIds.filter((id) => !gone.has(String(id)));
      // --resume must not skip a record whose superseded deletions are still pending
      if (ctx.resume && done.has(key) && !pending.length) return;
      if (!ctx.yes) {
        console.log(`[dry] ${op.type} ${op.action} ${op.key}${pending.length ? ` (+${pending.length} superseded)` : ""}`);
        return;
      }
      const note = (action: ManifestRow["action"], id?: Id, error?: string) => {
        const hashes =
          action === "created" || action === "updated" || (action === "skipped" && op.action !== "attach")
            ? { hash: op.hash, commerceHash: op.commerceHash }
            : {};
        record({ type: op.type, key: op.key, level: op.level, action, id, error, ...hashes });
        tally[`${op.type}:${action}`] = (tally[`${op.type}:${action}`] ?? 0) + 1;
      };
      try {
        let id = op.id;
        if (op.action !== "skip" && op.action !== "cleanup") id = await session.apply(op, resolve);
        ids.set(key, id!);
        note(op.action === "create" ? "created" : ["update", "update-commerce"].includes(op.action) ? "updated" : "skipped", id);
        // superseded records go only once their replacement exists
        for (const old of pending) {
          await session.remove(op.type, old);
          gone.add(String(old));
          record({ type: op.type, key: `superseded-by:${op.key}`, level: op.level, action: "deleted", id: old });
        }
      } catch (e) {
        const message = (e as Error).message;
        // a 5xx on create can still have created the record: adopt it instead of orphaning it
        const found = op.action === "create" ? await session.find?.(op).catch(() => undefined) : undefined;
        if (found != null) {
          ids.set(key, found);
          note("created", found);
          return;
        }
        note("failed", undefined, message);
        failed++;
        levelFailed++;
        const reason = message.replace(/^\w+ \S+: /, "").replace(/\d{4,}/g, "N").slice(0, 120);
        failures[reason] = (failures[reason] ?? 0) + 1;
      }
      if (n % 25 === 0) console.log(`load: ${n}/${ops.length} (${Math.round((Date.now() - t0) / 1000)}s)`);
    });
    // records above depend on this level (a product on its categories): stop rather than cascade
    if (levelFailed && level !== levels[levels.length - 1])
      throw new Error(`load: ${levelFailed} records failed at level ${level}; fix them and re-run with --resume`);
  }
  if (!ctx.yes) {
    console.log("load: dry run — nothing written. Pass --yes to write.");
    return 0;
  }
  console.log("load:", tally, "failures:", failures, session.stats?.() ?? "", `${Math.round((Date.now() - t0) / 1000)}s`);
  return failed;
}

/**
 * Reads a sample of loaded records back, then (with --storefront) requests PDPs on the candidate.
 * False on any mismatch — and when nothing was loaded, because a check over zero records is not a pass.
 */
export async function verify(target: Target, ctx: Ctx): Promise<boolean> {
  const session = target.open(ctx);
  const ops = readJsonl<Op>(join(ctx.home, "plan.jsonl"));
  const latest = new Map<string, ManifestRow>();
  for (const r of readJsonl<ManifestRow>(manifestOf(ctx)))
    if (r.action !== "failed" && r.action !== "deleted") latest.set(k(r.type, r.key), r);
  const loaded = ops.filter((o) => latest.get(k(o.type, o.key))?.id != null);
  if (!loaded.length) {
    console.error(`verify: nothing from run "${ctx.run}" is in the store — nothing to compare`);
    return false;
  }
  const sample: Op[] = [];
  for (const type of new Set(loaded.map((o) => o.type))) {
    const of = loaded.filter((o) => o.type === type);
    const step = Math.max(1, Math.floor(of.length / 30));
    sample.push(...of.filter((_, i) => i % step === 0).slice(0, 30));
  }
  const mismatches: { type: string; key: string; diff: string[] }[] = [];
  for (const op of sample) {
    const diff = await session.check(op, latest.get(k(op.type, op.key))!.id!);
    if (diff.length) mismatches.push({ type: op.type, key: op.key, diff });
  }
  let storefront: unknown = "skipped: no --storefront";
  let pdpOk = true;
  if (ctx.storefront && session.productPath) {
    const top = Math.max(...loaded.map((o) => o.level));
    const products = loaded.filter((o) => o.level === top);
    const step = Math.max(1, Math.floor(products.length / 10));
    const base = ctx.storefront.replace(/\/$/, "");
    const pdp = [];
    for (const p of products.filter((_, i) => i % step === 0).slice(0, 10)) {
      const path = session.productPath(p.key);
      const res = await fetch(base + path, {
        headers: { "User-Agent": "decocms-catalog" },
        signal: AbortSignal.timeout(60_000),
      }).catch(() => null);
      pdp.push({ path, status: res?.status ?? 0 });
    }
    pdpOk = pdp.every((x) => x.status === 200);
    storefront = { pdpChecked: pdp.length, pdp200: pdp.filter((x) => x.status === 200).length, pdp };
  }
  const out = {
    loaded: countBy(loaded, (o) => o.type),
    planned: countBy(ops, (o) => o.type),
    sample: { checked: sample.length, mismatches },
    storefront,
  };
  write(join(ctx.home, "verify.json"), out);
  console.log(JSON.stringify(out, null, 1));
  return !mismatches.length && pdpOk;
}

/** Deletes only what this run's manifest marks `created`, highest level first. Without `ctx.yes` it only lists. */
export async function rollback(target: Target, ctx: Ctx): Promise<number> {
  const rows = readJsonl<ManifestRow>(manifestOf(ctx));
  const gone = new Set(rows.filter((r) => r.action === "deleted").map((r) => `${r.type}:${r.id}`));
  const created = rows
    .map((r, i) => ({ r, i }))
    .filter(({ r }) => r.action === "created" && r.id != null && !gone.has(`${r.type}:${r.id}`))
    .sort((a, b) => b.r.level - a.r.level || b.i - a.i)
    .map(({ r }) => r);
  if (!ctx.yes) {
    for (const r of created) console.log(`[dry] delete ${r.type} ${r.key} (${r.id})`);
    console.log(`rollback: dry run — ${created.length} records would be deleted. Pass --yes to delete.`);
    return 0;
  }
  const session = target.open(ctx);
  const other = created.find((r) => r.store !== session.store);
  if (other)
    throw new Error(`refusing to delete: this run created records in store ${other.store}, but this run targets ${session.store}`);
  const release = acquireLock(target.name, session.store);
  let ok = 0;
  try {
    for (const r of created) {
      try {
        await session.remove(r.type, r.id!);
        append(manifestOf(ctx), { ts: new Date().toISOString(), store: session.store, type: r.type, key: r.key, level: r.level, action: "deleted", id: r.id });
        ok++;
      } catch (e) {
        console.error(`rollback ${r.type} ${r.key}: ${(e as Error).message}`);
      }
    }
  } finally {
    release();
  }
  console.log(`rollback: deleted ${ok}/${created.length}`);
  return created.length - ok;
}
