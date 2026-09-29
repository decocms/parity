/**
 * `export`: every entry of a store, on one branch, written to disk in the shape `pull` writes.
 *
 * The reason to have this before anything else runs is the one `writeBackup` exists for, at the
 * scale of a whole store: a migration writes to many entries, and the only record of what they said
 * before is whatever someone thought to pull first. Each file is a valid `push` / `restore` input,
 * so undoing a bad afternoon is a loop over this directory rather than an archaeology project.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import chalk from "chalk";
import { type ManageCaller, callManage, getLastVersion, listEntries } from "../client.ts";
import { OUTPUT, config, fail, resolveBranch } from "./shared.ts";

/** Parallel reads. The Content Platform throttles bursts, and an export is not in a hurry. */
const CONCURRENCY = 4;

export async function exportCommand(
  opts: { branch: string; contentType?: string; out?: string; json?: boolean },
  call: ManageCaller = callManage,
): Promise<number> {
  const cfg = await config();
  if (!cfg) return 1;
  const branch = resolveBranch(opts.branch, true);
  if (branch instanceof Error) return fail(branch);

  try {
    // The listing is account-wide; last-version is per store. Entries of another store would all
    // 404 below and read as a failed export, so keep only ours — and say so when that is nothing.
    const listed = await listEntries(cfg, { contentType: opts.contentType }, call);
    const entries = listed.filter((e) => e.storeId === cfg.store);
    if (entries.length === 0) {
      const others = [...new Set(listed.map((e) => e.storeId).filter(Boolean))];
      return fail(
        new Error(
          others.length > 0
            ? `No entries in store "${cfg.store}" — this account's entries are in ${others.map((s) => `"${s}"`).join(", ")}. Wrong store id?`
            : `No entries on ${cfg.account}${opts.contentType ? ` of type ${opts.contentType}` : ""} — nothing was exported.`,
        ),
      );
    }

    const stamp = new Date().toISOString().replace(/[:.]/g, "-");
    const dir =
      opts.out ??
      join(OUTPUT, "export", `${branch === "main" ? "main" : branch.slice(0, 8)}-${stamp}`);
    mkdirSync(dir, { recursive: true });

    const results: {
      entryId: string;
      contentType: string;
      name: string;
      file?: string;
      error?: string;
    }[] = [];
    let next = 0;
    const worker = async () => {
      while (next < entries.length) {
        const e = entries[next++]!;
        try {
          const version = await getLastVersion(
            cfg,
            { contentType: e.contentTypeId, entryId: e.id, branchId: branch },
            call,
          );
          const file = join(dir, `${e.contentTypeId}-${e.id}.json`);
          writeFileSync(file, `${JSON.stringify(version, null, 2)}\n`);
          results.push({ entryId: e.id, contentType: e.contentTypeId, name: e.name, file });
        } catch (err) {
          const error = err instanceof Error ? err.message : String(err);
          results.push({ entryId: e.id, contentType: e.contentTypeId, name: e.name, error });
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, entries.length) }, worker));

    // Workers finish in any order; a stable index diffs cleanly between two exports.
    results.sort((a, b) => a.entryId.localeCompare(b.entryId));
    const failed = results.filter((r) => r.error);
    writeFileSync(
      join(dir, "index.json"),
      `${JSON.stringify({ account: cfg.account, store: cfg.store, branch, entries: results }, null, 2)}\n`,
    );
    if (opts.json) {
      console.log(
        JSON.stringify({ dir, exported: results.length - failed.length, failed }, null, 2),
      );
      return failed.length > 0 ? 1 : 0;
    }
    console.log(
      `${chalk.green("✓")} ${results.length - failed.length} of ${entries.length} entries → ${dir}`,
    );
    for (const f of failed)
      console.log(`${chalk.red("✗")} ${f.contentType} ${f.entryId} ${chalk.dim(f.error)}`);
    return failed.length > 0 ? 1 : 0;
  } catch (err) {
    return fail(err);
  }
}
