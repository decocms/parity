/** `doctor` and `schema push`: whether the account can render what the repo declares, and closing the gap. */

import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import chalk from "chalk";
import {
  type ManageCaller,
  type RegistryCaller,
  callManage,
  callRegistry,
  getContentTypes,
  getSchemaMeta,
  listEntries,
  listSchemaVersions,
  publishSchema,
} from "../client.ts";
import { propertyDrift, schemaDrift, suggestNextSchemaVersion } from "../schema-drift.ts";
import { describeSession, sessionState, vtexContentPluginAdvice } from "../session.ts";
import { config, fail } from "./shared.ts";

export async function doctorCommand(
  opts: { repo: string; json?: boolean },
  call: ManageCaller = callManage,
): Promise<number> {
  const cfg = await config();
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
          2,
        ),
      );
      return drift.some((d) => d.missingOnAccount.length > 0) ||
        blockingProps.length > 0 ||
        Boolean(storeMismatch)
        ? 1
        : 0;
    }
    if (session) console.log(`${chalk.green("✓")} ${session}`);
    if (pluginAdvice) console.log(`${chalk.yellow("!")} ${pluginAdvice}`);
    if (storeMismatch) console.log(`${chalk.red("✗")} ${storeMismatch}`);
    if (schema?.$id) console.log(chalk.dim(`  published schema: ${schema.$id}`));
    const blocking = drift.filter((d) => d.missingOnAccount.length > 0);
    if (blocking.length === 0 && propDrift.length === 0) {
      console.log(
        `${chalk.green("✓")} every section the repo declares is published on the account`,
      );
    }
    for (const d of blocking) {
      console.log(
        `${chalk.red("✗")} ${d.contentType}: ${d.missingOnAccount.join(", ")} ${chalk.dim(
          "— in the repo, not on the account. Upload the schema (`faststore cms-sync`) or it renders nothing.",
        )}`,
      );
    }
    for (const d of propDrift) {
      if (d.missingProps.length > 0) {
        console.log(
          `${chalk.red("✗")} ${d.contentType}: ${d.componentKey} — property ${d.missingProps.join(", ")} ${chalk.dim(
            "in the repo, not on the account. Upload the schema or it renders nothing.",
          )}`,
        );
      }
      if (d.newlyRequiredProps.length > 0) {
        console.log(
          `${chalk.yellow("!")} ${d.contentType}: ${d.componentKey} — ${d.newlyRequiredProps.join(", ")} ${chalk.dim(
            "now required locally but optional on the account. Entries authored before this change may not have it.",
          )}`,
        );
      }
    }
    for (const d of drift.filter((x) => x.missingInRepo.length > 0)) {
      console.log(
        `${chalk.gray("·")} ${d.contentType}: ${d.missingInRepo.length} section(s) published but not in the repo ${chalk.dim(
          "(usually core components the repo never overrode)",
        )}`,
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
export async function schemaPushCommand(
  opts: { repo: string; version?: string; yes?: boolean; json?: boolean },
  call: ManageCaller = callManage,
  registryCall: RegistryCaller = callRegistry,
): Promise<number> {
  const cfg = await config();
  if (!cfg) return 1;

  const schemaPath = join(opts.repo, "cms", "faststore", "schema.json");
  if (!existsSync(schemaPath)) {
    return fail(
      new Error(
        `No such file: ${schemaPath}. Generate it first (\`vtex content generate-schema\`).`,
      ),
    );
  }
  let schema: Record<string, unknown>;
  try {
    // Plain `JSON.parse`, not the JSONC reader: `schema.json` is GENERATED by
    // `vtex content generate-schema` and never carries comments, so running a comment stripper over
    // it is all risk and no benefit — it is exactly how #399 happened. The `.jsonc` sources under
    // `cms/faststore/` are the file class that legitimately needs stripping.
    schema = JSON.parse(readFileSync(schemaPath, "utf8")) as Record<string, unknown>;
  } catch (err) {
    return fail(
      new Error(`${schemaPath} is not valid JSON: ${err instanceof Error ? err.message : err}`),
    );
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
        if (d.missingProps.length > 0)
          console.log(`  + ${d.contentType}: ${d.componentKey} — ${d.missingProps.join(", ")}`);
      }
      if (drift.every((x) => x.missingOnAccount.length === 0) && propDrift.length === 0) {
        console.log(
          chalk.dim(
            "  no drift found by doctor's own check — uploading anyway publishes this exact schema as a new version",
          ),
        );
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
