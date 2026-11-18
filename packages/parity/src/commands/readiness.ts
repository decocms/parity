import { resolve } from "node:path";
import chalk from "chalk";
import { readiness, readinessExit } from "../hub/readiness.ts";

/**
 * `parity readiness` — is this migration ready to go live, judged from what is on disk. Exit 0
 * ready, 1 something fails, 2 nothing fails but an item could not be judged (never run): an
 * unknown is not a pass, so it never exits 0.
 */
export function readinessCommand(opts: { dir: string; output?: string; minIdentical?: number; json?: boolean }): number {
  const r = readiness(resolve(opts.dir), { output: opts.output, minIdentical: opts.minIdentical });
  if (opts.json) console.log(JSON.stringify(r));
  else {
    const mark = { pass: chalk.green("pass"), fail: chalk.red("fail"), unknown: chalk.yellow("????") };
    for (const i of r.items) console.log(`${mark[i.status]}  ${i.label} — ${i.detail}`);
    const n = r.items.filter((i) => i.status === "pass").length;
    console.log(r.ready ? chalk.green(`\nready (${n}/${r.items.length})`) : chalk.red(`\nnot ready (${n}/${r.items.length} pass)`));
  }
  return readinessExit(r);
}
