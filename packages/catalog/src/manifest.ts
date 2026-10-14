/**
 * Durable state of what was written where. Each run appends to its own `manifest.jsonl`; every row
 * also goes to `index.jsonl` at the catalog root so a plan can learn what earlier runs created
 * without opening every run directory (and only for the store it is planning against).
 */

import { closeSync, mkdirSync, openSync, readFileSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import type { ManifestRow } from "./types.ts";
import { append, catalogRoot, readJsonl } from "./util.ts";

export const manifestFile = (dir: string) => join(dir, "manifest.jsonl");
const indexFile = (cwd?: string) => join(catalogRoot(cwd), "index.jsonl");

export type Recorder = (row: Omit<ManifestRow, "ts" | "run" | "store">) => void;

export function recorder(dir: string, run: string, store: string, cwd?: string): Recorder {
  return (r) => {
    const row: ManifestRow = { ts: new Date().toISOString(), run, store, ...r };
    append(manifestFile(dir), row);
    append(indexFile(cwd), row);
  };
}

/**
 * Per product key on this store: the latest live id and content hash any run recorded, and ids
 * still alive per key. A product deleted later (rollback, replaced) is not live.
 */
export function knownProducts(store: string, cwd?: string) {
  const rows = readJsonl<ManifestRow>(indexFile(cwd)).filter(
    (r) => r.store === store && r.type === "product",
  );
  const deleted = new Set(rows.filter((r) => r.action === "deleted").map((r) => r.id));
  const hashes = new Map<string, { id: number; hash: string }>();
  const live = new Map<string, number>();
  for (const r of rows) {
    if (!r.id || deleted.has(r.id) || !["created", "updated", "skipped"].includes(r.action))
      continue;
    live.set(r.key, r.id);
    if (r.hash) hashes.set(r.key, { id: r.id, hash: r.hash });
  }
  return { hashes, live };
}

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    // EPERM: exists, owned by someone else.
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};

/**
 * One writer per store. Two loads at once (or a load racing a rollback) each look products up by
 * handle before creating them, see nothing, and both create — the duplicates and orphans a killed
 * concurrent load left behind. A lock whose process is gone is taken over.
 */
export function acquireLock(store: string, run: string, cwd?: string): () => void {
  const file = join(catalogRoot(cwd), `store-${store}.lock`);
  mkdirSync(catalogRoot(cwd), { recursive: true });
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const fd = openSync(file, "wx");
      writeSync(fd, JSON.stringify({ pid: process.pid, run, since: new Date().toISOString() }));
      closeSync(fd);
      return () => rmSync(file, { force: true });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      let holder: { pid?: number; run?: string; since?: string } = {};
      try {
        holder = JSON.parse(readFileSync(file, "utf8"));
      } catch {}
      if (holder.pid && alive(holder.pid))
        throw new Error(
          `store ${store} is locked by run ${holder.run} (pid ${holder.pid}, since ${holder.since}); wait for it or stop it`,
        );
      rmSync(file, { force: true }); // stale: its process is gone
    }
  }
  throw new Error(`could not take the lock for store ${store}`);
}
