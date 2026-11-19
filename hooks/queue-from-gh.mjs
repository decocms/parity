#!/usr/bin/env node
// PostToolUse(Bash): a `gh pr merge|create|close` updates the queue card(s) carrying that PR in
// `.parity/migration.json` (hooks/lib/queue-ops.mjs), whoever ran it, runner included. The command
// names the PR and `gh pr view` confirms what happened (gh's own "Merged pull request" line is
// TTY-only, so the output is not the witness; see queue-ops). Re-reads the file and patches only queue entries, written write-then-rename, so a
// concurrent orchestrator edit is not clobbered. Fails open and silent.

import { spawnSync } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { readInbox } from "./lib/inbox.mjs";
import { applyOp, confirms, ghOps, ttyConfirms } from "./lib/queue-ops.mjs";
import { activeMigration, emit, writeJsonAtomic } from "./lib/state.mjs";

const TASK = { todo: "queued", in_progress: "in-progress", in_review: "in-progress", done: "done" };

/** `gh pr view` for the op's PR, bounded; null when gh cannot answer (missing, offline, no auth). */
function view(n, repo, cwd) {
  try {
    const r = spawnSync("gh", ["pr", "view", String(n), ...(repo ? ["--repo", repo] : []), "--json", "state,mergedAt"], {
      cwd, timeout: 5000, encoding: "utf8",
    });
    return r.status === 0 ? JSON.parse(r.stdout) : null;
  } catch {
    return null;
  }
}

/** Share a settled state with the hub and `parity queue sync` (packages/parity/src/hub/pr-state.ts reads this file). */
function cacheSettled(parityDir, n, v) {
  try {
    const file = join(parityDir, "pr-state.json");
    let c = {};
    try { c = JSON.parse(readFileSync(file, "utf8")); } catch { /* none yet */ }
    const state = v.mergedAt || String(v.state).toUpperCase() === "MERGED" ? "merged" : "closed";
    c.prs = { ...c.prs, [String(n)]: { at: Date.now(), info: { number: n, state, ...(v.mergedAt ? { mergedAt: v.mergedAt } : {}) } } };
    writeFileSync(`${file}.${process.pid}.tmp`, JSON.stringify(c));
    renameSync(`${file}.${process.pid}.tmp`, file);
  } catch { /* a cache */ }
}

function main() {
  const input = JSON.parse(readFileSync(0, "utf8"));
  const cmd = input?.tool_input?.command;
  if (typeof cmd !== "string" || !/\bgh\s+pr\s+(merge|create|close)\b/.test(cmd)) return;
  const r = input.tool_response;
  const output = typeof r === "string" ? r : `${r?.stdout ?? ""}\n${r?.stderr ?? ""}`;
  const candidates = ghOps(cmd, output);
  if (!candidates.length) return;
  const cd = cmd.match(/\bcd\s+(?:"([^"]+)"|'([^']+)'|([^\s&|;]+))/);
  const cdPath = cd ? cd[1] || cd[2] || cd[3] : null;
  const active = (cdPath && activeMigration(resolve(cdPath))) || activeMigration(input.cwd || process.cwd());
  if (!active) return;
  const parityDir = dirname(active.file);
  const target = JSON.parse(readFileSync(active.file, "utf8"))?.target?.repo;
  const targetRepo = typeof target === "string" && target ? target : undefined;
  const cwd = (cdPath && resolve(cdPath)) || input.cwd || process.cwd();
  const ops = candidates.filter((o) => {
    // A PR of some other repo is not this migration's.
    if (o.repo && targetRepo && o.repo.toLowerCase() !== targetRepo.toLowerCase()) return false;
    const v = view(o.n, o.repo ?? targetRepo, cwd);
    const ok = confirms(o, v);
    if (ok && o.op !== "create") cacheSettled(parityDir, o.n, v);
    // gh could not answer: a `create` printed its URL (that is the evidence); a merge/close only counts
    // on the TTY text. Otherwise `parity queue sync` settles it on a later turn.
    return ok ?? (o.op === "create" || ttyConfirms(o, output));
  });
  if (!ops.length) return;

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
  const changes = ops.map((o) => applyOp(fresh.queue, o, { merged, card, repo: targetRepo })).filter(Boolean);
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
