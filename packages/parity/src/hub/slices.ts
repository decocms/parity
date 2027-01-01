/**
 * Porting by slices (#1078, item 10): the shared components and the first page, then one kind of page at a time.
 * Each slice is a batch and a PR of its own, and its pages go through their loop before the next one is ported.
 *
 * The record is the `phase-change` into `porting`, which names the pages of the slice it opens: the current slice is
 * the last one named, and a page no slice named was not ported by one. A migration that entered porting before this
 * (or that a transpiler ported whole) has none, so it keeps the order it started with.
 */
import type { MigrationEvent } from "../events.ts";
import { normPath } from "../migrate/coverage.ts";
import { type MigrationPlan, type PlanComponent, type PlanPage, key } from "../migrate/plan.ts";

/** Each slice's pages, oldest first. */
export const slicesOf = (events: MigrationEvent[]): string[][] =>
  events.flatMap((e) =>
    e.type === "phase-change" && e.phase === "porting" && Array.isArray(e.slice)
      ? [e.slice.map((p) => normPath(String(p)))]
      : [],
  );

/** `partial` is half-wired (a plugin's port that left the registration out, `plan.ts`): still to build. */
export const toPort = (c: PlanComponent) => c.status === "pending" || c.status === "partial";

/**
 * Ported with nothing beside it: on every page and there from the start (header, nav, footer), it sets the patterns
 * the others follow. A row that is only an opening (a minicart, a side menu) is on every page too and sets none, so
 * several are ported at once; two that wire into one header meet at the landing, which already handles a conflict.
 */
export const goesAlone = (c: Pick<PlanComponent, "scope" | "opens">) =>
  c.scope === "global" && !c.opens?.some((o) => o.as === "row");

/**
 * Whether `page` waits for a slice of its own: no slice named it, and it has a component to port. Never on a run
 * with no slice. A page a slice did name is never sent back: a component left there is a card's, or the owner's.
 */
export function awaitsSlice(plan: MigrationPlan, slices: string[][], page: PlanPage): boolean {
  if (!slices.length || slices.some((s) => s.includes(normPath(page.path)))) return false;
  const names = new Set((page.components ?? []).map(key));
  return plan.components.some(
    (c) =>
      c.scope !== "global" &&
      toPort(c) &&
      (names.has(key(c.name)) || (!!c.liveName && names.has(key(c.liveName)))),
  );
}
