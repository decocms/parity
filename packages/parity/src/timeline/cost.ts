/**
 * What a migration cost, the pure part (#1072): the model, from the usage ledger, plus the machine, from the worker
 * tasks' spans priced per kind of worker. Measured and estimated are kept apart, and an unknown is said as one:
 *
 *  - model, measured: a cost the provider reported on the line. Model, estimated: tokens (measured) times the price
 *    table, a floor when a rate is missing. A model with no price is `unpriced`, never 0.
 *  - machine seconds are measured (the monotonic duration of each `task` span). Their price is always an estimate,
 *    from the operator's own figure per kind of worker: `usdPerHour`, or for one's own computer `watts` and
 *    `usdPerKwh`. No figure set = the seconds are shown and the price reads "not set". No default rate exists here:
 *    one invented in code would be a number nobody chose.
 */
import type { MigrationEvent } from "../events.ts";
import { type UsageLine, priceLines, uniqueAgents } from "../llm/usage.ts";
import type { Prices } from "./compute.ts";
import { TASK, readSpans } from "./spans.ts";

export type MachinePrice = { usdPerHour: number } | { watts: number; usdPerKwh: number };
export type MachinePrices = Record<string, MachinePrice>;

const okNum = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

/**
 * `{"local": {"watts": 120, "usdPerKwh": 0.2}, "container": {"usdPerHour": 0.08}}`: a price per kind of worker
 * (`local`, `container`, later a remote one). Refused whole when any entry is not one of the two shapes, so a typo
 * never prices half the machines.
 */
export function parseMachinePrices(
  text: string | undefined,
): { prices: MachinePrices } | { error: string } {
  if (!text?.trim()) return { prices: {} };
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return {
      error:
        'machine prices: not JSON (expected {"<worker kind>": {"usdPerHour": n} | {"watts": n, "usdPerKwh": n}})',
    };
  }
  if (!raw || typeof raw !== "object" || Array.isArray(raw))
    return { error: "machine prices: expected an object keyed by worker kind" };
  const prices: MachinePrices = {};
  for (const [kind, v] of Object.entries(raw as Record<string, unknown>)) {
    const p = (v ?? {}) as Record<string, unknown>;
    if (!/^[\w-]{1,40}$/.test(kind))
      return { error: `machine prices: "${kind.slice(0, 40)}" is not a worker kind` };
    if (okNum(p.usdPerHour) && p.watts === undefined && p.usdPerKwh === undefined)
      prices[kind] = { usdPerHour: p.usdPerHour };
    else if (okNum(p.watts) && okNum(p.usdPerKwh) && p.usdPerHour === undefined)
      prices[kind] = { watts: p.watts, usdPerKwh: p.usdPerKwh };
    else
      return {
        error: `machine prices: ${kind} needs usdPerHour, or watts and usdPerKwh (numbers ≥ 0), not both`,
      };
  }
  return { prices };
}

export const hourlyUsd = (p: MachinePrice) =>
  "usdPerHour" in p ? p.usdPerHour : (p.watts / 1000) * p.usdPerKwh;

export const COST_BY = ["page", "card", "phase", "role", "worker", "step"] as const;
export type CostBy = (typeof COST_BY)[number];

export interface CostPart {
  model: {
    /** Agent dispatches and the CLI's own LLM calls. */
    calls: number;
    tokens: number | null;
    /** Reported by the provider on the line. */
    measuredUsd: number | null;
    /** Tokens times the price table. */
    estimatedUsd: number | null;
    /** Calls with no cost at all: a model with no price, or no tokens reported. */
    unpriced: number;
    /** `estimatedUsd` leaves out tokens whose rate is missing. */
    floor: boolean;
  };
  machine: {
    /** Measured, closed worker tasks only. */
    seconds: number;
    /** Tasks never closed: not timed, not priced. */
    open: number;
    /** Null when no seconds of it have a price, or when the log recorded no worker task at all. */
    usd: number | null;
    /** `not recorded`: the log has no worker task (an old log), so machine time is unknown, not zero. */
    price: "set" | "not set" | "partial" | "no machine time" | "not recorded";
    /** Seconds by kind of worker. */
    byKind: Record<string, number>;
  };
  /**
   * Time tasks waited in the queue for a joined worker (`wait:worker`), apart from the machine time they then took:
   * waiting is no machine's work, and no price. Absent when no joined worker took or waited for anything here; null
   * when joined workers worked but no wait was recorded (a log from before it was): unknown, never zero.
   */
  workerWait?: { seconds: number; tasks: number } | null;
  /** model + machine; null when any part of it is unknown (`knownUsd` is then a floor). */
  totalUsd: number | null;
  knownUsd: number;
}

export interface CostReport {
  noData: false;
  by: CostBy | null;
  total: CostPart;
  rows: Array<CostPart & { key: string }>;
  /** Each worker kind seen, and whether a price is set for it. */
  workers: Array<{
    kind: string;
    seconds: number;
    price: MachinePrice | null;
    memoryGB?: number;
    cpus?: number;
  }>;
  notes: string[];
}

const NONE = "(none)";
const OWN = "(parity's own LLM calls)";
const add = (a: number | null, b: number | null | undefined) =>
  typeof b === "number" ? (a ?? 0) + b : a;
const tokensOf = (l: Partial<UsageLine>) =>
  [l.input, l.output, l.cacheRead, l.cacheWrite].reduce<number | null>((a, b) => add(a, b), null);
const bare = (a?: string) => a?.replace(/^parity:/, "");

const part = (): CostPart => ({
  model: {
    calls: 0,
    tokens: null,
    measuredUsd: null,
    estimatedUsd: null,
    unpriced: 0,
    floor: false,
  },
  machine: { seconds: 0, open: 0, usd: null, price: "not recorded", byKind: {} },
  totalUsd: null,
  knownUsd: 0,
});

export function costOf(
  events: MigrationEvent[],
  usage: Array<Partial<UsageLine>>,
  o: { by?: CostBy; machinePrices?: MachinePrices; modelPrices?: Prices } = {},
): CostReport | { noData: true; reason: string } {
  const by = o.by ?? null;
  const machinePrices = o.machinePrices ?? {};
  const { spans, emitted } = readSpans(events);
  const tasks = spans.filter((s) => s.kind === TASK);
  const taskById = new Map(tasks.filter((s) => s.task).map((s) => [s.task as string, s]));
  if (!usage.length && !tasks.length)
    return { noData: true, reason: "no LLM usage and no worker task recorded" };

  const rows = new Map<string, CostPart>();
  const total = part();
  const rowOf = (k: string | undefined) => {
    const key = k || NONE;
    const r = rows.get(key) ?? part();
    rows.set(key, r);
    return r;
  };

  // ---- model
  const reported = new Set(usage.filter((l) => l.costUsd != null));
  const deduped = uniqueAgents(usage).filter((l) => typeof l.ts === "string");
  const { lines } = priceLines(deduped, o.modelPrices);
  lines.forEach((l, i) => {
    const raw = deduped[i] as Partial<UsageLine>;
    const agent = l.kind === "agent";
    const task = l.dispatchId ? taskById.get(l.dispatchId) : undefined;
    const keyOf: Record<CostBy, string | undefined> = {
      page: l.page,
      card: l.card,
      phase: l.phase,
      role: agent ? bare(l.agent) : OWN,
      worker: task?.worker,
      step: agent ? "agent" : OWN,
    };
    for (const p of by ? [total, rowOf(keyOf[by])] : [total]) {
      const m = p.model;
      m.calls++;
      m.tokens = add(m.tokens, tokensOf(l));
      if (reported.has(raw)) m.measuredUsd = add(m.measuredUsd, l.costUsd);
      else if (l.costUsd != null) m.estimatedUsd = add(m.estimatedUsd, l.costUsd);
      else m.unpriced++;
      if (l.costPartial) m.floor = true;
    }
  });

  // ---- machine
  const workers = new Map<string, CostReport["workers"][number]>();
  for (const t of tasks) {
    const kind = t.workerKind ?? "unknown";
    const w = workers.get(kind) ?? { kind, seconds: 0, price: machinePrices[kind] ?? null };
    if (t.memoryGB !== undefined) w.memoryGB = t.memoryGB;
    if (t.cpus !== undefined) w.cpus = t.cpus;
    w.seconds += (t.ms ?? 0) / 1000;
    workers.set(kind, w);
    const keyOf: Record<CostBy, string | undefined> = {
      page: t.page,
      card: t.card,
      phase: t.phase,
      role: t.role,
      worker: t.worker,
      step: t.name,
    };
    for (const p of by ? [total, rowOf(keyOf[by])] : [total]) {
      if (t.ms === undefined) {
        p.machine.open++;
        continue;
      }
      p.machine.seconds += t.ms / 1000;
      p.machine.byKind[kind] = (p.machine.byKind[kind] ?? 0) + t.ms / 1000;
    }
  }

  // ---- the wait for a joined worker, by the worker that then took the task ("(none)" when none did)
  for (const s of spans) {
    if (s.kind !== "wait:worker" || s.ms === undefined) continue;
    const keyOf: Record<CostBy, string | undefined> = {
      page: s.page,
      card: s.card,
      phase: s.phase,
      role: s.role,
      worker: s.worker,
      step: "wait:worker",
    };
    for (const p of by ? [total, rowOf(keyOf[by])] : [total]) {
      const w = p.workerWait ?? { seconds: 0, tasks: 0 };
      p.workerWait = { seconds: w.seconds + s.ms / 1000, tasks: w.tasks + 1 };
    }
  }

  const settle = (p: CostPart) => {
    if (p.workerWait === undefined && p.machine.byKind.joined !== undefined) p.workerWait = null;
    const kinds = Object.entries(p.machine.byKind).filter(([, s]) => s > 0);
    const unpriced = kinds.filter(([k]) => !machinePrices[k]).length;
    p.machine.price = !kinds.length
      ? emitted
        ? "no machine time"
        : "not recorded"
      : !unpriced
        ? "set"
        : unpriced === kinds.length
          ? "not set"
          : "partial";
    const usd = kinds.reduce((a, [k, s]) => {
      const price = machinePrices[k];
      return price ? a + (s / 3600) * hourlyUsd(price) : a;
    }, 0);
    // A task that never closed has no seconds to price: unknown, even when nothing else ran.
    const none =
      p.machine.price === "not set" ||
      p.machine.price === "not recorded" ||
      (!kinds.length && p.machine.open > 0);
    p.machine.usd = none ? null : usd;
    const model = (p.model.measuredUsd ?? 0) + (p.model.estimatedUsd ?? 0);
    p.knownUsd = model + (p.machine.usd ?? 0);
    const known = p.machine.price === "set" || p.machine.price === "no machine time";
    p.totalUsd = known && !p.model.unpriced && !p.machine.open ? p.knownUsd : null;
  };
  settle(total);
  for (const r of rows.values()) settle(r);

  const notes: string[] = [];
  if (!emitted)
    notes.push(
      "no worker task recorded in this log (written before #1072, or by a CLI-only run): machine time is unknown, not zero",
    );
  const agents = spans.filter((s) => s.kind === "agent" && s.ms !== undefined);
  const without = agents.filter((s) => !s.id || !taskById.has(s.id)).length;
  if (emitted && without)
    notes.push(
      `${without} of ${agents.length} agent run(s) have no worker task: their machine time is not in the total`,
    );
  for (const w of workers.values())
    if (!w.price)
      notes.push(
        `no price set for "${w.kind}" workers: their ${Math.round(w.seconds)} s are shown, the price reads "not set"`,
      );
  if (total.workerWait === null)
    notes.push(
      "joined workers ran tasks here, but no wait for one is recorded (written before the wait was): not recorded, not zero",
    );
  if (total.machine.open)
    notes.push(
      `${total.machine.open} worker task(s) never closed (a killed process?): not timed, not priced`,
    );
  if (total.model.unpriced)
    notes.push(
      `${total.model.unpriced} LLM call(s) with no cost: model not in the price table, or no tokens reported`,
    );
  if (total.model.floor)
    notes.push("the estimated model cost is a floor: some tokens have no confirmed rate");

  const sorted = [...rows]
    .map(([key, p]) => ({ key, ...p }))
    .sort(
      (a, b) =>
        b.knownUsd - a.knownUsd ||
        b.machine.seconds - a.machine.seconds ||
        a.key.localeCompare(b.key),
    );
  return { noData: false, by, total, rows: sorted, workers: [...workers.values()], notes };
}
