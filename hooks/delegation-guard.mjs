#!/usr/bin/env node
// PreToolUse(Agent|Task) gate on who may dispatch whom.
//
// Every parity agent can open the `runner` (agents/*.md list `Agent` in `tools:`) so a long
// install/build/gate log lands in Haiku's context instead of the porter's. Claude Code ignores a
// type list inside `Agent(...)` for a subagent, so `tools:` alone cannot say "the runner and
// nothing else". This hook does:
//
//   - Caller is a PARITY subagent (hook input has `agent_id`, and `agent_type` names a file in
//     agents/) → only `subagent_type: parity:runner` (or the bare `runner`) is allowed. A missing
//     `subagent_type` is denied too: it resolves to a default or a fork of the caller, i.e. the
//     caller's own long context copied into a new agent.
//   - Caller is the runner → nothing is allowed. The runner never opens anyone.
//   - Anything else (the main thread, a `--agent` main thread, a subagent that is not ours) →
//     ALLOW, this hook has no opinion. `agent_id` is what marks a subagent: `agent_type` alone
//     is also set on a `--agent` main thread.
//
// Depth: the hook input carries no spawn depth, so depth 2 (orchestrator → agent → runner) is set
// where the session starts, `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=2` (hooks/lib/spawn-claude.mjs,
// the cockpit and workers launchers). A session the user starts by hand has no such variable and
// relies on this hook alone, which is enough: the only thing it lets through has no `Agent`.
//
// Main-thread dispatch rules (e.g. "only parity:* agents") belong in this same file, so there is
// one hook answering "may this dispatch happen", not two that can disagree.
//
// Fails OPEN on any error (bad JSON, unreadable agents/): a gate must never wedge a session.

import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const RUNNER = "runner";
const bare = (s) => String(s ?? "").replace(/^parity:/, "");

function deny(reason) {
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
}

let input;
let agents;
try {
  input = JSON.parse(readFileSync(0, "utf8"));
  const dir = join(dirname(fileURLToPath(import.meta.url)), "..", "agents");
  agents = new Set(readdirSync(dir).filter((f) => f.endsWith(".md")).map((f) => f.slice(0, -3)));
} catch {
  process.exit(0);
}

const caller = bare(input?.agent_type);
if (!input?.agent_id || !agents.has(caller)) process.exit(0);

if (caller === RUNNER) {
  deny("parity: the runner never dispatches another agent. Run the command and return the summary.");
}
const target = input.tool_input?.subagent_type;
if (bare(target) !== RUNNER) {
  deny(
    `parity: \`${caller}\` may dispatch only \`parity:runner\` (for a command with long output), ` +
      `not ${target ? `\`${target}\`` : "a default or forked agent"}. Do the work yourself, or end your reply ` +
      "and let the orchestrator dispatch the right agent.",
  );
}
