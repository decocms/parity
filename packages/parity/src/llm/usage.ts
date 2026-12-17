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
import { appendFileSync, existsSync } from "node:fs";
import { join } from "node:path";

export interface UsageTokens {
  input: number | null;
  output: number | null;
  cacheRead: number | null;
  cacheWrite: number | null;
  costUsd: number | null;
}

export interface UsageLine extends UsageTokens {
  ts: string;
  kind: "tool" | "message";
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
}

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
    outcome = out != null ? "ok" : tokens.failure ? "error" : "empty";
    if (out == null && tokens.failure) error = tokens.failure;
    return out;
  } catch (e) {
    error = (e as Error).message?.slice(0, 200);
    throw e;
  } finally {
    const file = usageLogPath();
    if (file) {
      const { served, failure: _failure, ...counts } = tokens;
      const line: UsageLine = {
        ts: new Date().toISOString(),
        ...meta,
        ...(served && served !== meta.model ? { model: served, requestedModel: meta.model } : {}),
        ...counts,
        ms: Date.now() - start,
        outcome,
        ...(error ? { error } : {}),
      };
      try {
        appendFileSync(file, `${JSON.stringify(line)}\n`);
      } catch {
        /* the ledger must never fail the call it records */
      }
    }
  }
}

export interface UsageBucket {
  calls: number;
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
  /** Biggest spender first. */
  byFeature: Array<UsageBucket & { feature: string }>;
}

const bucket = (): UsageBucket => ({ calls: 0, tokens: null, costUsd: null });
const lineTokens = (l: Partial<UsageTokens>) =>
  [l.input, l.output, l.cacheRead, l.cacheWrite].reduce<number | null>((a, b) => add(a, b), null);
const fold = (b: UsageBucket, l: Partial<UsageLine>) => {
  b.calls++;
  b.tokens = add(b.tokens, lineTokens(l));
  b.costUsd = add(b.costUsd, l.costUsd);
};
const at = <K>(m: Map<K, UsageBucket>, k: K) => {
  const b = m.get(k) ?? bucket();
  m.set(k, b);
  return b;
};

/**
 * The ledger aggregated for the hub. An empty ledger answers `calls: 0` with every total null: the
 * screen prints "not measured", never a zero that reads as "spent nothing".
 */
export function summarizeUsage(lines: Array<Partial<UsageLine>>): UsageSummary {
  const sum: UsageSummary = {
    ...bucket(),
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
  };
  const days = new Map<string, UsageBucket>();
  const feats = new Map<string, UsageBucket>();
  for (const l of lines) {
    if (typeof l.ts !== "string") continue;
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
  const valid = lines.filter((l) => typeof l.ts === "string");
  const byCalls = (a: RoleRow, b: RoleRow) => b.calls - a.calls || a.key.localeCompare(b.key);
  return {
    total: roleRows(valid, () => "all")[0] ?? null,
    byFeature: roleRows(valid, (l) => l.feature ?? "").sort(byCalls),
    byModel: roleRows(valid, (l) => l.model ?? "").sort(byCalls),
  };
}
