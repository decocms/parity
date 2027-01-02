/**
 * The plan judged before anyone ports (`declared-plan.ts` measures, this decides). A page is thin when its rows hold
 * under {@link MIN_SECTIONS} of its visual declared sections, or under {@link MIN_HEIGHT} of its height at any
 * viewport read with geometry. A page read with nothing visual on it (`coverage: null`) is thin too: nothing planned
 * is not a page fully planned. A page never measured (a store whose platform declares no sections) is not judged.
 *
 * The thresholds come from one real store read both ways (42 pages, two viewports). The detector's plan held at
 * best 67% of a page's sections and 72% of its height (median 67% and 33%); the plan of its declared sections held
 * every section of every page and at least 79% of the height, apart from one page where most of the height is in
 * nothing the store declares (11%). The lines sit between the two: every page of the first is thin, only that one
 * page of the second.
 */
import type { PageCoverage } from "./declared-plan.ts";
import type { MigrationPlan } from "./plan.ts";

export const MIN_SECTIONS = 0.8;
export const MIN_HEIGHT = 0.75;

/** Thin: under either line. `undefined` = not measured, not judged. */
export function thinPage(c: PageCoverage | null | undefined): boolean {
  if (c === undefined) return false;
  if (c === null) return true;
  if (c.sections.visual > 0 && c.sections.inRows / c.sections.visual < MIN_SECTIONS) return true;
  return Object.values(c.height ?? {}).some((h) => h < MIN_HEIGHT);
}

export interface ThinPage {
  path: string;
  /** Visual sections, and how many a row holds; null = none visual was read. */
  sections: { visual: number; inRows: number } | null;
  /** Per viewport under the line: the share of the height the rows hold. */
  low: Record<string, number>;
  /** The visual sections no row holds, by id. */
  missing: string[];
}

export interface PlanJudgement {
  /** Pages of the plan with a coverage on record. */
  measured: number;
  thin: ThinPage[];
  min: { sections: number; height: number };
}

/** The plan's pages under the lines. `paths`: only those (the route scope); absent = every page. */
export function judgePlan(
  plan: Pick<MigrationPlan, "pages">,
  paths?: ReadonlySet<string>,
): PlanJudgement {
  const pages = plan.pages.filter((p) => !paths || paths.has(p.path));
  const measured = pages.filter((p) => p.coverage !== undefined);
  return {
    measured: measured.length,
    thin: measured
      .filter((p) => thinPage(p.coverage))
      .map((p) => ({
        path: p.path,
        sections: p.coverage?.sections ?? null,
        low: Object.fromEntries(
          Object.entries(p.coverage?.height ?? {}).filter(([, h]) => h < MIN_HEIGHT),
        ),
        missing: p.coverage?.missing ?? [],
      })),
    min: { sections: MIN_SECTIONS, height: MIN_HEIGHT },
  };
}
