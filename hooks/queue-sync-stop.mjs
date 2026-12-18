#!/usr/bin/env node
// Stop: reconcile the queue with GitHub every turn (`parity queue sync`, launched detached so the hook never waits on it),
// then say out loud any card whose PR this run saw merge but that still is not done
// (`queue-drift`, once per card+PR; the hub shows it). Silent when parity or gh is missing.

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { launchSync, mergeQueue, prNumbers, readOverlay, syncDue } from "./lib/queue-ops.mjs";
import { launchReap } from "./lib/reap.mjs";
import { activeMigration, emit } from "./lib/state.mjs";

function main() {
  const input = JSON.parse(readFileSync(0, "utf8"));
  const active = activeMigration(input.cwd || process.cwd());
  if (!active) return;
  const dir = dirname(active.file);
  // A sync that finished under a minute ago already asked GitHub (`pr-state.json`, written by the CLI);
  // another one this turn would only repeat it. Merged/closed PRs are never re-asked at all. A sync that keeps
  // failing waits longer each time (`syncDue`), so a dead gh is not started again every turn.
  const syncedAt = (() => { try { return Number(JSON.parse(readFileSync(join(dir, "pr-state.json"), "utf8")).syncedAt) || 0; } catch { return 0; } })();
  if (syncDue(dir, 60_000)) launchSync(dir);
  // The last turn before a pause is a stop too: servers and worktrees of PRs merged since the last agent stop go now,
  // not whenever the next agent happens to stop (a paused run held six servers for a day).
  launchReap(dir);

  const log = (() => { try { return readFileSync(join(dir, "events.jsonl"), "utf8").split("\n").slice(-3000); } catch { return []; } })()
    .map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  // Drift is "a sync that ran AFTER the merge still left the card open". Judged right after launching one
  // (or while it runs), the card has simply not been written yet, so a merge counts only once `syncedAt`
  // is later than its event.
  const mergedAt = new Map();
  for (const e of log) if (e.type === "pr-merged") mergedAt.set(Number(e.pr), Date.parse(e.ts));
  const merged = new Set(mergedAt.keys());
  const settled = (p) => syncedAt > mergedAt.get(p); // no ts (NaN) is false: unjudgeable, silent
  const told = new Set(log.filter((e) => e.type === "queue-drift").map((e) => `${e.card}#${e.pr}`));
  const state = JSON.parse(readFileSync(active.file, "utf8"));
  const queue = mergeQueue(state.queue, readOverlay(dir));
  const repo = typeof state.target?.repo === "string" ? state.target.repo : undefined;
  for (const o of Array.isArray(queue) ? queue : []) {
    if (!o || typeof o !== "object" || o.status === "done" || (o.status === "deferred" && o.reason)) continue;
    const ns = prNumbers(o.pr, repo);
    const card = String(o.id ?? o.title ?? o.card ?? "");
    for (const n of ns.filter((p) => merged.has(p))) {
      if (ns.every((p) => merged.has(p) && settled(p)) && !told.has(`${card}#${n}`)) emit(dir, "queue-drift", { card, pr: n });
    }
  }
}

try {
  main();
} catch {
  /* fail open */
}
process.exit(0);
