/**
 * `import <dir>`: `push` for every file in a directory — the way back from an `export`.
 *
 * It is a loop over `push`, not a second write path, on purpose: each file gets the same stale
 * check, the same render check, the same backup and the same data-plane read-back a single push
 * gets. What it adds is skipping what did not change (an export of 300 entries restored onto a
 * branch where 3 moved should be 3 commits, not 300) and one summary at the end.
 *
 * Agents in a migration still write one entry per dispatch (see `cms-writer`). This is for the
 * human undoing an afternoon, or seeding a branch from a snapshot.
 */

import { readdirSync } from "node:fs";
import { join } from "node:path";
import chalk from "chalk";
import {
  type DeliveryCaller,
  type ManageCaller,
  callDelivery,
  callManage,
  getLastVersion,
} from "../client.ts";
import { pushCommand } from "./entries.ts";
import { config, fail, readEntryFile, resolveBranch } from "./shared.ts";

export async function importCommand(
  opts: {
    dir: string;
    branch?: string;
    message?: string;
    author?: string;
    yes?: boolean;
    allowMain?: boolean;
  },
  call: ManageCaller = callManage,
  deliveryCall: DeliveryCaller = callDelivery,
): Promise<number> {
  const cfg = await config();
  if (!cfg) return 1;
  const branch = resolveBranch(opts.branch, Boolean(opts.allowMain));
  if (branch instanceof Error) return fail(branch);

  let files: string[];
  try {
    files = readdirSync(opts.dir)
      .filter((f) => f.endsWith(".json") && f !== "index.json")
      .sort()
      .map((f) => join(opts.dir, f));
  } catch (err) {
    return fail(err);
  }
  // An empty directory is not a successful import of nothing — it is almost always the wrong path.
  if (files.length === 0) return fail(new Error(`No entry files in ${opts.dir}.`));

  const tally = { pushed: 0, unchanged: 0, failed: [] as string[] };
  for (const file of files) {
    const local = readEntryFile(file);
    if (local instanceof Error) {
      tally.failed.push(`${file}: ${local.message}`);
      continue;
    }
    try {
      const remote = await getLastVersion(
        cfg,
        { contentType: local.contentType, entryId: local.entryId, branchId: branch },
        call,
      );
      if (JSON.stringify(remote.data) === JSON.stringify(local.data)) {
        tally.unchanged += 1;
        continue;
      }
    } catch (err) {
      tally.failed.push(`${file}: ${err instanceof Error ? err.message : err}`);
      continue;
    }
    console.log(chalk.bold(`\n${file}`));
    const code = await pushCommand(
      {
        file,
        branch,
        message: opts.message ?? `vtex-cms import ${opts.dir}`,
        author: opts.author,
        yes: opts.yes,
        allowMain: opts.allowMain,
      },
      call,
      deliveryCall,
    );
    if (code === 0) tally.pushed += 1;
    else tally.failed.push(file);
  }

  const verb = opts.yes ? "pushed" : "would push";
  console.log(
    `\n${tally.failed.length ? chalk.red("✗") : chalk.green("✓")} ${verb} ${tally.pushed} · unchanged ${tally.unchanged} · failed ${tally.failed.length} (of ${files.length})`,
  );
  for (const f of tally.failed) console.log(chalk.red(`  ${f}`));
  if (!opts.yes && tally.pushed > 0)
    console.log(chalk.yellow("dry run — nothing written. Pass --yes."));
  return tally.failed.length > 0 ? 1 : 0;
}
