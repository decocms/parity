/**
 * Default price table for pricing agent dispatches at read time (`parity usage`, `parity agents`,
 * the hub).
 *
 * Tokens are facts, prices are not: this table lives beside `models.ts`, never in a ledger line, and
 * `PARITY_PRICES` / `--prices` (a JSON file of the same shape) replaces it wholesale when set.
 *
 * Source: https://platform.claude.com/docs/en/about-claude/pricing, "Model pricing", as listed
 * 2026-12-29; USD per million tokens. `cacheCreation` is the 5-minute cache write and
 * `cacheCreation1h` the 1-hour one: the two are billed differently and a transcript splits them
 * (`usage.cache_creation.ephemeral_5m/1h`). Where a transcript only has the total, the 5-minute rate
 * (the lower one) is used and the cost is flagged partial, so the number is a floor.
 */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead?: number;
  /** 5-minute cache write; `cacheCreation1h` is the 1-hour one. */
  cacheCreation?: number;
  cacheCreation1h?: number;
  /** A request whose prompt (input + cache reads + cache writes) is over this many tokens is billed
   *  at higher rates than the ones here. A dispatch is priced as a whole, not request by request, so
   *  one that could have crossed it (its total input side is over it) is flagged partial. */
  longPromptAbove?: number;
}

export const DEFAULT_PRICES: Record<string, ModelPrice> = {
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2, cacheCreation: 10, cacheCreation1h: 16 },
  "claude-opus-5-6": { input: 4, output: 20, cacheRead: 0.2, cacheCreation: 5, cacheCreation1h: 8 },
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2, cacheCreation: 5, cacheCreation1h: 8 },
  "claude-opus-5": { input: 5, output: 25, cacheRead: 0.5, cacheCreation: 6.25, cacheCreation1h: 10 },
  "claude-sonnet-5-6": { input: 2, output: 10, cacheRead: 0.1, cacheCreation: 2.5, cacheCreation1h: 4 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1, cacheCreation: 2.5, cacheCreation1h: 4 },
  "claude-sonnet-5": { input: 2, output: 10, cacheRead: 0.2, cacheCreation: 2.5, cacheCreation1h: 4 },
  "claude-sonnet-4-6": { input: 3, output: 15, cacheRead: 0.3, cacheCreation: 3.75, cacheCreation1h: 6 },
  // Prompts up to 100K tokens; over it the rates are $0.50 / $2.50 (cache $0.625 / $1 / $0.05).
  "claude-haiku-5-5": {
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    cacheCreation: 0.125,
    cacheCreation1h: 0.2,
    longPromptAbove: 100_000,
  },
  "claude-haiku-4-5": { input: 1, output: 5, cacheRead: 0.1, cacheCreation: 1.25, cacheCreation1h: 2 },
};

/** `claude-sonnet-5-5-20261101` and `claude-sonnet-5-5` are the same model. */
export const normalizeModelId = (id: string) => id.replace(/-\d{8}$/, "");

/** The price of `model` in `table`, exact id first, then with the date suffix dropped. */
export function priceFor<T>(table: Record<string, T>, model: string): T | undefined {
  return table[model] ?? table[normalizeModelId(model)];
}
