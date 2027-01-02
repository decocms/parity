/**
 * Where shared lessons live (#803), and which file of it belongs to this migration.
 *
 * The home is opt-in: `PARITY_LESSONS_HOME`, then `.parityrc.json` `lessonsHome` beside the
 * `.parity/` dir. With neither, every function here returns null and nothing is ever written
 * outside `.parity/` — a migration on a machine that never configured a home behaves exactly as
 * before. The home is meant to be a private checkout the team already keeps migration data in;
 * parity never commits or pushes it.
 */
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { inGitScope } from "../hub/org-git.ts";
import { loadParityRc } from "../ignore/parser.ts";
import { signedInOwner } from "../server/hub-config.ts";

/** Set by the hub on the `parity` commands a signed-in organization's loop starts (`parityProcess`). */
export const NO_SHARED_LESSONS = "PARITY_NO_SHARED_LESSONS";

/**
 * The home belongs to the machine and so to every organization on it. A migration of a signed-in one neither reads
 * nor writes it: asked here, below every door (a loop, `accept`, `plan verify`, `lesson promote`), so none forgets.
 * A hub file that cannot be read does not say whose it is, and that is a no too.
 */
export function ofAnOrganization(dir: string): boolean {
  if (inGitScope() || process.env[NO_SHARED_LESSONS]) return true;
  try {
    return signedInOwner(dir) !== null;
  } catch {
    return true;
  }
}

export function lessonsHome(dir: string): string | null {
  const env = process.env.PARITY_LESSONS_HOME?.trim();
  // The rc sits at the target root, one level above `.parity/`, which is where `--dir` points.
  const root = dirname(resolve(dir));
  const raw = env || loadParityRc(root).lessonsHome?.trim();
  if (!raw || ofAnOrganization(dir)) return null;
  const expanded = raw.replace(/^~(?=$|\/)/, homedir());
  return isAbsolute(expanded) ? expanded : resolve(root, expanded);
}

type MigrationState = {
  source?: { kind?: string };
  target?: { name?: string; repo?: string; dir?: string };
};

function readState(dir: string): MigrationState | null {
  try {
    return JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"));
  } catch {
    return null;
  }
}

const safe = (s: string) => s.toLowerCase().replace(/[^a-z0-9-]+/g, "-");

/**
 * The migration id stamped on everything it promotes. `migration.json` has no id or slug of its
 * own, and the fields that do identify it (`target.repo`, `source.prodUrl`) name the client, so the
 * id is a short hash of `target.repo` (the target dir when no repo is set yet): stable across
 * resumes, distinct per migration, and not a client name sitting in a shared file. It is a
 * pseudonym, not anonymity — a guessable repo name can be hashed and matched — which is fine for a
 * private home and is why `draft-knowledge` drops origins entirely.
 */
export function migrationOrigin(dir: string, state = readState(dir)): string {
  const key = state?.target?.repo || state?.target?.dir || resolve(dir);
  return `m-${createHash("sha256").update(key).digest("hex").slice(0, 10)}`;
}

/** `<source.kind>__<target.name>`, the name of a stack's file in the home; null before discovery recorded both. */
export function stackOf(dir: string, state = readState(dir)): string | null {
  const source = state?.source?.kind;
  const target = state?.target?.name;
  return source && target ? `${safe(source)}__${safe(target)}` : null;
}

/**
 * This migration's file in the shared home: `<home>/lessons/<source.kind>__<target.name>.json`.
 * Lessons are keyed by stack because a fix for a vtex-io → tanstack-deco port means nothing to a
 * faststore one. Null without a home, or before discovery has recorded both kinds.
 */
export function sharedStore(
  dir: string,
): { home: string; path: string; origin: string; stack: string } | null {
  const home = lessonsHome(dir);
  if (!home) return null;
  const state = readState(dir);
  const stack = stackOf(dir, state);
  if (!stack) return null;
  return {
    home,
    path: join(home, "lessons", `${stack}.json`),
    origin: migrationOrigin(dir, state),
    stack,
  };
}
