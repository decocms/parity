import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import chalk from "chalk";
import { parseIntake } from "../intake/schema.ts";
import { defaultOutput } from "../hub/data.ts";
import { type Attainment, type Milestone, DEFAULT_MILESTONE, type ResolvedMilestone, attainment, resolveMilestone, validTarget } from "../migrate/milestones.ts";
import { loadPlan } from "../migrate/plan.ts";
import { pageScoresOfRecord, togetherOfRecord } from "../migrate/page-score.ts";
import { normPath } from "../migrate/coverage.ts";
import { readQaContract } from "../qa/contract.ts";
import { belongsTo, qaSite } from "../qa/runs.ts";

const readJson = (f: string): unknown => {
  try {
    return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The milestones in force, resolved against the plan's pages as they are NOW. Source order:
 * `state.milestones` (what the run recorded), then qa.json's `milestones` (standalone QA only), then
 * `intake.json`, then the default purchase journey. Re-resolving on every read is the point: a plan that gained a cart page moves it out
 * of `missing` without anyone editing state.
 */
export type MilestoneWithTarget = ResolvedMilestone & {
  /** Set only on a milestone with a valid `target`. */
  attainment?: Attainment;
  /** `target` was written but is not a number in 0–100: the gate is NOT silently dropped, `done` stays false. */
  targetInvalid?: true;
};

export function loadMilestones(dir: string, output = defaultOutput(dir)): { source: "state" | "qa" | "intake" | "default"; milestones: MilestoneWithTarget[]; plan: boolean; /** Standalone QA: how many qa.json pages stood in for the plan. */ qaPages?: number; /** Standalone QA: qa.json does not parse, so its milestones (if any) were not read. */ qaInvalid?: { path: string; errors: string[] } } {
  const state = readJson(join(dir, "migration.json")) as { milestones?: Milestone[] } | undefined;
  // Standalone QA (no migration.json, the same test as `qa/mode.ts`): qa.json's own milestones come
  // before intake.json's. A QA dir's owner wrote them for this QA; an intake beside it is a
  // migration contract that may predate it. A migration never reads them.
  const qaRead = existsSync(join(dir, "migration.json")) ? null : readQaContract(dir);
  const fromQa = qaRead?.state === "ok" ? qaRead.contract.milestones : undefined;
  const intakeRaw = readJson(join(dir, "intake.json"));
  const fromIntake = intakeRaw ? parseIntake(intakeRaw).intake?.scope?.milestones : undefined;
  const [source, list] = state?.milestones?.length
    ? (["state", state.milestones] as const)
    : fromQa?.length
      ? (["qa", fromQa] as const)
      : fromIntake?.length
        ? (["intake", fromIntake] as const)
        : (["default", [DEFAULT_MILESTONE]] as const);
  const plan = loadPlan(dir);
  // Standalone QA has no plan: qa.json's pages stand in, so a milestone that names paths resolves.
  // Their kinds are unknown, so a milestone naming a KIND still reports it as `missing`.
  const qa = !plan && !state ? qaRead : null;
  const standIn = qa?.state === "ok" ? { pages: (qa.contract.pages ?? []).map((path) => ({ path, kind: "unknown" })) } : null;
  // Standalone QA: page scores read only this QA's runs (no plan names the prod host), and milestone
  // entries are normalised like qa.json's pages (`/a/` and `/a` are one page).
  const keep = qa?.state === "ok" ? belongsTo(qaSite(qa.contract)) : undefined;
  const entry = (m: Milestone): Milestone => (standIn ? { ...m, pages: m.pages.map((p) => (p.startsWith("/") ? normPath(p) : p)) } : m);
  // No plan yet: nothing resolves, and everything is `missing` rather than silently empty.
  const milestones = list.map((m): MilestoneWithTarget => {
    const r = resolveMilestone(plan ?? standIn ?? { pages: [] }, entry(m));
    if (m.target === undefined) return r;
    if (!validTarget(m.target)) return { ...r, targetInvalid: true };
    // Page scores are read from the runs, not stored: a stored one goes stale the moment a run lands.
    return { ...r, attainment: attainment(
        { ...r, target: m.target },
        pageScoresOfRecord(dir, output, r.resolved, keep),
        togetherOfRecord(dir, output, r.resolved, m.target, keep),
      ) };
  });
  // An invalid qa.json is said, never a silent fall-back: the owner's milestones may be in it, and
  // the intake's or the default would otherwise stand in as if they were the ones in force.
  const qaInvalid = qaRead?.state === "invalid" ? { path: qaRead.path, errors: qaRead.errors } : undefined;
  return { source, plan: Boolean(plan), ...(standIn ? { qaPages: standIn.pages.length } : {}), ...(qaInvalid ? { qaInvalid } : {}), milestones };
}

/** `parity milestones` — what ships first, resolved to plan pages, with what could not be found. */
export function milestonesCommand(opts: { dir: string; json?: boolean }): number {
  const r = loadMilestones(resolve(opts.dir));
  if (opts.json) console.log(JSON.stringify(r));
  else {
    if (r.qaInvalid) console.log(chalk.red(`${r.qaInvalid.path} is invalid, its milestones were not read (parity qa show lists every error): ${r.qaInvalid.errors.slice(0, 3).join("; ")}`));
    console.log(chalk.dim(`milestones from ${r.source === "qa" ? "qa.json" : r.source}${r.plan ? "" : r.qaPages ? ` (no plan: resolved against the ${r.qaPages} page(s) of qa.json)` : " (no plan yet: nothing resolves)"}`));
    for (const m of r.milestones) {
      console.log(`${m.id}  ${m.name}: ${m.resolved.join(", ") || "-"}${m.missing.length ? chalk.yellow(`  missing: ${m.missing.join(", ")}`) : ""}  flows: ${m.flows.join(", ") || "-"}`);
      const a = m.attainment;
      if (a) console.log(`  target visual ${a.target}, behaviour and seo 100: ${a.complete.atTarget}/${a.complete.total} pages at target (${a.complete.pct}%), ${a.complete.measured}/${a.complete.total} measured, ${a.together.runId ? `run ${a.together.runId} compared them all: ${a.together.atTarget}/${a.together.total} at target` : "no run compared them all"} — ${a.done ? chalk.green("done") : chalk.yellow("not done")}`);
      for (const p of a?.pages.filter((x) => !x.atTarget && x.score !== null) ?? []) console.log(chalk.yellow(`    ${p.path}: ${p.said}`));
      if (m.targetInvalid) console.log(chalk.red(`  target ${JSON.stringify(m.target)} is not a number from 0 to 100: not done`));
    }
  }
  return 0;
}
