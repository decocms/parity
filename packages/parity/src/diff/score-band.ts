import type { CheckResult, Run } from "../types/schema.ts";

/**
 * The band a score sits in, published next to the score.
 *
 * A bare integer that moves nine points because of one CSS corner radius and
 * one width class trains people to ignore the tool — and that is not a
 * hypothetical: it happened on a live migration, and the team abandoned the
 * score as a steering signal and went back to hand-rolled measurement. The
 * score was not wrong so much as unqualified.
 *
 * Two numbers, and the second is the one that matters. The SPREAD across recent
 * comparable runs is honest but blunt: it mixes real improvement with noise, so
 * on its own it would discredit real progress. The FLIPPING CHECKS are the
 * evidence of noise specifically — a check that reports differently across runs
 * is contributing points that mean nothing, and naming it turns "the score is
 * unreliable" into "this check is unreliable", which is actionable.
 */

export interface ScoreBand {
  /** Scores of the runs compared, newest first, current run first. */
  scores: number[];
  /** max − min across those scores. */
  spread: number;
  /** How many prior comparable runs contributed. */
  priorRuns: number;
  /**
   * Checks whose status differed across the compared runs. These are why the
   * score moves without the code moving.
   */
  flipping: Array<{ name: string; statuses: string[] }>;
  /** True when the spread is large enough that a reader should see it beside the score. */
  worthShowing: boolean;
}

/** A prior run reduced to what a band needs. */
export interface PriorRun {
  score: number;
  checks: Array<Pick<CheckResult, "name" | "status">>;
}

export interface ComputeScoreBandOptions {
  /**
   * Spread at or above which the band is worth printing. Below it the number is
   * steady enough that showing a band would be noise about noise.
   */
  showThreshold?: number;
}

const uniq = <T>(xs: T[]): T[] => [...new Set(xs)];

export function computeScoreBand(
  current: Pick<Run, "verdict" | "checks">,
  priors: PriorRun[],
  opts: ComputeScoreBandOptions = {},
): ScoreBand {
  const threshold = opts.showThreshold ?? 3;
  const scores = [current.verdict.score, ...priors.map((p) => p.score)];
  const spread = Math.round((Math.max(...scores) - Math.min(...scores)) * 100) / 100;

  const byName = new Map<string, string[]>();
  for (const c of current.checks) byName.set(c.name, [c.status]);
  for (const p of priors) {
    for (const c of p.checks) {
      // Only checks present in the CURRENT run: a check that has since been
      // added or removed differs for a reason that is not instability, and
      // reporting it as flipping would send someone to debug working code.
      const seen = byName.get(c.name);
      if (seen) seen.push(c.status);
    }
  }

  const flipping: ScoreBand["flipping"] = [];
  for (const [name, statuses] of byName) {
    // Needs every compared run to have reported it; a check missing from one
    // run is a selection difference, not a flip.
    if (statuses.length !== priors.length + 1) continue;
    const distinct = uniq(statuses);
    if (distinct.length > 1) flipping.push({ name, statuses: distinct.sort() });
  }
  flipping.sort((a, b) => a.name.localeCompare(b.name));

  return {
    scores,
    spread,
    priorRuns: priors.length,
    flipping,
    // A flip is worth showing at any spread: it says the number is not
    // measuring the code, which is exactly what a reader needs to know before
    // quoting it.
    worthShowing: priors.length > 0 && (spread >= threshold || flipping.length > 0),
  };
}

/** One line for the terminal, or null when there is nothing worth saying. */
export function formatScoreBand(band: ScoreBand): string | null {
  if (!band.worthShowing) return null;
  const lo = Math.min(...band.scores);
  const hi = Math.max(...band.scores);
  const n = band.priorRuns + 1;
  const range = `last ${n} comparable runs: ${lo}–${hi} (spread ${band.spread})`;
  if (band.flipping.length === 0) return range;
  const names = band.flipping.map((f) => `${f.name} (${f.statuses.join("/")})`).join(", ");
  return `${range} — ${band.flipping.length} check(s) reported differently across them: ${names}`;
}

/**
 * The caution to print when a check flipped. Separate from the range because
 * the range is information and this is a warning about how to read it.
 */
export function scoreBandCaveat(band: ScoreBand): string | null {
  if (band.flipping.length === 0) return null;
  return `a check that reports differently across runs contributes points that do not track the code — read this score as ±${Math.max(band.spread, 1)} until it is stable (\`parity variance\` on two runs of unchanged code isolates it)`;
}
