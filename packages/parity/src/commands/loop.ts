import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * `parity loop state` — what the autonomy Stop hook recorded in loop.json, read from the
 * SAME file the hook writes: the one next to the nearest `.parity/migration.json` walking
 * up from `--dir` (the hook resolves it the same way from its cwd). The orchestrator used to
 * read `<target.dir>/.parity/loop.json`, which is a different file whenever the migration
 * lives in a parent directory, so a drain it could not see never stopped a dispatch.
 *
 * Exit 0 not draining, 1 draining (do not dispatch), 2 no migration found or loop.json
 * unreadable (never "not draining": unreadable must not render as permission to dispatch).
 */
export interface LoopStateOptions {
  dir?: string;
  json?: boolean;
}

export function loopStateCommand(opts: LoopStateOptions = {}): number {
  let dir = resolve(opts.dir ?? ".");
  let parityDir: string | null = null;
  while (dir && dir !== dirname(dir)) {
    if (existsSync(join(dir, ".parity", "migration.json"))) {
      parityDir = join(dir, ".parity");
      break;
    }
    dir = dirname(dir);
  }
  const out = (o: Record<string, unknown>, code: number) => {
    console.log(opts.json ? JSON.stringify(o) : Object.entries(o).map(([k, v]) => `${k}: ${v}`).join("\n"));
    return code;
  };
  if (!parityDir) return out({ drainForRestart: null, error: "no .parity/migration.json above --dir" }, 2);
  const file = join(parityDir, "loop.json");
  if (!existsSync(file)) return out({ drainForRestart: false, file }, 0); // no Stop has run yet
  try {
    const l = JSON.parse(readFileSync(file, "utf8"));
    const draining = l.drainForRestart === true;
    return out({ drainForRestart: draining, drainTurns: l.drainTurns ?? 0, drainAt: l.drainAt ?? null, file }, draining ? 1 : 0);
  } catch (e) {
    return out({ drainForRestart: null, error: `loop.json unreadable: ${(e as Error).message}`, file }, 2);
  }
}
