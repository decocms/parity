import { resolve } from "node:path";
import chalk from "chalk";
import { type CoverageCounts, loadCoverage } from "../migrate/coverage.ts";

const LISTED = 30;

const line = (label: string, c: CoverageCounts) =>
  `${label.padEnd(11)} ${c.covered}/${c.total} covered · ${c.partial} partial · ${c.unseen} unseen`;

/**
 * `parity coverage` — how much of the migration surface any run compared. Exit 0 when the plan's
 * pages (or, with no plan, the site-index routes) are all covered, 1 when something is partial or
 * unseen, 2 when there is no inventory: an empty inventory is "nothing to compare", never 100%.
 */
export function coverageCommand(opts: { dir: string; output?: string; json?: boolean }): number {
  const c = loadCoverage(resolve(opts.dir), opts.output && resolve(opts.output));
  if (opts.json) console.log(JSON.stringify(c));
  if (c.inconclusive) {
    if (!opts.json)
      console.error(
        chalk.yellow("nothing to compare: no plan pages and no site-index routes (run `parity plan` / `parity site index`)"),
      );
    return 2;
  }
  const judged = c.pages.total > 0 ? c.pages : c.routes;
  const code = judged && judged.covered === judged.total ? 0 : 1;
  if (opts.json) return code;

  console.log(`from ${c.runs} run report(s)`);
  console.log(line("pages", c.pages));
  if (c.routes) console.log(line("routes", c.routes));
  if (c.components) console.log(line("components", c.components));
  const open = c.pages.rows.filter((r) => r.state !== "covered");
  if (open.length) {
    console.log(chalk.bold("\nnext: plan pages not compared on both sides"));
    for (const r of open.slice(0, LISTED))
      console.log(`  ${r.state === "unseen" ? chalk.red("unseen ") : chalk.yellow("partial")} ${r.path}`);
    if (open.length > LISTED) console.log(`  … and ${open.length - LISTED} more (--json for all)`);
  }
  if (c.routes?.unseenPaths.length) {
    console.log(chalk.bold(`\nsite-index routes never compared (${c.routes.unseen})`));
    for (const p of c.routes.unseenPaths.slice(0, LISTED)) console.log(`  ${p}`);
    if (c.routes.unseen > LISTED) console.log(`  … and ${c.routes.unseen - LISTED} more (--json for all)`);
  }
  return code;
}
