/**
 * The LLM usage ledger: one line per `callTool`/`callMessage` in `.parity/llm-usage.jsonl` — call
 * site (feature), provider, model, tokens, latency, outcome. Failures included, since a failed call
 * still spent time and often tokens. No prompt or response content, ever: the ledger is safe to
 * keep, share and aggregate (ARTEX keeps the same split between its always-on `llm_usage` and the
 * gated full-content recorder).
 *
 * Providers report tokens with `noteUsage` from inside the call; an AsyncLocalStorage scope ties
 * the report to the right call when several run concurrently. Tokens a provider did not report stay
 * `null` — "not measured", never 0.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import type { Prices } from "../timeline/compute.ts";
import { DEFAULT_PRICES, type ModelPrice, priceFor } from "./prices.ts";

export interface UsageTokens {
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  costUsd: number | null;
}

export interface UsageLine extends UsageTokens {
  ts: string;
  /** `tool`/`message` are the CLI's own LLM calls; `agent` is one dispatch of a Claude Code agent (agent-usage.ts). */
  kind: "tool" | "message" | "agent";
  feature: string;
  provider: string;
  model: string;
  ms: number;
  outcome: "ok" | "empty" | "error";
  error?: string;
  /** What parity asked for, when the provider served a different id: an alias (`sonnet`) on the
   *  Agent SDK resolves to whatever generation Claude Code is on, and `model` is that concrete id,
   *  so `By model` keeps generations apart. Absent when they are the same. */
  requestedModel?: string;
  /** `unreported`: the call went through but the provider gave no usable count (none, or all zero
   *  on an answer that cost tokens). The counts are then null: zero is a number, this is "unknown". */
  usage?: "unreported";
  /** Agent lines, set at read time: the cost leaves out tokens whose rate is not confirmed (a floor). */
  costPartial?: boolean;
  /** Agent lines only: who, where in the run, and which dispatch (the dedup key). */
  agent?: string;
  phase?: string;
  round?: number;
  page?: string;
  card?: string;
  dispatchId?: string;
  /** Nth dispatch of a producer on the same card/page (hooks/emit-agent-lifecycle.mjs); absent when unknown. */
  attempt?: number;
  turns?: number;
  /** The Agent SDK session, for a dispatch the hub ran: a resumed one reports the session's total. */
  sessionId?: string;
  /** Tokens per model when a dispatch used more than one, so cost can be applied at read time. */
  models?: ModelTokens;
}

export type ModelTokens = Record<
  string,
  {
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
    /** Of `cacheWrite`, the 1-hour part; absent when the transcript did not split the writes. */
    cacheWrite1h?: number;
  }
>;

const scope = new AsyncLocalStorage<UsageTokens & { served?: string; failure?: string }>();

const empty = (): UsageTokens => ({
  input: null,
  output: null,
  cacheRead: null,
  cacheWrite: null,
  costUsd: null,
});
const add = (a: number | null, b: number | null | undefined) =>
  typeof b === "number" ? (a ?? 0) + b : a;

/** Called by a provider with what the API reported; summed when a call retries. */
export function noteUsage(u: Partial<Record<keyof UsageTokens, number | null | undefined>>): void {
  const t = scope.getStore();
  if (!t) return;
  t.input = add(t.input, u.input);
  t.output = add(t.output, u.output);
  t.cacheRead = add(t.cacheRead, u.cacheRead);
  t.cacheWrite = add(t.cacheWrite, u.cacheWrite);
  t.costUsd = add(t.costUsd, u.costUsd);
}

/**
 * Called by a provider that gives up and returns null for a reason that is not "the model had
 * nothing to say": the call is then an `error` with that reason, not `empty`. A run where every
 * selector-discovery call answered "Not logged in" logged 72 `empty` lines with 0 tokens, which
 * read as a quiet model, not as LLM features that never ran.
 */
export function noteFailure(reason: string): void {
  const t = scope.getStore();
  if (t && !t.failure) t.failure = reason.slice(0, 200);
}

/** Called by a provider with the concrete model that served the call, when it can tell. */
export function noteModel(id: string | undefined): void {
  const t = scope.getStore();
  if (t && id) t.served = id;
}

/**
 * Where the ledger goes: `PARITY_USAGE_LOG`, else `./.parity/llm-usage.jsonl` when `./.parity`
 * exists (a migration's target repo). Elsewhere nothing is written — a one-off `parity run` in some
 * folder must not leave a `.parity/` behind.
 */
export function usageLogPath(): string | null {
  if (process.env.PARITY_USAGE_LOG) return process.env.PARITY_USAGE_LOG;
  return existsSync(".parity") ? join(".parity", "llm-usage.jsonl") : null;
}

/** Run one LLM call inside a usage scope and append its line. Never throws on the ledger's account. */
export async function recordUsage<T>(
  meta: Pick<UsageLine, "kind" | "feature" | "provider" | "model">,
  fn: () => Promise<T | null>,
): Promise<T | null> {
  const tokens: UsageTokens & { served?: string; failure?: string } = empty();
  const start = Date.now();
  let outcome: UsageLine["outcome"] = "error";
  let error: string | undefined;
  try {
    const out = await scope.run(tokens, fn);
    // A blank reply is nothing said, not an answer: `ok` with an empty string was how a feature
    // that got no content could still count as working.
    const said = out != null && !(typeof out === "string" && !out.trim());
    outcome = said ? "ok" : tokens.failure ? "error" : "empty";
    if (!said && tokens.failure) error = tokens.failure;
    return out;
  } catch (e) {
    error = (e as Error).message?.slice(0, 200);
    throw e;
  } finally {
    const file = usageLogPath();
    if (file) {
      const { served, failure: _failure, ...reported } = tokens;
      // The Agent SDK fills `usage` and `total_cost_usd` with zeros when nothing ran (not logged
      // in, aborted before a model answered), and a provider may send zeros it never counted. A
      // zero-only report is "not measured": printing it as 0 reads as a feature that cost nothing.
      const allZero = ![
        reported.input,
        reported.output,
        reported.cacheRead,
        reported.cacheWrite,
      ].some((n) => (n ?? 0) > 0);
      const counts = allZero ? empty() : reported;
      const line: UsageLine = {
        ts: new Date().toISOString(),
        ...meta,
        ...(served && served !== meta.model ? { model: served, requestedModel: meta.model } : {}),
        ...counts,
        ms: Date.now() - start,
        outcome,
        ...(error ? { error } : {}),
        ...(allZero && outcome !== "error" ? { usage: "unreported" as const } : {}),
      };
      try {
        appendFileSync(file, `${JSON.stringify(line)}\n`);
      } catch {
        /* the ledger must never fail the call it records */
      }
    }
  }
}

/**
 * What a dispatch spent, given what its session reports. The SDK's `modelUsage` on a resumed session
 * starts from the total its transcript saved, so the earlier dispatches of the session, which are in
 * the ledger already, come off it. A total smaller than they are was not carried over: it stands.
 */
export function sinceResume(
  total: ModelTokens,
  ledger: Array<Partial<UsageLine>>,
  sessionId: string | undefined,
): ModelTokens {
  const out = structuredClone(total);
  if (!sessionId) return out;
  for (const l of uniqueAgents(ledger)) {
    if (l.kind !== "agent" || l.sessionId !== sessionId) continue;
    for (const [model, before] of Object.entries(l.models ?? {})) {
      const now = out[model];
      if (!now) return total;
      for (const k of ["input", "output", "cacheRead", "cacheWrite"] as const) {
        now[k] -= before[k];
        if (now[k] < 0) return total;
      }
      if (now.cacheWrite1h !== undefined) {
        // One of the two did not split its writes: what is left has no split either.
        if (before.cacheWrite1h === undefined && before.cacheWrite) now.cacheWrite1h = undefined;
        else now.cacheWrite1h = Math.max(0, now.cacheWrite1h - (before.cacheWrite1h ?? 0));
      }
    }
  }
  return out;
}

/** One dispatch's line. Tokens only: cost is applied when the ledger is read (`priceLines`). Throws when the disk does. */
export function appendAgentUsage(
  dir: string,
  line: Omit<UsageLine, keyof UsageTokens | "kind" | "model"> & { models: ModelTokens },
): UsageLine {
  const used = Object.entries(line.models).filter(
    ([, t]) => t.input + t.output + t.cacheRead + t.cacheWrite > 0,
  );
  const sum = (k: "input" | "output" | "cacheRead" | "cacheWrite") =>
    used.length ? used.reduce((n, [, t]) => n + t[k], 0) : null;
  const full: UsageLine = {
    ...line,
    kind: "agent",
    // The model that wrote the most is the dispatch's; `models` keeps the split for pricing.
    model: used.sort((a, b) => b[1].output - a[1].output)[0]?.[0] ?? line.requestedModel ?? "unknown",
    input: sum("input"),
    output: sum("output"),
    cacheRead: sum("cacheRead"),
    cacheWrite: sum("cacheWrite"),
    costUsd: null,
    models: Object.fromEntries(used),
    ...(used.length ? {} : { usage: "unreported" as const }),
  };
  appendFileSync(join(dir, "llm-usage.jsonl"), `${JSON.stringify(full)}\n`);
  return full;
}

export interface UsageBucket {
  calls: number;
  /** `costUsd` is a floor: a line in it is partly priced, or (`unpricedRuns`) an agent run in it has no price. */
  costPartial?: boolean;
  unpricedRuns?: number;
  /** input + output + cache tokens of the calls that reported any; null = none of them did. */
  tokens: number | null;
  costUsd: number | null;
}
export interface UsageSummary extends UsageBucket {
  errors: number;
  /** Calls that came back with nothing (`empty`) and calls that answered (`ok`). A ledger of 72
   *  calls, 0 errors and 0 tokens was every call empty: only these two say it. */
  empty: number;
  ok: number;
  /** The newest error's reason, so the screen can say why without reading the file. */
  lastError?: string;
  /** Calls that reported no tokens at all: counted, never folded in as 0. */
  unmeasured: number;
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  /** UTC days, oldest first; only days with a call. */
  days: Array<UsageBucket & { day: string }>;
  /** Everything above (totals, `days`, `byFeature`) is the CLI's own LLM calls: an agent dispatch is
   *  a different order of magnitude and a different model mix, and folding it in would distort the
   *  per-model numbers a tier change is held against (#102). Agents are `agents`/`byAgent`/`byRound`. */
  agents: UsageBucket;
  /** Biggest spender first. The CLI's own LLM calls only; agents are in `byAgent`. */
  byFeature: Array<UsageBucket & { feature: string }>;
  /** Agent dispatches (kind "agent") by agent type and by round, biggest first; rounds oldest first. */
  byAgent: Array<UsageBucket & { agent: string }>;
  byRound: Array<UsageBucket & { round: string }>;
  /** LLM features whose newest calls were all empty or failed: answered nothing, spent nothing visible. */
  silent: SilentFeature[];
  /** Set by the hub's `/api/usage`: dispatches whose tokens are not in the ledger yet. */
  uncollected?: number;
  /** Models seen on agent lines that `prices` has no entry for: their cost is left null, never guessed. */
  unpriced: string[];
}

const bucket = (): UsageBucket => ({
  calls: 0,
  tokens: null,
  costUsd: null,
  costPartial: false,
  unpricedRuns: 0,
});
const lineTokens = (l: Partial<UsageTokens>) =>
  [l.input, l.output, l.cacheRead, l.cacheWrite].reduce<number | null>((a, b) => add(a, b), null);
const fold = (b: UsageBucket, l: Partial<UsageLine>) => {
  b.calls++;
  b.tokens = add(b.tokens, lineTokens(l));
  b.costUsd = add(b.costUsd, l.costUsd);
  if (l.costPartial) b.costPartial = true;
  if (l.kind === "agent" && l.costUsd == null) b.unpricedRuns = (b.unpricedRuns ?? 0) + 1;
};
/** The figure to print: priced, and a floor when anything in it was not priced in full. */
export const isFloor = (b: Pick<UsageBucket, "costUsd" | "costPartial" | "unpricedRuns">) =>
  b.costUsd != null && (b.costPartial === true || (b.unpricedRuns ?? 0) > 0);
const at = <K>(m: Map<K, UsageBucket>, k: K) => {
  const b = m.get(k) ?? bucket();
  m.set(k, b);
  return b;
};

/**
 * The ledger aggregated for the hub. An empty ledger answers `calls: 0` with every total null: the
 * screen prints "not measured", never a zero that reads as "spent nothing".
 */
export function summarizeUsage(raw: Array<Partial<UsageLine>>, prices?: Prices): UsageSummary {
  const { lines, unpriced } = priceLines(uniqueAgents(raw), prices);
  const sum: UsageSummary = {
    ...bucket(),
    agents: bucket(),
    errors: 0,
    empty: 0,
    ok: 0,
    unmeasured: 0,
    input: null,
    output: null,
    cacheRead: null,
    cacheWrite: null,
    days: [],
    byFeature: [],
    byAgent: [],
    byRound: [],
    silent: llmFeatureHealth(lines),
    unpriced,
  };
  const days = new Map<string, UsageBucket>();
  const feats = new Map<string, UsageBucket>();
  const agents = new Map<string, UsageBucket>();
  const rounds = new Map<string, UsageBucket>();
  for (const l of lines) {
    if (typeof l.ts !== "string") continue;
    if (l.kind === "agent") {
      fold(sum.agents, l);
      fold(at(agents, l.agent || "unknown"), l);
      fold(at(rounds, l.round === undefined ? "unknown" : String(l.round)), l);
      continue;
    }
    fold(sum, l);
    if (l.outcome === "error") {
      sum.errors++;
      if (l.error) sum.lastError = l.error;
    }
    if (l.outcome === "empty") sum.empty++;
    if (l.outcome === "ok") sum.ok++;
    if (lineTokens(l) === null) sum.unmeasured++;
    sum.input = add(sum.input, l.input);
    sum.output = add(sum.output, l.output);
    sum.cacheRead = add(sum.cacheRead, l.cacheRead);
    sum.cacheWrite = add(sum.cacheWrite, l.cacheWrite);
    fold(at(days, l.ts.slice(0, 10)), l);
    fold(at(feats, l.feature || "unknown"), l);
  }
  const byTokens = <T extends UsageBucket>(a: T, b: T) => (b.tokens ?? -1) - (a.tokens ?? -1);
  sum.byAgent = [...agents].map(([agent, b]) => ({ agent, ...b })).sort(byTokens);
  sum.byRound = [...rounds]
    .map(([round, b]) => ({ round, ...b }))
    .sort((a, b) => Number(a.round) - Number(b.round) || a.round.localeCompare(b.round));
  sum.days = [...days].sort(([a], [b]) => a.localeCompare(b)).map(([day, b]) => ({ day, ...b }));
  sum.byFeature = [...feats]
    .map(([feature, b]) => ({ feature, ...b }))
    .sort((a, b) => (b.tokens ?? -1) - (a.tokens ?? -1));
  return sum;
}

export interface RoleRow {
  key: string;
  calls: number;
  ok: number;
  empty: number;
  errors: number;
  /** Nearest-rank latency over every call, failures included: a timeout is latency the run paid. */
  p50Ms: number;
  p90Ms: number;
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  costUsd: number | null;
  /** Some dispatch in the row is unpriced or only partly priced: costUsd is a floor (shown as a lower bound). */
  costPartial: boolean;
  /** cacheRead / (input + cacheRead + cacheWrite); null when no call reported input-side tokens. */
  cacheHitRatio: number | null;
  /** Calls that reported no tokens at all (counted, never folded in as 0). */
  unmeasured: number;
}

const nearestRank = (sorted: number[], p: number) =>
  sorted[Math.max(0, Math.ceil(p * sorted.length) - 1)] ?? 0;

function roleRows(lines: Array<Partial<UsageLine>>, keyOf: (l: Partial<UsageLine>) => string) {
  const groups = new Map<string, Array<Partial<UsageLine>>>();
  for (const l of lines) {
    const k = keyOf(l) || "unknown";
    const g = groups.get(k) ?? [];
    g.push(l);
    groups.set(k, g);
  }
  return [...groups].map(([key, ls]): RoleRow => {
    const ms = ls.map((l) => (typeof l.ms === "number" ? l.ms : 0)).sort((a, b) => a - b);
    const sum = (f: keyof UsageTokens) => ls.reduce<number | null>((a, l) => add(a, l[f]), null);
    const [input, cacheRead, cacheWrite] = [sum("input"), sum("cacheRead"), sum("cacheWrite")];
    const seen = [input, cacheRead, cacheWrite].reduce<number | null>((a, b) => add(a, b), null);
    return {
      key,
      calls: ls.length,
      ok: ls.filter((l) => l.outcome === "ok").length,
      empty: ls.filter((l) => l.outcome === "empty").length,
      errors: ls.filter((l) => l.outcome === "error").length,
      p50Ms: nearestRank(ms, 0.5),
      p90Ms: nearestRank(ms, 0.9),
      input,
      output: sum("output"),
      cacheRead,
      cacheWrite,
      costUsd: sum("costUsd"),
      costPartial:
        ls.some((l) => l.costPartial) ||
        ls.some(
          (l) => l.kind === "agent" && l.costUsd == null && ls.some((o) => o.costUsd != null),
        ),
      cacheHitRatio: seen ? (cacheRead ?? 0) / seen : null,
      unmeasured: ls.filter((l) => lineTokens(l) === null).length,
    };
  });
}

/**
 * `parity usage`: the ledger by call site (feature) and by model, the numbers a tier change is held
 * against (#800; #102 is why a tier never moves on judgement alone). Most calls first.
 */
export function usageByRole(lines: Array<Partial<UsageLine>>) {
  // The CLI's own calls: agent dispatches are in `parity usage --by agent|phase|round`.
  const valid = lines.filter((l) => typeof l.ts === "string" && l.kind !== "agent");
  const byCalls = (a: RoleRow, b: RoleRow) => b.calls - a.calls || a.key.localeCompare(b.key);
  return {
    total: roleRows(valid, () => "all")[0] ?? null,
    byFeature: roleRows(valid, (l) => l.feature ?? "").sort(byCalls),
    byModel: roleRows(valid, (l) => l.model ?? "").sort(byCalls),
  };
}

export interface SilentFeature {
  feature: string;
  /** Length of the unbroken run of non-`ok` calls ending at the newest one. */
  run: number;
  empty: number;
  errors: number;
  /** When the run began. */
  since: string;
  lastError?: string;
}

/**
 * The LLM features that have gone quiet: their newest `min` calls or more all came back `empty` or
 * failed, with no `ok` in between. A migration once logged 69 empty calls over four features and
 * nothing said so: component detection returning nothing thins the plan, and a plan that is thin
 * does not look broken. One `ok` ends the run, so a feature that recovered is not reported.
 */
export function llmFeatureHealth(lines: Array<Partial<UsageLine>>, min = 3): SilentFeature[] {
  const by = new Map<string, Array<Partial<UsageLine>>>();
  for (const l of lines)
    if (typeof l.ts === "string" && l.kind !== "agent") {
      const k = l.feature || "unknown";
      const g = by.get(k);
      if (g) g.push(l);
      else by.set(k, [l]);
    }
  const out: SilentFeature[] = [];
  for (const [feature, ls] of by) {
    ls.sort((a, b) => String(a.ts).localeCompare(String(b.ts)));
    let i = ls.length;
    while (i > 0 && ls[i - 1]?.outcome !== "ok") i--;
    const run = ls.slice(i);
    if (run.length < min) continue;
    out.push({
      feature,
      run: run.length,
      empty: run.filter((l) => l.outcome === "empty").length,
      errors: run.filter((l) => l.outcome === "error").length,
      since: String(run[0]?.ts),
      lastError: [...run].reverse().find((l) => l.error)?.error,
    });
  }
  return out.sort((a, b) => b.run - a.run || a.feature.localeCompare(b.feature));
}

/** One line per dispatch: two collectors racing may both append it; the later line wins. */
export function uniqueAgents(lines: Array<Partial<UsageLine>>): Array<Partial<UsageLine>> {
  const last = new Map<string, Partial<UsageLine>>();
  for (const l of lines) if (l.kind === "agent" && l.dispatchId) last.set(l.dispatchId, l);
  return lines.filter((l) => l.kind !== "agent" || !l.dispatchId || last.get(l.dispatchId) === l);
}

/**
 * Cost is applied at read time, from a price table the reader supplies: tokens are facts, prices
 * are not (they change, and a table baked into a ledger line would be wrong the day they do). A
 * line that already carries `costUsd` keeps it; a model with no price leaves the line unpriced and
 * is listed, never costed at a guess.
 */
export function priceLines(
  lines: Array<Partial<UsageLine>>,
  prices: Record<string, ModelPrice> = DEFAULT_PRICES,
) {
  const unpriced = new Set<string>();
  const out = lines.map((l) => {
    if (l.kind !== "agent" || l.costUsd != null || !l.models) return l;
    let cost = 0;
    let partial = false;
    let any = false;
    for (const [model, t] of Object.entries(l.models)) {
      if (t.input + t.output + t.cacheRead + t.cacheWrite === 0) continue;
      const p = priceFor<ModelPrice>(prices, model);
      if (!p || p.input == null || p.output == null) {
        unpriced.add(model);
        partial = true;
        continue;
      }
      any = true;
      cost += t.input * p.input + t.output * p.output;
      if (t.cacheRead) {
        if (p.cacheRead == null) partial = true;
        else cost += t.cacheRead * p.cacheRead;
      }
      if (t.cacheWrite) {
        // The transcript's split prices each write at its own rate; without it the whole write is
        // taken as 5-minute (the lower rate) and the number is a floor.
        const hour = t.cacheWrite1h;
        const five = hour === undefined ? t.cacheWrite : t.cacheWrite - hour;
        if (hour === undefined) partial = true;
        if (five && p.cacheCreation == null) partial = true;
        else cost += five * (p.cacheCreation ?? 0);
        if (hour) {
          if (p.cacheCreation1h == null) partial = true;
          else cost += hour * p.cacheCreation1h;
        }
      }
      // Billed per request, priced here per dispatch: over the threshold in total means one request
      // may have crossed it, so the figure can be low.
      if (p.longPromptAbove && t.input + t.cacheRead + t.cacheWrite > p.longPromptAbove)
        partial = true;
    }
    if (!any) return l;
    return { ...l, costUsd: cost / 1e6, ...(partial ? { costPartial: true } : {}) };
  });
  return { lines: out, unpriced: [...unpriced].sort() };
}

/**
 * `parity usage --by agent|phase|round`: the agent dispatches grouped. Lines of the CLI's own calls
 * are not in it; a dispatch with no value for the key is grouped as `unknown`, not dropped.
 */
export function usageByAgentKey(
  raw: Array<Partial<UsageLine>>,
  by: "agent" | "phase" | "round",
  prices?: Prices,
) {
  const { lines, unpriced } = priceLines(uniqueAgents(raw), prices);
  const agents = lines.filter((l) => typeof l.ts === "string" && l.kind === "agent");
  const keyOf = (l: Partial<UsageLine>) => (l[by] === undefined ? "" : String(l[by]));
  const rows = roleRows(agents, keyOf);
  const sorted =
    by === "round"
      ? rows.sort((a, b) => Number(a.key) - Number(b.key) || a.key.localeCompare(b.key))
      : rows.sort((a, b) => b.calls - a.calls || a.key.localeCompare(b.key));
  return { by, total: roleRows(agents, () => "all")[0] ?? null, rows: sorted, unpriced };
}

/** The price table at `file`, else at PARITY_PRICES; undefined when neither is set, null when unreadable. */
export function readPrices(file?: string): Prices | undefined | null {
  const f = file ?? process.env.PARITY_PRICES;
  if (!f) return undefined;
  try {
    return JSON.parse(readFileSync(f, "utf8")) as Prices;
  } catch {
    return null;
  }
}
