#!/usr/bin/env node
// PreToolUse(Bash): the one place `gh pr merge` is approved during an active migration.
//
// Why: Claude Code's auto-mode classifier denies `gh pr merge` (a write to shared state), so a
// run that had already proven the PR safe parked a question and stopped until a human merged.
// The evidence the classifier lacks is in the run: `parity route check` wrote a `route-check`
// event for this PR with verdict ok, and the PR targets the run's base branch. This hook turns
// exactly that evidence into `permissionDecision: "allow"`, and nothing else.
//
// Allowed only when ALL hold, otherwise no decision at all (the normal permission flow runs):
//   - the command is a single `gh pr merge <n>` with only --squash|--merge|--rebase,
//     --delete-branch and --repo <state.target.repo>; no chaining, substitution or redirect
//   - `--repo <state.target.repo>` is explicit (gh would otherwise merge PR <n> of the cwd's repo)
//   - the latest `route-check` event for PR <n> has verdict "ok" and its `headSha` is the PR's current head
//   - GitHub says PR <n> is OPEN and its base is state.target.branch
// `--admin` and `--auto` are denied outright: one bypasses the gates, the other defers the merge
// to checks this run did not look at. Fails open to "no decision", never to allow.

import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { activeMigration } from "./lib/state.mjs";

const out = (decision, reason) => {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason },
    }),
  );
  process.exit(0);
};
const defer = () => process.exit(0);

let input;
try {
  input = JSON.parse(readFileSync(0, "utf8"));
} catch {
  defer();
}
const cmd = String(input?.tool_input?.command ?? "").trim();
if (!/\bgh\s+pr\s+merge\b/.test(cmd)) defer();

const active = activeMigration(input.cwd || process.cwd());
if (!active) defer();

// One plain command: any shell metacharacter, quote or newline means it is not what the guard reads.
if (/[;&|`$<>(){}\\'"*\n\r]/.test(cmd)) defer();
const words = cmd.split(/\s+/);
if (words[0] !== "gh" || words[1] !== "pr" || words[2] !== "merge") defer();

// Denied only for a real `gh pr merge` command (not a commit message or a grep that mentions one).
if (words.slice(3).some((w) => /^--(admin|auto)\b/.test(w)))
  out("deny", "parity merge guard: `--admin` and `--auto` are never used; merge only after the route is checked and the checks are green.");

const target = active.state.target ?? {};
const repo = typeof target.repo === "string" ? target.repo : "";
const base = typeof target.branch === "string" ? target.branch : "";
if (!repo || !base) defer();

let n = "";
let target_repo = "";
const rest = words.slice(3);
for (let i = 0; i < rest.length; i++) {
  const w = rest[i];
  if (/^\d+$/.test(w) && !n) n = w;
  else if (["--squash", "--merge", "--rebase", "--delete-branch"].includes(w)) continue;
  else if ((w === "--repo" || w === "-R") && rest[i + 1]) target_repo = rest[++i];
  else if (w.startsWith("--repo=")) target_repo = w.slice(7);
  else defer(); // any other flag or argument: not ours to approve
}
if (!n) defer();
// `gh pr merge 107` merges PR 107 of the CWD's repo, not target.repo: without an explicit --repo the
// route-check/PR lookup below would be about a different PR than the one gh merges.
if (!target_repo || target_repo.toLowerCase() !== repo.toLowerCase()) defer();

// The latest route-check for this PR decides: a later `missing` revokes an earlier ok.
let verdict;
let checkedSha;
try {
  const log = readFileSync(join(dirname(active.file), "events.jsonl"), "utf8").split("\n");
  for (const l of log) {
    try {
      const e = JSON.parse(l);
      if (e.type === "route-check" && String(e.pr) === n) {
        verdict = e.verdict;
        checkedSha = e.headSha;
      }
    } catch {}
  }
} catch {
  defer();
}
// The ok was for one head commit: a push after the check makes it say nothing about what would merge.
if (verdict !== "ok" || typeof checkedSha !== "string" || !checkedSha) defer();

try {
  const r = spawnSync("gh", ["pr", "view", n, "--repo", repo, "--json", "baseRefName,state,headRefOid"], { encoding: "utf8", timeout: 15000 });
  const pr = JSON.parse(r.stdout);
  if (pr.state !== "OPEN" || pr.baseRefName !== base || pr.headRefOid !== checkedSha) defer();
} catch {
  defer();
}

out("allow", `parity merge guard: route-check ok for PR #${n} and it targets ${base} of ${repo}.`);
