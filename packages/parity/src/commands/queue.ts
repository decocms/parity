import { readFileSync, renameSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import chalk from "chalk";
import { emitEvent } from "../events.ts";
import { patchDiskCache, peekPr, prCtx, warmPr } from "../hub/pr-state.ts";
import { CLOSED_NOTE, deriveLane, parseQueueItem, prNumbers } from "../hub/queue.ts";
import { readTasks } from "../task/inbox.ts";

/**
 * `parity queue sync` — catch `migration.json` `queue[].status` up with what GitHub says about
 * each card's PRs (the same `deriveLane` the board reads with). The queue is only updated when
 * somebody remembers to, and it lags the merge; this makes the lag a command, not a habit.
 * A card with no PR, a PR `gh` cannot read, or a recorded deferral is never touched.
 */
export interface QueueSyncOptions {
  dir: string;
  dryRun?: boolean;
  json?: boolean;
}

export interface QueueChange {
  card: string;
  pr: string;
  from: string;
  to: string;
  note?: string;
}

// Inbox task status vocabulary differs from the queue's.
const TASK_STATUS: Record<string, string> = {
  todo: "queued",
  in_progress: "in-progress",
  in_review: "in-progress",
  done: "done",
};

export async function queueSync(
  dirIn: string,
  opts: { dryRun?: boolean } = {},
): Promise<QueueChange[]> {
  const dir = resolve(dirIn);
  const file = join(dir, "migration.json");
  const read = () => JSON.parse(readFileSync(file, "utf8")) as { queue?: unknown[] };
  const ctx = prCtx(dir);
  const first = read();
  const all = (Array.isArray(first.queue) ? first.queue : []).flatMap((r) =>
    prNumbers(parseQueueItem(r)?.pr, ctx.repo),
  );
  await Promise.all([...new Set(all)].map((n) => warmPr(ctx, n)));

  // Re-read right before writing: the orchestrator edits this file too, and only the queue
  // entries this sync decided on are patched into whatever is there now.
  const state = read();
  const changes: QueueChange[] = [];
  let dirty = false;
  const tasks = new Set(readTasks(dir).tasks.map((t) => t.id));
  for (const raw of Array.isArray(state.queue) ? state.queue : []) {
    if (!raw || typeof raw !== "object") continue; // legacy free-text rows carry no PR evidence
    const o = raw as Record<string, unknown>;
    const card = parseQueueItem(o);
    const ns = card ? prNumbers(card.pr, ctx.repo) : [];
    if (!card || !ns.length) continue;
    const prs = ns.map((n) => peekPr(ctx, n));
    const d = deriveLane(card, prs);
    if (d.prState === "unknown") continue;
    const patch: Record<string, unknown> = { status: d.status, prState: d.prState };
    if (d.mergedAt) patch.mergedAt = d.mergedAt;
    if (d.note) patch.note = d.note;
    // The closed-without-merge note is ours and goes when the PR state moves on (a new PR, a merge);
    // a note somebody else wrote stays.
    else if (o.note === CLOSED_NOTE) {
      o.note = undefined; // dropped by JSON.stringify below
      dirty = true;
    }
    for (const [k, v] of Object.entries(patch)) {
      if (o[k] !== v) {
        o[k] = v;
        dirty = true;
      }
    }
    if (d.status !== card.status) {
      changes.push({
        card: card.id ?? card.title,
        pr: card.pr ?? "",
        from: card.status,
        to: d.status,
        note: d.note,
      });
    }
  }
  // The Stop hook skips a sync this recent; a dry run reads only and must not vouch for the queue.
  if (!opts.dryRun)
    patchDiskCache(dir, (c) => {
      c.syncedAt = Date.now();
    });
  if (opts.dryRun || !dirty) return changes;
  // Write-then-rename: a reader sees the old file or the new one, never half of it.
  const tmp = `${file}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
  renameSync(tmp, file);
  for (const c of changes) {
    emitEvent(dir, "status", {
      kind: "queue",
      name: c.card,
      from: c.from,
      to: c.to,
      pr: c.pr,
      by: "queue-sync",
    });
    if (tasks.has(c.card))
      emitEvent(dir, "task-status", {
        task: c.card,
        status: TASK_STATUS[c.to] ?? c.to,
        by: "queue-sync",
      });
  }
  return changes;
}

export async function queueSyncCommand(opts: QueueSyncOptions): Promise<number> {
  let changes: QueueChange[];
  try {
    changes = await queueSync(opts.dir, { dryRun: opts.dryRun });
  } catch (e) {
    console.error(chalk.red(`queue sync: ${(e as Error).message}`));
    return 1;
  }
  if (opts.json) console.log(JSON.stringify({ dryRun: Boolean(opts.dryRun), changes }, null, 2));
  else if (!changes.length) console.log("queue in step with GitHub");
  else
    for (const c of changes)
      console.log(`${c.card}  ${c.from} -> ${c.to}  (PR ${c.pr}${c.note ? `, ${c.note}` : ""})`);
  return 0;
}
