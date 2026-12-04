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
}

const scope = new AsyncLocalStorage<UsageTokens>();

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
  const tokens = empty();
  const start = Date.now();
  let outcome: UsageLine["outcome"] = "error";
  let error: string | undefined;
  try {
    const out = await scope.run(tokens, fn);
    outcome = out == null ? "empty" : "ok";
    return out;
  } catch (e) {
    error = (e as Error).message?.slice(0, 200);
    throw e;
  } finally {
    const file = usageLogPath();
    if (file) {
      const line: UsageLine = {
        ts: new Date().toISOString(),
        ...meta,
        ...tokens,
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
