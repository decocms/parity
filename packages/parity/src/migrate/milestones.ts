/**
 * Milestones: what the owner wants shipped first. A milestone names pages (a path, or a page KIND
 * that is resolved against the plan) and the flows that must pass on the candidate. Pure and
 * dependency-free: the cockpit wizard imports the default from here.
 */
export interface Milestone {
  id: string;
  name: string;
  /** Paths (`/cart`) or page kinds (`home`, `plp`, `pdp`, `cart`, `checkout`). */
  pages: string[];
  flows: string[];
  /**
   * Score (0–100) every page of the milestone must reach TOGETHER for it to count as delivered.
   * Absent: the milestone has no score gate and nothing below applies.
   */
  target?: number;
}

/** What a store ships first when the owner did not say: the path from the home page to payment. */
export const DEFAULT_MILESTONE: Milestone = {
  id: "purchase",
  name: "Fluxo de compra",
  pages: ["home", "plp", "pdp", "cart", "checkout"],
  // `checkout` is judged up to `select-payment`: placing an order is never automated.
  flows: ["purchase-journey", "checkout"],
};

export interface ResolvedMilestone extends Milestone {
  /** The plan's page paths the entries resolved to, in entry order. */
  resolved: string[];
  /**
   * Entries that matched no plan page (a kind the crawl never found, a path not in the plan).
   * Kept and listed, never dropped: a checkout that cannot be crawled is a gap the owner must
   * see, not a milestone that quietly closes without it.
   */
  missing: string[];
}

/** Entries starting with `/` are paths; anything else is a page kind. A kind can match several pages. */
export function resolveMilestone(plan: { pages: Array<{ path: string; kind: string }> }, m: Milestone): ResolvedMilestone {
  const resolved: string[] = [];
  const missing: string[] = [];
  for (const entry of m.pages) {
    const hit = plan.pages.filter((p) => (entry.startsWith("/") ? p.path === entry : p.kind === entry)).map((p) => p.path);
    if (!hit.length) missing.push(entry);
    for (const p of hit) if (!resolved.includes(p)) resolved.push(p);
  }
  return { ...m, resolved, missing };
}

/** One page's latest measured score; `score: null` = never measured, or the measurement did not finish. */
export interface PageReading {
  score: number | null;
  runId: string | null;
  /** Paths this page links to that the plan has as `pending`: those links are out of `score`. Absent = none. */
  waiting?: string[];
}

export interface PageAttainment {
  path: string;
  score: number | null;
  runId: string | null;
  atTarget: boolean;
}

/**
 * The newest run that compared EVERY page of the milestone, and how many of them are at target in
 * that run (`runId: null`: no run did, nothing at target). Per-page readings may come from different
 * rounds; only this one judges the pages side by side.
 */
export interface Together {
  runId: string | null;
  atTarget: number;
  total: number;
}

export interface Attainment {
  target: number;
  pages: PageAttainment[];
  together: Together;
  complete: {
    atTarget: number;
    total: number;
    /** Pages with a score, at target or not: "0 of 15 measured" must stay distinguishable from "0 of 15 at target". */
    measured: number;
    pct: number;
  };
  /** True only when EVERY page is at or above the target in ONE run that compared them all (`together`), and nothing the milestone names is missing. */
  done: boolean;
}

/** A target is a score: anything else (`"97"`, 140) is a typo to surface, not a gate to drop. */
export const validTarget = (t: unknown): t is number => typeof t === "number" && Number.isFinite(t) && t >= 0 && t <= 100;

/** The score a page is done at when nobody recorded another: the threshold `skills/parity-validation` documents. */
export const DEFAULT_TARGET_SCORE = 95;
/**
 * The migration's own target (`parity.target`), for a page no milestone gates. Absent is the default, which the
 * contract shows: no form asks for it, and a run asked a person for a number in the middle of the home page. A value
 * that is not a score is a typo to fix, so it stays null.
 */
export function targetScoreOf(state: { parity?: { target?: unknown } } | null | undefined): number | null {
  const t = state?.parity?.target ?? DEFAULT_TARGET_SCORE;
  return validTarget(t) ? t : null;
}

/**
 * How far a milestone is from its target. A page with no score is NOT at target (never a pass by
 * absence), and an entry the plan could not resolve keeps the milestone open: it is a page nobody
 * can have measured. An empty milestone is never `done` either.
 */
export function attainment(m: ResolvedMilestone & { target: number }, readings: Map<string, PageReading>, together: Together): Attainment {
  const pages = m.resolved.map((path): PageAttainment => {
    const r = readings.get(path);
    const score = r?.score ?? null;
    return { path, score, runId: r?.runId ?? null, atTarget: score !== null && score >= m.target };
  });
  const atTarget = pages.filter((p) => p.atTarget).length;
  const total = pages.length;
  return {
    target: m.target,
    pages,
    together,
    complete: { atTarget, total, measured: pages.filter((p) => p.score !== null).length, pct: total ? Math.round((atTarget / total) * 100) : 0 },
    done: total > 0 && atTarget === total && together.runId !== null && together.atTarget === total && m.missing.length === 0,
  };
}
