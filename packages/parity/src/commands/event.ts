import { resolve } from "node:path";
import chalk from "chalk";
import { emitEvent } from "../events.ts";

/**
 * `parity event <type> [--data <json>] [--dir <.parity>]` — the sanctioned way
 * for a hook or the orchestrator to record a migration event. Appends to
 * `<dir>/events.jsonl`, which `parity hub` / `parity cockpit` tail into their live feed.
 *
 * Examples:
 *   parity event phase-change --data '{"phase":"porting","page":"/"}'
 *   parity event dispatch --data '{"agent":"porter","component":"hero"}'
 *   parity event bench --data '{"component":"hero","deltas":23,"clean":false}'
 */
export interface EventOptions {
  dir: string;
  data?: string;
}

export function eventCommand(type: string, opts: EventOptions): number {
  let data: Record<string, unknown> = {};
  if (opts.data) {
    try {
      const parsed = JSON.parse(opts.data);
      if (parsed && typeof parsed === "object") data = parsed as Record<string, unknown>;
      else {
        console.error(chalk.red("--data must be a JSON object"));
        return 1;
      }
    } catch {
      console.error(chalk.red(`--data is not valid JSON: ${opts.data}`));
      return 1;
    }
  }
  const dir = resolve(opts.dir);
  emitEvent(dir, type, data);
  console.log(`${chalk.green("✓")} ${type} → ${dir}/events.jsonl`);
  return 0;
}
