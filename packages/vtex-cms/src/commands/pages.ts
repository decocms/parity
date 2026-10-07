/** Commands that change which entries exist or what they are called: `create`, `rename`, `rm`, `undo`. */

import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import chalk from "chalk";
import { localeSwitch, unwrapValue } from "../authoring.ts";
import {
  type Config,
  type ManageCaller,
  callManage,
  commitEntry,
  deleteEntry,
  duplicateEntry,
  getContentTypes,
  getLastVersion,
  listEntries,
  listEntryVersions,
  markDeleteOnMerge,
  renameEntry,
  undoEntry,
} from "../client.ts";
import { OUTPUT, UUID, config, fail, resolveAuthor, resolveBranch, writeBackup } from "./shared.ts";

/**
 * A leaf written the way THIS entry already writes leaves.
 *
 * `cms/authoring.ts` documents every leaf as a per-locale switch, and that is true of the accounts
 * it was written against — but it is not universal. On a live account whose entries store plain
 * scalars (`slug: ""`, `seo.title: "FastStore Starter"`), sending the switch envelope was rejected
 * with a bare `VALIDATION_ERROR` (#400). Copy the shape that is already there instead of asserting
 * one.
 */
function leafLike(existing: unknown, value: string): unknown {
  const isSwitch =
    existing !== null &&
    typeof existing === "object" &&
    !Array.isArray(existing) &&
    (existing as Record<string, unknown>).$fnType === "switch";
  return isSwitch ? localeSwitch(value) : value;
}

/**
 * The `data` for a brand-new page, derived from the entry `create` copied.
 *
 * Synthesizing this from scratch means guessing the account's conventions — leaf envelope, which
 * `seo` sub-fields exist, whatever `$componentTitle`-style metadata the platform expects — and
 * guessing wrong costs a `VALIDATION_ERROR` that names no field (#400). The copied entry is by
 * definition a valid document for this content type, so start from it and change only the route.
 *
 * Sections are emptied on purpose: `create` makes the address, `pull`/`push` fills it. The
 * collection keeps whatever wrapper the source used — `toDataPlaneShape` is for `push`, where real
 * content's rendering depends on it, and applying it here just turns a valid `{values:{}}` into a
 * rejected `[]`.
 */
export function newPageData(
  template: Record<string, unknown> | undefined,
  page: { slug: string; name: string },
): Record<string, unknown> {
  const base = template ? { ...template } : {};
  const seoSource = (base.seo ?? {}) as Record<string, unknown>;

  const sections = base.sections;
  const emptySections =
    sections && typeof sections === "object" && !Array.isArray(sections)
      ? { ...(sections as Record<string, unknown>), values: {} }
      : { $fnType: "array", values: {} };

  return {
    ...base,
    slug: leafLike(base.slug, page.slug),
    seo: {
      ...seoSource,
      slug: leafLike(seoSource.slug, page.slug),
      title: leafLike(seoSource.title, page.name),
    },
    sections: emptySections,
  };
}

/**
 * The commit body the platform rejected, saved next to the backups.
 *
 * `VALIDATION_ERROR` carries no field, no path and no offending value — the payload is the only
 * evidence available, and it is not visible from the outside (#400 was reported by someone who
 * could not see what `create` sends).
 */
function writeRejectedPayload(entryId: string, body: unknown): string {
  const out = join(OUTPUT, "backups", `${entryId}-rejected.json`);
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `${JSON.stringify(body, null, 2)}\n`);
  return out;
}

/**
 * Calls the platform's `undo` endpoint, which is a delete when the entry has one version — every
 * entry `create` makes. Requires `--allow-delete` on top of `--allow-main` on purpose: the wording
 * elsewhere ("rollback", "revert") promised something reversible, and this isn't it. For an actual
 * rollback, see `vtex-cms restore`. A backup is written first regardless, same as `push`.
 */
export async function undoCommand(
  opts: {
    entry: string;
    branch?: string;
    contentType?: string;
    yes?: boolean;
    allowMain?: boolean;
    allowDelete?: boolean;
  },
  call: ManageCaller = callManage,
): Promise<number> {
  console.error(
    chalk.yellow(
      "! `undo` is deprecated — it deletes, it does not revert. Delete through review with `rm --entry <id> --branch <id>`, roll back with `restore --file <backup>`.",
    ),
  );
  const cfg = await config();
  if (!cfg) return 1;
  const branch = resolveBranch(opts.branch, Boolean(opts.allowMain));
  if (branch instanceof Error) return fail(branch);
  if (!opts.yes) {
    console.log(
      chalk.yellow(
        `dry run — this DELETES ${opts.entry} (every version, this branch and any other) rather than reverting it. Pass --allow-delete --yes to actually run it.`,
      ),
    );
    return 0;
  }
  if (!opts.allowDelete) {
    return fail(
      new Error(
        "cms undo destroys the entry, it does not revert it — pass --allow-delete to confirm, or use `vtex-cms restore` for a non-destructive rollback.",
      ),
    );
  }
  try {
    const contentType =
      opts.contentType ??
      (await listEntries(cfg, {}, call)).find((e) => e.id === opts.entry)?.contentTypeId;
    if (contentType) {
      const current = await getLastVersion(
        cfg,
        { contentType, entryId: opts.entry, branchId: branch },
        call,
      ).catch(() => null);
      if (current) console.log(chalk.dim(`  backup: ${writeBackup(current)}`));
    }
    await undoEntry(cfg, { branchId: branch, entryId: opts.entry }, call);
    console.log(`${chalk.green("✓")} ${opts.entry} deleted on ${branch}`);
    return 0;
  } catch (err) {
    return fail(err);
  }
}

/**
 * Whether an entry answers no route on `main` — the only kind `create` may copy.
 *
 * A duplicate inherits the source's versions and is born on `main` whatever branch the new content
 * is committed to. Copy a page with a slug and the live store gains a second entry answering that
 * slug, which this command cannot undo because its own commit lands on the branch. Copy one with
 * an empty slug and the copy is unreachable until the commit gives it its own.
 *
 * Sections deliberately do not count. The platform's own new-page template ships a placeholder
 * `BannerText` and `FastStore Starter` SEO, and the first commit overwrites all of it — what would
 * make a copy dangerous is a live route, not leftover content nobody can reach.
 */
async function hasNoRoute(
  cfg: Config,
  contentType: string,
  entryId: string,
  call: ManageCaller,
): Promise<boolean> {
  const version = await getLastVersion(cfg, { contentType, entryId, branchId: "main" }, call).catch(
    () => null,
  );
  if (!version) return true;
  return !unwrapValue(version.data?.slug);
}

/**
 * Create a page — a route the storefront will resolve — and nothing else. The sections stay empty
 * on purpose: `create` makes the address, `pull`/`push` fills it, which keeps the reviewable diff
 * of the content separate from the irreversible act of adding a page.
 *
 * There is no create-entry endpoint on the Content Platform, so this duplicates an existing entry
 * of the same content type and then overwrites it. Two consequences worth knowing before reading
 * the code: the copy is born on `main` regardless of `--branch` (only its *content* is branched),
 * and the API answers the duplicate with an empty body, so the new id has to be found by diffing
 * the entry list. Anything that fails after the copy exists deletes it again.
 */
export async function createCommand(
  opts: {
    contentType: string;
    slug: string;
    name?: string;
    branch?: string;
    from?: string;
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
  const branch = resolveBranch(opts.branch, Boolean(opts.allowMain));
  if (branch instanceof Error) return fail(branch);
  if (!opts.slug.startsWith("/")) {
    return fail(new Error(`Slug must start with "/" — got "${opts.slug}".`));
  }
  const name = opts.name ?? opts.slug;

  try {
    const types = await getContentTypes(cfg, call);
    const type = types[opts.contentType];
    if (!type) {
      return fail(
        new Error(
          `No content type "${opts.contentType}" on this store. Known: ${Object.keys(types).sort().join(", ")}.`,
        ),
      );
    }
    if (type.$singleton) {
      return fail(
        new Error(
          `"${opts.contentType}" is a singleton — its one entry already exists. Edit it with pull/push.`,
        ),
      );
    }

    const before = await listEntries(cfg, { contentType: opts.contentType }, call);
    if (before.some((e) => e.name === name)) {
      return fail(
        new Error(
          `An entry named "${name}" already exists. Pick another --name, or edit that one.`,
        ),
      );
    }
    let template: string | null = null;
    if (opts.from) {
      if (!(await hasNoRoute(cfg, opts.contentType, opts.from, call))) {
        return fail(
          new Error(
            `--from ${opts.from} answers a slug on main. A copy inherits it, so this would put a second entry on the live store at that same route. Point --from at an entry with no slug.`,
          ),
        );
      }
      template = opts.from;
    } else {
      for (const entry of before) {
        if (await hasNoRoute(cfg, opts.contentType, entry.id, call)) {
          template = entry.id;
          break;
        }
      }
    }
    if (!template) {
      return fail(
        new Error(
          `No routeless "${opts.contentType}" entry to copy. The platform can only create by duplicating, and a copy inherits the source's slug on main — so copying a live page would put a second entry on that same route. Leave one entry of this type with an empty slug for this to copy from.`,
        ),
      );
    }

    if (!opts.yes) {
      console.log(chalk.yellow("dry run — nothing written. Pass --yes to create."));
      console.log(`  ${opts.contentType} ${chalk.bold(opts.slug)} named "${name}"`);
      console.log(chalk.dim(`  copies entry ${template} · content committed on ${branch}`));
      return 0;
    }

    // After the dry run, because a dry run writes nothing and has no author; before the duplicate,
    // so a rejected author never leaves a copy behind to roll back.
    const author = resolveAuthor(opts.author);
    if (author instanceof Error) return fail(author);

    await duplicateEntry(cfg, { entryId: template }, call);
    const after = await listEntries(cfg, { contentType: opts.contentType }, call);
    const known = new Set(before.map((e) => e.id));
    const created = after.filter((e) => !known.has(e.id));
    if (created.length !== 1) {
      return fail(
        new Error(
          `Duplicated ${template} but found ${created.length} new entries instead of 1 — refusing to guess which is mine. Check the Admin listing.`,
        ),
      );
    }
    const entryId = created[0]!.id;

    try {
      await renameEntry(cfg, { entryId, name }, call);
      // The copy inherits the template's versions, so its own head — not the template's — is the
      // baseHash. A template that never had a version leaves the copy at null, its first commit.
      const copyHead = await getLastVersion(
        cfg,
        { contentType: opts.contentType, entryId, branchId: branch },
        call,
      ).catch(() => null);
      const head = copyHead?.baseHash ?? null;

      // No `schemaBinding` is sent, deliberately. #400 read the copyable draft's
      // `schemaBinding: null` as the cause, and it is a convincing lead — an Admin-authored page on
      // that account reads `{schemaId: "…@1.11.0", …}`. It is not the cause: a create with no
      // binding succeeds, and the platform then stores `@1.12.0` (the published version) on the new
      // entry by itself. Sending one duplicated work the platform already does.
      const commitInput = {
        branchId: branch,
        contentTypeId: opts.contentType,
        entryId,
        entryName: name,
        baseHash: head,
        data: newPageData(copyHead?.data, { slug: opts.slug, name }),
        message: opts.message ?? `vtex-cms create ${opts.slug}`,
        author,
        identifierKeys: null,
        searchKeywords: null,
      };
      const commit = await commitEntry(cfg, commitInput, call).catch((err) => {
        // The platform's VALIDATION_ERROR names no field, so the payload it rejected is the only
        // evidence there is. Write it next to the backups rather than dumping it to the terminal
        // (#400 asked for exactly this — the reporter could not see the body `create` sends).
        throw new Error(
          `${err instanceof Error ? err.message : err}\n  rejected payload: ${writeRejectedPayload(entryId, commitInput)}`,
        );
      });
      if (opts.json) {
        console.log(JSON.stringify({ entryId, slug: opts.slug, branch, commit }, null, 2));
        return 0;
      }
      console.log(
        `${chalk.green("✓")} ${opts.slug} — entry ${entryId}, commit ${commit.id} on ${branch}`,
      );
      console.log(
        chalk.dim(
          `  fill it:  vtex-cms pull --entry ${entryId} --content-type ${opts.contentType} --branch ${branch}`,
        ),
      );
      console.log(chalk.dim(`  undo it:  vtex-cms rm --entry ${entryId} --yes`));
      return 0;
    } catch (err) {
      // The copy is real content on main the moment it exists. Leaving a half-made page behind is
      // worse than failing, so unwind before reporting.
      await deleteEntry(cfg, { entryId }, call).catch(() => {});
      return fail(err);
    }
  } catch (err) {
    return fail(err);
  }
}

/**
 * Why `delete-on-merge` must not be sent for this entry, or null when it may.
 *
 * The platform accepts the call whatever the entry's state and leaves the result for the next
 * merge to find — the Admin is what keeps it sane, by only offering the action on an entry it has
 * just read the versions of. So read them too, and refuse every case that is not the plain one:
 * - no version on `main` → there is nothing on main to delete; the entry lives only on branches.
 * - already marked → a second mark is not idempotent-by-contract, it is just unknown.
 * - pending changes on this branch → "edit and also delete" is a state the Admin never produces;
 *   discard the changes first.
 * The last rule is stricter than anything observed in the Admin. It costs one extra step on a rare
 * case and rules out a state nobody has seen the platform merge.
 */
async function deleteOnMergeRefusal(
  cfg: Config,
  args: { entryId: string; branch: string; contentType?: string },
  call: ManageCaller,
): Promise<string | null> {
  const contentType =
    args.contentType ??
    (await listEntries(cfg, {}, call)).find((e) => e.id === args.entryId)?.contentTypeId;
  if (!contentType) return `No entry ${args.entryId} on ${cfg.account}/${cfg.store}.`;
  const versions = await listEntryVersions(cfg, { contentType, entryId: args.entryId }, call);
  if (!versions.some((v) => v.branchName === "main")) {
    return `${args.entryId} has no version on main, so there is nothing to delete from main on merge. To drop an entry that only exists on branches: \`vtex-cms rm --entry ${args.entryId} --yes\`.`;
  }
  if (versions.some((v) => v.isDeleteFromMainOnMerge)) {
    return `${args.entryId} is already marked for deletion on merge.`;
  }
  if (versions.some((v) => v.branchId === args.branch && v.branchName !== "main")) {
    return `${args.entryId} has unmerged changes on ${args.branch}. Discard them in the Admin (\`vtex-cms open --entry ${args.entryId} --branch ${args.branch}\`) before marking it for deletion.`;
  }
  return null;
}

/**
 * Deletes an entry. With `--branch`, through review (`delete-on-merge`); without, outright — every
 * version, every branch, immediately. `undo` used to be the third way to delete and is deprecated
 * in favour of this: it only ever deleted, whatever its name said.
 */
export async function rmCommand(
  opts: { entry: string; branch?: string; contentType?: string; author?: string; yes?: boolean },
  call: ManageCaller = callManage,
): Promise<number> {
  const cfg = await config();
  if (!cfg) return 1;

  // With a branch, deletion is a branch change: live on main until someone merges, undone like any
  // other change. It is the delete to reach for in a migration, so it is the one `--branch` picks.
  if (opts.branch !== undefined) {
    const branch = resolveBranch(opts.branch, false);
    if (branch instanceof Error) return fail(branch);
    try {
      const refusal = await deleteOnMergeRefusal(
        cfg,
        { entryId: opts.entry, branch, contentType: opts.contentType },
        call,
      );
      if (refusal) return fail(new Error(refusal));
    } catch (err) {
      return fail(err);
    }
    if (!opts.yes) {
      console.log(
        chalk.yellow(
          `dry run — would mark ${opts.entry} for deletion on ${branch}. It stays live until the branch is merged. Pass --yes.`,
        ),
      );
      return 0;
    }
    const author = resolveAuthor(opts.author);
    if (author instanceof Error) return fail(author);
    try {
      await markDeleteOnMerge(cfg, { branchId: branch, entryId: opts.entry, author }, call);
      console.log(
        `${chalk.green("✓")} ${opts.entry} marked for deletion on ${branch} — removed from main when it merges`,
      );
      return 0;
    } catch (err) {
      return fail(err);
    }
  }

  if (!opts.yes) {
    console.log(
      chalk.yellow(
        `dry run — would destroy ${opts.entry} on every branch, now. Pass --yes. (To delete through review instead: --branch <id>.)`,
      ),
    );
    return 0;
  }
  try {
    await deleteEntry(cfg, { entryId: opts.entry }, call);
    console.log(`${chalk.green("✓")} ${opts.entry} deleted`);
    return 0;
  } catch (err) {
    return fail(err);
  }
}

/**
 * Rename an entry. The name is the only thing the Admin listing shows, and `cms create` is what
 * usually gets it wrong: it duplicates a template and renames the copy, so a failure between the
 * two steps — or a duplicate made in the Admin — leaves a "<template> - Copy" sitting in the list
 * with no way to fix it from here.
 */
export async function renameCommand(
  opts: { entry: string; name: string; yes?: boolean; json?: boolean },
  call: ManageCaller = callManage,
): Promise<number> {
  const cfg = await config();
  if (!cfg) return 1;
  if (!UUID.test(opts.entry)) return fail(new Error(`Not an entry id: ${opts.entry}`));
  const name = opts.name.trim();
  if (!name) return fail(new Error("Name cannot be empty."));

  try {
    const entries = await listEntries(cfg, {}, call);
    const entry = entries.find((e) => e.id === opts.entry);
    if (!entry) return fail(new Error(`No entry ${opts.entry} on ${cfg.account}/${cfg.store}.`));

    if (!opts.yes) {
      console.log(chalk.yellow("dry run — nothing renamed. Pass --yes."));
      console.log(`  ${entry.name} → ${name}  ${chalk.dim(`(${entry.contentTypeId})`)}`);
      return 0;
    }

    await renameEntry(cfg, { entryId: opts.entry, name }, call);
    if (opts.json) {
      console.log(JSON.stringify({ entry: opts.entry, from: entry.name, to: name }, null, 2));
      return 0;
    }
    console.log(`${chalk.green("✓")} ${entry.name} → ${name}`);
    return 0;
  } catch (err) {
    return fail(err);
  }
}
