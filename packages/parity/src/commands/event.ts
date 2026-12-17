import { resolve } from "node:path";
import chalk from "chalk";
import { emitEvent } from "../events.ts";
import { defaultOutput } from "../hub/data.ts";
import { scoreOfRecord } from "../migrate/score.ts";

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
  // A round-summary that reports a score without the run it came from cannot be told apart from a
  // diagnostic number: the hub then kept showing an earlier round's run as the score of record
  // while three later rounds closed. Stamp it with the newest full paired run; when there is none,
  // say so and write it anyway (the Stop hook insists on the event, and a missing run is no reason to lose it).
  if (type === "round-summary" && typeof data.score === "number" && !(typeof data.runId === "string" && data.runId)) {
    const r = scoreOfRecord(dir, defaultOutput(dir), { ignoreDeclared: true });
    // `runIdInferred`: the id is a guess (the newest full run), not the run the orchestrator
    // closed the round on, so readers must not take it as a declaration.
    if (r.measured) data = { ...data, runId: r.runId, runIdInferred: true };
    else console.error(chalk.yellow("round-summary carries a score but no runId, and no full paired run was found to stamp it with"));
  }
  emitEvent(dir, type, data);
  console.log(`${chalk.green("✓")} ${type} → ${dir}/events.jsonl`);
  return 0;
}
