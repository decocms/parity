/**
 * What the hub's percentages mean. ONE computation, read by the Overview tile, the Components
 * lens, the Pages screen and the MCP tools, so two surfaces can never print two numbers for the
 * same plan (the tile once said 0% while the lens said 8%).
 *
 * Two rulers, kept apart on purpose:
 * - a component's STATUS is what someone decided (`partial` = ported, `done`, `as-is`...);
 * - its VERDICT is what was measured against prod (`verified.verdict`).
 * "Ported" is not "measured": 171 `partial` rows with no verdict are not "not done", and they are
 * not "identical" either — they get their own segment.
 *
 * Pure and dependency-free: the cockpit bundle imports it too.
 */

export interface ProgressRow {
  status: string;
  /** `verified.verdict`, or null when never measured. */
  verdict: string | null;
  /** From {@link isInUse}. */
  inUse: boolean;
}

export type Segment = "identical" | "unmeasured" | "differs" | "accepted" | "dismissed" | "notStarted";

const ACCEPTED = new Set(["as-is", "upgrade"]);
const DISMISSED = new Set(["skipped", "vanished"]);

/** Where one row lands. Exactly one segment per row, so the bar always sums to its total. */
export function segmentOf(r: Pick<ProgressRow, "status" | "verdict">): Segment {
  if (ACCEPTED.has(r.status)) return "accepted";
  if (DISMISSED.has(r.status)) return "dismissed";
  if (r.verdict === "fail") return "differs";
  if (r.verdict === "pass") return "identical";
  // `inconclusive` / `inherited` are the instrument (or a parent) speaking, not a reading of this row.
  if (r.status === "pending" && !r.verdict) return "notStarted";
  return "unmeasured";
}

/**
 * A component is "in use" when something located it: a page edge, an audit that measured it on a
 * page, the live page naming its section type, or it is global (header/footer are never page
 * members in the capture). Pure over the fields the plan already carries.
 */
export function isInUse(c: {
  scope?: string | null;
  liveType?: string | null;
  liveTypeSource?: string | null;
  verified?: { page?: string } | null;
  onPages: number;
}): boolean {
  return (
    c.scope === "global" ||
    c.onPages > 0 ||
    Boolean(c.verified?.page) ||
    // `derived-from-file` is computed from the source file, "unconfirmed until found on a page".
    (Boolean(c.liveType) && c.liveTypeSource !== "derived-from-file")
  );
}

export interface ComponentMeasure {
  total: number;
  /** Rows the headline is over: located somewhere, or already ruled on by someone. */
  inUse: number;
  /**
   * Never located on any page and nobody ruled on them: likely legacy/unused. Candidates for a
   * `vanished`/`skipped` decision — the owner's, never made here.
   */
  notSeen: number;
  /** Over the in-use rows: sums to `inUse`. */
  segments: Record<Segment, number>;
  /** (identical + accepted + dismissed) / inUse. `null` when nothing is in use: no ruler, not 0%. */
  pct: number | null;
  /** Measured identical, over in-use: the strict reading of the same ruler. */
  identicalPct: number | null;
}

export function measureComponents(rows: ProgressRow[]): ComponentMeasure {
  const segments: Record<Segment, number> = { identical: 0, unmeasured: 0, differs: 0, accepted: 0, dismissed: 0, notStarted: 0 };
  let inUse = 0;
  let notSeen = 0;
  for (const r of rows) {
    const s = segmentOf(r);
    // A row nobody located and nobody ruled on is out of the headline; a ruled-on one stays in.
    if (!r.inUse && (s === "notStarted" || s === "unmeasured")) {
      notSeen++;
      continue;
    }
    inUse++;
    segments[s]++;
  }
  const pct = (n: number) => (inUse ? Math.round((n / inUse) * 100) : null);
  return {
    total: rows.length,
    inUse,
    notSeen,
    segments,
    pct: pct(segments.identical + segments.accepted + segments.dismissed),
    identicalPct: pct(segments.identical),
  };
}

/** The plan's rows as {@link ProgressRow}s: shared by the server-side surfaces. */
export function planRows(plan: {
  components: Array<{ name: string; scope?: string | null; status: string; liveType?: string; liveTypeSource?: string; verified?: { verdict: string; page?: string } | null }>;
  pages: Array<{ components?: string[] }>;
}): Array<ProgressRow & { name: string }> {
  const onPages = new Map<string, number>();
  for (const p of plan.pages) for (const n of p.components ?? []) onPages.set(n, (onPages.get(n) ?? 0) + 1);
  return plan.components.map((c) => ({
    name: c.name,
    status: c.status,
    verdict: c.verified?.verdict ?? null,
    inUse: isInUse({ ...c, onPages: onPages.get(c.name) ?? 0 }),
  }));
}
