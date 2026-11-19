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
//   - `--repo <state.target.repo>` is explicit (gh would otherwise merge PR <n> of the cwd's repo); missing is denied with the exact command
//   - the latest `route-check` event for PR <n> is ok for the PR's current head; if there is none the hook RUNS
//     `parity route check` (ok allows, missing steps deny with the list, cannot-judge gives no decision)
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
// `gh pr merge 107` merges PR 107 of the CWD's repo, not target.repo: the route check and PR lookup below would be
// about a different PR than the one gh merges. Say the exact command instead of leaving it to the classifier.
if (!target_repo)
  out("deny", `parity merge guard: add --repo; use exactly \`gh pr merge ${n} --squash --repo ${repo}\`.`);
if (target_repo.toLowerCase() !== repo.toLowerCase()) defer();

let pr;
try {
  const r = spawnSync("gh", ["pr", "view", n, "--repo", repo, "--json", "baseRefName,state,headRefOid"], { encoding: "utf8", timeout: 15000 });
  pr = JSON.parse(r.stdout);
} catch {
  defer();
}
if (pr?.state !== "OPEN" || pr.baseRefName !== base || !pr.headRefOid) defer();

// The latest route-check for this PR decides: a later `missing` revokes an earlier ok. The ok is for one
// head commit: a push after the check makes it say nothing about what would merge.
const checked = () => {
  let verdict;
  let sha;
  try {
    for (const l of readFileSync(join(dirname(active.file), "events.jsonl"), "utf8").split("\n")) {
      try {
        const e = JSON.parse(l);
        if (e.type === "route-check" && String(e.pr) === n) [verdict, sha] = [e.verdict, e.headSha];
      } catch {}
    }
  } catch {}
  return verdict === "ok" && sha === pr.headRefOid;
};

if (!checked()) {
  // The policy must not depend on the orchestrator remembering to run the check (it stopped after a context
  // restart and every merge stalled): the guard runs it. The command emits the route-check event itself.
  const r = spawnSync("parity", ["route", "check", "--dir", active.file.replace(/migration\.json$/, ""), "--pr", n, "--json"], {
    encoding: "utf8",
    timeout: 60000,
    cwd: dirname(dirname(active.file)),
  });
  if (r.status === 1) {
    let missing = [];
    try {
      missing = JSON.parse(r.stdout).missing.map((m) => m.step);
    } catch {}
    out("deny", `parity merge guard: the route for PR #${n} lacks required steps: ${missing.join(", ") || "see \`parity route check\`"}. Add and run them (reason: "escalation: route-check"), then merge again.`);
  }
  if (r.status !== 0) defer(); // exit 2 (cannot judge), a timeout or no `parity` on PATH: no decision, never an allow
}

out("allow", `parity merge guard: route-check ok for PR #${n} and it targets ${base} of ${repo}.`);
