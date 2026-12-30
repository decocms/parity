import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadMilestones } from "../commands/milestones.ts";
import { type CapacityParams, type CapacityReport, decideCapacity, measure, paramsFromFlags } from "../commands/capacity.ts";
import { type MilestoneMeasure, measureMilestone } from "../migrate/progress.ts";
import { loadPlan } from "../migrate/plan.ts";
import { parseEvents } from "../timeline/compute.ts";
import { computeTime } from "../timeline/time.ts";
import { type Estimate, estimateMilestone } from "./estimate.ts";
import { memoizeBySignature } from "../server/hub-util.ts";
import { readJson } from "./data.ts";
import { parseQueue } from "./queue.ts";
import { queueOf } from "./queue-overlay.ts";
import { readiness } from "./readiness.ts";

const OPEN = new Set(["todo", "in_progress", "in_review", "deferred"]);

/** What this machine can run at once, with the state's `budget.maxParallel` as the ceiling (`--max`). */
export function capacityParams(maxParallel?: number): CapacityParams {
  const p = paramsFromFlags(maxParallel ? { max: String(maxParallel) } : {});
  if ("error" in p) throw new Error(p.error);
  return p;
}

export function machineCapacity(dir: string, maxParallel?: number): CapacityReport {
  return decideCapacity(measure(resolve(dir)), capacityParams(maxParallel));
}

/**
 * `GET /api/milestones` / MCP `MILESTONES`: every milestone resolved against the plan, measured on
 * the component ruler, judged by readiness scoped to its pages and flows, and estimated. The time
 * report is computed WITHOUT transcripts: the estimate needs durations, not tokens, and this is
 * polled.
 */
export function milestonesReport(dir: string, o: { output?: string; outputIsDefault?: boolean; capacity?: CapacityReport } = {}) {
  const d = resolve(dir);
  const { source, milestones, plan: hasPlan } = loadMilestones(d, o.output);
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
      // `unresolvedPages`: what the milestone names but nothing resolved to, so the hub never reads a
      // milestone clean over pages the CLI reports as never looked at.
      const r = readiness(d, { output: o.output, outputIsDefault: o.outputIsDefault, pages: m.resolved, flows: m.flows, unresolvedPages: m.missing });
      const flowsStatus = Object.fromEntries(r.items.filter((i) => m.flows.includes(i.id) && i.status !== "unknown").map((i) => [i.id, i.status === "pass"]));
      // A flow whose capability is off is not work this milestone still owes.
      const owed = { ...m, flows: m.flows.filter((f) => !r.excluded?.some((x) => x.id === f)) };
      const measure: MilestoneMeasure | null = plan ? measureMilestone(plan, owed, flowsStatus) : null;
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
        // Additive: `pages` above stays the path list. Absent when the milestone has no `target`.
        ...(m.attainment ? { target: m.attainment.target, attainment: m.attainment } : {}),
        ...(m.targetInvalid ? { targetInvalid: true } : {}),
        measure,
        openCards: cards,
        readiness: {
          ready: r.ready,
          pass: r.items.filter((i) => i.status === "pass").length,
          fail: r.items.filter((i) => i.status === "fail").length,
          unknown: r.items.filter((i) => i.status === "unknown").length,
          total: r.items.length,
          // Additive: the items the QA profile or the capability registry turned off are outside `total` and
          // never a pass; the count is shown beside it so "3 de 3" is not read as the whole checklist.
          ...(r.excluded?.length ? { excluded: r.excluded.length } : {}),
        },
        estimate,
      };
    }),
  };
}

/** How long a machine reading is reused: `measure()` shells out (`vm_stat`, `sysctl`) and every open screen polls. */
const CAPACITY_TTL_MS = 10_000;
const views = new Map<string, () => ReturnType<typeof readCapacityView>>();

/**
 * The slice of the capacity report the screens show. `inputs`, `terms` and `params` are what the
 * header's machine chips judge by: the SAME numbers `decideCapacity` used, so the screen can never
 * disagree with `parity capacity` about what counts as "short" (an unreadable input is `null`, never 0).
 */
function readCapacityView(dir: string) {
  // biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
  const state = readJson<Record<string, any>>(join(resolve(dir), "migration.json"));
  const params = capacityParams(state?.budget?.maxParallel);
  const c = decideCapacity(measure(resolve(dir)), params);
  return {
    slots: c.slots,
    limitedBy: c.limitedBy,
    unknown: c.unknown,
    advice: c.advice,
    inputs: c.inputs,
    terms: c.terms,
    params: {
      reserveGB: params.reserveGB,
      perAgentGB: params.perAgentGB,
      reserveDiskGB: params.reserveDiskGB,
      perAgentDiskGB: params.perAgentDiskGB,
      swapThreshold: params.swapThreshold,
      maxParallel: params.maxParallel,
    },
  };
}

export function capacityView(dir: string) {
  const key = resolve(dir);
  let get = views.get(key);
  if (!get) {
    get = memoizeBySignature(() => "", () => readCapacityView(key), CAPACITY_TTL_MS);
    views.set(key, get);
  }
  return get();
}
