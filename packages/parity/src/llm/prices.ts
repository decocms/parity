/**
 * Default price table for pricing agent dispatches at read time (`parity usage`, the hub).
 *
 * Tokens are facts, prices are not: this table lives beside `models.ts`, never in a ledger line, and
 * `PARITY_PRICES` / `--prices` (a JSON file of the same shape) replaces it wholesale when set.
 *
 * Source: Anthropic's published model pricing, USD per million tokens, as listed 2026-11-03
 * (https://platform.claude.com/docs/en/about-claude/pricing). Only figures read off that listing are
 * here. A rate that is `undefined` is one nobody has confirmed: tokens of that kind are left out of
 * the cost and the result is flagged partial (`≥$x`), never guessed. Cache writes are not filled in
 * yet — the listing quotes them as multiples that differ per model, and the 5-minute and 1-hour
 * writes are billed separately (transcripts split them as `cache_creation.ephemeral_5m/1h`).
 */
export interface ModelPrice {
  input: number;
  output: number;
  cacheRead?: number;
  /** 5-minute cache write; `cacheCreation1h` is the 1-hour one. */
  cacheCreation?: number;
  cacheCreation1h?: number;
}

export const DEFAULT_PRICES: Record<string, ModelPrice> = {
  "claude-opus-5-5": { input: 4, output: 20, cacheRead: 0.2 },
  "claude-sonnet-5-5": { input: 2, output: 10, cacheRead: 0.1 },
  "claude-fable-5-2": { input: 8, output: 40, cacheRead: 0.2 },
  // Haiku 5.5 is quoted for prompts up to 100K tokens; beyond that the rate is higher, so a long
  // dispatch is under-costed here and the number is a floor.
  "claude-haiku-5-5": { input: 0.1, output: 0.5 },
};

/** `claude-sonnet-5-5-20261101` and `claude-sonnet-5-5` are the same model. */
export const normalizeModelId = (id: string) => id.replace(/-\d{8}$/, "");

/** The price of `model` in `table`, exact id first, then with the date suffix dropped. */
export function priceFor<T>(table: Record<string, T>, model: string): T | undefined {
  return table[model] ?? table[normalizeModelId(model)];
}
