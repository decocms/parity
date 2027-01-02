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
   * Visual score (0–100) every page of the milestone must reach TOGETHER, with the other groups at theirs
   * (`groupTargets`), for it to count as delivered.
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

/**
 * What a page is judged on, each group with its own target: one number over all of it did not say where to act, and
 * held a link that fails to the same 95 as a font that may never match. Which check is in which is `CHECK_GROUP`
 * (`checks/modules.ts`).
 */
export const PAGE_GROUPS = ["visual", "behaviour", "seo"] as const;
export type PageGroup = (typeof PAGE_GROUPS)[number];
/** `null` = nothing judged that group on the page: not measured, never a 100. */
export type GroupScores = Record<PageGroup, number | null>;

/** The recorded target (`parity.target`, or a milestone's) is the visual one; the rest works or it does not. */
export const groupTargets = (visual: number): Record<PageGroup, number> => ({ visual, behaviour: 100, seo: 100 });

/**
 * The headline number: PROGRESS ONLY, nothing decides on it. A group not measured counts 0, so measuring one never
 * lowers it. Rounded down: 99.7 shown as 100 would say a page is done that is not. All of them null = no score.
 */
export const averageOf = (g: GroupScores): number | null =>
  PAGE_GROUPS.every((k) => g[k] === null) ? null : Math.floor(PAGE_GROUPS.reduce((a, k) => a + (g[k] ?? 0), 0) / PAGE_GROUPS.length);

export interface GroupGap {
  group: PageGroup;
  score: number | null;
  target: number;
}
/**
 * THE rule of a page against its target: the groups short of their own. Empty = the page is at target. A group not
 * measured is short; no reading is all of them. Everything that asks "is this page done" asks here, never the average.
 */
export const belowTarget = (r: { groups: GroupScores } | null | undefined, visual: number): GroupGap[] => {
  const targets = groupTargets(visual);
  return PAGE_GROUPS.flatMap((group) => {
    const score = r?.groups[group] ?? null;
    return score !== null && score >= targets[group] ? [] : [{ group, score, target: targets[group] }];
  });
};
/** The gaps a measurement showed: only these say a page FELL. One not measured says nothing either way. */
export const measuredBelow = (r: Parameters<typeof belowTarget>[0], visual: number): GroupGap[] =>
  belowTarget(r, visual).filter((g) => g.score !== null);

/** `visual 85 of 95, seo not measured`: for the log and the agents. */
export const gapsText = (gaps: GroupGap[]): string =>
  gaps.map((g) => `${g.group} ${g.score === null ? "not measured" : `${g.score} of ${g.target}`}`).join(", ");

const GROUP_SAID: Record<PageGroup, string> = { visual: "Visual", behaviour: "Funcionamento", seo: "SEO" };
/** `Visual 85 de 95 · Funcionamento 100 · SEO não medido`: for a person. Here so every screen shows the same words. */
export const groupsSaid = (g: GroupScores, visual: number | null): string => {
  const targets = visual === null ? null : groupTargets(visual);
  return PAGE_GROUPS.map((k) => {
    const score = g[k];
    const short = score !== null && targets && score < targets[k] ? ` de ${targets[k]}` : "";
    return `${GROUP_SAID[k]} ${score ?? "não medido"}${short}`;
  }).join(" · ");
};

/** The same, one by one, for a screen that draws them. `target: null` = none recorded. */
export const groupRows = (g: GroupScores, visual: number | null) =>
  PAGE_GROUPS.map((k) => ({
    name: GROUP_SAID[k],
    score: g[k],
    target: visual === null ? null : groupTargets(visual)[k],
  }));

/** One page's latest measured score; `score: null` = never measured, or the measurement did not finish. */
export interface PageReading {
  /** The average of `groups` (`averageOf`): shown, never compared with a target. */
  score: number | null;
  groups: GroupScores;
  runId: string | null;
  /** Checks of these groups that read a flow, when the run walked none (the page loop's): the groups' scores are without them. */
  left?: string[];
  /** Paths this page links to that the plan has as `pending`: those links are out of `score`. Absent = none. */
  waiting?: string[];
  /**
   * Measured before production was recorded again (`state.golden.replacedAt`): against the old recording. Said with
   * the number until the page is measured again, and never a page at target. Absent = measured against the one in use.
   */
  beforeRecording?: true;
}

export interface PageAttainment {
  path: string;
  score: number | null;
  /** `groupsSaid` of the reading; absent when nothing was measured. */
  said?: string;
  runId: string | null;
  atTarget: boolean;
  /** Its reading is from before production was recorded again (`PageReading.beforeRecording`): not at target. */
  beforeRecording?: true;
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
    // Against the old recording: the number is shown, and the page waits to be measured against the new one.
    const stale = r?.beforeRecording === true;
    return {
      ...{ path, score, runId: r?.runId ?? null, atTarget: !stale && !belowTarget(r, m.target).length },
      ...(r && score !== null ? { said: groupsSaid(r.groups, m.target) } : {}),
      ...(stale ? { beforeRecording: true as const } : {}),
    };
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
