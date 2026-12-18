import { renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/**
 * Write migration.json through a temp file + rename in the same directory: a reader (hook, hub, the
 * next command) sees the old file or the new one, never half of it. The one place that does it, so
 * `parity state` and `parity golden` cannot disagree about how the state file is written.
 */
export function writeStateAtomic(parityDir: string, state: Record<string, unknown>): void {
  const path = join(parityDir, "migration.json");
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(tmp, path);
}
