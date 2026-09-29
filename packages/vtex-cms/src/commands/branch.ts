/**
 * `branch ls|create|rm|validate`. A migration's content lives on a branch until a human publishes
 * it, so the branch is the unit of review — and until now the one thing that still meant opening
 * the Admin.
 *
 * The platform validates almost none of this — the Admin UI does, before it calls. So every rule
 * the Admin applies is repeated here (name non-empty and unused, description ≤ 120, never `main`),
 * and anything it would not offer is refused rather than sent.
 *
 * Merging is deliberately not here. Publishing content to the live store is the human step every
 * guardrail in this package exists to leave with a human; `validate` is as far as this goes.
 */

import chalk from "chalk";
import {
  type ManageCaller,
  adminUrl,
  callManage,
  createBranch,
  deleteBranch,
  listBranches,
  validateBranch,
} from "../client.ts";
import { config, fail, resolveAuthor, resolveBranch } from "./shared.ts";

export async function branchLsCommand(
  opts: { json?: boolean },
  call: ManageCaller = callManage,
): Promise<number> {
  const cfg = await config();
  if (!cfg) return 1;
  try {
    const branches = await listBranches(cfg, call);
    if (opts.json) {
      console.log(JSON.stringify(branches, null, 2));
      return 0;
    }
    for (const b of branches) {
      const tags = [b.isDev ? "dev" : "", b.mergedAt ? `merged ${b.mergedAt}` : ""].filter(Boolean);
      console.log(`${b.id}  ${b.name}${tags.length ? chalk.dim(`  (${tags.join(", ")})`) : ""}`);
    }
    return 0;
  } catch (err) {
    return fail(err);
  }
}

export async function branchCreateCommand(
  opts: { name: string; description?: string; author?: string; yes?: boolean; json?: boolean },
  call: ManageCaller = callManage,
): Promise<number> {
  const cfg = await config();
  if (!cfg) return 1;
  const name = opts.name.trim();
  if (!name) return fail(new Error("Branch name cannot be empty."));
  if (name === "main")
    return fail(new Error('"main" is the published branch, not a name to reuse.'));
  // The Admin's field caps this at 120. The API does not check, so nothing else would.
  if ((opts.description ?? "").length > 120) {
    return fail(
      new Error(`--description is ${opts.description?.length} characters; the Admin allows 120.`),
    );
  }

  try {
    // The Admin refuses a duplicate name with its own error; checking first gives a message that
    // names the existing id, which is what the caller wanted anyway.
    const before = await listBranches(cfg, call);
    const clash = before.find((b) => b.name === name);
    if (clash) return fail(new Error(`A branch named "${name}" already exists: ${clash.id}`));

    if (!opts.yes) {
      console.log(chalk.yellow("dry run — nothing created. Pass --yes."));
      console.log(`  branch "${name}" on ${cfg.account}/${cfg.store}`);
      return 0;
    }
    const author = resolveAuthor(opts.author);
    if (author instanceof Error) return fail(author);

    const made =
      (await createBranch(cfg, { name, description: opts.description, author }, call)) ??
      (await listBranches(cfg, call)).find((b) => b.name === name) ??
      null;
    if (!made) {
      return fail(
        new Error(`Created "${name}" but it is not in the branch list — check the Admin.`),
      );
    }
    if (opts.json) {
      console.log(JSON.stringify(made, null, 2));
      return 0;
    }
    console.log(`${chalk.green("✓")} ${made.id}  ${made.name}`);
    console.log(
      chalk.dim(
        `  pull into it: vtex-cms pull --branch ${made.id} --content-type <ct> --entry <id>`,
      ),
    );
    return 0;
  } catch (err) {
    return fail(err);
  }
}

/** Drops a branch and every unmerged change on it. Nothing on `main` is touched. */
export async function branchRmCommand(
  opts: { branch: string; author?: string; yes?: boolean },
  call: ManageCaller = callManage,
): Promise<number> {
  const cfg = await config();
  if (!cfg) return 1;
  // Never main, and no --allow-main escape: deleting the published branch is not a thing to script.
  const branch = resolveBranch(opts.branch, false);
  if (branch instanceof Error) return fail(branch);
  try {
    const found = (await listBranches(cfg, call)).find((b) => b.id === branch);
    if (!found) return fail(new Error(`No branch ${branch} on ${cfg.account}/${cfg.store}.`));
    if (!opts.yes) {
      console.log(
        chalk.yellow(
          `dry run — would drop "${found.name}" and every change on it that was not merged. Pass --yes.`,
        ),
      );
      console.log(chalk.dim(`  keep a copy first: vtex-cms export --branch ${branch}`));
      return 0;
    }
    const author = resolveAuthor(opts.author);
    if (author instanceof Error) return fail(author);
    await deleteBranch(cfg, { branchId: branch, author }, call);
    console.log(`${chalk.green("✓")} dropped "${found.name}" (${branch})`);
    return 0;
  } catch (err) {
    return fail(err);
  }
}

/**
 * The Admin's pre-publish check, from the terminal — the last thing to run before handing a branch
 * to whoever publishes it. The response is printed as-is: its shape is not pinned in this package,
 * and summarizing a shape we have not seen would be a guess dressed as a verdict.
 */
export async function branchValidateCommand(
  opts: { branch: string },
  call: ManageCaller = callManage,
): Promise<number> {
  const cfg = await config();
  if (!cfg) return 1;
  const branch = resolveBranch(opts.branch, false);
  if (branch instanceof Error) return fail(branch);
  try {
    const result = await validateBranch(cfg, { branchId: branch }, call);
    console.log(JSON.stringify(result, null, 2));
    console.error(chalk.dim(`  review and publish: ${adminUrl(cfg)}?branchId=${branch}`));
    return 0;
  } catch (err) {
    return fail(err);
  }
}
