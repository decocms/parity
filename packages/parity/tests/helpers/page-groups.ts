import { averageOf } from "../../src/migrate/milestones.ts";

/** One check of each group that ran and found nothing: what makes a hand-built report one that judged the page. */
export const JUDGED = ["html-structural-diff", "console-errors-baseline", "meta-seo-parity"].map(
  (name) => ({ name, status: "pass", issues: [] }),
);

/** The scores of a reading: the visual one, the other two at their target unless given. */
export const scored = (visual: number | null, behaviour: number | null = 100, seo = behaviour) => {
  const groups =
    visual === null ? { visual, behaviour: null, seo: null } : { visual, behaviour, seo };
  return { score: averageOf(groups), groups };
};
