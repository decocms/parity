/**
 * The command tree, built onto whatever `Command` the caller hands in. `vtex-cms` mounts it at the
 * root; parity mounts the same tree under `parity cms`, so the two can never drift apart.
 */

import { Command } from "commander";
import {
  diffCommand,
  lsCommand,
  pullCommand,
  pushCommand,
  restoreCommand,
} from "./commands/entries.ts";
import {
  branchCreateCommand,
  branchLsCommand,
  branchRmCommand,
  branchValidateCommand,
} from "./commands/branch.ts";
import { exportCommand } from "./commands/export.ts";
import { importCommand } from "./commands/import.ts";
import { loginCommand, whoamiCommand } from "./commands/login.ts";
import { mediaRehostCommand, mediaScanCommand } from "./commands/media.ts";
import { openCommand } from "./commands/open.ts";
import {
  webopsDeploysLsCommand,
  webopsDeploysShowCommand,
  webopsEnvGetCommand,
  webopsEnvLsCommand,
  webopsEnvRmCommand,
  webopsEnvSetCommand,
  webopsRedeployCommand,
} from "./commands/webops.ts";
import {
  localesCommand,
  logCommand,
  schemaLsCommand,
  statusCommand,
  storesCommand,
} from "./commands/read.ts";
import { createCommand, renameCommand, rmCommand, undoCommand } from "./commands/pages.ts";
import { doctorCommand, schemaPushCommand } from "./commands/schema.ts";

export const DESCRIPTION =
  "Read and write VTEX Content Platform entries — the CMS behind FastStore v4. Every write is a commit on a branch carrying the baseHash it was read at, so a concurrent edit fails the commit instead of silently winning. Start with `login <account>`; VTEX_CMS_ACCOUNT / VTEX_CMS_STORE / VTEX_CMS_TOKEN override what it saved.";

/**
 * The standalone root. `enablePositionalOptions` is load-bearing: without it the root's `--version`
 * wins over any subcommand's, so `schema push --version 1.2.0` printed the CLI's own version and
 * exited 0 — a publish that silently did nothing. Mounting under another root (parity) needs the
 * same call on that root.
 */
export function createProgram(version: string): Command {
  return registerCommands(
    new Command("vtex-cms").description(DESCRIPTION).version(version).enablePositionalOptions(),
  );
}

export function registerCommands(cmd: Command): Command {
  return cmd
    .addCommand(
      new Command("login")
        .description(
          "Sign into a VTEX account — SSO in the browser, the VTEX ID flow the toolbelt uses, no toolbelt needed — and remember the account and its store id. The session renews itself when it expires. Without --store, asks the account for its stores and fails rather than guess if there is not exactly one.",
        )
        .argument("<account>", "VTEX account, e.g. mystore")
        .option(
          "--store <id>",
          "Store id inside the account (default: discovered from its entries)",
        )
        .action(async (account, opts) => {
          process.exit(await loginCommand({ account, store: opts.store }));
        }),
    )
    .addCommand(
      new Command("whoami")
        .description(
          "Show the account, store and session the next command will use, and where each came from (env or saved login). No request is made. Exit 1 when the next command would refuse — i.e. a human needs to log in.",
        )
        .option("--json", "Emit structured JSON instead of human-readable text", false)
        .action((opts) => {
          process.exit(whoamiCommand({ json: Boolean(opts.json) }));
        }),
    )
    .addCommand(
      new Command("export")
        .description(
          "Write every entry of the store, as it is on one branch, to a directory — one file per entry in the shape `pull` writes, plus index.json. Read-only. Run it before a migration writes anything: each file is a valid `restore --file` input.",
        )
        .requiredOption("--branch <id>", "Branch id, or main")
        .option("--content-type <name>", "Only this content type")
        .option("--out <dir>", "Directory (default: vtex-cms-output/export/<branch>-<timestamp>/)")
        .option("--json", "Emit structured JSON instead of human-readable text", false)
        .action(async (opts) => {
          process.exit(
            await exportCommand({
              branch: opts.branch,
              contentType: opts.contentType,
              out: opts.out,
              json: Boolean(opts.json),
            }),
          );
        }),
    )
    .addCommand(
      new Command("branch")
        .description("Branches: where content waits for review before a human publishes it.")
        .addCommand(
          new Command("ls")
            .description("List branches — their ids are what every write needs.")
            .option("--json", "Emit structured JSON instead of human-readable text", false)
            .action(async (opts) => {
              process.exit(await branchLsCommand({ json: Boolean(opts.json) }));
            }),
        )
        .addCommand(
          new Command("create")
            .description(
              "Create a content branch, the same call the Admin makes. Refuses a name already in use. Dry run unless --yes.",
            )
            .argument("<name>", "Branch name")
            .option(
              "--description <text>",
              "Shown in the Admin's branch list (max 120 characters, as the Admin allows)",
            )
            .option("--author <email>", "Author (default: the logged-in VTEX user)")
            .option("--yes", "Actually create. Without it, this is a dry run.", false)
            .option("--json", "Emit structured JSON instead of human-readable text", false)
            .action(async (name, opts) => {
              process.exit(
                await branchCreateCommand({
                  name,
                  description: opts.description,
                  author: opts.author,
                  yes: Boolean(opts.yes),
                  json: Boolean(opts.json),
                }),
              );
            }),
        )
        .addCommand(
          new Command("rm")
            .description(
              "Drop a branch and every change on it that was not merged. Never main. Dry run unless --yes.",
            )
            .argument("<id>", "Branch id")
            .option("--author <email>", "Author (default: the logged-in VTEX user)")
            .option("--yes", "Actually drop it. Without it, this is a dry run.", false)
            .action(async (id, opts) => {
              process.exit(
                await branchRmCommand({ branch: id, author: opts.author, yes: Boolean(opts.yes) }),
              );
            }),
        )
        .addCommand(
          new Command("validate")
            .description(
              "Run the Admin's pre-publish validation on a branch and print its answer. Publishing itself stays in the Admin, with a human.",
            )
            .argument("<id>", "Branch id")
            .action(async (id) => {
              process.exit(await branchValidateCommand({ branch: id }));
            }),
        ),
    )
    .addCommand(
      new Command("open")
        .description(
          "Print the Admin URL for an entry (or the branch list), and open it when run at a terminal.",
        )
        .option("--entry <id>", "Entry to open")
        .option("--branch <id>", "Branch to open it on (default: main)")
        .option("--content-type <name>", "Skip the entry lookup")
        .option("--print", "Only print the URL", false)
        .action(async (opts) => {
          process.exit(
            await openCommand({
              entry: opts.entry,
              branch: opts.branch,
              contentType: opts.contentType,
              print: Boolean(opts.print),
            }),
          );
        }),
    )
    .addCommand(
      new Command("import")
        .description(
          "Push every entry file in a directory (an `export`, or a folder of `pull`s) onto a branch — each through the same checks as `push`, skipping the ones that did not change. Dry run unless --yes.",
        )
        .argument("<dir>", "Directory of entry files")
        .requiredOption("--branch <id>", "Target branch")
        .option("--message <text>", "Commit message")
        .option("--author <email>", "Commit author (default: the logged-in VTEX user)")
        .option("--yes", "Actually write. Without it, this is a dry run.", false)
        .option("--allow-main", "Permit committing straight to main", false)
        .action(async (dir, opts) => {
          process.exit(
            await importCommand({
              dir,
              branch: opts.branch,
              message: opts.message,
              author: opts.author,
              yes: Boolean(opts.yes),
              allowMain: Boolean(opts.allowMain),
            }),
          );
        }),
    )
    .addCommand(
      new Command("stores")
        .description(
          "List the account's stores, marking the one in use. Store ids are what VTEX_CMS_STORE / login --store take.",
        )
        .option("--json", "Emit structured JSON instead of human-readable text", false)
        .action(async (opts) => {
          process.exit(await storesCommand({ json: Boolean(opts.json) }));
        }),
    )
    .addCommand(
      new Command("status")
        .description(
          "What a branch would change if merged: new, changed and marked-for-deletion entries, as the Admin's branch view shows them. Read-only — paste it when handing a branch over.",
        )
        .requiredOption("--branch <id>", "Branch id")
        .option("--all", "Also list the entries the branch leaves unchanged", false)
        .option("--json", "Emit structured JSON instead of human-readable text", false)
        .action(async (opts) => {
          process.exit(
            await statusCommand({
              branch: opts.branch,
              all: Boolean(opts.all),
              json: Boolean(opts.json),
            }),
          );
        }),
    )
    .addCommand(
      new Command("log")
        .description(
          "An entry's version history, from the platform — not just the local backups. Version ids feed `pull --version-id`, and `restore --file` puts one back.",
        )
        .requiredOption("--entry <id>", "Entry id")
        .option("--content-type <name>", "Skip the entry lookup")
        .option("--json", "Emit structured JSON instead of human-readable text", false)
        .action(async (opts) => {
          process.exit(
            await logCommand({
              entry: opts.entry,
              contentType: opts.contentType,
              json: Boolean(opts.json),
            }),
          );
        }),
    )
    .addCommand(
      new Command("locales")
        .description(
          "The store's locales, default and fallbacks — the keys every per-locale text field is switched on.",
        )
        .option("--json", "Emit structured JSON instead of human-readable text", false)
        .action(async (opts) => {
          process.exit(await localesCommand({ json: Boolean(opts.json) }));
        }),
    )
    .addCommand(
      new Command("doctor")
        .description(
          "Compare the sections the repo declares against the ones published on the account. A section that exists in code but was never uploaded commits fine and renders nothing — this is the check that catches it.",
        )
        .option("--repo <path>", "Repo holding cms/faststore/pages/", ".")
        .option("--json", "Emit structured JSON instead of human-readable text", false)
        .action(async (opts) => {
          process.exit(await doctorCommand({ repo: opts.repo, json: Boolean(opts.json) }));
        }),
    )
    .addCommand(
      new Command("schema")
        .description("Manage the published schema registry.")
        .addCommand(
          new Command("ls")
            .description("Published schema versions, with the one the store resolves to marked.")
            .option("--json", "Emit structured JSON instead of human-readable text", false)
            .action(async (opts) => {
              process.exit(await schemaLsCommand({ json: Boolean(opts.json) }));
            }),
        )
        .addCommand(
          new Command("push")
            .description(
              "Upload cms/faststore/schema.json to the registry as a new version. Dry run unless --yes; never deletes the local file.",
            )
            .option("--repo <path>", "Repo holding cms/faststore/schema.json", ".")
            .option("--version <semver>", "Version to publish (default: next minor bump)")
            .option("--yes", "Actually publish. Without it, this is a dry run.", false)
            .option("--json", "Emit structured JSON instead of human-readable text", false)
            .action(async (opts) => {
              process.exit(
                await schemaPushCommand({
                  repo: opts.repo,
                  version: opts.version,
                  yes: Boolean(opts.yes),
                  json: Boolean(opts.json),
                }),
              );
            }),
        ),
    )
    .addCommand(
      new Command("ls")
        .description(
          "List entries, or branches with --branches. Branch ids are what every write needs.",
        )
        .option("--content-type <name>", "Filter by content type (home, landingPage, plp, ...)")
        .option("--name <text>", "Entries whose name contains this, as the Admin's search box")
        .option("--since <YYYY-MM-DD>", "Entries updated since this date")
        .option("--branch <id>", "Only entries with a version on this branch")
        .option("--all-stores", "Include entries of every store on the account", false)
        .option("--branches", "List branches instead of entries", false)
        .option("--json", "Emit structured JSON instead of human-readable text", false)
        .action(async (opts) => {
          process.exit(
            await lsCommand({
              contentType: opts.contentType,
              name: opts.name,
              since: opts.since,
              branch: opts.branch,
              allStores: Boolean(opts.allStores),
              branches: Boolean(opts.branches),
              json: Boolean(opts.json),
            }),
          );
        }),
    )
    .addCommand(
      new Command("pull")
        .description(
          "Write one entry to a local JSON file, in the authoring shape. The file carries entryId, contentType, branch and baseHash, so push needs no flags.",
        )
        .requiredOption("--content-type <name>", "home, landingPage, plp, ...")
        .requiredOption("--entry <id>", "Entry id (from `vtex-cms ls`)")
        .requiredOption("--branch <id>", "Branch id, or main")
        .option(
          "--version-id <id>",
          "A past version (ids from `log`) — restore it with `restore --file`",
        )
        .option(
          "--out <path>",
          "Output file (default: vtex-cms-output/entries/<contentType>-<entry>.json)",
        )
        .option("--json", "Emit structured JSON instead of human-readable text", false)
        .action(async (opts) => {
          process.exit(
            await pullCommand({
              contentType: opts.contentType,
              entry: opts.entry,
              branch: opts.branch,
              version: opts.versionId,
              out: opts.out,
              json: Boolean(opts.json),
            }),
          );
        }),
    )
    .addCommand(
      new Command("media")
        .description(
          "Move the images an entry points at onto this account. Content migrated from another site keeps that site's CDN URLs, which stop working the day it rotates a key or a signed URL expires — and nobody notices until the page renders empty frames.",
        )
        .addCommand(
          new Command("scan")
            .description(
              "List the entry's images that are served by another host, with the status each one answers today.",
            )
            .requiredOption("--file <path>", "File written by `vtex-cms pull`")
            .option("--json", "Emit structured JSON instead of human-readable text", false)
            .action(async (opts) => {
              process.exit(await mediaScanCommand({ file: opts.file, json: Boolean(opts.json) }));
            }),
        )
        .addCommand(
          new Command("rehost")
            .description(
              "Download each off-account image, upload it to this account's File Manager, register it in the Admin's media gallery so it is pickable there, and rewrite the pulled file to the new URLs. Dry run unless --yes. Push the file afterwards.",
            )
            .requiredOption("--file <path>", "File written by `vtex-cms pull`")
            .option("--yes", "Actually upload and rewrite. Without it, this is a dry run.", false)
            .option("--json", "Emit structured JSON instead of human-readable text", false)
            .action(async (opts) => {
              process.exit(
                await mediaRehostCommand({
                  file: opts.file,
                  yes: Boolean(opts.yes),
                  json: Boolean(opts.json),
                }),
              );
            }),
        ),
    )
    .addCommand(
      new Command("webops")
        .description(
          "FastStore WebOps project of the account: its environment variables and production redeploy. Uses the same login as every other command.",
        )
        .addCommand(
          new Command("env")
            .description("Environment variables of the storefront build.")
            .addCommand(
              new Command("ls")
                .description(
                  "List the variable names. --values also reads each value (credentials masked unless --reveal).",
                )
                .option("--values", "Read and print each value", false)
                .option("--reveal", "Do not mask credentials", false)
                .option("--project <id>", "WebOps project id, when the account has more than one")
                .option("--json", "Emit structured JSON instead of human-readable text", false)
                .action(async (opts) => {
                  process.exit(
                    await webopsEnvLsCommand({
                      values: Boolean(opts.values),
                      reveal: Boolean(opts.reveal),
                      project: opts.project,
                      json: Boolean(opts.json),
                    }),
                  );
                }),
            )
            .addCommand(
              new Command("get")
                .description("Print one variable's value (credentials masked unless --reveal).")
                .argument("<key>", "Variable name")
                .option("--reveal", "Do not mask credentials", false)
                .option("--project <id>", "WebOps project id, when the account has more than one")
                .option("--json", "Emit structured JSON instead of human-readable text", false)
                .action(async (key, opts) => {
                  process.exit(
                    await webopsEnvGetCommand(key, {
                      reveal: Boolean(opts.reveal),
                      project: opts.project,
                      json: Boolean(opts.json),
                    }),
                  );
                }),
            )
            .addCommand(
              new Command("set")
                .description(
                  "Create or update variables from KEY=value pairs and/or a dotenv file. Shows create / update / unchanged first. Dry run unless --yes. Takes effect on the next build.",
                )
                .argument("[assignments...]", "KEY=value pairs")
                .option("--file <path>", "Dotenv file with KEY=value lines")
                .option("--yes", "Actually write. Without it, this is a dry run.", false)
                .option("--project <id>", "WebOps project id, when the account has more than one")
                .option("--json", "Emit structured JSON instead of human-readable text", false)
                .action(async (assignments, opts) => {
                  process.exit(
                    await webopsEnvSetCommand(assignments ?? [], {
                      file: opts.file,
                      yes: Boolean(opts.yes),
                      project: opts.project,
                      json: Boolean(opts.json),
                    }),
                  );
                }),
            )
            .addCommand(
              new Command("rm")
                .description("Delete variables. Dry run unless --yes.")
                .argument("<keys...>", "Variable names")
                .option("--yes", "Actually delete. Without it, this is a dry run.", false)
                .option("--project <id>", "WebOps project id, when the account has more than one")
                .action(async (keys, opts) => {
                  process.exit(
                    await webopsEnvRmCommand(keys, {
                      yes: Boolean(opts.yes),
                      project: opts.project,
                    }),
                  );
                }),
            ),
        )
        .addCommand(
          new Command("deploys")
            .description("Builds of the project: list them, or open one with its steps and logs.")
            .addCommand(
              new Command("ls")
                .description(
                  "Recent builds, newest first: status, production or preview, branch@commit, duration, which one is live, and why it failed.",
                )
                .option("--limit <n>", "How many", (v) => Number.parseInt(v, 10), 10)
                .option("--production", "Only production builds", false)
                .option("--branch <name>", "Only builds of this branch")
                .option("--project <id>", "WebOps project id, when the account has more than one")
                .option("--json", "Emit structured JSON instead of human-readable text", false)
                .action(async (opts) => {
                  process.exit(
                    await webopsDeploysLsCommand({
                      limit: opts.limit,
                      production: Boolean(opts.production),
                      branch: opts.branch,
                      project: opts.project,
                      json: Boolean(opts.json),
                    }),
                  );
                }),
            )
            .addCommand(
              new Command("show")
                .description(
                  "One build with every step's status and log (the newest when no id is given). A failure with only the pre-build scan in the log failed before compiling.",
                )
                .argument("[id]", "Deployment id (from `deploys ls`)")
                .option("--tail <n>", "Log lines per step", (v) => Number.parseInt(v, 10), 60)
                .option("--project <id>", "WebOps project id, when the account has more than one")
                .option("--json", "Emit structured JSON instead of human-readable text", false)
                .action(async (id, opts) => {
                  process.exit(
                    await webopsDeploysShowCommand(id, {
                      tail: opts.tail,
                      project: opts.project,
                      json: Boolean(opts.json),
                    }),
                  );
                }),
            ),
        )
        .addCommand(
          new Command("redeploy")
            .description(
              "Rebuild the current production deployment, so new variables take effect. Dry run unless --yes.",
            )
            .option("--yes", "Actually trigger the build. Without it, this is a dry run.", false)
            .option("--project <id>", "WebOps project id, when the account has more than one")
            .action(async (opts) => {
              process.exit(
                await webopsRedeployCommand({ yes: Boolean(opts.yes), project: opts.project }),
              );
            }),
        ),
    )
    .addCommand(
      new Command("diff")
        .description(
          "Compare a pulled file against the branch it came from. Exit 1 when they differ.",
        )
        .requiredOption("--file <path>", "File written by `vtex-cms pull`")
        .option("--branch <id>", "Compare against a different branch")
        .option("--json", "Emit structured JSON instead of human-readable text", false)
        .action(async (opts) => {
          process.exit(
            await diffCommand({
              file: opts.file,
              branch: opts.branch,
              json: Boolean(opts.json),
            }),
          );
        }),
    )
    .addCommand(
      new Command("push")
        .description(
          "Commit a pulled file back. Dry run unless --yes. Refuses main without --allow-main, refuses a stale baseHash, refuses sections the account cannot render, refuses content the published schema rejects (naming the path), and backs the remote up before writing.",
        )
        .requiredOption("--file <path>", "File written by `vtex-cms pull`")
        .option("--branch <id>", "Target branch (default: the branch in the file)")
        .option("--message <text>", "Commit message", "vtex-cms push")
        .option("--author <email>", "Commit author (default: the logged-in VTEX user)")
        .option("--yes", "Actually write. Without it, this is a dry run.", false)
        .option("--allow-main", "Permit committing straight to main", false)
        .option(
          "--no-validate",
          "Skip the local check against the published content-type schema (when the schema itself is suspect)",
        )
        .option("--json", "Emit structured JSON instead of human-readable text", false)
        .action(async (opts) => {
          process.exit(
            await pushCommand({
              file: opts.file,
              branch: opts.branch,
              message: opts.message,
              author: opts.author,
              yes: Boolean(opts.yes),
              allowMain: Boolean(opts.allowMain),
              json: Boolean(opts.json),
              validate: opts.validate,
            }),
          );
        }),
    )
    .addCommand(
      new Command("create")
        .description(
          "Create a page at a slug, with no sections — `pull`/`push` fills it. Dry run unless --yes. The platform has no create endpoint, so this copies an existing entry of the same type and deletes the copy if anything downstream fails.",
        )
        .requiredOption("--content-type <id>", "Content type id, e.g. landingPage")
        .requiredOption(
          "--slug <path>",
          "Route the page answers on, e.g. /cuida/preguntas-frecuentes",
        )
        .option("--name <text>", "Name in the Admin listing (default: the slug)")
        .option("--branch <id>", "Branch to commit the page on")
        .option("--from <id>", "Entry to copy (default: any entry of the same content type)")
        .option("--message <text>", "Commit message")
        .option("--author <email>", "Commit author (default: the logged-in VTEX user)")
        .option("--yes", "Actually create. Without it, this is a dry run.", false)
        .option("--allow-main", "Permit committing straight to main", false)
        .option("--json", "Emit structured JSON instead of human-readable text", false)
        .action(async (opts) => {
          process.exit(
            await createCommand({
              contentType: opts.contentType,
              slug: opts.slug,
              name: opts.name,
              branch: opts.branch,
              from: opts.from,
              message: opts.message,
              author: opts.author,
              yes: Boolean(opts.yes),
              allowMain: Boolean(opts.allowMain),
              json: Boolean(opts.json),
            }),
          );
        }),
    )
    .addCommand(
      new Command("rename")
        .description(
          'Rename an entry. The name is all the Admin listing shows, and a duplicate that was never renamed leaves a "<template> - Copy" nobody can identify. Dry run unless --yes.',
        )
        .requiredOption("--entry <id>", "Entry id (from `vtex-cms ls`)")
        .requiredOption("--name <name>", "New name")
        .option("--yes", "Actually rename. Without it, this is a dry run.", false)
        .option("--json", "Emit structured JSON instead of human-readable text", false)
        .action(async (opts) => {
          process.exit(
            await renameCommand({
              entry: opts.entry,
              name: opts.name,
              yes: Boolean(opts.yes),
              json: Boolean(opts.json),
            }),
          );
        }),
    )
    .addCommand(
      new Command("rm")
        .description(
          "Delete an entry. With --branch, through review: marked for deletion on that branch, still live until it is merged, undone like any branch change. Without --branch, outright — every version, every branch, immediately. Dry run unless --yes.",
        )
        .requiredOption("--entry <id>", "Entry id")
        .option(
          "--branch <id>",
          "Delete through this branch (delete-on-merge) instead of everywhere now",
        )
        .option("--content-type <name>", "Skip the entry lookup (--branch only)")
        .option("--author <email>", "Commit author for --branch (default: the logged-in VTEX user)")
        .option("--yes", "Actually delete. Without it, this is a dry run.", false)
        .action(async (opts) => {
          process.exit(
            await rmCommand({
              entry: opts.entry,
              branch: opts.branch,
              contentType: opts.contentType,
              author: opts.author,
              yes: Boolean(opts.yes),
            }),
          );
        }),
    )
    .addCommand(
      new Command("undo")
        .description(
          "DEPRECATED — use `rm` (delete) or `restore` (roll back). Deletes an entry outright via the platform's `undo` endpoint — NOT a revert, since an entry with one version (every entry `create` makes) has nothing to drop but itself. Use `restore` for a non-destructive rollback. Dry run unless --yes and --allow-delete.",
        )
        .requiredOption("--entry <id>", "Entry id")
        .requiredOption("--branch <id>", "Branch id")
        .option("--content-type <name>", "Skip the entry lookup used to back it up before deleting")
        .option("--yes", "Actually delete. Without it, this is a dry run.", false)
        .option("--allow-main", "Permit deleting on main", false)
        .option("--allow-delete", "Confirm this destroys the entry, it does not revert it", false)
        .action(async (opts) => {
          process.exit(
            await undoCommand({
              entry: opts.entry,
              branch: opts.branch,
              contentType: opts.contentType,
              yes: Boolean(opts.yes),
              allowMain: Boolean(opts.allowMain),
              allowDelete: Boolean(opts.allowDelete),
            }),
          );
        }),
    )
    .addCommand(
      new Command("restore")
        .description(
          "Re-commit a backup file (from `push` or `undo`, in vtex-cms-output/backups/) against the entry's current head — the actual non-destructive rollback. Dry run unless --yes.",
        )
        .requiredOption("--file <path>", "Backup file written by `push` or `undo`")
        .option("--branch <id>", "Target branch (default: the branch in the file)")
        .option("--message <text>", "Commit message")
        .option("--author <email>", "Commit author (default: the logged-in VTEX user)")
        .option("--yes", "Actually write. Without it, this is a dry run.", false)
        .option("--allow-main", "Permit committing straight to main", false)
        .option("--json", "Emit structured JSON instead of human-readable text", false)
        .action(async (opts) => {
          process.exit(
            await restoreCommand({
              file: opts.file,
              branch: opts.branch,
              message: opts.message,
              author: opts.author,
              yes: Boolean(opts.yes),
              allowMain: Boolean(opts.allowMain),
              json: Boolean(opts.json),
            }),
          );
        }),
    );
}
