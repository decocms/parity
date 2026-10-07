import chalk from "chalk";
import { computeVariance, formatVariance, isStable } from "../diff/variance.ts";
import { loadRun } from "../storage/fs.ts";

/**
 * `parity variance <runId...>` — is a score change attributable to the code?
 *
 * Consumes saved runs rather than capturing: run `parity run` twice against
 * unchanged code, then point this at both ids. Keeping the expensive part out
 * means this can also be pointed at runs somebody already has.
 */
export interface VarianceOptions {
  runIds: string[];
  output: string;
  scoreBudget?: string;
  json?: boolean;
}

export function varianceCommand(opts: VarianceOptions): number {
  if (opts.runIds.length < 2) {
    console.error(
      chalk.red("  informe pelo menos 2 runs: parity variance <runIdA> <runIdB> [...]"),
    );
    return 2;
  }

  const budget = Number.parseFloat(opts.scoreBudget ?? "1");
  const runs = [];
  for (const id of opts.runIds) {
    try {
      runs.push(loadRun(opts.output, id));
    } catch (err) {
      console.error(chalk.red(`  ✖ ${(err as Error).message}`));
      return 2;
    }
  }

  const report = computeVariance(runs);
  if (opts.json) {
    console.log(JSON.stringify({ ...report, stable: isStable(report, budget), scoreBudget: budget }));
  } else {
    console.log("");
    console.log(chalk.bold("  Score variance"));
    for (const line of formatVariance(report, { scoreBudget: budget }).split("\n")) {
      console.log(`  ${line}`);
    }
  }

  if (!report.comparable) return 2;
  return isStable(report, budget) ? 0 : 1;
}
