import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import chalk from "chalk";
import { queueOf } from "../hub/queue-overlay.ts";
import { type QueueCard, type RouteStep, parseQueue } from "../hub/queue.ts";

/**
 * `parity route batch` — which waiting cards may share ONE writer agent, one worktree and one PR.
 *
 * Why: a measured run dispatched 86 writers for 69 cards in 36 (round, page) groups and each card got its
 * own worktree (~1.2 GB of `node_modules`, a server). The old rule in `phases/triage-fix.md` batched only
 * the visual-only route and was used on 4 of 78 dispatches, so cards on the same component were fixed
 * one at a time, each rereading the same files.
 *
 * What it must NOT do: widen a route. A card that is sensitive, perf, CMS or config work keeps its own
 * agent and its own gates (the floor reads the diff, but the route is the plan and a batch that hides
 * a `security` step inside four style fixes is how it gets skipped). A batch's route is the UNION of its
 * cards' steps in first-seen order, and the escalation rules judge the batch's diff as a whole.
 */

/** Steps that make a card solo: they gate on something a neighbour's diff would not share. */
const SOLO_STEPS = new Set([
  "security",
  "security-test",
  "login-test",
  "checkout-test",
  "cms-writer",
  "perf-optimizer",
  "benchmark",
]);
const SOLO_KINDS = new Set(["perf", "sensitive"]);

interface Batch {
  /** Why these cards go together: `component:<name>` or `page:<path>`, within one round. */
  key: string;
  cards: string[];
  route: RouteStep[];
}

export interface BatchPlan {
  batches: Batch[];
  /** Cards that stay one-per-agent, with the reason. */
  solo: Array<{ card: string; why: string }>;
}

const idOf = (c: QueueCard): string => c.id ?? c.title;

function soloReason(c: QueueCard): string | null {
  if (c.status !== "todo") return `status ${c.status}`;
  if (!c.route?.length) return "no route planned";
  // `r?` would put cards of different rounds in one batch: the round is part of "same context".
  if (c.round === undefined) return "no round recorded";
  if (c.kind && SOLO_KINDS.has(c.kind)) return `kind ${c.kind}`;
  const heavy = c.route.find((s) => SOLO_STEPS.has(s.step) || s.step.endsWith("-test"));
  if (heavy) return `route has ${heavy.step}`;
  if (!c.component && !c.page) return "no component or page to group on";
  return null;
}

/**
 * Group the waiting cards. Same round AND the same component (or, with no component, the same page);
 * a component beats a page because two cards on one component touch the same files, while two cards
 * on one page may not. At most `maxCards` per batch (default 4: the old cap); the next card opens a
 * new batch of the same key. A group of one is not a batch.
 */
export function planBatches(cards: QueueCard[], maxCards = 4): BatchPlan {
  const solo: BatchPlan["solo"] = [];
  const groups = new Map<string, QueueCard[]>();
  for (const c of cards) {
    const why = soloReason(c);
    if (why) {
      solo.push({ card: idOf(c), why });
      continue;
    }
    const key = `r${c.round}:${c.component ? `component:${c.component}` : `page:${c.page}`}`;
    groups.set(key, [...(groups.get(key) ?? []), c]);
  }
  const batches: Batch[] = [];
  const cap = Math.max(1, Math.floor(maxCards));
  for (const [key, members] of groups) {
    for (let i = 0; i < members.length; i += cap) {
      const chunk = members.slice(i, i + cap);
      if (chunk.length < 2) {
        for (const c of chunk) solo.push({ card: idOf(c), why: "alone in its group" });
        continue;
      }
      const route: RouteStep[] = [];
      for (const c of chunk)
        for (const s of c.route ?? []) if (!route.some((r) => r.step === s.step)) route.push(s);
      batches.push({ key: key.replace(/^r[^:]*:/, ""), cards: chunk.map(idOf), route });
    }
  }
  return { batches, solo };
}

export function routeBatchCommand(opts: {
  dir: string;
  maxCards?: number;
  json?: boolean;
}): number {
  const dir = resolve(opts.dir);
  let state: Record<string, unknown> | null = null;
  try {
    state = JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"));
  } catch {
    /* unreadable state: said below, never "no batches" */
  }
  if (!state) {
    console.error(chalk.red(`cannot read ${join(dir, "migration.json")}`));
    return 2;
  }
  // The size caps the batch's fixer must honour (`agents/fixer.md`, size check): a batch of 4 small cards
  // can still be one oversize PR, so the card cap alone is not the limit.
  const budget = (state.budget ?? {}) as Record<string, unknown>;
  const num = (v: unknown) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : undefined);
  const limits = { maxPrFiles: num(budget.maxPrFiles), maxPrLines: num(budget.maxPrLines) };
  const base = planBatches(
    parseQueue(queueOf(dir, state)).filter((c) => c.status === "todo"),
    opts.maxCards,
  );
  const plan = { ...base, limits };
  if (opts.json) console.log(JSON.stringify(plan, null, 2));
  else {
    for (const b of plan.batches)
      console.log(`${chalk.green("batch")} ${b.key}: ${b.cards.join(" + ")}`);
    if (plan.batches.length)
      console.log(
        `pass each batch's fixer maxPrFiles=${limits.maxPrFiles ?? "unset"} maxPrLines=${limits.maxPrLines ?? "unset"}`,
      );
    for (const s of plan.solo) console.log(chalk.dim(`solo  ${s.card}: ${s.why}`));
  }
  return 0;
}
