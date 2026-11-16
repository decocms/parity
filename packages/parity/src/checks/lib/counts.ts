import type { CheckResult, Issue } from "../../types/schema.ts";

/**
 * Audit counts for a check: how many units it judged and how many of them came out clean.
 * Checks emit only failures, so without this the report cannot say "142 of 147 passed" — an
 * all-green run and a run that compared nothing look the same. Reporting only; nothing here
 * feeds the score.
 *
 * COUNTING RULES (one place, so checks do not each hand-roll the arithmetic):
 *
 *  - A UNIT is whatever the check pairs and judges: a page pair (`PagePair.key`), a flow step.
 *    Callers pass the keys they judged; the helper never infers units from issues.
 *  - A unit with several issues counts ONCE. `compared` and `passed` count units, not findings.
 *  - A unit is `passed` when it has no LIVE issue: live = not `inconclusive`, not `accepted`.
 *    An accepted (as-is) finding is a decided difference: the unit was judged and the decision
 *    keeps it clean. That is applied after the check runs, by `recountPassed`, because
 *    acceptance is tagged on the issues by `applyAcceptedFindings`, not by the check.
 *  - `inconclusive` counts units the check could not judge, and they are NOT in `compared` and
 *    never passed. Three sources: keys the check passes as `unjudged` (no data on a side; a LIVE
 *    issue on one promotes it to judged-and-failed), a unit
 *    whose ONLY issues are inconclusive (the check said "cannot tell"), and pages a guard
 *    (`withHtmlSnapshot`, `withSameVariant`) withheld before the check ran, added by
 *    `addWithheld`. So `compared + inconclusive` never exceeds the units given, and
 *    `passed <= compared`.
 *  - An inconclusive issue on a unit that ALSO has a live issue changes nothing: the unit was
 *    judged and failed. An inconclusive issue the check emits as a side note on a unit it did
 *    judge (html-structural's render-strategy `imgs` delta) is declared via `informational`,
 *    and does not move the unit out of `compared`. Without that declaration it moves — the
 *    safe default, since the opposite mistake turns "could not tell" into a pass.
 *  - A LIVE issue that cannot be attributed to a judged unit (no `page`, unknown key) returns NO
 *    counts. Counting around it would report that unit as passed.
 *  - `compared === 0` is "nothing compared", rendered as such by `describeCounts`. It is never
 *    "0/0 passed".
 */

export interface CheckCounts {
  compared?: number;
  passed?: number;
  inconclusive?: number;
  unit?: string;
}

export function unitCounts(args: {
  unit: string;
  /** Keys of the units the check judged (or tried to). */
  judged: Iterable<string>;
  /** Keys the check was given but could not judge (missing data on a side). */
  unjudged?: Iterable<string>;
  issues: readonly Issue[];
  /** Which unit an issue belongs to. Default: `issue.page`. */
  unitOf?: (issue: Issue) => string | undefined;
  /** Inconclusive issues that are a side note on a judged unit, not "could not judge it". */
  informational?: (issue: Issue) => boolean;
}): CheckCounts {
  const judged = new Set(args.judged);
  const unjudged = new Set([...(args.unjudged ?? [])].filter((k) => !judged.has(k)));
  const unitOf = args.unitOf ?? ((i: Issue) => i.page);
  const live = new Set<string>();
  const inconclusiveOnly = new Set<string>();
  const withInconclusive = new Set<string>();
  for (const issue of args.issues) {
    const key = unitOf(issue);
    const known = key !== undefined && (judged.has(key) || unjudged.has(key));
    if (!issue.inconclusive && !issue.accepted) {
      if (!known) return {};
      live.add(key);
    } else if (issue.inconclusive && known && !args.informational?.(issue)) {
      withInconclusive.add(key);
    }
  }
  // A live finding on a unit the check called unjudgeable is still a judgement: it failed.
  for (const key of live) if (unjudged.delete(key)) judged.add(key);
  for (const key of withInconclusive)
    if (judged.has(key) && !live.has(key)) inconclusiveOnly.add(key);

  const compared = judged.size - inconclusiveOnly.size;
  return {
    unit: args.unit,
    compared,
    passed: compared - live.size,
    // `inconclusiveOnly` units are judged-set members demoted here; `unjudged` never overlaps them.
    inconclusive:
      inconclusiveOnly.size + [...unjudged].filter((k) => !inconclusiveOnly.has(k)).length,
  };
}

/**
 * A guard withheld `n` units from a check before it ran: they are inconclusive, in neither
 * `compared` nor `passed`. A check that does not count stays uncounted — the guard has nothing to
 * add to.
 */
export function addWithheld(result: CheckResult, n: number): CheckResult {
  if (result.compared === undefined || n === 0) return result;
  return { ...result, inconclusive: (result.inconclusive ?? 0) + n };
}

/**
 * Adjust `passed` after `applyAcceptedFindings` tagged issues as accepted. Call it once per
 * tagging pass: it is a delta, so a second call would add the same units again.
 *
 * Delta-based on purpose. The unit key of an issue is `unitOf(issue)` at check time, and that
 * function is not stored; rebuilding the failing set from `page ?? id` after the fact is only
 * the unit key for checks that attribute by `page`. So this takes the distinct-key count over
 * non-inconclusive issues BEFORE acceptance (ignoring `accepted`) and AFTER, with the same key
 * function, and moves `passed` only by the difference. Keys that collide (several units sharing
 * a `page`) make the difference smaller than the truth, never larger, so `passed` is a lower
 * bound there: with no accepted issue the delta is 0 and `passed` is untouched, and it is capped
 * at `compared`.
 */
export function recountPassed(check: CheckResult): void {
  if (check.compared === undefined || check.passed === undefined) return;
  const key = (i: Issue) => i.page ?? i.id;
  const live = check.issues.filter((i) => !i.inconclusive);
  const before = new Set(live.map(key)).size;
  const after = new Set(live.filter((i) => !i.accepted).map(key)).size;
  check.passed = Math.min(check.compared, check.passed + (before - after));
}

/**
 * `142/147 page-pair`, `nothing compared`, or null when the check does not count (render `—`).
 * The null/zero distinction is the whole point: absent is "not measured", zero is "measured, and
 * found nothing".
 */
export function describeCounts(c: CheckCounts, opts: { unitLabel?: boolean } = {}): string | null {
  if (c.compared === undefined) return null;
  const unit = opts.unitLabel === false || !c.unit ? "" : ` ${c.unit}s`;
  const base = c.compared === 0 ? "nothing compared" : `${c.passed ?? 0}/${c.compared}${unit}`;
  return c.inconclusive ? `${base} · ${c.inconclusive} inconclusive` : base;
}

export interface UnitRow {
  unit: string;
  compared: number;
  passed: number;
  inconclusive: number;
  checks: number;
}

/** Sum counts per unit across checks that report them; checks without counts add nothing. */
export function sumByUnit(checks: readonly CheckResult[]): { rows: UnitRow[]; counting: number } {
  const rows = new Map<string, UnitRow>();
  let counting = 0;
  for (const c of checks) {
    if (c.compared === undefined || !c.unit) continue;
    counting++;
    const row = rows.get(c.unit) ?? {
      unit: c.unit,
      compared: 0,
      passed: 0,
      inconclusive: 0,
      checks: 0,
    };
    row.compared += c.compared;
    row.passed += c.passed ?? 0;
    row.inconclusive += c.inconclusive ?? 0;
    row.checks++;
    rows.set(c.unit, row);
  }
  return { rows: [...rows.values()], counting };
}

/**
 * One line for a module: `14/15 page-pair judgements · 3 inconclusive (3 of 8 checks count)`.
 *
 * The number is a sum of per-check counts, so 3 checks each judging the same 5 pages read 15, not
 * 5. It is labelled "judgements" for that reason: it is check x unit, not distinct units, and
 * must not be quoted as a page count. Units are listed side by side, never summed into one
 * number. Null when no check in the module counts.
 */
export function describeModuleCounts(
  rows: readonly UnitRow[] | undefined,
  checksCounting: number | undefined,
  checksRun: number,
): string | null {
  if (!rows || rows.length === 0) return null;
  const parts = rows.map((r) => {
    if (r.compared === 0)
      return r.inconclusive
        ? `nothing compared · ${r.inconclusive} inconclusive`
        : "nothing compared";
    const base = `${r.passed}/${r.compared} ${r.unit} ${r.compared === 1 ? "judgement" : "judgements"}`;
    return r.inconclusive ? `${base} · ${r.inconclusive} inconclusive` : base;
  });
  return `${parts.join("; ")} (${checksCounting ?? 0} of ${checksRun} checks count)`;
}
