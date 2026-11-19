import { existsSync } from "node:fs";
import { emitEvent } from "./events.ts";

/**
 * Record how long a measuring command took, for `parity timeline`. Opt-in by the
 * directory already existing: `emitEvent` would mkdir it, and a one-off
 * `parity run` in a repo with no migration must not grow a `.parity/`.
 */
export function emitMeasure(
  dir: string,
  data: {
    command: "run" | "gate";
    seconds: number;
    pages?: number;
    viewports?: number;
    score?: number;
    exit: number;
    /** gate only: this run wrote the baseline (`recorded`) or found none (`missing`). */
    baseline?: "recorded" | "missing";
  },
): void {
  if (existsSync(dir)) emitEvent(dir, "measure", data);
}
