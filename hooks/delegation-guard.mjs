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
//   - Caller is the MAIN thread while the hub's run loop holds `.parity/run-loop.lock` (a live process) → every
//     dispatch is denied: the hub conducts this migration, and one conductor at a time (src/hub/run-start.ts).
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
import { bare, delegationReason } from "./lib/delegation.mjs";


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
  let conductor = null;
  try {
    const { activeMigration, findState } = await import("./lib/state.mjs");
    const cwd = input?.cwd || process.cwd();
    // The hub's run loop conducts this migration while its lease (`.parity/run-loop.lock`, src/hub/run-loop.ts)
    // names a live process: a second conductor here would dispatch the same work beside it. Read before the
    // phase, which the run loop has not written yet while it runs discovery.
    const file = findState(cwd);
    if (file) {
      try {
        const l = JSON.parse(readFileSync(join(dirname(file), "run-loop.lock"), "utf8"));
        const { alive } = await import("./lib/queue-ops.mjs");
        if (Number(l.pid) > 0 && alive(Number(l.pid), l.pst)) conductor = typeof l.by === "string" ? l.by : `pid ${l.pid}`;
      } catch {
        /* no lease, or unreadable: the hub's loop is not running */
      }
    }
    if (!conductor && !activeMigration(cwd)) process.exit(0);
  } catch {
    process.exit(0);
  }
  if (conductor)
    deny(
      `Dispatch denied: the hub's run loop conducts this migration (${conductor} holds .parity/run-loop.lock). ` +
        "Two conductors would do the same work twice. Pause the run in the hub (or stop `parity loop run --run`) " +
        "before conducting it from this session, or follow it in the hub.",
    );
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

const refused = delegationReason(caller, input.tool_input?.subagent_type);
if (refused) deny(`parity: ${refused}`);
