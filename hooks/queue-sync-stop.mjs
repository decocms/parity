#!/usr/bin/env node
// Stop: reconcile the queue with GitHub every turn (`parity queue sync`, bounded, best-effort),
// then say out loud any card whose PR this run saw merge but that still is not done
// (`queue-drift`, once per card+PR; the hub shows it). Silent when parity or gh is missing.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { activeMigration, emit } from "./lib/state.mjs";

function main() {
  const input = JSON.parse(readFileSync(0, "utf8"));
  const active = activeMigration(input.cwd || process.cwd());
  if (!active) return;
  const dir = dirname(active.file);
  spawnSync("parity", ["queue", "sync", "--dir", dir], { timeout: 20000, stdio: "ignore" });

  const log = (() => { try { return readFileSync(join(dir, "events.jsonl"), "utf8").split("\n").slice(-3000); } catch { return []; } })()
    .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  const merged = new Set(log.filter((e) => e.type === "pr-merged").map((e) => Number(e.pr)));
  const told = new Set(log.filter((e) => e.type === "queue-drift").map((e) => `${e.card}#${e.pr}`));
  const queue = JSON.parse(readFileSync(active.file, "utf8")).queue;
  for (const o of Array.isArray(queue) ? queue : []) {
    if (!o || typeof o !== "object" || o.status === "done" || (o.status === "deferred" && o.reason)) continue;
    const ns = (String(o.pr ?? "").match(/\d+/g) ?? []).map(Number);
    const card = String(o.id ?? o.title ?? o.card ?? "");
    for (const n of ns.filter((p) => merged.has(p))) {
      if (ns.every((p) => merged.has(p)) && !told.has(`${card}#${n}`)) emit(dir, "queue-drift", { card, pr: n });
    }
  }
}

try {
  main();
} catch {
  /* fail open */
}
process.exit(0);
