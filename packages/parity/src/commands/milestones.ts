import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import chalk from "chalk";
import { parseIntake } from "../intake/schema.ts";
import { type Milestone, DEFAULT_MILESTONE, type ResolvedMilestone, resolveMilestone } from "../migrate/milestones.ts";
import { loadPlan } from "../migrate/plan.ts";
import { readIntake } from "../qa/mode.ts";

const readJson = (f: string): unknown => {
  try {
    return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : undefined;
  } catch {
    return undefined;
  }
};

/**
 * The milestones in force, resolved against the plan's pages as they are NOW. Source order:
 * `state.milestones` (what the run recorded), then `intake.json`, then the default purchase
 * journey. Re-resolving on every read is the point: a plan that gained a cart page moves it out
 * of `missing` without anyone editing state.
 */
export function loadMilestones(dir: string): { source: "state" | "intake" | "default"; milestones: ResolvedMilestone[]; plan: boolean } {
  const state = readJson(join(dir, "migration.json")) as { milestones?: Milestone[] } | undefined;
  const intakeRaw = readJson(join(dir, "intake.json"));
  const fromIntake = intakeRaw ? parseIntake(intakeRaw).intake?.scope?.milestones : undefined;
  const [source, list] = state?.milestones?.length
    ? (["state", state.milestones] as const)
    : fromIntake?.length
      ? (["intake", fromIntake] as const)
      : (["default", [DEFAULT_MILESTONE]] as const);
  const plan = loadPlan(dir);
  // Standalone QA has no plan: the intake's own pages stand in, so a milestone that names paths
  // resolves. Their kinds are unknown, so a milestone naming a KIND still reports it as `missing`.
  const intake = !plan && !state ? readIntake(dir) : null;
  const standIn = intake?.qa ? { pages: (intake.scope?.pages ?? []).map((path) => ({ path, kind: "unknown" })) } : null;
  // No plan yet: nothing resolves, and everything is `missing` rather than silently empty.
  return { source, plan: Boolean(plan), milestones: list.map((m) => resolveMilestone(plan ?? standIn ?? { pages: [] }, m)) };
}

/** `parity milestones` — what ships first, resolved to plan pages, with what could not be found. */
export function milestonesCommand(opts: { dir: string; json?: boolean }): number {
  const r = loadMilestones(resolve(opts.dir));
  if (opts.json) console.log(JSON.stringify(r));
  else {
    console.log(chalk.dim(`milestones from ${r.source}${r.plan ? "" : " (no plan yet: nothing resolves)"}`));
    for (const m of r.milestones) {
      console.log(`${m.id}  ${m.name}: ${m.resolved.join(", ") || "-"}${m.missing.length ? chalk.yellow(`  missing: ${m.missing.join(", ")}`) : ""}  flows: ${m.flows.join(", ") || "-"}`);
    }
  }
  return 0;
}
