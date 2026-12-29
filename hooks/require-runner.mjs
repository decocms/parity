#!/usr/bin/env node
// PreToolUse(Bash) gate for the migration orchestrator.
//
// The orchestrator must never run bash directly — every command goes through
// the `runner` subagent (Task tool). This hook enforces that, but ONLY in the
// narrow case where it matters, so the plugin stays invisible everywhere else:
//
//   - Main thread, no active migration in the cwd tree → ALLOW. Unrelated
//     sessions that merely have the plugin enabled are never touched.
//   - Active migration, ANY thread → DENY the two things no agent may do
//     (see `guardrail` below): deploy, or move the workspace's branch.
//   - Inside any subagent (runner/porter/fixer/builder…) → otherwise ALLOW.
//     Those agents legitimately run bash; Claude Code sets `agent_type` when a
//     hook fires in a subagent, absent on the main thread.
//   - Main thread + active migration (`.parity/migration.json`, phase != done)
//     → DENY, telling the model to dispatch via subagent_type:"runner".
//
// Fails OPEN on any error (bad JSON, missing node features, unreadable state):
// a migration gate must never be able to wedge a user's shell.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { blocksForever, deployReason, killReason, segments, unwrap } from "./lib/shell-guard.mjs";
import { activeMigration } from "./lib/state.mjs";

const allow = () => process.exit(0);
const deny = (reason) => {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    }),
  );
  process.exit(0);
};

// The checkout the orchestrator itself sits in: nearest dir holding `.git`.
function checkoutOf(dir) {
  for (let d = dir; d && d !== dirname(d); d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return d;
  }
  return null;
}

function guardrail(cmd, cwd, workspace) {
  const blocked = blocksForever(cmd);
  if (blocked) return blocked;
  let here = cwd;
  for (const raw of segments(cmd)) {
    const words = unwrap(raw);
    const [bin, ...args] = words;
    if (!bin) continue;
    const name = bin.split("/").pop().replace(/@.*$/, "");
    if (name === "cd" && args[0]) {
      here = resolve(here, args[0]);
      continue;
    }

    const vetoed = deployReason(words) ?? killReason(words);
    if (vetoed) return vetoed;

    // Branch moves in the orchestrator's own checkout. Worktrees and temp
    // clones resolve to a different checkout and stay allowed.
    let dir = here;
    let rest = args;
    if (name === "git") {
      while (rest[0]?.startsWith("-")) {
        if (rest[0] === "-C" && rest[1]) dir = resolve(dir, rest[1]);
        rest = rest.slice(rest[0] === "-C" || rest[0] === "-c" ? 2 : 1);
      }
    }
    if (!workspace || checkoutOf(dir) !== workspace) continue;
    const [sub, ...subArgs] = rest;
    const moves =
      (name === "gh" && sub === "pr" && subArgs[0] === "checkout") ||
      (name === "git" && sub === "switch") ||
      (name === "git" && sub === "branch" && subArgs.some((a) => /^-(m|M|-move)$/.test(a))) ||
      // `git checkout -- f` / `git checkout f` restore a file; anything that
      // is not an existing path names a branch or commit.
      (name === "git" &&
        sub === "checkout" &&
        !subArgs.includes("--") &&
        subArgs.some((a) =>
          a.startsWith("-") ? /^-[bB]$|^--(orphan|detach)$/.test(a) : !existsSync(resolve(dir, a)),
        ));
    if (moves) return `\`${words.join(" ")}\` moves the orchestrator's workspace branch`;
  }
  return null;
}

let input;
try {
  input = JSON.parse(readFileSync(0, "utf8"));
} catch {
  allow();
}

const cwd = input.cwd || process.cwd();
const active = activeMigration(cwd);
if (!active) allow();
const { phase } = active.state;

let broken = null;
try {
  const workspace = checkoutOf(dirname(dirname(active.file)));
  // The unbounded-wait answer is complete on its own; the suffix below is about kills, deploys and branches.
  const wait = blocksForever(String(input.tool_input?.command ?? ""));
  if (wait) deny(`parity guardrail: ${wait}`);
  broken = guardrail(String(input.tool_input?.command ?? ""), cwd, workspace);
} catch {
  /* fail open */
}
if (broken) {
  deny(
    `parity guardrail: ${broken}. Kill only a pid you started yourself (\`$!\`). ` +
      `Deploys and live switches belong to the deco control ` +
      `plane (dispatch \`deployer\`); branch work happens in a worktree ` +
      `(\`git worktree add <dir> -b <branch> <base>\`) or a temp clone, never in the ` +
      `orchestrator's workspace (to restore a file: \`git checkout <ref> -- <path>\`). See "Guardrails" in the migration-orchestrator skill.`,
  );
}

// In a subagent, bash is expected — that's the whole point of the runner.
if (input.agent_type) allow();

// Active migration on the main thread → force delegation.
deny(
  `parity: a migration is active (phase="${phase}"). The orchestrator must not run ` +
    `bash directly — invoke the Task tool with subagent_type:"runner" and pass this ` +
    `command as its cmd (see the migration-orchestrator skill). This gate fires only ` +
    `on the main thread during an active migration; subagents and other sessions are ` +
    `unaffected.`,
);
