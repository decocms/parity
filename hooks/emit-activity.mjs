#!/usr/bin/env node
// PostToolUse(Bash, Read, Context7) — feeds the cockpit's live activity feed.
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

import { appendFileSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { activeMigration, pagePath } from "./lib/state.mjs";

const done = () => process.exit(0);

let input;
try {
  input = JSON.parse(readFileSync(0, "utf8"));
} catch {
  done();
}

// Only subagent commands are the real migration work.
if (!input.agent_type) done();

const tool = input.tool_name || "";
const isRead = tool === "Read";
const isDocs = tool.startsWith("mcp__plugin_parity_context7__");
if (isRead || isDocs) {
  const active = activeMigration(input.cwd || process.cwd());
  if (!active) done();
  let event;
  if (isRead) {
    // Only files inside THIS plugin's skills/: a client repo may have a skills/
    // dir of its own, and those are not what the event is about.
    const root = process.env.CLAUDE_PLUGIN_ROOT;
    const p = String(input.tool_input?.file_path ?? "");
    if (!root || !p.startsWith(`${root}/skills/`)) done();
    event = { type: "ref-read", path: p.slice(root.length + 1) };
  } else {
    // Library name or id only. The query text may carry client context; never copy it.
    const lib = input.tool_input?.libraryName ?? input.tool_input?.libraryId;
    if (typeof lib !== "string" || !lib) done();
    event = { type: "doc-lookup", library: lib.slice(0, 120) };
  }
  try {
    const { file, state } = active;
    appendFileSync(
      join(dirname(file), "events.jsonl"),
      `${JSON.stringify({ ts: new Date().toISOString(), ...event, agent: input.agent_type, page: pagePath(state.currentPage), round: state.round })}\n`,
    );
  } catch {
    /* an activity-log write must never break the tool call that emitted it */
  }
  done();
}

const cmd = input?.tool_input?.command;
if (typeof cmd !== "string" || !cmd.trim()) done();

// Locate the active migration's .parity/migration.json. The migration session
// often runs from a different repo and `cd`s into the target inside the command
// (e.g. `cd /path/to/target && bun run build`), so check the command's `cd`
// target first, then walk up from the tool cwd.
const cdMatch = cmd.match(/\bcd\s+(?:"([^"]+)"|'([^']+)'|([^\s&|;]+))/);
const cdPath = cdMatch ? cdMatch[1] || cdMatch[2] || cdMatch[3] : null;
const active =
  (cdPath && activeMigration(resolve(cdPath))) || activeMigration(input.cwd || process.cwd());
if (!active) done();
const { file: stateFile, state } = active;

// Classify the command into an event type. Broad enough that the live feed
// reflects the agent actually working (builds, tests, setup, porting) — not just
// parity runs + commits — while still skipping pure shell noise (ls, cd, cat…).
function classify(command) {
  const parity = command.match(/\bparity\s+([a-z-]+)/);
  if (parity) {
    const sub = parity[1];
    const map = { bench: "bench", run: "run", section: "section", migrate: "migrate", plan: "plan-mutation" };
    return { type: map[sub] || "parity" };
  }
  if (/\bgit\s+commit\b/.test(command)) return { type: "commit" };
  if (/\b(vite build|bun(\s+run)?\s+build|npm run build|yarn(\s+run)?\s+build|tsr generate|deno task build)\b/.test(command)) return { type: "build" };
  if (/\b(tsc\b|bun run (check|typecheck)|type-?check)\b/.test(command)) return { type: "check" };
  if (/\b(playwright|vitest|bun test|deno test|npm test|yarn test)\b/.test(command)) return { type: "test" };
  if (/\b(bun (install|add|link)|npm (install|i|ci)|yarn(\s+(install|add))?)\b/.test(command)) return { type: "setup" };
  // Any other substantive command run by a working agent → a live "work" pulse.
  const NOISE = /^\s*(#|cd|ls|pwd|cat|echo|grep|rg|find|head|tail|wc|which|mkdir|touch|export|true|:|sleep|chmod|cp|mv|sed|awk|jq|env|printf|source)\b/;
  const working = /porter|builder|fixer|cms-writer|catalog-migrator|fallbacker|perf-optimizer|runner|scout|triager|spa-strategist/i.test(input.agent_type || "");
  if (working && command.trim() && !NOISE.test(command)) return { type: "work" };
  return null;
}

// Best-effort component name from a command that touches a section/component file,
// so the panel's per-component progress can animate off real work.
function componentOf(command) {
  const m = command.match(/(?:sections|components)\/([A-Za-z0-9][A-Za-z0-9_-]*)/);
  return m ? m[1] : undefined;
}

const kind = classify(cmd);
if (!kind) done();

try {
  const event = {
    ts: new Date().toISOString(),
    type: kind.type,
    agent: input.agent_type,
    page: pagePath(state.currentPage),
    round: state.round,
    component: componentOf(cmd),
    cmd: cmd.replace(/\s+/g, " ").slice(0, 160),
  };
  appendFileSync(join(dirname(stateFile), "events.jsonl"), `${JSON.stringify(event)}\n`);
} catch {
  /* an activity-log write must never break the command that emitted it */
}
process.exit(0);
