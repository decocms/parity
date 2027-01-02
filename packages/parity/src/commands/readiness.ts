import { resolve } from "node:path";
import chalk from "chalk";
import { loadMilestones } from "./milestones.ts";
import { type Readiness, readiness, readinessExit } from "../hub/readiness.ts";

/**
 * `parity readiness` — is this migration ready to go live, judged from what is on disk. Exit 0
 * ready, 1 something fails, 2 nothing fails but an item could not be judged (never run): an
 * unknown is not a pass, so it never exits 0.
 */
export function readinessCommand(opts: { dir: string; output?: string; minIdentical?: number; json?: boolean; milestone?: string; cutover?: boolean }): number {
  const dir = resolve(opts.dir);
  let scope: { pages: string[]; flows: string[]; unresolvedPages: string[] } | undefined;
  if (opts.milestone) {
    const m = loadMilestones(dir).milestones.find((x) => x.id === opts.milestone);
    if (!m) {
      console.error(`no milestone "${opts.milestone}" (see \`parity milestones\`)`);
      return 2;
    }
    scope = { pages: m.resolved, flows: m.flows, unresolvedPages: m.missing };
  }
  const r = readiness(dir, { output: opts.output, minIdentical: opts.minIdentical, cutover: opts.cutover, ...scope });
  if (opts.json) console.log(JSON.stringify(r));
  else printReadiness(r);
  return readinessExit(r);
}

/** The human reading of a `Readiness`, shared with `parity qa run` so the two never print differently. */
export function printReadiness(r: Readiness): void {
  const mark = { pass: chalk.green("pass"), fail: chalk.red("fail"), unknown: chalk.yellow("????") };
  if (r.standalone?.error) console.log(chalk.red(`standalone QA: ${r.standalone.error} (parity qa show lists every error)`));
  else if (r.standalone) {
    console.log(chalk.dim(`standalone QA, profile ${r.standalone.profile}${r.standalone.site ? `, ${r.standalone.site} site` : ""}; runs read from ${r.standalone.output}`));
    if (r.standalone.alsoFound) console.log(chalk.yellow(`also found runs in ${r.standalone.alsoFound}, not read: pass --output to choose`));
  }
  for (const i of r.items) console.log(`${mark[i.status]}  ${i.label} — ${i.detail}`);
  // Excluded items are not counted anywhere below: they are shown so "not judged" is never mistaken for "judged fine".
  for (const x of r.excluded ?? []) console.log(`${chalk.dim("excl")}  ${chalk.dim(`${x.label} — fora da conta: ${x.reason}`)}`);
  if (r.cutover) console.log(`${chalk.dim("note")}  Itens da virada (${r.cutover.status}) — ${r.cutover.detail}; valem com --cutover`);
  if (r.cutoverNote) console.log(`${chalk.dim("note")}  Itens da virada — ${r.cutoverNote}`);
  const n = r.items.filter((i) => i.status === "pass").length;
  console.log(r.ready ? chalk.green(`\nready (${n}/${r.items.length})`) : chalk.red(`\nnot ready (${n}/${r.items.length} pass)`));
}
