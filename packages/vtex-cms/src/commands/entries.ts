/**
 * `ls`, `pull`, `diff`, `push`, `restore` — the read-edit-commit loop over one entry.
 *
 * Every write is a commit on a branch, carrying the `baseHash` the content was read at. That is
 * the platform's own model, and it is what makes this safe to automate: a concurrent edit makes
 * the commit fail instead of winning, `main` is never the default target, and `restore` re-commits
 * the backup `push` wrote before it.
 *
 * The guardrails are here rather than in the caller on purpose. This command exists to be driven
 * by an agent, and an agent that has to remember to pass `--dry-run` will eventually not.
 */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import chalk from "chalk";
import {
  isAuthoredCollection,
  sectionsOf,
  summarizeSections,
  toDataPlaneShape,
  unwrapValue,
} from "../authoring.ts";
import {
  type Config,
  type ContentType,
  type DeliveryCaller,
  type DeliveryEntry,
  type ManageCaller,
  callDelivery,
  callManage,
  commitEntry,
  getContentTypes,
  getDeliveryEntry,
  getEntryVersion,
  getLastVersion,
  listBranches,
  listEntries,
} from "../client.ts";
import { unrenderableSections } from "../schema-drift.ts";
import { validateEntry } from "../validate.ts";
import {
  OUTPUT,
  config,
  fail,
  foreignImagesIn,
  readEntryFile,
  resolveAuthor,
  resolveBranch,
  writeBackup,
} from "./shared.ts";

/**
 * Content types whose collections must stay in the authoring `{values}` dict shape when committed
 * — the one confirmed exception to `toDataPlaneShape` (see its docstring). Extend if another shows
 * up; do not remove `globalSections` without re-verifying it against a live account.
 */
const DICT_SHAPE_CONTENT_TYPES = new Set(["globalSections"]);

/**
 * Convert to the data-plane shape ONLY for an entry that is not already authored. Sections that
 * arrived with an `id` were built in the Admin: converting them commits fine, keeps the storefront
 * rendering, and leaves the editor throwing a client-side exception on that page. See
 * `isAuthoredCollection`.
 */
function withDataPlaneShape(
  contentType: string,
  data: Record<string, unknown>,
): Record<string, unknown> {
  if (DICT_SHAPE_CONTENT_TYPES.has(contentType)) return data;
  if (isAuthoredCollection(data.sections)) return data;
  return toDataPlaneShape(data) as Record<string, unknown>;
}

/**
 * The one empirically-known trigger for the CP's `VALIDATION_ERROR` on a commit: `RichText`
 * alongside any other section rejects, on its own or with up to five siblings it accepts, and the
 * error body carries no field name to say so (see #348 — bisected live, root cause still unknown on
 * the platform side). Not a certain failure, so this warns rather than blocks.
 */
function richTextCombinationRisk(usedKeys: string[]): string | null {
  if (usedKeys.includes("RichText") && usedKeys.length > 1) {
    return "sections include RichText alongside another section — that combination is known to answer VALIDATION_ERROR on some accounts (see #348). If the commit below fails with an unexplained VALIDATION_ERROR, this is the first thing to bisect.";
  }
  return null;
}

/**
 * Did the content we just committed actually reach the storefront?
 *
 * A commit can succeed, read back byte-identical from the control plane, and still render zero
 * sections — that was #349, and it took a destructive `undo` to notice. The control plane and the
 * delivery plane disagree, and only the delivery plane is what the site renders from, so the only
 * honest confirmation is to read it back from there.
 *
 * `ok: null` means "not checked", which is a real answer here rather than a soft failure:
 * - no slug → nothing to resolve by. `create` makes routeless entries deliberately.
 * - not `main` → the data plane serves published content, so a working-branch commit is *supposed*
 *   to be absent. Reporting that as a problem would train people to ignore the check.
 * - the request itself failed → a verification that cannot run must not masquerade as a verdict in
 *   either direction.
 */
async function verifyRendered(
  cfg: Config,
  args: { contentType: string; data: Record<string, unknown>; branch: string },
  call: DeliveryCaller = callDelivery,
): Promise<{ ok: boolean | null; reason: string; sections?: number }> {
  const pushedSections = sectionsOf(args.data).length;
  if (pushedSections === 0) {
    return { ok: null, reason: "nothing to verify — the pushed entry has no sections" };
  }
  if (args.branch !== "main") {
    return {
      ok: null,
      reason: `branch ${args.branch} is not published, so the data plane cannot see it yet`,
    };
  }
  const slug = unwrapValue(args.data.slug);
  if (typeof slug !== "string" || !slug) {
    return { ok: null, reason: "the entry has no slug to resolve by" };
  }

  let entry: DeliveryEntry;
  try {
    entry = await getDeliveryEntry(cfg, { contentType: args.contentType, slug }, call);
  } catch (err) {
    return {
      ok: null,
      reason: `could not read ${slug} back from the data plane (${err instanceof Error ? err.message : err})`,
    };
  }

  // The storefront's own parser does `Array.isArray(rawSections) ? … : []`, so a non-array here is
  // not a formatting nit — it is the page rendering empty.
  if (!Array.isArray(entry.sections)) {
    return {
      ok: false,
      reason: `${slug} came back from the data plane with sections as ${entry.sections === undefined ? "undefined" : typeof entry.sections}, not an array — the storefront will render it as zero sections (#349)`,
    };
  }
  if (entry.sections.length === 0) {
    return {
      ok: false,
      reason: `${slug} came back from the data plane with an empty sections array, but ${pushedSections} section(s) were pushed (#349)`,
    };
  }
  return { ok: true, reason: "", sections: entry.sections.length };
}

/** `VALIDATION_ERROR` from a commit names no field — point at the one pattern known to cause it. */
function explainCommitError(err: unknown, usedKeys: string[]): unknown {
  if (!(err instanceof Error) || !err.message.includes("VALIDATION_ERROR")) return err;
  const risk = richTextCombinationRisk(usedKeys);
  if (!risk) return err;
  return new Error(`${err.message}\n  ${risk}`);
}

export async function lsCommand(
  opts: {
    contentType?: string;
    name?: string;
    since?: string;
    branch?: string;
    allStores?: boolean;
    branches?: boolean;
    json?: boolean;
  },
  call: ManageCaller = callManage,
): Promise<number> {
  const cfg = await config();
  if (!cfg) return 1;
  try {
    if (opts.branches) {
      const branches = await listBranches(cfg, call);
      if (opts.json) console.log(JSON.stringify(branches, null, 2));
      else for (const b of branches) console.log(`${b.id}  ${b.name}`);
      return 0;
    }
    if (opts.since && !/^\d{4}-\d{2}-\d{2}$/.test(opts.since)) {
      return fail(new Error(`--since takes a date as YYYY-MM-DD, got "${opts.since}".`));
    }
    const listed = await listEntries(
      cfg,
      {
        contentType: opts.contentType,
        name: opts.name,
        since: opts.since,
        branch: opts.branch,
      },
      call,
    );
    // Scoped to the configured store unless asked otherwise: every other command acts on one store,
    // and a listing that mixes in another store's ids invites pulling one of them. Filtered here on
    // the entry's own `storeId` rather than by the server's `stores` param, whose value format is
    // not pinned — a wrong guess there would answer an empty list that reads as "no entries".
    const entries = opts.allStores ? listed : listed.filter((e) => e.storeId === cfg.store);
    if (opts.json) {
      console.log(JSON.stringify(entries, null, 2));
      return 0;
    }
    if (entries.length === 0 && listed.length > 0) {
      console.log(
        chalk.yellow(
          `none in store "${cfg.store}" — ${listed.length} match in other stores (--all-stores lists them)`,
        ),
      );
    }
    for (const e of entries) {
      const slug = e.search_keywords?.find((k) => k.startsWith("/")) ?? "";
      console.log(`${e.id}  ${e.contentTypeId.padEnd(14)} ${slug.padEnd(34)} ${e.name}`);
    }
    return 0;
  } catch (err) {
    return fail(err);
  }
}

/**
 * The pulled file carries entryId, contentType, branch and baseHash, so `push` needs no flags.
 *
 * With `--version-id` (ids from `log`), the file is the current head carrying that version's
 * `data` — an edit that reverts to it, which `diff` and `push` handle like any other.
 */
export async function pullCommand(
  opts: {
    contentType: string;
    entry: string;
    branch: string;
    version?: string;
    out?: string;
    json?: boolean;
  },
  call: ManageCaller = callManage,
): Promise<number> {
  const cfg = await config();
  if (!cfg) return 1;
  const branch = resolveBranch(opts.branch, true);
  if (branch instanceof Error) return fail(branch);
  try {
    const head = await getLastVersion(
      cfg,
      { contentType: opts.contentType, entryId: opts.entry, branchId: branch },
      call,
    );
    // A past version is not a file `push` can take: read live, it carries no baseHash, no
    // searchKeywords and no identifierKeys. Committing it as-is would drop the entry's search
    // keywords — where its route comes from — and the platform would accept that without a word.
    // So the file is the head with the old `data`: `diff` shows what reverting changes, and `push`
    // commits it through every check, on top of the current head.
    const version = opts.version
      ? {
          ...head,
          data: (
            await getEntryVersion(
              cfg,
              { contentType: opts.contentType, entryId: opts.entry, versionId: opts.version },
              call,
            )
          ).data,
          inheritedFromMain: undefined,
          fromVersion: opts.version,
        }
      : head;
    const out =
      opts.out ??
      join(
        OUTPUT,
        "entries",
        `${opts.contentType}-${opts.entry}${opts.version ? `@${opts.version}` : ""}.json`,
      );
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(version, null, 2)}\n`);
    if (opts.json) {
      console.log(JSON.stringify({ out, sections: sectionsOf(version.data).length }, null, 2));
      return 0;
    }
    console.log(`${chalk.green("✓")} ${out}`);
    if (opts.version) {
      console.log(
        chalk.dim(
          `  version ${opts.version}'s content on the current head — review: vtex-cms diff --file ${out} · put it back: vtex-cms push --file ${out}`,
        ),
      );
    }
    if ("inheritedFromMain" in version && version.inheritedFromMain) {
      console.log(
        chalk.dim("  (this branch has no changes to this entry yet — content read from main)"),
      );
    }
    for (const line of summarizeSections(version.data)) console.log(`  ${line}`);
    return 0;
  } catch (err) {
    return fail(err);
  }
}

export async function diffCommand(
  opts: { file: string; branch?: string; json?: boolean },
  call: ManageCaller = callManage,
): Promise<number> {
  const cfg = await config();
  if (!cfg) return 1;
  const local = readEntryFile(opts.file);
  if (local instanceof Error) return fail(local);
  try {
    const remote = await getLastVersion(
      cfg,
      {
        contentType: local.contentType,
        entryId: local.entryId,
        branchId: opts.branch ?? local.branchId,
      },
      call,
    );
    const changed = JSON.stringify(local.data) !== JSON.stringify(remote.data);
    const stale = remote.baseHash !== local.baseHash;
    const result = {
      changed,
      stale,
      local: summarizeSections(local.data),
      remote: summarizeSections(remote.data),
    };
    if (opts.json) {
      console.log(JSON.stringify(result, null, 2));
      return changed ? 1 : 0;
    }
    if (!changed) {
      console.log(`${chalk.green("✓")} no changes`);
      return 0;
    }
    console.log(chalk.yellow("remote → local (what push would write)"));
    const width = Math.max(result.local.length, result.remote.length);
    for (let i = 0; i < width; i += 1) {
      const l = result.local[i] ?? chalk.dim("—");
      const r = result.remote[i] ?? chalk.dim("—");
      console.log(`  ${l === r ? chalk.gray(l) : `${chalk.red(r)} → ${chalk.green(l)}`}`);
    }
    if (stale) {
      console.log(
        chalk.yellow(
          "! the remote moved since this was pulled — pull again before pushing, or the commit is rejected",
        ),
      );
    }
    return 1;
  } catch (err) {
    return fail(err);
  }
}

export async function pushCommand(
  opts: {
    file: string;
    branch?: string;
    message?: string;
    author?: string;
    yes?: boolean;
    allowMain?: boolean;
    json?: boolean;
    /** `false` skips the local schema check — for when the published schema itself is suspect. */
    validate?: boolean;
  },
  call: ManageCaller = callManage,
  deliveryCall: DeliveryCaller = callDelivery,
): Promise<number> {
  const cfg = await config();
  if (!cfg) return 1;
  const local = readEntryFile(opts.file);
  if (local instanceof Error) return fail(local);
  const branch = resolveBranch(opts.branch ?? local.branchId, Boolean(opts.allowMain));
  if (branch instanceof Error) return fail(branch);

  try {
    // No schema for this content type — unreadable registry or a type it does not list — is fatal
    // by default: the same schema backs the renderability guard below, which passes vacuously on
    // nothing, so a commit that "succeeds and renders nothing" would sail through. Only
    // --no-validate opts out, and then it has to say both checks were skipped.
    let schema: ContentType | undefined;
    let missing: string | undefined;
    try {
      schema = (await getContentTypes(cfg, call))[local.contentType];
      if (!schema) missing = `${local.contentType} is not in the published schema`;
    } catch (err) {
      missing = `could not read the published schema (${err instanceof Error ? err.message : err})`;
    }
    if (missing) {
      if (opts.validate !== false) {
        return fail(
          new Error(
            `${missing} — cannot check that this content renders, so nothing was written. --no-validate commits anyway, skipping both checks.`,
          ),
        );
      }
      console.log(
        `${chalk.yellow("!")} ${missing} — --no-validate: schema validation AND the renderability check were both skipped`,
      );
    }
    const used = sectionsOf(local.data).map((s) => s.componentKey);
    const unrenderable = unrenderableSections(used, schema);
    if (unrenderable.length > 0) {
      return fail(
        new Error(
          `${unrenderable.join(", ")} not published on this account — the commit would succeed and render nothing. Upload the schema first (\`faststore cms-sync\`), or run \`vtex-cms doctor\`.`,
        ),
      );
    }

    if (opts.validate === false) {
      if (schema) console.log(chalk.dim("  schema validation skipped (--no-validate)"));
    } else if (schema) {
      const problems = validateEntry(local.data, schema as Record<string, unknown>);
      if (problems.length > 0) {
        return fail(
          new Error(
            `${problems.map((p) => `✗ ${p.path || "(entry)"}: ${p.message}`).join("\n")}\n  the account would reject this commit — nothing was written. If the published schema itself is wrong, --no-validate skips this check.`,
          ),
        );
      }
    }

    const remote = await getLastVersion(
      cfg,
      { contentType: local.contentType, entryId: local.entryId, branchId: branch },
      call,
    );
    if (remote.baseHash !== local.baseHash) {
      return fail(
        new Error(
          `Stale: pulled at ${local.baseHash.slice(0, 12)}, remote is at ${remote.baseHash.slice(0, 12)}. Pull again.`,
        ),
      );
    }

    const richTextRisk = richTextCombinationRisk(used);
    if (richTextRisk) console.log(`${chalk.yellow("!")} ${richTextRisk}`);

    // Every CMS write goes through here, whatever produced the JSON — so this is the one place that
    // catches content pointing at someone else's CDN. Warn, never block: plenty of live entries do
    // this on purpose, and failing them would break migrations mid-flight.
    const foreign = foreignImagesIn(cfg, local.data);
    if (foreign.length > 0) {
      const hosts = [...new Set(foreign.map((r) => new URL(r.url).hostname))].join(", ");
      console.log(
        `${chalk.yellow("!")} ${foreign.length} image(s) hosted off-account (${hosts}) — they rot when that host rotates a key or expires a signed URL.\n  vtex-cms media rehost --file ${opts.file} --yes`,
      );
    }

    if (!opts.yes) {
      console.log(chalk.yellow("dry run — nothing written. Pass --yes to commit."));
      for (const line of summarizeSections(local.data)) console.log(`  ${line}`);
      console.log(chalk.dim(`  branch ${branch} · entry ${local.entryId} · ${local.contentType}`));
      return 0;
    }

    const author = resolveAuthor(opts.author);
    if (author instanceof Error) return fail(author);

    const backup = writeBackup(remote);

    const commit = await commitEntry(
      cfg,
      {
        branchId: branch,
        contentTypeId: local.contentType,
        entryId: local.entryId,
        entryName: local.entryName,
        baseHash: local.baseHash,
        data: withDataPlaneShape(local.contentType, local.data),
        message: opts.message ?? "vtex-cms push",
        author,
        identifierKeys: local.identifierKeys,
        searchKeywords: local.searchKeywords,
      },
      call,
    ).catch((err) => {
      throw explainCommitError(err, used);
    });
    const rendered = await verifyRendered(
      cfg,
      { contentType: local.contentType, data: local.data, branch },
      deliveryCall,
    );

    if (opts.json) {
      console.log(JSON.stringify({ commit, backup, rendered }, null, 2));
      return rendered.ok === false ? 1 : 0;
    }
    console.log(`${chalk.green("✓")} commit ${commit.id} on ${branch}`);
    console.log(
      chalk.dim(
        `  rollback: vtex-cms restore --file ${backup} --branch ${branch}${branch === "main" ? " --allow-main" : ""} --yes`,
      ),
    );
    console.log(chalk.dim(`  backup:   ${backup}`));
    if (rendered.ok === false) {
      return fail(
        new Error(
          `${rendered.reason}\n  The commit succeeded — this content is live and renders as nothing. Restore with:\n  vtex-cms restore --file ${backup} --branch ${branch}${branch === "main" ? " --allow-main" : ""} --yes`,
        ),
      );
    }
    if (rendered.ok === true) {
      console.log(chalk.dim(`  verified: ${rendered.sections} section(s) live on the data plane`));
    } else {
      console.log(chalk.dim(`  not verified: ${rendered.reason}`));
    }
    return 0;
  } catch (err) {
    return fail(err);
  }
}

/**
 * Re-commits a backup file (the shape `push`/`undo` write to `vtex-cms-output/backups/`) against
 * the entry's *current* head. This is the actual non-destructive rollback: unlike `undo`, it only
 * ever adds a commit, so it works even after the entry has moved on since the backup was taken.
 */
export async function restoreCommand(
  opts: {
    file: string;
    branch?: string;
    message?: string;
    author?: string;
    yes?: boolean;
    allowMain?: boolean;
    json?: boolean;
  },
  call: ManageCaller = callManage,
): Promise<number> {
  const cfg = await config();
  if (!cfg) return 1;
  const backup = readEntryFile(opts.file);
  if (backup instanceof Error) return fail(backup);
  const branch = resolveBranch(opts.branch ?? backup.branchId, Boolean(opts.allowMain));
  if (branch instanceof Error) return fail(branch);

  try {
    const head = await getLastVersion(
      cfg,
      { contentType: backup.contentType, entryId: backup.entryId, branchId: branch },
      call,
    );

    if (!opts.yes) {
      console.log(chalk.yellow("dry run — nothing written. Pass --yes to restore."));
      for (const line of summarizeSections(backup.data)) console.log(`  ${line}`);
      console.log(
        chalk.dim(`  branch ${branch} · entry ${backup.entryId} · ${backup.contentType}`),
      );
      return 0;
    }

    const author = resolveAuthor(opts.author);
    if (author instanceof Error) return fail(author);

    const commit = await commitEntry(
      cfg,
      {
        branchId: branch,
        contentTypeId: backup.contentType,
        entryId: backup.entryId,
        entryName: backup.entryName,
        baseHash: head.baseHash,
        data: backup.data,
        message: opts.message ?? `vtex-cms restore ${opts.file}`,
        author,
        identifierKeys: backup.identifierKeys,
        searchKeywords: backup.searchKeywords,
      },
      call,
    );
    if (opts.json) {
      console.log(JSON.stringify({ commit }, null, 2));
      return 0;
    }
    console.log(
      `${chalk.green("✓")} ${backup.entryId} restored from ${opts.file}, commit ${commit.id} on ${branch}`,
    );
    return 0;
  } catch (err) {
    return fail(err);
  }
}
