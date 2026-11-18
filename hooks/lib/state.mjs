// Shared by every hook: locate the active migration for a directory.
//
// "Active" = `.parity/migration.json` in the dir or any parent, with a `phase`
// that is not "done". Returns null on anything else — including unreadable
// JSON — so every caller keeps failing open.

import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { afterEmit } from "./halts.mjs";

export function findState(startDir) {
  let dir = startDir;
  while (dir && dir !== dirname(dir)) {
    const candidate = join(dir, ".parity", "migration.json");
    if (existsSync(candidate)) return candidate;
    dir = dirname(dir);
  }
  return null;
}

export function activeMigration(startDir) {
  const file = findState(startDir);
  if (!file) return null;
  try {
    const state = JSON.parse(readFileSync(file, "utf8"));
    return state.phase && state.phase !== "done" ? { file, state } : null;
  } catch {
    return null;
  }
}

// Same shape as `emitEvent` in packages/parity/src/events.ts — the cockpit
// tails this file. Never throws.
/**
 * `state.currentPage` is free text in real runs ("none — all 12 plan pages closed (/ajuda/* …"),
 * and the hub shows an event's `page` as a chip. Only a path is a page; anything else is no page.
 */
export const pagePath = (v) => (typeof v === "string" && /^\/\S*$/.test(v.trim()) ? v.trim() : undefined);

export function emit(parityDir, type, data = {}) {
  try {
    appendFileSync(
      join(parityDir, "events.jsonl"),
      `${JSON.stringify({ ts: new Date().toISOString(), type, ...data })}\n`,
    );
  } catch {
    /* an activity-log write must never break the hook that emitted it */
  }
  afterEmit(parityDir, type, data);
}

// Whether the resumer will go back in through the Conductor API (cloud
// workspaces) rather than `claude`. Shared so on-limit and the resumer agree:
// the Conductor path never reads CLAUDE_CODE_OAUTH_TOKEN, so token failover
// must stay out of its way.
export function conductorApplies(env, conductorSessionId) {
  return Boolean(
    conductorSessionId &&
      (env.CONDUCTOR_API_KEY || env.CONDUCTOR_API_TOKEN) &&
      env.CONDUCTOR_IS_LOCAL !== "1",
  );
}

// Write-then-rename: a reader (the detached resumer, the next hook) sees the
// old file or the new one, never the empty file a truncating write exposes.
export function writeJsonAtomic(file, data) {
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(data, null, 2)}\n`);
  renameSync(tmp, file);
}
