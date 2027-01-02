/**
 * The run's total dollar ceiling (`budget.maxUsd`): optional, absent = no ceiling, as before it existed.
 *
 * Porting has a dollar limit of its own and the fix rounds only a count, so nothing said "this migration may spend at
 * most X". This is that one number, checked in code before each new agent starts: in `dispatch()`, in `lendKnowing`
 * (the door a remote worker's task goes through, whose `dispatch()` runs on another machine) and in the run router,
 * before it routes anything. At the ceiling nothing new starts, what runs finishes, and the run parks ONE question
 * (`CEILING_BLOCKS`). Its answer is the new ceiling in dollars, which this module writes and the run goes on from where
 * it stood. An admin may also change it in the hub at any time (`setCeiling`). Nobody else raises it: answering is the
 * owner's (`dispatch-policy.ts`, "owner-only"), and so is writing `budget.maxUsd` (`commands/state.ts`). The contract's
 * `decisions: "delegated"` does not decide this one.
 *
 * What is counted is not a second accounting: the model's cost is `costOf` (`timeline/cost.ts`) over the usage
 * ledger, at list price. Then, as porting's `spentOf` does, a dispatch nobody can price counts at its own ceiling
 * (`maxBudgetUsd`, on its `agent-start`), and so does each dispatch still running, which is what bounds the overshoot:
 * several agents run at once, and each was let in only while everything already running, taken at its maximum, was
 * under the ceiling. A cost nobody can price and no ceiling bounds is said as unknown, and the total as a floor.
 * Machine time is not in it: its price is the operator's own estimate, and may be unset.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { MigrationEvent } from "../events.ts";
import { emitEvent } from "../events.ts";
import { readEvents } from "../halts.ts";
import { type UsageLine, priceLines, readPrices, uniqueAgents } from "../llm/usage.ts";
import { writeStateAtomic } from "../migrate/state-file.ts";
import {
  type ParkInput,
  type Question,
  answerQuestion,
  parkQuestion,
  readQuestions,
} from "../questions.ts";
import type { Prices } from "../timeline/compute.ts";
import { costOf } from "../timeline/cost.ts";
import { amountOf } from "./amount.ts";
import { readEventsOrThrow, readJson, readJsonl } from "./data.ts";
import { withWriteLock } from "./dir-lock.ts";

export { amountOf };

// biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
type Json = Record<string, any>;

/** The one question the ceiling parks. */
export const CEILING_BLOCKS = "run: budget.maxUsd";
/** Who answers it when it no longer holds (the ceiling raised by hand, or what ran cost less than its maximum). */
const SELF = "run-ceiling";

export interface CeilingSpend {
  /** The model's cost at list price, as the ledger prices it. */
  knownUsd: number;
  /** Some of `knownUsd` left out tokens with no confirmed rate, or a CLI call has no price. */
  floor: boolean;
  /** Finished dispatches with no price: counted at their own ceiling (`usd`); `unknown` had none recorded. */
  unpriced: { count: number; usd: number; unknown: number };
  /** Dispatches running now, each at its own ceiling; `unknown` had none recorded. */
  running: { count: number; usd: number; unknown: number };
  /** known + unpriced + running: what the ceiling is held against. */
  committedUsd: number;
  /** On what, biggest first: the priced part by agent type (`(parity's own LLM calls)` for the CLI's). */
  byRole: Array<{ role: string; usd: number }>;
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);

/**
 * The ceiling in the state. Absent or null = none. A value that is not a positive number is not "no ceiling": a typo
 * must never lift the limit somebody meant, so it reads as 0, which parks the run and says why.
 */
export function ceilingOf(
  state: Json | null | undefined,
): { usd: number; invalid?: unknown } | null {
  const v = state?.budget?.maxUsd;
  if (v === undefined || v === null) return null;
  return num(v) !== undefined && (v as number) > 0 ? { usd: v as number } : { usd: 0, invalid: v };
}

/** Pure. `reserved`: dispatches this process let in whose `agent-start` may not be in the log yet, by id. */
export function ceilingSpend(
  events: MigrationEvent[],
  usage: Array<Partial<UsageLine>>,
  o: { prices?: Prices; reserved?: Map<string, number>; exclude?: string } = {},
): CeilingSpend {
  const cost = costOf(events, usage, { by: "role", modelPrices: o.prices });
  const model = (p: { model: { measuredUsd: number | null; estimatedUsd: number | null } }) =>
    (p.model.measuredUsd ?? 0) + (p.model.estimatedUsd ?? 0);
  const knownUsd = cost.noData ? 0 : model(cost.total);
  // Which dispatches have a price, after the read-time pricing `costOf` applies too.
  const { lines } = priceLines(uniqueAgents(usage), o.prices);
  const inLedger = new Map<string, boolean>();
  for (const l of lines)
    if (l.kind === "agent" && str(l.dispatchId))
      inLedger.set(l.dispatchId as string, l.costUsd != null);

  const starts = new Map<string, MigrationEvent>();
  const stops = new Map<string, MigrationEvent>();
  for (const e of events) {
    const id = str(e.id);
    if (!id) continue;
    if (e.type === "agent-start" && e.source === "dispatch") starts.set(id, e);
    else if (e.type === "agent-stop" || e.type === "agent-orphaned") stops.set(id, e);
  }
  const unpriced = { count: 0, usd: 0, unknown: 0 };
  const running = { count: 0, usd: 0, unknown: 0 };
  const charge = (to: typeof unpriced, max: number | undefined) => {
    to.count++;
    if (max !== undefined && max > 0) to.usd += max;
    else to.unknown++;
  };
  for (const [id, s] of starts) {
    if (id === o.exclude) continue;
    const stop = stops.get(id);
    const max = num(s.maxBudgetUsd) ?? o.reserved?.get(id);
    if (!stop) {
      charge(running, max);
      continue;
    }
    const line = inLedger.get(id);
    if (line === true) continue; // priced: in `knownUsd`
    // Refused before it ran (a capability that is off), or no session ever began: nothing was bought. Not a `lost`
    // one: its end was written by whoever found it dead (the hub killed under it), who never heard its session, and
    // what it spent until then is real money nobody can read back.
    const lost = stop.status === "lost";
    if (line === undefined && !lost && (stop.signal === "denied" || !str(stop.sessionId))) continue;
    // A line with no price, or none at all for a session that ran: nobody can say what it cost.
    charge(unpriced, max);
  }
  for (const [id, max] of o.reserved ?? [])
    if (id !== o.exclude && !starts.has(id) && !stops.has(id)) charge(running, max);

  const byRole = cost.noData
    ? []
    : cost.rows
        .map((r) => ({ role: r.key, usd: model(r) }))
        .filter((r) => r.usd > 0)
        .sort((a, b) => b.usd - a.usd);
  return {
    knownUsd,
    floor: !cost.noData && (cost.total.model.floor || cost.total.model.unpriced > 0),
    unpriced,
    running,
    committedUsd: knownUsd + unpriced.usd + running.usd,
    byRole,
  };
}

const usd = (n: number) => `$${n.toFixed(2)}`;

/** What was spent and on what, in the words the question and the docs use. Pure. */
export function spendWords(s: CeilingSpend): string {
  const on = s.byRole
    .slice(0, 5)
    .map((r) => `${r.role} ${usd(r.usd)}`)
    .join(", ");
  const more = s.byRole.length > 5 ? `, ${s.byRole.length - 5} more` : "";
  const parts = [
    `${usd(s.knownUsd)} spent at list price (a subscription is not billed per token)${on ? `: ${on}${more}` : ""}`,
  ];
  if (s.unpriced.count)
    parts.push(
      `${s.unpriced.count} finished dispatch(es) with no price, counted at their own ceiling (${usd(s.unpriced.usd)})${s.unpriced.unknown ? `, ${s.unpriced.unknown} of them with none recorded` : ""}`,
    );
  if (s.running.count)
    parts.push(
      `${s.running.count} running, counted at their own ceiling (${usd(s.running.usd)})${s.running.unknown ? `, ${s.running.unknown} of them with none recorded` : ""}`,
    );
  const unknown = s.floor || s.unpriced.unknown || s.running.unknown;
  return `${parts.join("; ")}.${unknown ? " Part of the cost is unknown: these figures are a floor, not the total." : ""}`;
}

export interface CeilingRead {
  limitUsd: number;
  invalid?: unknown;
  spend: CeilingSpend;
  reached: boolean;
  /** The question to park, in full. */
  question: string;
  why: string;
}

/** Pure: the ceiling against what is spent. */
export function judgeCeiling(
  limit: { usd: number; invalid?: unknown },
  spend: CeilingSpend,
): CeilingRead {
  const reached = spend.committedUsd >= limit.usd;
  const what =
    limit.invalid !== undefined
      ? `budget.maxUsd is ${JSON.stringify(limit.invalid)}, which is not a positive number of dollars, so it is read as 0`
      : `The run is at its spending ceiling of ${usd(limit.usd)}`;
  const why = `${what}: ${spendWords(spend)}`;
  return {
    limitUsd: limit.usd,
    ...(limit.invalid !== undefined ? { invalid: limit.invalid } : {}),
    spend,
    reached,
    why,
    question: `${why} Nothing new starts; the agents already running finish. Answer with a new ceiling in dollars (for example ${Math.ceil(Math.max(spend.committedUsd, limit.usd) * 1.5) || 10}) to go on from where the run stopped, or "stop".`,
  };
}

/** Dispatches this process let in, by migration and id, until they end: their start may not be in the log yet. */
const RESERVED = new Map<string, Map<string, number>>();

/**
 * The ceiling as it stands, after applying an owner's answer that names a new one. Null = no ceiling: nothing else is
 * read, so a migration without one runs exactly as before. `exclude`: the dispatch asking, already reserved by the
 * door it came through.
 */
export function readCeiling(
  dirIn: string,
  o: { exclude?: string; settle?: boolean; now?: () => Date } = {},
): CeilingRead | null {
  const dir = resolve(dirIn);
  let state = readJson<Json>(join(dir, "migration.json"));
  // `settle` (the run router, once per decision): a ceiling removed by hand leaves its open question to close.
  if (state?.budget?.maxUsd === undefined && !(o.settle && openQuestion(dir))) return null;
  state = applyAnswer(dir, state, o.now) ?? state;
  const limit = ceilingOf(state);
  if (!limit) {
    settle(dir, "the run has no spending ceiling any more (budget.maxUsd was removed)");
    return null;
  }
  const events = readEvents(dir);
  const usage = readJsonl<Partial<UsageLine>>(join(dir, "llm-usage.jsonl"));
  const read = judgeCeiling(
    limit,
    ceilingSpend(events, usage, {
      prices: readPrices() ?? undefined,
      reserved: RESERVED.get(dir),
      exclude: o.exclude,
    }),
  );
  if (!read.reached) settle(dir, `under the ceiling again: ${read.why}`);
  return read;
}

const openQuestion = (dir: string) =>
  readQuestions(dir).some((q) => q.blocks === CEILING_BLOCKS && q.status === "open");

/** The newest answered ceiling question, when its answer is a new ceiling nobody wrote yet: written, under the lock. */
function applyAnswer(dir: string, state: Json | null, now?: () => Date): Json | null {
  const q = readQuestions(dir)
    .filter((x) => x.blocks === CEILING_BLOCKS && x.status === "answered" && x.by !== SELF)
    .at(-1);
  const amount = amountOf(q?.answer);
  if (!q || amount === null || !state) return null;
  const applied = (es: MigrationEvent[]) =>
    es.some((e) => e.type === "run-ceiling-set" && e.question === q.id);
  if (applied(readEvents(dir))) return null;
  let next: Json | null = null;
  withWriteLock(dir, () => {
    // Read again under the lock: two processes reading the same answer write it once.
    if (applied(readEvents(dir))) return;
    next = writeCeiling(dir, amount, q.by, { question: q.id, now });
  });
  return next;
}

/** The one write of `budget.maxUsd` in a run. The caller holds the write lock. Null = no state to write in. */
function writeCeiling(
  dir: string,
  amount: number,
  by: string | undefined,
  o: { question?: string; now?: () => Date } = {},
): Json | null {
  const s = readJson<Json>(join(dir, "migration.json"));
  if (!s) return null;
  const from = s.budget?.maxUsd;
  s.budget = { ...s.budget, maxUsd: amount };
  writeStateAtomic(dir, s);
  emitEvent(dir, "run-ceiling-set", {
    question: o.question,
    maxUsd: amount,
    from: from ?? null,
    by,
    at: (o.now?.() ?? new Date()).toISOString(),
  });
  emitEvent(dir, "state-set", { key: "budget", by: "owner", question: o.question });
  return s;
}

/** What a screen shows. `unreadable`: the ceiling or the spend could not be read, which is never "none" nor zero. */
export type CeilingView =
  | { unreadable: string }
  | { limitUsd: number | null; invalid?: unknown; reached: boolean; spend: CeilingSpend };

/**
 * The ceiling and the spend for a screen, with or without a ceiling. A pure read, unlike `readCeiling`: looking at a
 * page applies no answer and closes no question. It parses both logs: not for a route polled every second.
 */
export function ceilingView(dirIn: string): CeilingView {
  const dir = resolve(dirIn);
  const stateFile = join(dir, "migration.json");
  const usageFile = join(dir, "llm-usage.jsonl");
  const state = readJson<Json>(stateFile);
  if (!state && existsSync(stateFile)) return { unreadable: "migration.json" };
  let events: MigrationEvent[];
  let written = 0;
  try {
    events = readEventsOrThrow(dir);
    if (existsSync(usageFile))
      written = readFileSync(usageFile, "utf8")
        .split("\n")
        .filter((l) => l.trim()).length;
  } catch {
    return { unreadable: "events.jsonl or llm-usage.jsonl" };
  }
  const usage = readJsonl<Partial<UsageLine>>(usageFile);
  if (written && !usage.length) return { unreadable: "llm-usage.jsonl" };
  const limit = ceilingOf(state);
  const spend = ceilingSpend(events, usage, {
    prices: readPrices() ?? undefined,
    reserved: RESERVED.get(dir),
  });
  // A line nobody can parse may be a cost: what is left is a floor.
  if (usage.length < written) spend.floor = true;
  return {
    limitUsd: limit?.usd ?? null,
    ...(limit?.invalid !== undefined ? { invalid: limit.invalid } : {}),
    reached: !!limit && spend.committedUsd >= limit.usd,
    spend,
  };
}

/**
 * The ceiling changed in the hub by an admin (`by`). One below what is spent is accepted: the run stops and asks. The
 * open question is settled only when the spend was read and is under it. Null = no state to write in.
 */
export function setCeiling(
  dirIn: string,
  amount: number,
  by: string,
): { from: unknown; view: CeilingView } | null {
  const dir = resolve(dirIn);
  const before = readJson<Json>(join(dir, "migration.json"));
  if (!before) return null;
  // An answer given before this change and not applied yet would be written over it at the run's next step.
  const from = (applyAnswer(dir, before) ?? before).budget?.maxUsd ?? null;
  if (!withWriteLock(dir, () => writeCeiling(dir, amount, by))) return null;
  const view = ceilingView(dir);
  if (!("unreadable" in view) && !view.reached)
    settle(dir, `the ceiling was set to ${usd(amount)} in the hub, above what is spent`);
  return { from, view };
}

/** The open ceiling question, answered for the run when the ceiling no longer holds. */
function settle(dir: string, note: string): void {
  for (const q of readQuestions(dir))
    if (q.blocks === CEILING_BLOCKS && q.status === "open")
      answerQuestion(dir, q.id, "resumed", { by: SELF, note: note.slice(0, 500) });
}

export function ceilingPark(read: Pick<CeilingRead, "question">): ParkInput {
  return {
    code: "run-ceiling",
    kind: "hard-stop",
    phase: "run",
    question: read.question,
    options: ["stop"],
    applied: "blocked: nothing new starts until the owner names a new ceiling",
    blocks: CEILING_BLOCKS,
  };
}

/** The open ceiling question, or the one parked now. Under the lock: two doors refusing at once park one. */
function parkOnce(dir: string, read: CeilingRead): Question | null {
  const open = () =>
    readQuestions(dir).find((q) => q.blocks === CEILING_BLOCKS && q.status === "open");
  const had = open();
  if (had) return had;
  return withWriteLock(dir, () => {
    const again = open();
    if (again) return again;
    const r = parkQuestion(dir, ceilingPark(read));
    return r.ok ? (r.value as Question) : null;
  });
}

export interface CeilingRefusal {
  questionId: string | undefined;
  reason: string;
}

/**
 * Before a new agent starts: null = it may, and it is counted at `maxBudgetUsd` from now until `release(id)`; else why
 * not, with the one question parked. Synchronous on purpose: the check and the reservation are one step, so agents
 * started together in this process cannot all pass on the same reading.
 */
export function admitDispatch(
  dirIn: string,
  next: { id: string; maxBudgetUsd: number },
): CeilingRefusal | null {
  const dir = resolve(dirIn);
  const read = readCeiling(dir, { exclude: next.id });
  if (read?.reached) {
    const q = parkOnce(dir, read);
    emitEvent(dir, "run-ceiling-refused", {
      id: next.id,
      question: q?.id,
      limitUsd: read.limitUsd,
      committedUsd: Math.round(read.spend.committedUsd * 100) / 100,
    });
    return { questionId: q?.id, reason: read.why };
  }
  const mine = RESERVED.get(dir) ?? new Map<string, number>();
  mine.set(next.id, next.maxBudgetUsd);
  RESERVED.set(dir, mine);
  return null;
}

/** The dispatch ended: from now on the log (its stop, its usage line) is what counts it. */
export function releaseDispatch(dirIn: string, id: string): void {
  const dir = resolve(dirIn);
  const mine = RESERVED.get(dir);
  mine?.delete(id);
  if (mine && !mine.size) RESERVED.delete(dir);
}

/** Whether this process holds a reservation for `id` (a door before `dispatch()` took it). */
export const reserved = (dirIn: string, id: string) =>
  RESERVED.get(resolve(dirIn))?.has(id) ?? false;
