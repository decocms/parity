import { resolve } from "node:path";
import chalk from "chalk";
import { loadMilestones } from "./milestones.ts";
import { readiness, readinessExit } from "../hub/readiness.ts";

/**
 * `parity readiness` — is this migration ready to go live, judged from what is on disk. Exit 0
 * ready, 1 something fails, 2 nothing fails but an item could not be judged (never run): an
 * unknown is not a pass, so it never exits 0.
 */
export function readinessCommand(opts: { dir: string; output?: string; minIdentical?: number; json?: boolean; milestone?: string }): number {
  const dir = resolve(opts.dir);
  let scope: { pages: string[]; flows: string[] } | undefined;
  if (opts.milestone) {
    const m = loadMilestones(dir).milestones.find((x) => x.id === opts.milestone);
    if (!m) {
      console.error(`no milestone "${opts.milestone}" (see \`parity milestones\`)`);
      return 2;
    }
    scope = { pages: m.resolved, flows: m.flows };
  }
  const r = readiness(dir, { output: opts.output, minIdentical: opts.minIdentical, ...scope });
  if (opts.json) console.log(JSON.stringify(r));
  else {
    const mark = { pass: chalk.green("pass"), fail: chalk.red("fail"), unknown: chalk.yellow("????") };
    for (const i of r.items) console.log(`${mark[i.status]}  ${i.label} — ${i.detail}`);
    const n = r.items.filter((i) => i.status === "pass").length;
    console.log(r.ready ? chalk.green(`\nready (${n}/${r.items.length})`) : chalk.red(`\nnot ready (${n}/${r.items.length} pass)`));
  }
  return readinessExit(r);
}
