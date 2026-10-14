import { type Recorder, manifestFile } from "./manifest.ts";
import type { ManifestRow, Target } from "./types.ts";
import { readJsonl } from "./util.ts";

/**
 * What this run created and has not deleted yet, newest first — products before the categories
 * they sit in. Updated or reused items are never touched: they existed before the run.
 */
export function rollbackTargets(dir: string, store?: string): ManifestRow[] {
  // A run dir reused against another store must not delete that store's ids on this one.
  const rows = readJsonl<ManifestRow>(manifestFile(dir)).filter((r) => !store || r.store === store);
  const gone = new Set(rows.filter((r) => r.action === "deleted").map((r) => `${r.type}:${r.id}`));
  const seen = new Set<string>();
  return rows
    .filter((r) => r.action === "created" && r.id)
    .reverse()
    .filter((r) => {
      const k = `${r.type}:${r.id}`;
      if (gone.has(k) || seen.has(k)) return false;
      seen.add(k);
      return true;
    });
}

export async function rollback(
  dir: string,
  target: Target,
  record: Recorder,
  log: (m: string) => void = (m) => console.error(m),
): Promise<{ deleted: number; of: number }> {
  const todo = rollbackTargets(dir, target.storeId);
  let deleted = 0;
  for (const r of todo) {
    try {
      if (r.type === "product") await target.deleteProduct(r.id!);
      else await target.deleteCategory(r.id!);
      record({ type: r.type, key: r.key, action: "deleted", id: r.id });
      deleted++;
    } catch (e) {
      log(`rollback ${r.type} ${r.key}: ${(e as Error).message}`);
    }
  }
  return { deleted, of: todo.length };
}
