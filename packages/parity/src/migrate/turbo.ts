import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { emitEvent } from "../events.ts";

/**
 * Turbo mode: `budget.turbo` in `.parity/migration.json` (absent = false). Off, `budget.maxParallel`
 * is a ceiling; on, it is a target the orchestrator refills as agents finish. `parity capacity`
 * still decides every admission either way, so this flag never raises what the machine admits.
 *
 * The orchestrator rewrites migration.json whole once per dispatch cycle from what it holds in
 * context, so a flip written only there can be undone by the next cycle. Every flip therefore also
 * records a `turbo` event, and the LAST event wins over the file (same reasoning as
 * `coverageWaivers`). No event yet = the file, which is where the intake wizard put it.
 */
// biome-ignore lint/suspicious/noExplicitAny: migration.json has no schema type, only the SKILL.md jsonc
type State = Record<string, any>;

export interface TurboReading {
  turbo: boolean;
  /** `event` = a `turbo` event decided it, `state` = budget.turbo, `default` = neither (off). */
  source: "event" | "state" | "default";
}

function readState(dir: string): State | null {
  try {
    return JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"));
  } catch {
    return null;
  }
}

export function readTurbo(dirIn: string): TurboReading {
  const dir = resolve(dirIn);
  const file = join(dir, "events.jsonl");
  if (existsSync(file)) {
    const lines = readFileSync(file, "utf8").split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
      try {
        const e = JSON.parse(lines[i] ?? "");
        if (e?.type === "turbo" && typeof e.on === "boolean")
          return { turbo: e.on, source: "event" };
      } catch {
        /* a torn or blank line is skipped, never read as a flip */
      }
    }
  }
  const t = readState(dir)?.budget?.turbo;
  return typeof t === "boolean"
    ? { turbo: t, source: "state" }
    : { turbo: false, source: "default" };
}

/** Flip the flag. Throws when there is no migration.json: turbo on a migration that does not exist is not a setting. */
export function setTurbo(dirIn: string, on: boolean, by = "cli"): TurboReading {
  const dir = resolve(dirIn);
  const state = readState(dir);
  if (!state) throw new Error(`no readable migration.json in ${dir}`);
  state.budget = { ...(state.budget ?? {}), turbo: on };
  const file = join(dir, "migration.json");
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(tmp, file);
  emitEvent(dir, "turbo", { on, by });
  return { turbo: on, source: "event" };
}
