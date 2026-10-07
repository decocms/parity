import chalk from "chalk";

/**
 * `--pages` means "a comma-separated list of paths" on every list-taking
 * command (`audit`, `extract`, `migrate`, `run`). `cache`/`cache-gap` instead
 * used `--pages <n>` for a COUNT — so an agent that learned `--pages 20` on
 * one command carries the habit to a neighbour, where `20` is read as the
 * literal path `/20` and silently produces a plausible-looking report about a
 * 404. See issue #413.
 *
 * A bare-digits entry is the one shape that is never a real path, so it's the
 * one shape we reject loudly instead of normalizing.
 */
const COUNT_LIKE = /^\d+$/;

/** Auto-discovery tokens `extract`/`migrate` accept alongside literal paths. */
export const PLP_PDP_AUTO_TOKENS = ["category-auto", "pdp-auto"] as const;

export interface ParsePageListOptions {
  /** Literal tokens accepted as-is, e.g. "category-auto"/"pdp-auto". */
  tokens?: readonly string[];
  /** Accept "prod->cand" pair entries (parity `run`); each side is validated independently. */
  allowPairs?: boolean;
  /** Returned when `raw` is empty/undefined/blank. */
  fallback?: string[];
}

/**
 * Split + validate a `--pages <list>` value. Shared by every command that
 * takes a page list, so validation only has to live in one place.
 */
export function parsePageList(raw: string | undefined, options: ParsePageListOptions = {}): string[] {
  const { tokens = [], allowPairs = false, fallback = ["/"] } = options;
  if (!raw || raw.trim().length === 0) return fallback;
  const entries = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (entries.length === 0) return fallback;
  for (const entry of entries) validatePageEntry(entry, tokens, allowPairs);
  return entries;
}

/**
 * Validate a single `--pages` list entry (also used per-line for
 * `--pages-file`, which isn't comma-split).
 */
export function validatePageEntry(
  entry: string,
  tokens: readonly string[] = [],
  allowPairs = false,
): void {
  const sides = allowPairs && entry.includes("->") ? entry.split("->").map((s) => s.trim()) : [entry];
  for (const side of sides) {
    if (tokens.includes(side)) continue;
    if (COUNT_LIKE.test(side)) {
      const tokenHint = tokens.length ? ` or a token (${tokens.join(", ")})` : "";
      throw new Error(
        `--pages "${entry}" looks like a count, not a path — did you mean --limit ${side}? ` +
          `--pages is always a comma-separated list of paths (e.g. "/,/account")${tokenHint}.`,
      );
    }
  }
}

/**
 * `cache`/`cache-gap` kept `--pages <n>` as a deprecated spelling of the page
 * count for one release cycle instead of breaking existing scripts outright.
 * `--limit <n>` (matching `vitals --limit`) is the name going forward.
 */
export function resolveDeprecatedPagesLimit(
  opts: { pages?: number; limit?: number },
  defaultValue: number,
): number {
  if (opts.pages !== undefined) {
    console.warn(
      chalk.yellow(
        "  ⚠ --pages <n> is deprecated here — use --limit <n> instead. " +
          "(--pages now always means a list of paths, everywhere else in parity.)",
      ),
    );
    return opts.pages;
  }
  return opts.limit ?? defaultValue;
}
