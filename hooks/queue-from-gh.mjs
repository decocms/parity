#!/usr/bin/env node
// PostToolUse(Bash): a `gh pr merge|create|close` updates the queue card(s) carrying that PR in
// `.parity/queue-sync.json`, an overlay every reader merges over migration.json's queue (hooks/lib/queue-ops.mjs), whoever ran it, runner included. The command
// names the PR and `gh pr view` confirms what happened (gh's own "Merged pull request" line is
// TTY-only, so the output is not the witness; see queue-ops). Written write-then-rename and never into migration.json, so the
// orchestrator's whole-state write cannot clobber it. Fails open and silent.

import { spawnSync } from "node:child_process";
import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { isStop } from "./lib/loop.mjs";
import { readInbox } from "./lib/inbox.mjs";
import { applyOp, confirms, diffOverlay, ghOps, launchSync, linkCards, mergeQueue, patchOverlay, readOverlay, ttyConfirms, withWriteLock } from "./lib/queue-ops.mjs";
import { activeMigration, emit } from "./lib/state.mjs";

const TASK = { todo: "queued", in_progress: "in-progress", in_review: "in-progress", done: "done" };

/** `gh pr view` for the op's PR, bounded; null when gh cannot answer (missing, offline, no auth). */
function view(n, repo, cwd) {
  try {
    const r = spawnSync("gh", ["pr", "view", String(n), ...(repo ? ["--repo", repo] : []), "--json", "number,state,mergedAt,title,headRefName"], {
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
    // Read-modify-write under the write lock: the detached sync patches this file too (`syncedAt`, its PR answers).
    withWriteLock(parityDir, () => {
      let c = {};
      try { c = JSON.parse(readFileSync(file, "utf8")); } catch { /* none yet */ }
      const state = v.mergedAt || String(v.state).toUpperCase() === "MERGED" ? "merged" : "closed";
      // Settled entries are permanent in the reader, and this view carries only a few fields: an entry that already
      // says the same is richer, keep it; otherwise write ours `partial` so the hub refetches the full fields once.
      if (c.prs?.[String(n)]?.info?.state === state && !c.prs[String(n)].info.partial) return;
      c.prs = { ...c.prs, [String(n)]: { at: Date.now(), info: { number: n, state, partial: true, ...(v.mergedAt ? { mergedAt: v.mergedAt } : {}), ...(v.title ? { title: v.title } : {}), ...(v.headRefName ? { headRefName: v.headRefName } : {}) } } };
      writeFileSync(`${file}.${process.pid}.tmp`, JSON.stringify(c));
      renameSync(`${file}.${process.pid}.tmp`, file);
    });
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
    // A PR of some other repo is not this migration's. With no target.repo to compare against, a merge/close that
    // names a repo explicitly cannot be shown to be ours: leave it to `parity queue sync`. (pr-state.json is keyed by
    // number alone, which is safe because only this migration's repo ever reaches cacheSettled.)
    if (o.repo && (targetRepo ? o.repo.toLowerCase() !== targetRepo.toLowerCase() : o.op !== "create")) return false;
    const v = view(o.n, o.repo ?? targetRepo, cwd);
    const ok = confirms(o, v);
    o.view = v;
    if (ok && o.op !== "create") cacheSettled(parityDir, o.n, v);
    // gh could not answer: a `create` printed its URL (that is the evidence); a merge/close only counts
    // on the TTY text. Otherwise `parity queue sync` settles it on a later turn.
    return ok ?? (o.op === "create" || ttyConfirms(o, output));
  });
  if (!ops.length) return;
  // The merge is confirmed: let the full sync (listing, other cards) catch up now, detached, not at some later Stop.
  // Launched AFTER this hook has written its own overlay change and events: a sync started first would move
  // the card itself and the hook would then move it again (two `done` transitions).
  try {
    apply(input, cmd, ops, active, parityDir, targetRepo);
  } finally {
    if (ops.some((o) => o.op === "merge")) launchSync(parityDir);
  }
}

function apply(input, cmd, ops, active, parityDir, targetRepo) {
  const events = [];
  try {
    for (const l of readFileSync(join(parityDir, "events.jsonl"), "utf8").split("\n").slice(-2000)) {
      try { events.push(JSON.parse(l)); } catch { /* torn line */ }
    }
  } catch { /* no log yet */ }
  const merged = new Set(events.filter((e) => e.type === "pr-merged").map((e) => Number(e.pr)));
  for (const o of ops) if (o.op === "merge") { merged.add(o.n); emit(parityDir, "pr-merged", { pr: o.n }); }

  // `create` names its card in the command (`card: B02`) or by the dispatch (the agent's open agent-start).
  const stopped = new Set(events.filter(isStop).map((e) => e.id));
  const typ = String(input.agent_type ?? "");
  const card =
    cmd.match(/\bcard:\s*([\w.-]+)/)?.[1] ??
    [...events].reverse().find((e) => e.type === "agent-start" && e.card && !stopped.has(e.id) && typ && String(e.agent).endsWith(typ))?.card;

  // The queue is patched in `.parity/queue-sync.json`, never in migration.json: the orchestrator rewrites
  // that whole file once per cycle and would overwrite a patch made behind its back.
  const rawQueue = JSON.parse(readFileSync(active.file, "utf8")).queue;
  const queue = mergeQueue(rawQueue, readOverlay(parityDir));
  const before = JSON.parse(JSON.stringify(queue));
  // A create/merge links every card its title or branch names before the state rules run, so a PR
  // opened by `runner` (no `card:` line) still reaches its card. Close does not link: it only undoes.
  const links = ops.filter((o) => o.op !== "close" && o.view).flatMap((o) =>
    linkCards(queue, { n: o.n, title: o.view.title, headRefName: o.view.headRefName }, { repo: targetRepo }).map((l) => ({ ...l, pr: o.n, op: o.op })),
  );
  const changes = ops
    .flatMap((o) => {
      const named = [...new Set([card, ...links.filter((l) => l.pr === o.n).map((l) => l.card)])];
      if (o.op === "create") return named.map((c) => applyOp(queue, o, { merged, card: c, repo: targetRepo }));
      // applyOp answers one card per call; a PR that carries several (F-THUMB+S-MAP) moves each, and a moved card is skipped by the next call.
      const out = [];
      for (let c; out.length < 50 && (c = applyOp(queue, o, { merged, repo: targetRepo })); ) out.push(c);
      return out;
    })
    .filter(Boolean);
  if (!changes.length && !links.length) return;
  patchOverlay(parityDir, diffOverlay(before, queue, rawQueue));
  for (const l of links) emit(parityDir, "card-pr-linked", { card: l.card, pr: l.pr, by: `hook:${l.op}`, via: l.via });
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
