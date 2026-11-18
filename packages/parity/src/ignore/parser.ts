import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ParityIgnore, ParityRc } from "../types/schema.ts";

/**
 * Load `.parityrc.json` from the given cwd. Returns defaults if absent.
 */
export function loadParityRc(cwd: string = process.cwd()): ParityRc {
  return withMigrationTarget(readRc(cwd), cwd);
}

function readRc(cwd: string): ParityRc {
  const path = join(cwd, ".parityrc.json");
  if (!existsSync(path)) return ParityRc.parse({});
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    return ParityRc.parse(raw);
  } catch (err) {
    console.warn(`[parity] failed to parse ${path}: ${(err as Error).message}`);
    return ParityRc.parse({});
  }
}

/** The run's target, when a migration is in flight in this checkout: `login-flow` is target-aware. */
function withMigrationTarget(rc: ParityRc, cwd: string): ParityRc {
  if (rc.login?.target) return rc;
  try {
    const state = JSON.parse(readFileSync(join(cwd, ".parity", "migration.json"), "utf8"));
    if (typeof state.platform === "string") return { ...rc, login: { ...rc.login, target: state.platform } };
  } catch {
    /* no migration here: the target stays unknown, and unknown is never "expected" */
  }
  return rc;
}

/**
 * Load `.parityignore` from the given cwd. Returns defaults if absent.
 * Accepts either JSON (preferred) or — when extension is `.parityignore` — JSON content.
 */
export function loadParityIgnore(cwd: string = process.cwd()): ParityIgnore {
  const path = join(cwd, ".parityignore");
  if (!existsSync(path)) return ParityIgnore.parse({});
  try {
    const raw = JSON.parse(readFileSync(path, "utf8"));
    // accept legacy keys without prefix conversion: assume same shape
    return ParityIgnore.parse(raw);
  } catch (err) {
    console.warn(`[parity] failed to parse ${path}: ${(err as Error).message}`);
    return ParityIgnore.parse({});
  }
}
