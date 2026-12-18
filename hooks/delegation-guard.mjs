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
//   - Caller is the MAIN thread (no `agent_id`; `agent_type` alone is also set on a `--agent`
//     main thread) during an ACTIVE migration → only `parity:<x>`, or the bare `<x>` when it is
//     exactly a file in agents/. `general-purpose`, `Explore`, `Plan`, an unknown name and a
//     missing `subagent_type` (defaults to general-purpose) are denied, naming the nearest
//     `parity:<x>`: a generic agent runs on the session's own (Opus) model with none of parity's
//     rules (8 such dispatches in one real migration). No active migration → ALLOW, so a session
//     that merely has the plugin enabled is untouched.
//   - Anything else (a subagent that is not ours) → ALLOW, this hook has no opinion.
//
// Depth: the hook input carries no spawn depth, so depth 2 (orchestrator → agent → runner) is set
// where the session starts, `CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH=2` (hooks/lib/spawn-claude.mjs,
// the cockpit and workers launchers). A session the user starts by hand has no such variable and
// relies on this hook alone, which is enough: the only thing it lets through has no `Agent`.
//
// One hook answers "may this dispatch happen" for both callers, so two hooks cannot disagree.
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

// Where a generic type most plausibly wanted to go. A hint, never a grant.
const HINTS = { "general-purpose": "porter", explore: "scout", plan: "triager", claude: "porter", "": "runner" };
function distance(a, b) {
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++)
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
  return d[a.length][b.length];
}
function nearest(type, names) {
  const t = type.toLowerCase().replace(/^parity:/, "");
  if (t in HINTS && names.includes(HINTS[t])) return HINTS[t];
  return [...names].sort((x, y) => distance(t, x) - distance(t, y))[0];
}

if (!input?.agent_id) {
  // Main thread. Everything below fails OPEN: an unreadable state or an empty agents/ must not
  // turn into "deny every dispatch".
  try {
    const { activeMigration } = await import("./lib/state.mjs");
    if (!activeMigration(input?.cwd || process.cwd())) process.exit(0);
  } catch {
    process.exit(0);
  }
  const names = [...agents];
  if (!names.length) process.exit(0);
  const type = String(input.tool_input?.subagent_type ?? "").trim();
  if (type && agents.has(bare(type))) process.exit(0);
  deny(
    `Dispatch denied: subagent_type ${type || "(none — defaults to general-purpose)"} is not a parity agent. ` +
      "During a migration every dispatch is parity:<agent> — a generic agent runs on the session's own (Opus) " +
      `model without parity's rules. Use subagent_type: "parity:${nearest(type, names)}" (nearest fit). ` +
      `Available: ${names.map((n) => `parity:${n}`).join(", ")}. If none fits, use the closest one or stop and ` +
      "log the gap (parity event); do not fall back to a generic agent.",
  );
}
if (!agents.has(caller)) process.exit(0);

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
