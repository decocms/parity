import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import chalk from "chalk";
import { emitEvent, followupSource } from "../events.ts";
import { FIELDS, ghCall, patchDiskCache, peekPr, prCtx, recordSyncExit, seedPrs, warmPrs } from "../hub/pr-state.ts";
import { CLOSED_NOTE, deriveLane, linkPrCards, parseQueueItem, prNumbers } from "../hub/queue.ts";
import { releaseSyncLock, GH_CALL_MS } from "../hub/queue-sync-launch.ts";
import { diffOverlay, patchOverlay, queueOf } from "../hub/queue-overlay.ts";
import { readTasks } from "../task/inbox.ts";

/**
 * `parity queue sync` — catch the queue's `status` up with what GitHub says about each card's PRs
 * (the same `deriveLane` the board reads with). The queue is only updated when somebody remembers
 * to, and it lags the merge; this makes the lag a command, not a habit. It writes
 * `.parity/queue-sync.json` (see hub/queue-overlay.ts), never `migration.json`.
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

/** A `gh pr list` row: the `pr view` fields too, so it can seed the PR-state cache. */
type ListedPr = { number: number; title?: string; headRefName?: string };
type Link = { card: string; pr: number; via: string };
export type QueueSyncResult = { changes: QueueChange[]; links: Link[]; observed: string[] };

/** The run's start: its first event. No log, no start, no listing (an unbounded `gh pr list` would link old PRs). */
function runStart(dir: string): string | undefined {
  try {
    const first = readFileSync(join(dir, "events.jsonl"), "utf8").split("\n", 1)[0];
    const ts = (JSON.parse(first ?? "") as { ts?: unknown }).ts;
    return typeof ts === "string" && !Number.isNaN(Date.parse(ts)) ? ts.slice(0, 10) : undefined;
  } catch {
    return undefined;
  }
}

/** PRs of the target repo created since the run started, any state; `[]` when gh cannot answer. */
async function listRunPrs(ctx: { repo?: string; cwd?: string }, since: string): Promise<ListedPr[]> {
  try {
    const out = await ghCall(
      ["pr", "list", ...(ctx.repo ? ["--repo", ctx.repo] : []), "--state", "all", "--search", `created:>=${since}`, "--limit", "200", "--json", `number,headRefName,${FIELDS}`],
      ctx.cwd,
      GH_CALL_MS,
    );
    return JSON.parse(out) as ListedPr[];
  } catch {
    return [];
  }
}

/**
 * Rows for card ids seen on agent-start events that no queue row carries. `observed: true` marks them for the
 * orchestrator to adopt (write a real row); they are a safety net, and their count is a readiness warning.
 * Only ids shaped like cards (a digit or hyphen, as in `linkPrCards`) and never `pr-<n>` placeholders.
 */
function observedCards(dir: string, q: unknown[]): Array<Record<string, unknown>> {
  const have = new Set(q.flatMap((r) => (r && typeof r === "object" ? [String((r as { id?: unknown }).id ?? (r as { title?: unknown }).title ?? "").toLowerCase()] : [])));
  const out = new Map<string, Record<string, unknown>>();
  try {
    for (const l of readFileSync(join(dir, "events.jsonl"), "utf8").split("\n")) {
      let e: { type?: string; card?: unknown };
      try {
        e = JSON.parse(l);
      } catch {
        continue;
      }
      const id = typeof e.card === "string" ? e.card.trim() : "";
      if (e.type !== "agent-start" || !id || !/[\d-]/.test(id) || /^pr-\d+$/i.test(id) || have.has(id.toLowerCase())) continue;
      out.set(id, { id, title: id, status: "in_progress", from: "observed", observed: true });
    }
  } catch {}
  return [...out.values()];
}

/**
 * `card-followup` for each queue row that names its origin (`followupOf`, with `foundBy` and `reason`
 * when the orchestrator wrote them) and has no such event yet: the queue row is where a follow-up
 * card is created, so the link reaches the log even when nobody emitted it at creation. Idempotent.
 */
function followupEvents(dir: string, q: unknown[]): Array<Record<string, unknown>> {
  const linked = new Set<string>();
  try {
    for (const l of readFileSync(join(dir, "events.jsonl"), "utf8").split("\n")) {
      if (!l.includes('"card-followup"')) continue;
      try {
        const e = JSON.parse(l) as { type?: string; card?: unknown };
        if (e.type === "card-followup" && typeof e.card === "string") linked.add(e.card);
      } catch {}
    }
  } catch {}
  const out: Array<Record<string, unknown>> = [];
  for (const r of q) {
    if (!r || typeof r !== "object") continue;
    const o = r as Record<string, unknown>;
    const card = typeof o.id === "string" ? o.id.trim() : "";
    const raw = o.followupOf ?? o.followUpOf;
    const of = typeof raw === "string" ? raw.trim() : "";
    if (!card || !of || card === of || linked.has(card)) continue;
    linked.add(card);
    out.push({
      card,
      of,
      foundBy: followupSource(o.foundBy) ?? "unknown",
      reason: typeof o.reason === "string" ? o.reason : typeof o.title === "string" ? o.title : "",
      by: "queue-sync",
    });
  }
  return out;
}

export async function queueSync(
  dirIn: string,
  opts: { dryRun?: boolean; onStats?: (s: { withPrs: number; compared: number }) => void } = {},
): Promise<QueueSyncResult> {
  const dir = resolve(dirIn);
  const file = join(dir, "migration.json");
  // Work on the merged queue (migration.json + overlay) and write only the difference to the overlay:
  // migration.json belongs to the orchestrator, whose whole-state write would undo a patch made there.
  const base = JSON.parse(readFileSync(file, "utf8")) as { queue?: unknown[] };
  const q = queueOf(dir, base);
  // A dry run writes nothing anywhere: no overlay, no events, no PR-state cache.
  const ctx = { ...prCtx(dir), readOnly: Boolean(opts.dryRun) };
  // Cards that ran (agent-start carries `card`) but have no queue row: surface them so the board shows
  // them. They join `q` BEFORE the snapshot, so linking and the PR-state pass below treat them as any row;
  // their whole row is written to the overlay at the end (`observed`), never to migration.json.
  const fresh = observedCards(dir, q);
  q.push(...fresh);
  const before = JSON.parse(JSON.stringify(q)) as unknown[];
  // Link first: a PR opened by `runner` carries its card only in the title, so a card with no `pr`
  // would never be looked at below. The listing is the only gh call that can see a PR nobody recorded.
  const since = runStart(dir);
  const listed = !since ? [] : await listRunPrs(ctx, since);
  const linkedNow: Link[] = [];
  if (listed.length) {
    // Per PR: a PR that is on no card when the pass began goes to every card it names, so CHECK-ZERO-4/6/7
    // collect all three and a later CHECK-ZERO-9 is appended to a CHECK-ZERO that already has a PR. A PR
    // some card carries was linked (or deliberately left) already: never moved, which keeps this idempotent.
    const owned = new Set(q.flatMap((r) => prNumbers(parseQueueItem(r)?.pr, ctx.repo)));
    for (const p of listed)
      if (p.number && !owned.has(p.number) && (p.title || p.headRefName))
        for (const l of linkPrCards(q, { number: p.number, title: p.title, headRefName: p.headRefName }, { repo: ctx.repo }))
          linkedNow.push({ ...l, pr: p.number });
    // An observed card has no title of its own: the PR that named it does.
    for (const l of linkedNow) {
      const row = fresh.find((r) => r.id === l.card);
      const t = listed.find((p) => p.number === l.pr)?.title;
      if (row && t) row.title = t;
    }
  }
  // Write the links NOW, before the slow per-PR lookups: a sync killed or timed out in those
  // lookups used to leave `card-pr-linked` events in the log and no link on disk. Events follow
  // the write, never precede it.
  if (!opts.dryRun && linkedNow.length) {
    patchOverlay(dir, diffOverlay(before, q, base.queue));
    for (const l of linkedNow) emitEvent(dir, "card-pr-linked", { card: l.card, pr: l.pr, by: "queue-sync", via: l.via });
  }
  const all = q.flatMap((r) => prNumbers(parseQueueItem(r)?.pr, ctx.repo));
  // The listing already carries each PR's state: seed the cache with it instead of one `pr view` per PR.
  const onCards = new Set(all);
  seedPrs(ctx, listed.filter((p) => onCards.has(p.number)));
  // Already bounded: `warmPrs` gives up on a PR after WARM_MAX_MS and the lookups run in parallel, so a
  // second deadline here only raced them. What is not answered stays `unknown` (skipped below) and the
  // next sync resumes from the disk cache, which keeps every answer already had.
  await warmPrs(ctx, all);

  const changes: QueueChange[] = [];
  let withPrs = 0;
  let compared = 0;
  const tasks = new Set(readTasks(dir).tasks.map((t) => t.id));
  for (const raw of q) {
    if (!raw || typeof raw !== "object") continue; // legacy free-text rows carry no PR evidence
    const o = raw as Record<string, unknown>;
    const card = parseQueueItem(o);
    const ns = card ? prNumbers(card.pr, ctx.repo) : [];
    if (!card || !ns.length) continue;
    withPrs++;
    const prs = ns.map((n) => peekPr(ctx, n));
    const d = deriveLane(card, prs);
    if (d.prState === "unknown") continue;
    compared++;
    const patch: Record<string, unknown> = { status: d.status, prState: d.prState };
    if (d.mergedAt) patch.mergedAt = d.mergedAt;
    if (d.note) patch.note = d.note;
    // The closed-without-merge note is ours and goes when the PR state moves on (a new PR, a merge);
    // a note somebody else wrote stays.
    else if (o.note === CLOSED_NOTE) o.note = undefined;
    for (const [k, v] of Object.entries(patch)) o[k] = v;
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
  const patches = diffOverlay(before, q, base.queue);
  // `before` already held the new rows, so diffOverlay saw their PR/status as unchanged: record the row itself.
  for (const r of fresh) {
    const id = String(r.id);
    patches[id] = { ...patches[id], observed: { ...r } };
  }
  const observed = fresh.map((r) => r.id as string);
  opts.onStats?.({ withPrs, compared });
  const result: QueueSyncResult = { changes, links: linkedNow, observed };
  if (opts.dryRun) return result;
  patchOverlay(dir, patches);
  for (const f of followupEvents(dir, q)) emitEvent(dir, "card-followup", f);
  // The Stop hook skips a sync this recent and reads drift against it, so it is written AFTER the overlay,
  // and only when something was compared: a sync GitHub never answered must not vouch for the queue.
  // A dry run reads only and never does.
  if (!withPrs || compared)
    patchDiskCache(dir, (c) => {
      c.syncedAt = Date.now();
    });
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
  return result;
}

/** Every end of a real sync goes through here: the failure streak is what lets `watch` and the Stop hook back off. A dry run touches nothing. */
function ended(opts: QueueSyncOptions, exit: number): number {
  if (!opts.dryRun && recordSyncExit(resolve(opts.dir), exit)) emitEvent(resolve(opts.dir), "queue-sync-failed", { exit });
  return exit;
}

export async function queueSyncCommand(opts: QueueSyncOptions): Promise<number> {
  let res: QueueSyncResult;
  let stats = { withPrs: 0, compared: 0 };
  // Detached by the Stop hook / watch with a lock that names this process: drop it however this exits.
  // A killed one (SIGKILL) still ages out (LOCK_STALE_MS).
  const release = () => releaseSyncLock(resolve(opts.dir));
  for (const sig of ["SIGTERM", "SIGINT", "SIGHUP"] as const)
    process.once(sig, () => {
      release();
      process.exit(1);
    });
  try {
    res = await queueSync(opts.dir, { dryRun: opts.dryRun, onStats: (s) => { stats = s; } });
  } catch (e) {
    console.error(chalk.red(`queue sync: ${(e as Error).message}`));
    return ended(opts, 1);
  } finally {
    release();
  }
  const { changes, links, observed } = res;
  // Cards carry PRs and GitHub answered for none of them: that is not "in step", it is nothing compared.
  const blind = stats.withPrs > 0 && stats.compared === 0;
  if (opts.json) console.log(JSON.stringify({ dryRun: Boolean(opts.dryRun), changes, links, observed, ...stats }, null, 2));
  else if (blind) console.log(`nothing compared (GitHub did not answer for ${stats.withPrs} card(s) with a PR)`);
  else if (!changes.length && !links.length && !observed.length) console.log("queue in step with GitHub");
  else {
    for (const l of links) console.log(`${l.card}  ${opts.dryRun ? "would link (dry run)" : "linked"} PR ${l.pr}  (${l.via})`);
    if (observed.length)
      console.log(`${observed.length} observed card(s) with no queue row, ${opts.dryRun ? "would be added" : "added"} to the board: ${observed.join(", ")}. Queue them before dispatch.`);
    for (const c of changes)
      console.log(`${c.card}  ${c.from} -> ${c.to}  (PR ${c.pr}${c.note ? `, ${c.note}` : ""})`);
  }
  return ended(opts, blind ? 2 : 0);
}

/** `parity queue show`: the queue as every reader sees it (migration.json + the sync overlay). */
export function queueShowCommand(opts: { dir: string; card?: string }): number {
  const dir = resolve(opts.dir);
  let state: { queue?: unknown[] };
  try {
    state = JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"));
  } catch (e) {
    console.error(chalk.red(`queue show: ${(e as Error).message}`));
    return 1;
  }
  const q = queueOf(dir, state).filter((r) => {
    if (!opts.card) return true;
    const o = r as { id?: unknown; title?: unknown; card?: unknown } | null;
    return [o?.id, o?.title, o?.card].some((x) => x !== undefined && String(x) === opts.card);
  });
  console.log(JSON.stringify(q, null, 2));
  return opts.card && !q.length ? 2 : 0;
}
