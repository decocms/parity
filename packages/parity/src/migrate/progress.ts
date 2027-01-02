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
import { type Milestone, resolveMilestone } from "./milestones.ts";

export interface ProgressRow {
  status: string;
  /** `verified.verdict`, or null when never measured. */
  verdict: string | null;
  /** From {@link isInUse}. */
  inUse: boolean;
  /** From {@link isMeasured}. Absent in data from an older hub: read as measured, as it always was. */
  measured?: boolean;
}

/**
 * Whether a verdict was read on the component itself: `plan audit`, or a `plan verify` that names the page. One with
 * neither is what a QA said of a pull request. Two findings about a listing page once made the header "differs", and a
 * footer whose own note said it still differs counted as identical.
 */
export const isMeasured = (v: { page?: string; parityVersion?: string } | null | undefined): boolean =>
  Boolean(v?.page || v?.parityVersion);

export type Segment = "identical" | "unmeasured" | "differs" | "accepted" | "dismissed" | "notStarted";

const ACCEPTED = new Set(["as-is", "upgrade"]);
const DISMISSED = new Set(["skipped", "vanished"]);

/** Where one row lands. Exactly one segment per row, so the bar always sums to its total. */
export function segmentOf(r: Pick<ProgressRow, "status" | "verdict" | "measured">): Segment {
  if (ACCEPTED.has(r.status)) return "accepted";
  if (DISMISSED.has(r.status)) return "dismissed";
  if (r.measured !== false) {
    if (r.verdict === "fail") return "differs";
    if (r.verdict === "pass") return "identical";
  }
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
  /**
   * Of `segments.unmeasured`: rows someone set `done` with no measured verdict. `set-status done`
   * records a decision, not a comparison; only `plan verify` / `plan audit` record one. Said apart
   * so "done" next to "sem medir" reads as a missing step, not a contradiction.
   */
  doneUnmeasured: number;
  /**
   * Of `segments.unmeasured`: rows a measurement ran on and could not judge (`inconclusive`). Said
   * apart because "0 of 28 identical" over 27 audits that matched nothing on cand reads as "nobody
   * measured", when the measuring step itself is what has to be fixed.
   */
  inconclusive: number;
  /** (identical + accepted + dismissed) / inUse. `null` when nothing is in use: no ruler, not 0%. */
  pct: number | null;
  /** Measured identical, over in-use: the strict reading of the same ruler. */
  identicalPct: number | null;
}

export function measureComponents(rows: ProgressRow[]): ComponentMeasure {
  const segments: Record<Segment, number> = { identical: 0, unmeasured: 0, differs: 0, accepted: 0, dismissed: 0, notStarted: 0 };
  let inUse = 0;
  let notSeen = 0;
  let doneUnmeasured = 0;
  let inconclusive = 0;
  let gone = 0;
  for (const r of rows) {
    // Found to be no component of the store: neither work done nor work left. Six wrong guesses a redo dropped read
    // as "7% done" before one component was finished.
    if (r.status === "vanished") {
      gone++;
      continue;
    }
    const s = segmentOf(r);
    // A row nobody located and nobody ruled on is out of the headline; a ruled-on one stays in.
    if (!r.inUse && (s === "notStarted" || s === "unmeasured")) {
      notSeen++;
      continue;
    }
    inUse++;
    segments[s]++;
    if (s === "unmeasured" && r.status === "done") doneUnmeasured++;
    if (s === "unmeasured" && r.verdict === "inconclusive") inconclusive++;
  }
  const pct = (n: number) => (inUse ? Math.round((n / inUse) * 100) : null);
  return {
    total: rows.length - gone,
    inUse,
    notSeen,
    segments,
    doneUnmeasured,
    inconclusive,
    pct: pct(segments.identical + segments.accepted + segments.dismissed),
    identicalPct: pct(segments.identical),
  };
}

/** The plan's rows as {@link ProgressRow}s: shared by the server-side surfaces. */
export function planRows(plan: {
  components: Array<{ name: string; scope?: string | null; status: string; liveType?: string; liveTypeSource?: string; verified?: { verdict: string; page?: string; parityVersion?: string } | null }>;
  pages: Array<{ components?: string[] }>;
}): Array<ProgressRow & { name: string }> {
  const onPages = new Map<string, number>();
  for (const p of plan.pages) for (const n of p.components ?? []) onPages.set(n, (onPages.get(n) ?? 0) + 1);
  return plan.components.map((c) => ({
    name: c.name,
    status: c.status,
    verdict: c.verified?.verdict ?? null,
    measured: isMeasured(c.verified),
    inUse: isInUse({ ...c, onPages: onPages.get(c.name) ?? 0 }),
  }));
}

export interface MilestoneMeasure {
  /** Plan pages the milestone resolved to, and the entries that matched none. */
  pages: string[];
  missing: string[];
  components: ComponentMeasure;
  /** Share of the milestone's flows passing on cand in the latest run; `null` = no flows, or none read. */
  flows: { passing: number; total: number; pct: number | null };
}

/**
 * A milestone's progress: the components that sit on its pages (same ruler as the site) plus the
 * share of its flows passing. `flowsStatus[flow]` is true/false when the latest run exercised the
 * flow on cand, absent when it never did: an unread flow counts as not passing, never as a pass.
 */
export function measureMilestone(
  plan: { components: Parameters<typeof planRows>[0]["components"]; pages: Array<{ path: string; kind: string; components?: string[] }> },
  milestone: Milestone,
  flowsStatus: Record<string, boolean> = {},
): MilestoneMeasure {
  const r = resolveMilestone(plan, milestone);
  const pages = plan.pages.filter((p) => r.resolved.includes(p.path));
  const names = new Set(pages.flatMap((p) => p.components ?? []));
  const rows = planRows({ components: plan.components.filter((c) => names.has(c.name)), pages });
  const passing = milestone.flows.filter((f) => flowsStatus[f] === true).length;
  const total = milestone.flows.length;
  return {
    pages: r.resolved,
    missing: r.missing,
    components: measureComponents(rows),
    flows: { passing, total, pct: total ? Math.round((passing / total) * 100) : null },
  };
}
