/**
 * `vtex-cms` — read and write VTEX Content Platform entries from the terminal, so migrating a
 * site's content stops being an afternoon in the Admin.
 *
 * Every write is a commit on a branch, carrying the `baseHash` the content was read at. That is
 * the platform's own model, and it is what makes this safe to automate: a concurrent edit makes
 * the commit fail instead of winning, `main` is never the default target, and `undo` is one call.
 *
 * The guardrails are here rather than in the caller on purpose. This command exists to be driven
 * by an agent, and an agent that has to remember to pass `--dry-run` will eventually not.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import chalk from "chalk";
import {
  type CmsCaller,
  type CmsConfig,
  type CmsVersion,
  type DeliveryCaller,
  type DeliveryEntry,
  type RegistryCaller,
  callCms,
  callDelivery,
  callRegistry,
  cmsConfigFromEnv,
  resolveTarget,
  saveTarget,
  tokenFromVtexSession,
  commitEntry,
  deleteEntry,
  duplicateEntry,
  getContentTypes,
  getLastVersion,
  getDeliveryEntry,
  getSchemaMeta,
  listBranches,
  listEntries,
  listSchemaVersions,
  publishSchema,
  renameEntry,
  undoEntry,
} from "./client.ts";
import {
  isAuthoredCollection,
  localeSwitch,
  sectionsOf,
  summarizeSections,
  toDataPlaneShape,
  unwrapValue,
} from "./authoring.ts";
import {
  describeSession,
  readVtexSession,
  sessionAdvice,
  runVtexLogin,
  sessionState,
  vtexBin,
  vtexContentPluginAdvice,
} from "./session.ts";
import {
  type FetchBytes,
  collectMediaUrls,
  foreignMedia,
  nodeFetchBytes,
  putMedia,
  rehostMedia,
} from "./media.ts";
import {
  parseJsonc,
  propertyDrift,
  schemaDrift,
  suggestNextSchemaVersion,
  unrenderableSections,
} from "./schema.ts";

/** Pulled entries and backups land here, relative to where the command runs. */
const OUTPUT = "vtex-cms-output";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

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
function withDataPlaneShape(contentType: string, data: Record<string, unknown>): Record<string, unknown> {
  if (DICT_SHAPE_CONTENT_TYPES.has(contentType)) return data;
  if (isAuthoredCollection(data.sections)) return data;
  return toDataPlaneShape(data) as Record<string, unknown>;
}

/**
 * Name the reason precisely instead of letting a 401 surface. Being logged out, holding a token
 * that expired overnight and being logged into the wrong account all fail the same way over HTTP,
 * and only one of them is what the user will guess.
 */
function config(): CmsConfig | null {
  const { account, store } = resolveTarget();
  if (!account || !store) {
    console.error(
      chalk.red(
        "Missing target. Run `vtex-cms login <account>`, or set VTEX_CMS_ACCOUNT and VTEX_CMS_STORE (the store id, not the account)."
      )
    );
    return null;
  }
  const state = sessionState(account);
  if (state.status !== "ok" && state.status !== "env-token") {
    console.error(chalk.red(sessionAdvice(state, account)));
    return null;
  }
  const cfg = cmsConfigFromEnv();
  if (!cfg) {
    console.error(chalk.red("Could not read a VTEX token. Run `vtex-cms login` or set VTEX_CMS_TOKEN."));
  }
  return cfg;
}

function fail(err: unknown): number {
  console.error(chalk.red(err instanceof Error ? err.message : String(err)));
  return 1;
}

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
  page: { slug: string; name: string }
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

/** Same backup shape `push` writes before committing — the one thing standing between a mistake and the Admin. */
function writeBackup(version: CmsVersion): string {
  const backup = join(OUTPUT, "backups", `${version.entryId}-${version.baseHash.slice(0, 12)}.json`);
  mkdirSync(dirname(backup), { recursive: true });
  writeFileSync(backup, `${JSON.stringify(version, null, 2)}\n`);
  return backup;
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
  cfg: CmsConfig,
  args: { contentType: string; data: Record<string, unknown>; branch: string },
  call: DeliveryCaller = callDelivery
): Promise<{ ok: boolean | null; reason: string; sections?: number }> {
  const pushedSections = sectionsOf(args.data).length;
  if (pushedSections === 0) {
    return { ok: null, reason: "nothing to verify — the pushed entry has no sections" };
  }
  if (args.branch !== "main") {
    return { ok: null, reason: `branch ${args.branch} is not published, so the data plane cannot see it yet` };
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

/**
 * The commit author, which the API insists is an email address and rejects anything else for.
 *
 * Getting this wrong costs more than it should: a non-email author answers `400 VALIDATION_ERROR
 * "Invalid request data"`, naming no field, so it reads as a malformed `data` payload and sends you
 * auditing the content. Default to whoever is logged in, since that is who the commit is really by.
 */
function resolveAuthor(explicit: string | undefined): string | Error {
  const author = explicit ?? readVtexSession()?.login;
  if (!author) {
    return new Error("Could not tell who is committing. Pass --author <email>.");
  }
  if (!author.includes("@")) {
    return new Error(`--author must be an email address — "${author}" is rejected as invalid request data.`);
  }
  return author;
}

/**
 * A branch name is not an address here: the Admin's own URLs redirect `/branches/test/...` to a
 * different branch entirely. Only ids address a branch, and `main` is the one name that resolves.
 */
function resolveBranch(branch: string | undefined, allowMain: boolean): string | Error {
  if (!branch) return new Error("--branch <id> is required. `vtex-cms ls --branches` lists them.");
  if (branch === "main") {
    return allowMain
      ? "main"
      : new Error("Refusing to write to main. Use a working branch, or pass --allow-main.");
  }
  if (!UUID.test(branch)) {
    return new Error(
      `"${branch}" is not a branch id. Branch names do not address a branch — pass the uuid from \`vtex-cms ls --branches\`.`
    );
  }
  return branch;
}

export async function cmsDoctorCommand(
  opts: { repo: string; json?: boolean },
  call: CmsCaller = callCms
): Promise<number> {
  const cfg = config();
  if (!cfg) return 1;
  const session = describeSession(sessionState(cfg.account));
  const pluginAdvice = vtexContentPluginAdvice();
  try {
    // Account-wide — no `store` in the path — so every entry's own `storeId` is a ground truth for
    // what the store id should be. A wrong value answers 200 [] for schema/entry lookups alike,
    // so this is the one check that actually catches it (see #324).
    const entries = await listEntries(cfg, {}, call);
    const storesInUse = [...new Set(entries.map((e) => e.storeId).filter(Boolean))];
    const storeMismatch =
      storesInUse.length > 0 && !storesInUse.includes(cfg.store)
        ? `The store is "${cfg.store}", but entries on this account use ${storesInUse.map((s) => `"${s}"`).join(", ")}. A wrong store id answers 200 with empty results instead of an error.`
        : null;

    const schema = await getSchemaMeta(cfg, call).catch(() => null);

    const types = await getContentTypes(cfg, call);
    const drift = schemaDrift(types, opts.repo);
    const propDrift = propertyDrift(types, opts.repo);
    const blockingProps = propDrift.filter((d) => d.missingProps.length > 0);
    if (opts.json) {
      console.log(
        JSON.stringify(
          {
            session,
            contentPlugin: pluginAdvice,
            storeMismatch,
            schemaId: schema?.$id ?? null,
            contentTypes: Object.keys(types),
            drift,
            propDrift,
          },
          null,
          2
        )
      );
      return drift.some((d) => d.missingOnAccount.length > 0) || blockingProps.length > 0 || Boolean(storeMismatch)
        ? 1
        : 0;
    }
    if (session) console.log(`${chalk.green("✓")} ${session}`);
    if (pluginAdvice) console.log(`${chalk.yellow("!")} ${pluginAdvice}`);
    if (storeMismatch) console.log(`${chalk.red("✗")} ${storeMismatch}`);
    if (schema?.$id) console.log(chalk.dim(`  published schema: ${schema.$id}`));
    const blocking = drift.filter((d) => d.missingOnAccount.length > 0);
    if (blocking.length === 0 && propDrift.length === 0) {
      console.log(`${chalk.green("✓")} every section the repo declares is published on the account`);
    }
    for (const d of blocking) {
      console.log(
        `${chalk.red("✗")} ${d.contentType}: ${d.missingOnAccount.join(", ")} ${chalk.dim(
          "— in the repo, not on the account. Upload the schema (`faststore cms-sync`) or it renders nothing."
        )}`
      );
    }
    for (const d of propDrift) {
      if (d.missingProps.length > 0) {
        console.log(
          `${chalk.red("✗")} ${d.contentType}: ${d.componentKey} — property ${d.missingProps.join(", ")} ${chalk.dim(
            "in the repo, not on the account. Upload the schema or it renders nothing."
          )}`
        );
      }
      if (d.newlyRequiredProps.length > 0) {
        console.log(
          `${chalk.yellow("!")} ${d.contentType}: ${d.componentKey} — ${d.newlyRequiredProps.join(", ")} ${chalk.dim(
            "now required locally but optional on the account. Entries authored before this change may not have it."
          )}`
        );
      }
    }
    for (const d of drift.filter((x) => x.missingInRepo.length > 0)) {
      console.log(
        `${chalk.gray("·")} ${d.contentType}: ${d.missingInRepo.length} section(s) published but not in the repo ${chalk.dim(
          "(usually core components the repo never overrode)"
        )}`
      );
    }
    return blocking.length > 0 || blockingProps.length > 0 || Boolean(storeMismatch) ? 1 : 0;
  } catch (err) {
    return fail(err);
  }
}

/**
 * `doctor` diagnoses a missing/drifted schema; this is the command that closes it. Reads the schema
 * file `faststore cms-sync` / `vtex content generate-schema` already produces
 * (`cms/faststore/schema.json`) and uploads it to the registry directly — the interactive CLI wraps
 * the same registry (see `client.ts`'s `publishSchema` docstring for where the endpoints came
 * from), but under a non-TTY it silently takes its defaults and exits having uploaded nothing, which
 * is the exact failure mode `doctor` exists to prevent.
 *
 * Never deletes the local schema file — the CLI's own last prompt does, defaulting to yes.
 */
export async function cmsSchemaPushCommand(
  opts: { repo: string; version?: string; yes?: boolean; json?: boolean },
  call: CmsCaller = callCms,
  registryCall: RegistryCaller = callRegistry
): Promise<number> {
  const cfg = config();
  if (!cfg) return 1;

  const schemaPath = join(opts.repo, "cms", "faststore", "schema.json");
  if (!existsSync(schemaPath)) {
    return fail(new Error(`No such file: ${schemaPath}. Generate it first (\`vtex content generate-schema\`).`));
  }
  let schema: Record<string, unknown>;
  try {
    // Plain `JSON.parse`, not the JSONC reader: `schema.json` is GENERATED by
    // `vtex content generate-schema` and never carries comments, so running a comment stripper over
    // it is all risk and no benefit — it is exactly how #399 happened. The `.jsonc` sources under
    // `cms/faststore/` are the file class that legitimately needs stripping.
    schema = JSON.parse(readFileSync(schemaPath, "utf8")) as Record<string, unknown>;
  } catch (err) {
    return fail(new Error(`${schemaPath} is not valid JSON: ${err instanceof Error ? err.message : err}`));
  }

  try {
    const baseSchemaId = `${cfg.account}.${cfg.store}`;
    const [types, versions] = await Promise.all([
      getContentTypes(cfg, call),
      listSchemaVersions(cfg, registryCall),
    ]);
    const drift = schemaDrift(types, opts.repo);
    const propDrift = propertyDrift(types, opts.repo);
    const version = opts.version ?? suggestNextSchemaVersion(versions);
    const targetId = `${baseSchemaId}@${version}`;

    if (opts.json) {
      console.log(JSON.stringify({ targetId, drift, propDrift }, null, 2));
    } else {
      console.log(chalk.dim(`  target: ${targetId}`));
      for (const d of drift.filter((x) => x.missingOnAccount.length > 0)) {
        console.log(`  + ${d.contentType}: ${d.missingOnAccount.join(", ")}`);
      }
      for (const d of propDrift) {
        if (d.missingProps.length > 0) console.log(`  + ${d.contentType}: ${d.componentKey} — ${d.missingProps.join(", ")}`);
      }
      if (drift.every((x) => x.missingOnAccount.length === 0) && propDrift.length === 0) {
        console.log(chalk.dim("  no drift found by doctor's own check — uploading anyway publishes this exact schema as a new version"));
      }
    }

    if (!opts.yes) {
      console.log(chalk.yellow("dry run — nothing uploaded. Pass --yes to publish."));
      return 0;
    }

    schema.$id = targetId;
    await publishSchema(cfg, schema, registryCall);
    console.log(`${chalk.green("✓")} published ${targetId}`);
    return 0;
  } catch (err) {
    return fail(err);
  }
}

export async function cmsLsCommand(
  opts: { contentType?: string; branches?: boolean; json?: boolean },
  call: CmsCaller = callCms
): Promise<number> {
  const cfg = config();
  if (!cfg) return 1;
  try {
    if (opts.branches) {
      const branches = await listBranches(cfg, call);
      if (opts.json) console.log(JSON.stringify(branches, null, 2));
      else for (const b of branches) console.log(`${b.id}  ${b.name}`);
      return 0;
    }
    const entries = await listEntries(cfg, { contentType: opts.contentType }, call);
    if (opts.json) {
      console.log(JSON.stringify(entries, null, 2));
      return 0;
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

/** The pulled file carries entryId, contentType, branch and baseHash, so `push` needs no flags. */
export async function cmsPullCommand(
  opts: { contentType: string; entry: string; branch: string; out?: string; json?: boolean },
  call: CmsCaller = callCms
): Promise<number> {
  const cfg = config();
  if (!cfg) return 1;
  const branch = resolveBranch(opts.branch, true);
  if (branch instanceof Error) return fail(branch);
  try {
    const version = await getLastVersion(
      cfg,
      { contentType: opts.contentType, entryId: opts.entry, branchId: branch },
      call
    );
    const out = opts.out ?? join(OUTPUT, "entries", `${opts.contentType}-${opts.entry}.json`);
    mkdirSync(dirname(out), { recursive: true });
    writeFileSync(out, `${JSON.stringify(version, null, 2)}\n`);
    if (opts.json) {
      console.log(JSON.stringify({ out, sections: sectionsOf(version.data).length }, null, 2));
      return 0;
    }
    console.log(`${chalk.green("✓")} ${out}`);
    if (version.inheritedFromMain) {
      console.log(chalk.dim("  (this branch has no changes to this entry yet — content read from main)"));
    }
    for (const line of summarizeSections(version.data)) console.log(`  ${line}`);
    return 0;
  } catch (err) {
    return fail(err);
  }
}

function readPulled(file: string): CmsVersion | Error {
  if (!existsSync(file)) return new Error(`No such file: ${file}`);
  try {
    return JSON.parse(readFileSync(file, "utf8")) as CmsVersion;
  } catch (err) {
    return new Error(`${file} is not valid JSON: ${err instanceof Error ? err.message : err}`);
  }
}

export async function cmsDiffCommand(
  opts: { file: string; branch?: string; json?: boolean },
  call: CmsCaller = callCms
): Promise<number> {
  const cfg = config();
  if (!cfg) return 1;
  const local = readPulled(opts.file);
  if (local instanceof Error) return fail(local);
  try {
    const remote = await getLastVersion(
      cfg,
      {
        contentType: local.contentType,
        entryId: local.entryId,
        branchId: opts.branch ?? local.branchId,
      },
      call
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
          "! the remote moved since this was pulled — pull again before pushing, or the commit is rejected"
        )
      );
    }
    return 1;
  } catch (err) {
    return fail(err);
  }
}

export async function cmsPushCommand(
  opts: {
    file: string;
    branch?: string;
    message?: string;
    author?: string;
    yes?: boolean;
    allowMain?: boolean;
    json?: boolean;
  },
  call: CmsCaller = callCms,
  deliveryCall: DeliveryCaller = callDelivery
): Promise<number> {
  const cfg = config();
  if (!cfg) return 1;
  const local = readPulled(opts.file);
  if (local instanceof Error) return fail(local);
  const branch = resolveBranch(opts.branch ?? local.branchId, Boolean(opts.allowMain));
  if (branch instanceof Error) return fail(branch);

  try {
    const types = await getContentTypes(cfg, call);
    const used = sectionsOf(local.data).map((s) => s.componentKey);
    const unrenderable = unrenderableSections(used, types[local.contentType]);
    if (unrenderable.length > 0) {
      return fail(
        new Error(
          `${unrenderable.join(", ")} not published on this account — the commit would succeed and render nothing. Upload the schema first (\`faststore cms-sync\`), or run \`vtex-cms doctor\`.`
        )
      );
    }

    const remote = await getLastVersion(
      cfg,
      { contentType: local.contentType, entryId: local.entryId, branchId: branch },
      call
    );
    if (remote.baseHash !== local.baseHash) {
      return fail(
        new Error(
          `Stale: pulled at ${local.baseHash.slice(0, 12)}, remote is at ${remote.baseHash.slice(0, 12)}. Pull again.`
        )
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
        `${chalk.yellow("!")} ${foreign.length} image(s) hosted off-account (${hosts}) — they rot when that host rotates a key or expires a signed URL.\n  vtex-cms media rehost --file ${opts.file} --yes`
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
      call
    ).catch((err) => {
      throw explainCommitError(err, used);
    });
    const rendered = await verifyRendered(
      cfg,
      { contentType: local.contentType, data: local.data, branch },
      deliveryCall
    );

    if (opts.json) {
      console.log(JSON.stringify({ commit, backup, rendered }, null, 2));
      return rendered.ok === false ? 1 : 0;
    }
    console.log(`${chalk.green("✓")} commit ${commit.id} on ${branch}`);
    console.log(
      chalk.dim(
        `  rollback: vtex-cms restore --file ${backup} --branch ${branch}${branch === "main" ? " --allow-main" : ""} --yes`
      )
    );
    console.log(chalk.dim(`  backup:   ${backup}`));
    if (rendered.ok === false) {
      return fail(
        new Error(
          `${rendered.reason}\n  The commit succeeded — this content is live and renders as nothing. Restore with:\n  vtex-cms restore --file ${backup} --branch ${branch}${branch === "main" ? " --allow-main" : ""} --yes`
        )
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
export async function cmsRestoreCommand(
  opts: { file: string; branch?: string; message?: string; author?: string; yes?: boolean; allowMain?: boolean; json?: boolean },
  call: CmsCaller = callCms
): Promise<number> {
  const cfg = config();
  if (!cfg) return 1;
  const backup = readPulled(opts.file);
  if (backup instanceof Error) return fail(backup);
  const branch = resolveBranch(opts.branch ?? backup.branchId, Boolean(opts.allowMain));
  if (branch instanceof Error) return fail(branch);

  try {
    const head = await getLastVersion(
      cfg,
      { contentType: backup.contentType, entryId: backup.entryId, branchId: branch },
      call
    );

    if (!opts.yes) {
      console.log(chalk.yellow("dry run — nothing written. Pass --yes to restore."));
      for (const line of summarizeSections(backup.data)) console.log(`  ${line}`);
      console.log(chalk.dim(`  branch ${branch} · entry ${backup.entryId} · ${backup.contentType}`));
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
      call
    );
    if (opts.json) {
      console.log(JSON.stringify({ commit }, null, 2));
      return 0;
    }
    console.log(`${chalk.green("✓")} ${backup.entryId} restored from ${opts.file}, commit ${commit.id} on ${branch}`);
    return 0;
  } catch (err) {
    return fail(err);
  }
}

/**
 * Calls the platform's `undo` endpoint, which is a delete when the entry has one version — every
 * entry `create` makes. Requires `--allow-delete` on top of `--allow-main` on purpose: the wording
 * elsewhere ("rollback", "revert") promised something reversible, and this isn't it. For an actual
 * rollback, see `vtex-cms restore`. A backup is written first regardless, same as `push`.
 */
export async function cmsUndoCommand(
  opts: { entry: string; branch?: string; contentType?: string; yes?: boolean; allowMain?: boolean; allowDelete?: boolean },
  call: CmsCaller = callCms
): Promise<number> {
  const cfg = config();
  if (!cfg) return 1;
  const branch = resolveBranch(opts.branch, Boolean(opts.allowMain));
  if (branch instanceof Error) return fail(branch);
  if (!opts.yes) {
    console.log(
      chalk.yellow(
        `dry run — this DELETES ${opts.entry} (every version, this branch and any other) rather than reverting it. Pass --allow-delete --yes to actually run it.`
      )
    );
    return 0;
  }
  if (!opts.allowDelete) {
    return fail(
      new Error(
        "cms undo destroys the entry, it does not revert it — pass --allow-delete to confirm, or use `vtex-cms restore` for a non-destructive rollback."
      )
    );
  }
  try {
    const contentType = opts.contentType ?? (await listEntries(cfg, {}, call)).find((e) => e.id === opts.entry)?.contentTypeId;
    if (contentType) {
      const current = await getLastVersion(cfg, { contentType, entryId: opts.entry, branchId: branch }, call).catch(
        () => null
      );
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
async function hasNoRoute(cfg: CmsConfig, contentType: string, entryId: string, call: CmsCaller): Promise<boolean> {
  const version = await getLastVersion(cfg, { contentType, entryId, branchId: "main" }, call).catch(() => null);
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
export async function cmsCreateCommand(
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
  call: CmsCaller = callCms
): Promise<number> {
  const cfg = config();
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
        new Error(`No content type "${opts.contentType}" on this store. Known: ${Object.keys(types).sort().join(", ")}.`)
      );
    }
    if (type.$singleton) {
      return fail(
        new Error(`"${opts.contentType}" is a singleton — its one entry already exists. Edit it with pull/push.`)
      );
    }

    const before = await listEntries(cfg, { contentType: opts.contentType }, call);
    if (before.some((e) => e.name === name)) {
      return fail(new Error(`An entry named "${name}" already exists. Pick another --name, or edit that one.`));
    }
    let template: string | null = null;
    if (opts.from) {
      if (!(await hasNoRoute(cfg, opts.contentType, opts.from, call))) {
        return fail(
          new Error(
            `--from ${opts.from} answers a slug on main. A copy inherits it, so this would put a second entry on the live store at that same route. Point --from at an entry with no slug.`
          )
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
          `No routeless "${opts.contentType}" entry to copy. The platform can only create by duplicating, and a copy inherits the source's slug on main — so copying a live page would put a second entry on that same route. Leave one entry of this type with an empty slug for this to copy from.`
        )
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
          `Duplicated ${template} but found ${created.length} new entries instead of 1 — refusing to guess which is mine. Check the Admin listing.`
        )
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
        call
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
        throw new Error(`${err instanceof Error ? err.message : err}\n  rejected payload: ${writeRejectedPayload(entryId, commitInput)}`);
      });
      if (opts.json) {
        console.log(JSON.stringify({ entryId, slug: opts.slug, branch, commit }, null, 2));
        return 0;
      }
      console.log(`${chalk.green("✓")} ${opts.slug} — entry ${entryId}, commit ${commit.id} on ${branch}`);
      console.log(chalk.dim(`  fill it:  vtex-cms pull --entry ${entryId} --content-type ${opts.contentType} --branch ${branch}`));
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

/** Deletes an entry outright — every version, every branch. `undo` is the reversible one. */
export async function cmsRmCommand(
  opts: { entry: string; yes?: boolean },
  call: CmsCaller = callCms
): Promise<number> {
  const cfg = config();
  if (!cfg) return 1;
  if (!opts.yes) {
    console.log(chalk.yellow(`dry run — would destroy ${opts.entry} on every branch. Pass --yes.`));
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
 * Image URLs in an entry that the target account does not serve. Shared by `media scan`, `media
 * rehost` and the warning `push` prints, so all three agree on what "foreign" means.
 */
function foreignImagesIn(cfg: CmsConfig, data: unknown) {
  return foreignMedia(collectMediaUrls(data), cfg.account);
}

export async function cmsMediaScanCommand(opts: {
  file: string;
  json?: boolean;
}): Promise<number> {
  const cfg = config();
  if (!cfg) return 1;
  const local = readPulled(opts.file);
  if (local instanceof Error) return fail(local);

  const foreign = foreignImagesIn(cfg, local.data);
  const checked = await Promise.all(
    foreign.map(async (ref) => {
      const status = await fetch(ref.url, { method: "HEAD", signal: AbortSignal.timeout(15_000) })
        .then((r) => r.status)
        .catch(() => 0);
      return { ...ref, status };
    })
  );

  if (opts.json) {
    console.log(JSON.stringify({ total: collectMediaUrls(local.data).length, foreign: checked }, null, 2));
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

export async function cmsMediaRehostCommand(
  opts: { file: string; yes?: boolean; json?: boolean },
  fetchBytes: FetchBytes = nodeFetchBytes
): Promise<number> {
  const cfg = config();
  if (!cfg) return 1;
  const local = readPulled(opts.file);
  if (local instanceof Error) return fail(local);

  const foreign = foreignImagesIn(cfg, local.data);
  if (foreign.length === 0) {
    console.log(`${chalk.green("✓")} nothing to rehost — every image is already on ${cfg.account}`);
    return 0;
  }

  if (!opts.yes) {
    console.log(chalk.yellow("dry run — nothing uploaded. Pass --yes to rehost."));
    for (const r of foreign) console.log(`  ${new URL(r.url).hostname} ${chalk.dim(r.path)}`);
    console.log(chalk.dim(`  ${foreign.length} image(s) would be uploaded to ${cfg.account} and added to the media gallery`));
    return 0;
  }

  try {
    const { data, report } = await rehostMedia(local.data, {
      fetchBytes,
      put: putMedia(cfg),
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

/**
 * Rename an entry. The name is the only thing the Admin listing shows, and `cms create` is what
 * usually gets it wrong: it duplicates a template and renames the copy, so a failure between the
 * two steps — or a duplicate made in the Admin — leaves a "<template> - Copy" sitting in the list
 * with no way to fix it from here.
 */
export async function cmsRenameCommand(
  opts: { entry: string; name: string; yes?: boolean; json?: boolean },
  call: CmsCaller = callCms
): Promise<number> {
  const cfg = config();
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

/**
 * `vtex login` plus the one thing it does not know: the store id. Every other command needs both,
 * and the store is the one people get wrong — it is not the account, and a wrong one answers
 * `200 []` instead of an error (#324).
 *
 * So without `--store`, read it off the account's own entries (the same account-wide read `doctor`
 * trusts) and only accept an unambiguous answer. Zero entries is not "no store", it is "cannot
 * tell"; several is a choice for the human.
 */
export async function loginCommand(
  opts: { account: string; store?: string },
  deps: {
    login?: (account: string) => number;
    call?: CmsCaller;
    home?: string;
  } = {}
): Promise<number> {
  const login =
    deps.login ??
    ((account: string) => {
      const bin = vtexBin();
      if (!bin) {
        console.error(chalk.red(sessionAdvice({ status: "no-cli" }, account)));
        return 1;
      }
      return runVtexLogin(bin, account);
    });
  const code = login(opts.account);
  if (code !== 0) return fail(new Error(`vtex login ${opts.account} exited ${code}.`));

  let store = opts.store;
  if (!store) {
    const token = tokenFromVtexSession(deps.home);
    if (!token) return fail(new Error("Logged in, but no session token was written. Run it again."));
    // `listEntries` is account-wide — no store in its path — which is exactly why it can answer this.
    const cfg: CmsConfig = { account: opts.account, store: "", token };
    try {
      const entries = await listEntries(cfg, {}, deps.call ?? callCms);
      const stores = [...new Set(entries.map((e) => e.storeId).filter(Boolean))];
      if (stores.length !== 1) {
        return fail(
          new Error(
            stores.length === 0
              ? `${opts.account} has no entries to read a store id from. Pass --store <id>.`
              : `${opts.account} has entries in ${stores.map((s) => `"${s}"`).join(", ")}. Pass --store <id>.`
          )
        );
      }
      store = stores[0]!;
    } catch (err) {
      return fail(err);
    }
  }

  const file = saveTarget({ account: opts.account, store }, deps.home);
  console.log(`${chalk.green("✓")} ${opts.account} · store ${store}`);
  console.log(chalk.dim(`  saved to ${file} — VTEX_CMS_ACCOUNT / VTEX_CMS_STORE still override it`));
  return 0;
}
