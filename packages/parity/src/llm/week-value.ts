/**
 * How many dollars of list price 1% of a Claude subscription's week is worth, measured and kept week by week.
 *
 * Anthropic publishes no number for it and changes it (a promotion doubles the limits, a plan is resized), so a constant
 * would be wrong without anyone noticing. The hub has both halves: the share of the week each reading of an account
 * says, and the list price of each agent it ran on that account. A week's value is the second over the first.
 *
 * It is a floor. What a person spends on the same account outside the hub moves the share and not the dollars, and
 * nothing tells the two apart. Pure: `server/hub-accounts.ts` keeps the file, the cockpit draws it.
 */
import type { ModelTokens } from "./usage.ts";

const KINDS = ["input", "output", "cacheRead", "cacheWrite"] as const;
export type WeekTokens = Record<(typeof KINDS)[number], number>;

export interface AccountWeek {
  /** When this week of the account ends: what tells one from the next. */
  resetAt: string;
  /** The share (0-1) at the first and at the last reading, and when each was. */
  from: number;
  fromAt: string;
  to: number;
  toAt: string;
  /** List price of the agents that ended between the two. */
  usd: number;
  /** Ended after the last reading: counted once a reading shows the share they moved. */
  waiting: number;
  /**
   * The tokens of `usd` and `waiting`, per model. How Anthropic weighs a cached token against the week is not
   * published, so a week's value can move with the mix alone: kept to tell that from a limit that changed.
   */
  tokens: Record<string, WeekTokens>;
}

/** Anthropic rounds the share to a whole percent: under this, the rounding is most of what is read. */
export const MIN_POINTS = 3;
/** Two readings of one week may say its end some minutes apart. */
const SAME_WEEK_MS = 12 * 3_600_000;

const sameWeek = (w: AccountWeek, d7: { pct: number; resetAt: string }) =>
  Math.abs(Date.parse(w.resetAt) - Date.parse(d7.resetAt)) < SAME_WEEK_MS &&
  // A share that went down was given back early by Anthropic: from there on it is another measurement.
  d7.pct >= w.to;

/** An agent ended on this account. Before any reading there is no share to set it against, so it is not kept. */
export function addSpend(weeks: AccountWeek[], usd: number, models: ModelTokens = {}): AccountWeek[] {
  const last = weeks.at(-1);
  // Both may come from a joined computer: only what is a number of the size of one agent is believed.
  if (!last || !Number.isFinite(usd) || usd <= 0) return weeks;
  const tokens = { ...last.tokens };
  for (const [model, t] of Object.entries(models)) {
    if (!/^[\w.:/@[\]-]{1,80}$/.test(model) || KINDS.some((k) => !(t?.[k] >= 0 && t[k] < 1e12))) continue;
    const had = tokens[model];
    tokens[model] = Object.fromEntries(KINDS.map((k) => [k, (had?.[k] ?? 0) + t[k]])) as WeekTokens;
  }
  return [...weeks.slice(0, -1), { ...last, waiting: last.waiting + usd, tokens }];
}

export function addReading(
  weeks: AccountWeek[],
  d7: { pct: number; resetAt: string | null } | null,
  at: string,
): AccountWeek[] {
  if (!d7?.resetAt) return weeks;
  const read = { pct: d7.pct, resetAt: d7.resetAt };
  const last = weeks.at(-1);
  if (last && sameWeek(last, read))
    return [
      ...weeks.slice(0, -1),
      { ...last, to: read.pct, toAt: at, usd: last.usd + last.waiting, waiting: 0 },
    ];
  // What ended since the old week's last reading belongs to no measured share of either week.
  return [
    ...weeks,
    { resetAt: read.resetAt, from: read.pct, fromAt: at, to: read.pct, toAt: at, usd: 0, waiting: 0, tokens: {} },
  ];
}

export const weekPoints = (w: AccountWeek) => Math.round((w.to - w.from) * 100);

/** US$ of list price per 1% of the week, or null while too little was measured to say. */
export function usdPerPoint(w: AccountWeek): number | null {
  const points = weekPoints(w);
  return points >= MIN_POINTS && w.usd > 0 ? w.usd / points : null;
}

/** What the week's tokens were: the share read from the cache (0-1), and the list price of a million of them. */
export function weekMix(w: AccountWeek): { cache: number; usdPerMillion: number } | null {
  const all = Object.values(w.tokens);
  const total = all.reduce((n, t) => n + KINDS.reduce((m, k) => m + t[k], 0), 0);
  if (!total) return null;
  return {
    cache: all.reduce((n, t) => n + t.cacheRead, 0) / total,
    usdPerMillion: ((w.usd + w.waiting) / total) * 1e6,
  };
}

/**
 * Were two weeks' tokens alike? By the price of a million of them, which moves with the cache and with the models: then
 * a change in the value of 1% is Anthropic's limit, not the work. null = one of them has no tokens recorded.
 */
export function sameMix(a: AccountWeek, b: AccountWeek): boolean | null {
  const [x, y] = [weekMix(a), weekMix(b)];
  // ponytail: 15% is a guess at "alike"; fit it once some weeks of history exist.
  return x && y ? Math.abs(x.usdPerMillion / y.usdPerMillion - 1) <= 0.15 : null;
}
