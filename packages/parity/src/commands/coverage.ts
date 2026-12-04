import { resolve } from "node:path";
import chalk from "chalk";
import { type CoverageCounts, type CoverageGap, loadCoverage, sourcesText, waiveCoverage } from "../migrate/coverage.ts";

const LISTED = 30;

const gapText = (g: CoverageGap | undefined) =>
  g?.side ? chalk.dim(` (${g.side} only)`) : g?.viewports?.length ? chalk.dim(` (missing ${g.viewports.join(", ")})`) : "";

/**
 * `parity coverage waive <path> --reason <why>`. Who is waiving decides how it is recorded: an agent
 * (--delegated, or PARITY_AGENT exported by a dispatched worker) is `delegated: true` and only
 * allowed under a delegated run contract; anyone else is the owner at the terminal.
 */
export function waiveCommand(opts: { dir: string; path: string; reason: string; delegated?: boolean }): number {
  const agent = process.env.PARITY_AGENT;
  try {
    const w = waiveCoverage(resolve(opts.dir), opts.path, {
      why: opts.reason,
      delegated: Boolean(opts.delegated || agent),
      by: agent || "cli",
    });
    console.log(`waived ${w.page}${w.delegated ? " (delegated)" : ""}: ${w.why}`);
    return 0;
  } catch (err) {
    console.error(chalk.red((err as Error).message));
    return 1;
  }
}

const line = (label: string, c: CoverageCounts) =>
  `${label.padEnd(11)} ${c.covered}/${c.total} covered · ${c.partial} partial · ${c.unseen} unseen`;

/**
 * `parity coverage` — how much of the migration surface any run compared. Exit 0 when the plan's
 * pages (or, with no plan, the site-index routes) are all covered, 1 when something is partial or
 * unseen, 2 when there is no inventory or no run report was read: either is "nothing compared",
 * never 100%, and never "every page unseen" when the runs exist somewhere this did not look.
 */
export function coverageCommand(opts: { dir: string; output?: string; json?: boolean }): number {
  const c = loadCoverage(resolve(opts.dir), opts.output && resolve(opts.output));
  if (opts.json) console.log(JSON.stringify(c));
  if (c.inconclusive) {
    if (!opts.json)
      console.error(
        chalk.yellow(
          c.runs === 0 && (c.pages.total > 0 || (c.routes?.total ?? 0) > 0)
            ? `nothing compared: no run report of this store's prod was read (${sourcesText(c, "under", true)})`
            : "nothing to compare: no plan pages and no site-index routes (run `parity plan` / `parity site index`)",
        ),
      );
    return 2;
  }
  const judged = c.pages.total > 0 ? c.pages : c.routes;
  const code = judged && judged.covered === judged.total ? 0 : 1;
  if (opts.json) return code;

  console.log(`from ${c.runs} run report(s) (${sourcesText(c)})`);
  console.log(line("pages", c.pages));
  if (c.routes) console.log(line("routes", c.routes));
  if (c.components) console.log(line("components", c.components));
  if (c.pages.waived) console.log(`            ${c.pages.waived} waived (not covered, not blocking)`);
  const open = c.pages.rows.filter((r) => r.state !== "covered" && !r.waived);
  if (open.length) {
    console.log(chalk.bold("\nnext: plan pages not compared on both sides"));
    for (const r of open.slice(0, LISTED))
      console.log(`  ${r.state === "unseen" ? chalk.red("unseen ") : chalk.yellow("partial")} ${r.path}${gapText(r.gap)}`);
    if (open.length > LISTED) console.log(`  … and ${open.length - LISTED} more (--json for all)`);
  }
  const waived = c.pages.rows.filter((r) => r.waived);
  if (waived.length) {
    console.log(chalk.bold("\nwaived (owner decision, not covered)"));
    for (const r of waived)
      console.log(`  ${r.path} — ${r.waived?.why}${r.waived?.delegated ? chalk.dim(" (delegated)") : ""}`);
  }
  if (c.routes?.unseenPaths.length) {
    console.log(chalk.bold(`\nsite-index routes never compared (${c.routes.unseen})`));
    for (const p of c.routes.unseenPaths.slice(0, LISTED)) console.log(`  ${p}`);
    if (c.routes.unseen > LISTED) console.log(`  … and ${c.routes.unseen - LISTED} more (--json for all)`);
  }
  return code;
}
