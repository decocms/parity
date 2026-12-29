import chalk from "chalk";
import { SCENARIOS, scenariosMarkdown } from "../engine/scenarios.ts";

export interface ScenariosOptions {
  md?: boolean;
  json?: boolean;
}

/**
 * `parity scenarios` — the environment scenarios a run can be asked for. `--md` prints the docs
 * table (docs/scenarios.md is this output, kept equal by a test), so the list has one source.
 */
export function scenariosCommand(opts: ScenariosOptions): number {
  if (opts.json) {
    console.log(JSON.stringify({ scenarios: SCENARIOS }));
    return 0;
  }
  if (opts.md) {
    console.log(scenariosMarkdown());
    return 0;
  }
  for (const s of SCENARIOS) {
    const mode = s.manualOnly ? chalk.yellow("manual") : chalk.green("auto");
    console.log(`  ${chalk.bold(s.id.padEnd(20))} ${mode.padEnd(16)} ${s.label}`);
  }
  console.log(chalk.dim(`\n  ${SCENARIOS.length} scenarios · manual = only on a real device (guided checklist)`));
  return 0;
}
