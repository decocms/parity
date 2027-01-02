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
export function addSpend(weeks: AccountWeek[], usd: number): AccountWeek[] {
  const last = weeks.at(-1);
  if (!last || !(usd > 0)) return weeks;
  return [...weeks.slice(0, -1), { ...last, waiting: last.waiting + usd }];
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
    { resetAt: read.resetAt, from: read.pct, fromAt: at, to: read.pct, toAt: at, usd: 0, waiting: 0 },
  ];
}

export const weekPoints = (w: AccountWeek) => Math.round((w.to - w.from) * 100);

/** US$ of list price per 1% of the week, or null while too little was measured to say. */
export function usdPerPoint(w: AccountWeek): number | null {
  const points = weekPoints(w);
  return points >= MIN_POINTS && w.usd > 0 ? w.usd / points : null;
}
