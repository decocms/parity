#!/usr/bin/env node
// PostToolUse(Bash) — feeds the cockpit's live activity feed.
//
// During an active migration, every real command runs inside a subagent
// (runner/porter/fixer…). This hook watches those, and when one invokes
// `parity` (or commits), it appends a typed event to the target's
// `.parity/events.jsonl` — the same append-only log the cockpit daemon tails
// over SSE. So the feed reflects what actually ran, with no orchestrator prose
// and no coupling: the hook just appends.
//
// Deliberately narrow, mirroring require-runner.mjs:
//   - Only in a subagent (`agent_type` set) — that's where commands run.
//   - Only during an active migration (`.parity/migration.json`, phase != done).
//   - Only meaningful commands (a `parity` subcommand, or `git commit`).
// Fails OPEN and silent on anything else — an activity log must never break a
// command or wedge a migration.

import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";

const done = () => process.exit(0);

let input;
try {
  input = JSON.parse(readFileSync(0, "utf8"));
} catch {
  done();
}

// Only subagent commands are the real migration work.
if (!input.agent_type) done();

const cmd = input?.tool_input?.command;
if (typeof cmd !== "string" || !cmd.trim()) done();

// Walk up from cwd for an active migration state file (same as require-runner).
let dir = input.cwd || process.cwd();
let stateFile = null;
while (dir && dir !== dirname(dir)) {
  const candidate = join(dir, ".parity", "migration.json");
  if (existsSync(candidate)) {
    stateFile = candidate;
    break;
  }
  dir = dirname(dir);
}
if (!stateFile) done();

let state = {};
try {
  state = JSON.parse(readFileSync(stateFile, "utf8"));
} catch {
  done();
}
if (!state.phase || state.phase === "done") done();

// Classify the command into an event type; skip the noise (ls, cd, grep…).
function classify(command) {
  const parity = command.match(/\bparity\s+([a-z-]+)/);
  if (parity) {
    const sub = parity[1];
    const map = { bench: "bench", run: "run", section: "section", migrate: "migrate", plan: "plan-mutation" };
    return { type: map[sub] || "parity", sub };
  }
  if (/\bgit\s+commit\b/.test(command)) return { type: "commit" };
  return null;
}

const kind = classify(cmd);
if (!kind) done();

try {
  const event = {
    ts: new Date().toISOString(),
    type: kind.type,
    agent: input.agent_type,
    page: state.currentPage,
    round: state.round,
    cmd: cmd.replace(/\s+/g, " ").slice(0, 160),
  };
  appendFileSync(join(dirname(stateFile), "events.jsonl"), `${JSON.stringify(event)}\n`);
} catch {
  /* an activity-log write must never break the command that emitted it */
}
process.exit(0);
