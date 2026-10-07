/** `media scan` / `media rehost`: move the images an entry points at onto the target account. */

import { writeFileSync } from "node:fs";
import chalk from "chalk";
import type { Config } from "../client.ts";
import {
  type FetchBytes,
  type MediaPutter,
  collectMediaUrls,
  nodeFetchBytes,
  putMedia,
  rehostMedia,
} from "../media.ts";
import { config, fail, foreignImagesIn, readEntryFile } from "./shared.ts";

export async function mediaScanCommand(opts: {
  file: string;
  json?: boolean;
}): Promise<number> {
  const cfg = await config();
  if (!cfg) return 1;
  const local = readEntryFile(opts.file);
  if (local instanceof Error) return fail(local);

  const foreign = foreignImagesIn(cfg, local.data);
  const checked = await Promise.all(
    foreign.map(async (ref) => {
      const status = await fetch(ref.url, { method: "HEAD", signal: AbortSignal.timeout(15_000) })
        .then((r) => r.status)
        .catch(() => 0);
      return { ...ref, status };
    }),
  );

  if (opts.json) {
    console.log(
      JSON.stringify({ total: collectMediaUrls(local.data).length, foreign: checked }, null, 2),
    );
    return 0;
  }

  const total = collectMediaUrls(local.data).length;
  if (checked.length === 0) {
    console.log(`${chalk.green("✓")} ${total} image(s), all served by ${cfg.account}`);
    return 0;
  }
  console.log(`${checked.length} of ${total} image(s) live on another host:`);
  for (const r of checked) {
    const mark = r.status === 200 ? chalk.yellow("!") : chalk.red("✗");
    const code = r.status === 0 ? "unreachable" : String(r.status);
    console.log(`  ${mark} ${code}  ${new URL(r.url).hostname}  ${chalk.dim(r.path)}`);
  }
  console.log(chalk.dim(`  fix: vtex-cms media rehost --file ${opts.file} --yes`));
  // A reachable foreign image is a latent failure, not a current one — do not fail the exit code
  // on it, or every scan of a not-yet-migrated entry looks like a broken build.
  return checked.some((r) => r.status !== 200) ? 1 : 0;
}

export async function mediaRehostCommand(
  opts: { file: string; yes?: boolean; json?: boolean },
  fetchBytes: FetchBytes = nodeFetchBytes,
  putter: (cfg: Config) => MediaPutter = putMedia,
): Promise<number> {
  const cfg = await config();
  if (!cfg) return 1;
  const local = readEntryFile(opts.file);
  if (local instanceof Error) return fail(local);

  const foreign = foreignImagesIn(cfg, local.data);
  if (foreign.length === 0) {
    console.log(`${chalk.green("✓")} nothing to rehost — every image is already on ${cfg.account}`);
    return 0;
  }

  if (!opts.yes) {
    console.log(chalk.yellow("dry run — nothing uploaded. Pass --yes to rehost."));
    for (const r of foreign) console.log(`  ${new URL(r.url).hostname} ${chalk.dim(r.path)}`);
    console.log(
      chalk.dim(
        `  ${foreign.length} image(s) would be uploaded to ${cfg.account} and added to the media gallery`,
      ),
    );
    return 0;
  }

  try {
    const { data, report } = await rehostMedia(local.data, {
      fetchBytes,
      put: putter(cfg),
      account: cfg.account,
    });
    const failed = report.filter((r) => !r.rehosted);
    // Write even a partial result: the images that did upload are real work, and the ones that did
    // not keep their original URL, so the file stays consistent either way.
    writeFileSync(opts.file, `${JSON.stringify({ ...local, data }, null, 2)}\n`);

    if (opts.json) {
      console.log(JSON.stringify({ file: opts.file, report }, null, 2));
      return failed.length > 0 ? 1 : 0;
    }
    for (const r of report.filter((x) => x.rehosted)) {
      console.log(`${chalk.green("✓")} ${r.paths.length}× ${chalk.dim(r.url.slice(0, 70))}`);
      console.log(`    → ${r.rehosted}`);
    }
    for (const r of failed) console.log(`${chalk.red("✗")} ${r.url.slice(0, 70)} — ${r.reason}`);
    console.log(chalk.dim(`  ${opts.file} rewritten · next: vtex-cms diff --file ${opts.file}`));
    return failed.length > 0 ? 1 : 0;
  } catch (err) {
    return fail(err);
  }
}
