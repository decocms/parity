import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadMilestones } from "../commands/milestones.ts";
import { type CapacityReport, decideCapacity, measure, paramsFromFlags } from "../commands/capacity.ts";
import { type MilestoneMeasure, measureMilestone } from "../migrate/progress.ts";
import { loadPlan } from "../migrate/plan.ts";
import { parseEvents } from "../timeline/compute.ts";
import { computeTime } from "../timeline/time.ts";
import { type Estimate, estimateMilestone } from "./estimate.ts";
import { readJson } from "./data.ts";
import { parseQueue } from "./queue.ts";
import { queueOf } from "./queue-overlay.ts";
import { readiness } from "./readiness.ts";

const OPEN = new Set(["todo", "in_progress", "in_review", "deferred"]);

/** What this machine can run at once, with the state's `budget.maxParallel` as the ceiling (`--max`). */
export function machineCapacity(dir: string, maxParallel?: number): CapacityReport {
  const p = paramsFromFlags(maxParallel ? { max: String(maxParallel) } : {});
  if ("error" in p) throw new Error(p.error);
  return decideCapacity(measure(resolve(dir)), p);
}

/**
 * `GET /api/milestones` / MCP `MILESTONES`: every milestone resolved against the plan, measured on
 * the component ruler, judged by readiness scoped to its pages and flows, and estimated. The time
 * report is computed WITHOUT transcripts: the estimate needs durations, not tokens, and this is
 * polled.
 */
export function milestonesReport(dir: string, o: { output?: string; capacity?: CapacityReport } = {}) {
  const d = resolve(dir);
  const { source, milestones, plan: hasPlan } = loadMilestones(d);
  const plan = loadPlan(d);
  // biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
  const state = readJson<Record<string, any>>(join(d, "migration.json"));
  const capacity = o.capacity ?? machineCapacity(d, state?.budget?.maxParallel);
  const queue = parseQueue(queueOf(d, state));
  const evFile = join(d, "events.jsonl");
  const t = existsSync(evFile) ? computeTime(parseEvents(readFileSync(evFile, "utf8")).events) : null;
  const work = t && !t.noData ? t.work : [];
  const rounds = t && !t.noData ? t.rounds : [];

  return {
    source,
    hasPlan,
    active: typeof state?.activeMilestone === "string" ? (state.activeMilestone as string) : null,
    capacity: { slots: capacity.slots, limitedBy: capacity.limitedBy, unknown: capacity.unknown },
    milestones: milestones.map((m) => {
      const r = readiness(d, { output: o.output, pages: m.resolved, flows: m.flows });
      const flowsStatus = Object.fromEntries(r.items.filter((i) => m.flows.includes(i.id) && i.status !== "unknown").map((i) => [i.id, i.status === "pass"]));
      const measure: MilestoneMeasure | null = plan ? measureMilestone(plan, m, flowsStatus) : null;
      const seg = measure?.components.segments;
      // A card on a component the plan still counts is the same work; only component-less cards add to it.
      const cards = queue.filter((c) => OPEN.has(c.status) && c.page !== undefined && m.resolved.includes(c.page) && !c.component).length;
      const estimate: Estimate = estimateMilestone({
        remaining: { port: seg?.notStarted ?? 0, fix: (seg?.differs ?? 0) + cards, verify: seg?.unmeasured ?? 0 },
        work,
        rounds,
        slots: capacity.slots,
      });
      return {
        id: m.id,
        name: m.name,
        pages: m.resolved,
        missing: m.missing,
        flows: m.flows,
        measure,
        openCards: cards,
        readiness: {
          ready: r.ready,
          pass: r.items.filter((i) => i.status === "pass").length,
          fail: r.items.filter((i) => i.status === "fail").length,
          unknown: r.items.filter((i) => i.status === "unknown").length,
          total: r.items.length,
        },
        estimate,
      };
    }),
  };
}

/** The slice of the capacity report the screens show; the raw inputs stay on the CLI. */
export function capacityView(dir: string) {
  // biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
  const state = readJson<Record<string, any>>(join(resolve(dir), "migration.json"));
  const c = machineCapacity(dir, state?.budget?.maxParallel);
  return { slots: c.slots, limitedBy: c.limitedBy, unknown: c.unknown, advice: c.advice };
}
