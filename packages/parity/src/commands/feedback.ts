import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import chalk from "chalk";
import {
  type Draft,
  type FileResult,
  TRIGGERS,
  type Tracker,
  draftIssues,
  fileFeedback,
  readFeedback,
  recordFeedback,
} from "../feedback.ts";

/**
 * `parity feedback record|list|file` — the CLI face of `src/feedback.ts` (#606).
 * `file` without `--repo` only writes `<dir>/feedback-drafts.md`: filing is opt-in per repository.
 */
export function feedbackRecordCommand(opts: {
  dir: string;
  trigger: string;
  agent?: string;
  reason: string;
  evidence: string;
}): number {
  const r = recordFeedback(resolve(opts.dir), opts);
  if (!r.ok) {
    console.error(chalk.red(r.error));
    console.error(chalk.dim(`triggers: ${Object.keys(TRIGGERS).join(" | ")}`));
    return 1;
  }
  console.log(r.value.id);
  return 0;
}

export function feedbackListCommand(opts: { dir: string; json?: boolean }): number {
  const all = readFeedback(resolve(opts.dir));
  if (opts.json) console.log(JSON.stringify(all, null, 2));
  else if (!all.length) console.log("no feedback recorded");
  else
    for (const f of all)
      console.log(`${f.id}  ${f.trigger}  ${f.agent}  ${f.reason}\n    ${chalk.dim(f.evidence)}`);
  return 0;
}

/** `gh` as the tracker; the fingerprint marker in the body is how a later round finds the issue. */
function ghTracker(repo: string): Tracker {
  const gh = (args: string[]) => execFileSync("gh", args, { encoding: "utf8" }).trim();
  return {
    find: (fp) =>
      gh([
        "issue",
        "list",
        "-R",
        repo,
        "--state",
        "all",
        "--search",
        `"parity-feedback:${fp}" in:body`,
        "--json",
        "url",
        "--jq",
        ".[0].url // empty",
      ]) || null,
    create: (title, body) => gh(["issue", "create", "-R", repo, "--title", title, "--body", body]),
    comment: (issue, body) => {
      gh(["issue", "comment", issue, "--body", body]);
    },
  };
}

const label = (d: Draft) =>
  d.blocked
    ? chalk.red("BLOCKED")
    : d.route === "other-repo"
      ? chalk.yellow("OTHER-REPO")
      : chalk.green("draft");

export function feedbackFileCommand(
  opts: { dir: string; repo?: string; dryRun?: boolean; cap?: string; ownerApproved?: boolean },
  tracker: Tracker | undefined = opts.repo ? ghTracker(opts.repo) : undefined,
): number {
  // The scrub removes hosts, urls, paths and ids, not prose: publishing is the owner's decision.
  if (opts.repo && process.env.PARITY_AGENT && !opts.ownerApproved) {
    console.error(
      chalk.red("refusing --repo from an agent: pass --owner-approved only when the owner said so"),
    );
    return 1;
  }
  const dir = resolve(opts.dir);
  const drafts = draftIssues(dir);
  if (!drafts.length) {
    console.log("nothing to file");
    return 0;
  }
  if (!tracker || opts.dryRun) {
    for (const d of drafts)
      console.log(`${label(d)}  ${d.title}  (x${d.count})${d.blocked ? `  — ${d.blocked}` : ""}`);
    if (!opts.dryRun) {
      const out = join(dir, "feedback-drafts.md");
      writeFileSync(
        out,
        drafts
          .filter((d) => !d.blocked)
          .map((d) => `## ${d.title}\n\n${d.body}\n`)
          .join("\n"),
      );
      console.log(chalk.dim(`wrote ${out}; pass --repo <owner/name> to file`));
    }
    return drafts.some((d) => d.blocked) ? 1 : 0;
  }
  const res: FileResult = fileFeedback(dir, tracker, Number(opts.cap ?? 5));
  for (const f of res.filed) console.log(`${chalk.green(f.action)}  ${f.issue}`);
  for (const d of res.blocked) console.log(`${label(d)}  ${d.title}  — ${d.blocked}`);
  for (const d of res.deferred) console.log(chalk.yellow(`deferred  ${d.title}`));
  return res.blocked.length ? 1 : 0;
}
