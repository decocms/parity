/**
 * Read-only views: `stores`, `status`, `log`, `locales`, `schema ls`. Each is a screen of the Admin,
 * answered from the same endpoint that screen reads, so an agent (or a human in a terminal) can
 * see what the Admin would show without opening it. None of these write.
 */

import chalk from "chalk";
import {
  type BranchEntryTag,
  type ManageCaller,
  type RegistryCaller,
  callManage,
  callRegistry,
  getEntryHistory,
  getLocalesConfig,
  getSchemaResolution,
  listBranchEntries,
  listEntries,
  listSchemaVersions,
  listStores,
} from "../client.ts";
import { config, fail, resolveBranch } from "./shared.ts";

export async function storesCommand(
  opts: { json?: boolean },
  call: ManageCaller = callManage,
): Promise<number> {
  const cfg = await config({ storeOptional: true });
  if (!cfg) return 1;
  try {
    const stores = await listStores(cfg, call);
    if (opts.json) {
      console.log(JSON.stringify(stores, null, 2));
      return 0;
    }
    for (const s of stores) {
      const mark = s.id === cfg.store ? chalk.green("●") : " ";
      console.log(`${mark} ${s.id}${s.name && s.name !== s.id ? chalk.dim(`  ${s.name}`) : ""}`);
    }
    return 0;
  } catch (err) {
    return fail(err);
  }
}

const TAG_LABEL: Record<BranchEntryTag, string> = {
  new: "new",
  changed: "changed",
  deleteFromMainOnMerge: "delete on merge",
  main: "unchanged",
};

/**
 * What a branch would change if it were merged — the Admin's branch view, as text. This is what to
 * paste when handing a branch to whoever publishes it. Unchanged entries (tag `main`) are left out
 * unless asked for: on a real store they are hundreds of lines that say nothing.
 */
export async function statusCommand(
  opts: { branch: string; all?: boolean; json?: boolean },
  call: ManageCaller = callManage,
): Promise<number> {
  const cfg = await config();
  if (!cfg) return 1;
  const branch = resolveBranch(opts.branch, false);
  if (branch instanceof Error) return fail(branch);
  try {
    const res = await listBranchEntries(cfg, { branchId: branch }, call);
    const shown = opts.all ? res.entries : res.entries.filter((e) => e.tag !== "main");
    if (opts.json) {
      console.log(JSON.stringify({ ...res, entries: shown }, null, 2));
      return 0;
    }
    if (res.entries.length === 0) {
      return fail(
        new Error(
          `The branch view of ${cfg.store} lists no entries at all — wrong store, or the store is empty. Not reporting that as "nothing to merge".`,
        ),
      );
    }
    if (shown.length === 0) {
      console.log(
        `${chalk.green("✓")} nothing to merge — ${res.entries.length} entries, none changed on this branch`,
      );
      return 0;
    }
    const order: BranchEntryTag[] = ["new", "changed", "deleteFromMainOnMerge", "main"];
    for (const tag of order) {
      for (const e of shown.filter((x) => x.tag === tag)) {
        const color =
          tag === "deleteFromMainOnMerge"
            ? chalk.red
            : tag === "new"
              ? chalk.green
              : tag === "changed"
                ? chalk.yellow
                : chalk.gray;
        console.log(
          `${color(TAG_LABEL[tag].padEnd(16))} ${e.contentTypeId.padEnd(14)} ${e.id}  ${e.name}`,
        );
      }
    }
    // Tags the Admin does not render are still shown, so a new state is never silently dropped.
    for (const e of shown.filter((x) => !order.includes(x.tag))) {
      console.log(`${String(e.tag).padEnd(16)} ${e.contentTypeId.padEnd(14)} ${e.id}  ${e.name}`);
    }
    const totals = [
      res.totalNew !== undefined ? `${res.totalNew} new` : "",
      res.totalChanges !== undefined ? `${res.totalChanges} changes` : "",
      res.totalEntries !== undefined ? `${res.totalEntries} entries` : "",
    ].filter(Boolean);
    if (totals.length) console.log(chalk.dim(`  ${totals.join(" · ")}`));
    return 0;
  } catch (err) {
    return fail(err);
  }
}

/** The fields a history row is summarized by, when present. Anything else is left to `--json`. */
function historyLine(row: Record<string, unknown>): string {
  const pick = (...keys: string[]) =>
    keys.map((k) => row[k]).find((v) => typeof v === "string" && v) as string | undefined;
  // `versionId` is what `/versions/<id>` takes; `id` is the history row's own and is not.
  const id = pick("versionId", "id", "commitId") ?? "?";
  const when = pick("createdAt", "committedAt", "updatedAt", "date") ?? "";
  const where = pick("branchName", "branchId") ?? "";
  const who = pick("author", "authorEmail") ?? "";
  const what = [pick("type") === "merge" ? "[merge]" : "", pick("message") ?? ""]
    .filter(Boolean)
    .join(" ");
  return `${id}  ${chalk.dim(when)}  ${where}  ${who}  ${what}`.replace(/\s+$/, "");
}

/**
 * An entry's history, newest as the server sends it. The row shape is not pinned in this package,
 * so the text view summarizes the fields it recognizes and `--json` prints the rows untouched. Ids
 * from here (`versionId`) are what `pull --version-id` takes.
 */
export async function logCommand(
  opts: { entry: string; contentType?: string; json?: boolean },
  call: ManageCaller = callManage,
): Promise<number> {
  const cfg = await config();
  if (!cfg) return 1;
  try {
    const contentType =
      opts.contentType ??
      (await listEntries(cfg, {}, call)).find((e) => e.id === opts.entry)?.contentTypeId;
    if (!contentType)
      return fail(new Error(`No entry ${opts.entry} on ${cfg.account}/${cfg.store}.`));
    const history = await getEntryHistory(cfg, { contentType, entryId: opts.entry }, call);
    const rows = Array.isArray(history)
      ? history
      : Array.isArray((history as { history?: unknown })?.history)
        ? (history as { history: unknown[] }).history
        : null;
    if (opts.json || !rows) {
      if (!rows && !opts.json)
        console.error(chalk.dim("  (unrecognized history shape — printed as-is)"));
      console.log(JSON.stringify(history, null, 2));
      return 0;
    }
    if (rows.length === 0) {
      console.log(chalk.yellow(`no history for ${opts.entry}`));
      return 0;
    }
    for (const row of rows) console.log(historyLine((row ?? {}) as Record<string, unknown>));
    console.log(
      chalk.dim(
        `  a past version: vtex-cms pull --entry ${opts.entry} --content-type ${contentType} --branch <id> --version-id <versionId>`,
      ),
    );
    return 0;
  } catch (err) {
    return fail(err);
  }
}

/**
 * The store's locales. Every text leaf is a per-locale switch keyed by these ids, and a key that is
 * not one of them is rejected with a VALIDATION_ERROR that names no field — so this is the list to
 * check a hand-edited entry against.
 */
export async function localesCommand(
  opts: { json?: boolean },
  call: ManageCaller = callManage,
): Promise<number> {
  const cfg = await config();
  if (!cfg) return 1;
  try {
    const locales = await getLocalesConfig(cfg, call);
    if (opts.json) {
      console.log(JSON.stringify(locales, null, 2));
      return 0;
    }
    const list = locales.localesList ?? [];
    if (list.length === 0) {
      console.log(chalk.yellow(`no locales configured on ${cfg.store}`));
      return 0;
    }
    for (const l of list) {
      const tags = [
        l.id === locales.default ? "default" : "",
        l.active === false ? "inactive" : "",
        l.fallback ? `falls back to ${l.fallback}` : "",
      ].filter(Boolean);
      console.log(
        `${l.id}${l.name ? `  ${l.name}` : ""}${tags.length ? chalk.dim(`  (${tags.join(", ")})`) : ""}`,
      );
    }
    return 0;
  } catch (err) {
    return fail(err);
  }
}

/** Published schema versions, with the one the store resolves to marked — what `schema push` adds to. */
export async function schemaLsCommand(
  opts: { json?: boolean },
  call: ManageCaller = callManage,
  registryCall: RegistryCaller = callRegistry,
): Promise<number> {
  const cfg = await config();
  if (!cfg) return 1;
  try {
    const [versions, resolved] = await Promise.all([
      listSchemaVersions(cfg, registryCall),
      getSchemaResolution(cfg, {}, call).catch(() => null),
    ]);
    const current = resolved?.schema?.$id?.split("@")[1] ?? null;
    if (opts.json) {
      console.log(JSON.stringify({ current, versions }, null, 2));
      return 0;
    }
    if (versions.length === 0) {
      console.log(chalk.yellow(`no schema published for ${cfg.account}.${cfg.store}`));
      return 0;
    }
    for (const v of versions) {
      const id = v.version ?? [v.major, v.minor, v.patch].join(".");
      console.log(`${id === current ? chalk.green("●") : " "} ${id}`);
    }
    if (!current) console.log(chalk.dim("  (could not read which version the store resolves to)"));
    return 0;
  } catch (err) {
    return fail(err);
  }
}
