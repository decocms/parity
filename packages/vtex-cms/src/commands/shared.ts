/**
 * What every command needs: the target, the refusal rules for branches and authors, and where
 * files land. Kept in one place so a guardrail cannot be applied by one command and skipped by the next.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import chalk from "chalk";
import { type Config, type EntryVersion, loadConfig, resolveTarget } from "../client.ts";
import { collectMediaUrls, foreignMedia } from "../media.ts";
import { readVtexSession, sessionAdvice, sessionState } from "../session.ts";

/** Pulled entries and backups land here, relative to where the command runs. */
export const OUTPUT = "vtex-cms-output";

export const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Name the reason precisely instead of letting a 401 surface. Being logged out, holding a token
 * that expired overnight and being logged into the wrong account all fail the same way over HTTP,
 * and only one of them is what the user will guess.
 */
export function config(): Config | null {
  const { account, store } = resolveTarget();
  if (!account || !store) {
    console.error(
      chalk.red(
        "Missing target. Run `vtex-cms login <account>`, or set VTEX_CMS_ACCOUNT and VTEX_CMS_STORE (the store id, not the account).",
      ),
    );
    return null;
  }
  const state = sessionState(account);
  if (state.status !== "ok" && state.status !== "env-token") {
    console.error(chalk.red(sessionAdvice(state, account)));
    return null;
  }
  const cfg = loadConfig();
  if (!cfg) {
    console.error(
      chalk.red("Could not read a VTEX token. Run `vtex-cms login` or set VTEX_CMS_TOKEN."),
    );
  }
  return cfg;
}

export function fail(err: unknown): number {
  console.error(chalk.red(err instanceof Error ? err.message : String(err)));
  return 1;
}

/** Same backup shape `push` writes before committing — the one thing standing between a mistake and the Admin. */
export function writeBackup(version: EntryVersion): string {
  const backup = join(
    OUTPUT,
    "backups",
    `${version.entryId}-${version.baseHash.slice(0, 12)}.json`,
  );
  mkdirSync(dirname(backup), { recursive: true });
  writeFileSync(backup, `${JSON.stringify(version, null, 2)}\n`);
  return backup;
}

/**
 * The commit author, which the API insists is an email address and rejects anything else for.
 *
 * Getting this wrong costs more than it should: a non-email author answers `400 VALIDATION_ERROR
 * "Invalid request data"`, naming no field, so it reads as a malformed `data` payload and sends you
 * auditing the content. Default to whoever is logged in, since that is who the commit is really by.
 */
export function resolveAuthor(explicit: string | undefined): string | Error {
  const author = explicit ?? readVtexSession()?.login;
  if (!author) {
    return new Error("Could not tell who is committing. Pass --author <email>.");
  }
  if (!author.includes("@")) {
    return new Error(
      `--author must be an email address — "${author}" is rejected as invalid request data.`,
    );
  }
  return author;
}

/**
 * A branch name is not an address here: the Admin's own URLs redirect `/branches/test/...` to a
 * different branch entirely. Only ids address a branch, and `main` is the one name that resolves.
 */
export function resolveBranch(branch: string | undefined, allowMain: boolean): string | Error {
  if (!branch) return new Error("--branch <id> is required. `vtex-cms ls --branches` lists them.");
  if (branch === "main") {
    return allowMain
      ? "main"
      : new Error("Refusing to write to main. Use a working branch, or pass --allow-main.");
  }
  if (!UUID.test(branch)) {
    return new Error(
      `"${branch}" is not a branch id. Branch names do not address a branch — pass the uuid from \`vtex-cms ls --branches\`.`,
    );
  }
  return branch;
}

export function readEntryFile(file: string): EntryVersion | Error {
  if (!existsSync(file)) return new Error(`No such file: ${file}`);
  try {
    return JSON.parse(readFileSync(file, "utf8")) as EntryVersion;
  } catch (err) {
    return new Error(`${file} is not valid JSON: ${err instanceof Error ? err.message : err}`);
  }
}

/**
 * Image URLs in an entry that the target account does not serve. Shared by `media scan`, `media
 * rehost` and the warning `push` prints, so all three agree on what "foreign" means.
 */
export function foreignImagesIn(cfg: Config, data: unknown) {
  return foreignMedia(collectMediaUrls(data), cfg.account);
}
