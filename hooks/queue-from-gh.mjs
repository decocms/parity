#!/usr/bin/env node
// PostToolUse(Bash): a successful `gh pr merge|create|close` updates the queue card(s) carrying
// that PR in `.parity/migration.json` (hooks/lib/queue-ops.mjs), whoever ran it, runner included.
// PostToolUse only fires for a command that succeeded; the output is checked as well (see
// queue-ops). Re-reads the file and patches only queue entries, written write-then-rename, so a
// concurrent orchestrator edit is not clobbered. Fails open and silent.

import { readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { readInbox } from "./lib/inbox.mjs";
import { applyOp, ghOps } from "./lib/queue-ops.mjs";
import { activeMigration, emit, writeJsonAtomic } from "./lib/state.mjs";

const TASK = { todo: "queued", in_progress: "in-progress", in_review: "in-progress", done: "done" };

function main() {
  const input = JSON.parse(readFileSync(0, "utf8"));
  const cmd = input?.tool_input?.command;
  if (typeof cmd !== "string" || !/\bgh\s+pr\s+(merge|create|close)\b/.test(cmd)) return;
  const r = input.tool_response;
  const output = typeof r === "string" ? r : `${r?.stdout ?? ""}\n${r?.stderr ?? ""}`;
  const ops = ghOps(cmd, output);
  if (!ops.length) return;
  const cd = cmd.match(/\bcd\s+(?:"([^"]+)"|'([^']+)'|([^\s&|;]+))/);
  const cdPath = cd ? cd[1] || cd[2] || cd[3] : null;
  const active = (cdPath && activeMigration(resolve(cdPath))) || activeMigration(input.cwd || process.cwd());
  if (!active) return;
  const parityDir = dirname(active.file);

  const events = [];
  try {
    for (const l of readFileSync(join(parityDir, "events.jsonl"), "utf8").split("\n").slice(-2000)) {
      try { events.push(JSON.parse(l)); } catch { /* torn line */ }
    }
  } catch { /* no log yet */ }
  const merged = new Set(events.filter((e) => e.type === "pr-merged").map((e) => Number(e.pr)));
  for (const o of ops) if (o.op === "merge") { merged.add(o.n); emit(parityDir, "pr-merged", { pr: o.n }); }

  // `create` names its card in the command (`card: B02`) or by the dispatch (the agent's open agent-start).
  const stopped = new Set(events.filter((e) => e.type === "agent-stop").map((e) => e.id));
  const typ = String(input.agent_type ?? "");
  const card =
    cmd.match(/\bcard:\s*([\w.-]+)/)?.[1] ??
    [...events].reverse().find((e) => e.type === "agent-start" && e.card && !stopped.has(e.id) && typ && String(e.agent).endsWith(typ))?.card;

  const fresh = JSON.parse(readFileSync(active.file, "utf8"));
  const changes = ops.map((o) => applyOp(fresh.queue, o, { merged, card })).filter(Boolean);
  if (!changes.length) return;
  writeJsonAtomic(active.file, fresh);
  const tasks = new Set(readInbox(parityDir).items.map((i) => i.id));
  const by = `hook:${ops[0].op}`;
  for (const c of changes) {
    emit(parityDir, "status", { kind: "queue", name: c.card, from: c.from, to: c.to, pr: c.pr, by });
    if (tasks.has(c.card)) emit(parityDir, "task-status", { task: c.card, status: TASK[c.to] ?? c.to, by });
  }
}

try {
  main();
} catch {
  /* a bookkeeping hook must never break the command it watches */
}
process.exit(0);
