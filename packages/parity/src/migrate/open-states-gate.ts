/**
 * The page's gate, for what opens on the page: each opening placed on a row of the gated pages is opened on the
 * candidate and compared with production's (`open-states-compare.ts`), and judged the way the gate judges a page,
 * against the candidate's own last accepted state (`gate-open-states.json`).
 *
 * Only a regression blocks: an opening that was the same as production's at the baseline and no longer is (it
 * differs, or no longer opens). One not ported yet, or ported differently since before the baseline, is reported
 * with its differences on every gate and blocks nothing: the gate asks "did this change break something that was
 * fine", and a menu nobody has ported yet was never fine. It is never reported as equal either.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { OpenCompareReport, OpenComparison, OpenVerdict } from "./open-states-compare.ts";
import { loadPlan } from "./plan.ts";

export const OPEN_BASELINE_FILE = "gate-open-states.json";

/** The openings placed on a row of these pages (`PlanComponent.opens`), by id. */
export function openingsOfPages(dir: string, pages: string[]): string[] {
  const plan = loadPlan(dir);
  if (!plan) return [];
  const names = new Set(
    plan.pages.filter((p) => pages.includes(p.path)).flatMap((p) => p.components ?? []),
  );
  return [
    ...new Set(
      plan.components
        .filter((c) => names.has(c.name))
        .flatMap((c) => (c.opens ?? []).map((o) => o.id)),
    ),
  ];
}

type OpenBaseline = Record<string, OpenVerdict>;
const keyOf = (r: OpenComparison) => `${r.id}::${r.viewport}`;

export function readOpenBaseline(dir: string): OpenBaseline | null {
  try {
    const b = JSON.parse(readFileSync(join(dir, OPEN_BASELINE_FILE), "utf8")) as {
      entries?: OpenBaseline;
    };
    return b.entries ?? null;
  } catch {
    return null;
  }
}

/** Written with the page baseline: what each opening was at the accepted state. Merged, never a blank slate. */
export function writeOpenBaseline(dir: string, cand: string, r: OpenCompareReport): void {
  const entries = { ...(readOpenBaseline(dir) ?? {}) };
  for (const x of r.results) entries[keyOf(x)] = x.verdict;
  writeFileSync(
    join(dir, OPEN_BASELINE_FILE),
    `${JSON.stringify({ cand, at: new Date().toISOString(), entries }, null, 2)}\n`,
    "utf8",
  );
}

export interface OpenGate {
  results: OpenComparison[];
  counts: OpenCompareReport["counts"];
  /** `id::viewport` that were the same at the baseline and are not now. */
  regressed: string[];
  /** Not the same at the baseline, the same now. */
  improved: string[];
  line: string;
}

/** Pure, exported for the test. */
export function judgeOpenGate(r: OpenCompareReport, baseline: OpenBaseline | null): OpenGate {
  const regressed: string[] = [];
  const improved: string[] = [];
  for (const x of r.results) {
    const was = baseline?.[keyOf(x)];
    // What could not be judged on production's side says nothing about this change.
    if (was === "same" && x.verdict !== "same" && x.side !== "prod") regressed.push(keyOf(x));
    if (was && was !== "same" && x.verdict === "same") improved.push(keyOf(x));
  }
  const { same, differs, inconclusive } = r.counts;
  const line = r.results.length
    ? `openings compared open: ${same} same as production, ${differs} differ, ${inconclusive} not judged${regressed.length ? `; ${regressed.length} REGRESSED (the same at the baseline): ${regressed.join(", ")}` : ""}${improved.length ? `; ${improved.length} now the same` : ""}`
    : `openings: nothing compared (${r.nothing ?? "none"})`;
  return { results: r.results, counts: r.counts, regressed, improved, line };
}
