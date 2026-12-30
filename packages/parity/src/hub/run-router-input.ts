/**
 * The run router's input, read from a `.parity/` directory. Apart from `run-router.ts` so the decision
 * stays a pure function that a replay can feed by hand.
 */
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadMilestones } from "../commands/milestones.ts";
import { openHalts } from "../halts.ts";
import { normPath } from "../migrate/coverage.ts";
import { pageScoresOfRecord } from "../migrate/page-score.ts";
import { loadPlan } from "../migrate/plan.ts";
import { readQuestions } from "../questions.ts";
import { resolveRoutesScope } from "../scope/routes.ts";
import { discoverRuns } from "../storage/fs.ts";
import { defaultOutput, readEvents, readJson } from "./data.ts";
import { alive } from "./dir-lock.ts";
import { candidateOf } from "./page-loop-steps.ts";
import { targetOf } from "./router-input.ts";
import {
  type PageLoopRun,
  type RunState,
  STEP_ENDS,
  type StepId,
  type StepRun,
} from "./run-router.ts";

/** The run's lease: one run loop per migration, held while its process lives (`run-loop.ts`). */
export const runLease = (dir: string) => join(dir, "run-loop.lock");

/** Who holds the run's lease, when it is a live process other than `self`. */
export function leaseHolder(dir: string, self?: string): string | null {
  try {
    const l = JSON.parse(readFileSync(runLease(dir), "utf8"));
    if (l.token === self || !(Number(l.pid) > 0) || !alive(Number(l.pid), l.pst)) return null;
    return typeof l.by === "string" ? l.by : `pid ${l.pid}`;
  } catch {
    return null;
  }
}

const ENDS = new Set(["stop", "waiting", "paused", "stuck", "failed"]);

/** Throws when migration.json cannot be read: an unreadable state is not an empty one. */
export function loadRunInput(dirIn: string, o: { now: number; self?: string }): RunState {
  const dir = resolve(dirIn);
  // biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
  const state = readJson<Record<string, any>>(join(dir, "migration.json"));
  if (!state) throw new Error(`cannot read ${join(dir, "migration.json")}`);
  const plan = loadPlan(dir);
  const events = readEvents(dir);
  // A limit hit outside a page loop's own dispatch (a hook, another session) is only in its halt.
  const haltReset = openHalts(events)
    .filter((h) => h.reason === "usage-limit" && h.resetAt)
    .map((h) => Date.parse(h.resetAt as string))
    .filter(Number.isFinite)
    .at(-1);
  const str = (v: unknown) => (typeof v === "string" ? v : undefined);
  /** A loop's run from its start and end events: the page loop's, and porting's, which ends the same way. */
  const runsOf = (start: string, endType: string) =>
    events.flatMap((s) => {
      if (s.type !== start) return [];
      const e = events.find((x) => x.type === endType && x.id === s.id);
      return [
        {
          id: String(s.id),
          page: str(s.page),
          startMs: Date.parse(s.ts),
          ...(e
            ? {
                stopMs: Date.parse(e.ts),
                end: ENDS.has(String(e.end)) ? (e.end as PageLoopRun["end"]) : "failed",
                why: str(e.why),
                reason: str(e.reason),
                ...(e.why === "usage-limit"
                  ? { resetMs: Date.parse(str(e.resetAt) ?? "") || haltReset }
                  : {}),
                ...(Array.isArray(e.questions) ? { questions: e.questions.map(String) } : {}),
              }
            : {}),
        },
      ];
    });
  const loops = runsOf("page-loop-start", "page-loop-end").flatMap(
    ({ page, questions: _, ...r }) => (page ? [{ ...r, page }] : []),
  );
  const porting = runsOf("porting-start", "porting-end").map(({ page: _, ...r }) => r);
  const steps = Object.fromEntries(
    Object.entries(STEP_ENDS).map(([step, end]) => [
      step,
      events.flatMap((e): StepRun[] => {
        const atMs = Date.parse(e.ts);
        if (e.type !== end.event || !Number.isFinite(atMs)) return [];
        // An end it cannot read is a failure with its reason, never a step that went through.
        const said = String(e.status);
        const status = (end.done as readonly string[]).includes(said)
          ? "done"
          : said === "waiting"
            ? "waiting"
            : "failed";
        const question = e.question ?? e.questionId;
        return [
          {
            atMs,
            status,
            ...(typeof e.reason === "string" ? { reason: e.reason } : {}),
            ...(typeof question === "string" ? { question } : {}),
          },
        ];
      }),
    ]),
  ) as Record<StepId, StepRun[]>;
  // `parity state set phase` logs a `state-set`; the orchestrator, a `phase-change`.
  const phaseAt = events
    .filter((e) => e.type === "phase-change" || (e.type === "state-set" && e.key === "phase"))
    .at(-1);
  // Only a plan's milestones decide order; without a plan the router asks for one first.
  const output = defaultOutput(dir);
  const milestones = plan ? loadMilestones(dir, output).milestones : [];
  // Each page's newest measurement, by the same ruler the page loop stops on, and its target.
  const paths = plan?.pages.map((p) => p.path) ?? [];
  const read = paths.length ? pageScoresOfRecord(dir, output, paths) : new Map();
  const runs = read.size ? discoverRuns(dir, output) : [];
  const measured = Object.fromEntries(
    paths.map((path) => {
      const r = read.get(path);
      const atMs = Date.parse(runs.find((x) => x.id === r?.runId)?.timestamp ?? "");
      // A run with no readable time cannot be placed before or after a close, so it proves nothing.
      const reading = r?.runId && Number.isFinite(atMs) ? { ...r, atMs } : null;
      return [normPath(path), { target: targetOf(milestones, state, path), reading }];
    }),
  );
  return {
    now: o.now,
    phase: typeof state.phase === "string" && state.phase ? state.phase : null,
    phaseAtMs: phaseAt ? Date.parse(phaseAt.ts) : null,
    confirmed: state.autonomy?.mode === "autonomous" && !!state.autonomy.confirmedAt,
    plan,
    candidate: candidateOf(state) ?? null,
    milestones: milestones.map((m) => ({ id: m.id, resolved: m.resolved })),
    activeMilestone: typeof state.activeMilestone === "string" ? state.activeMilestone : null,
    routes: resolveRoutesScope(dir),
    questions: readQuestions(dir),
    loops,
    steps,
    porting,
    kind: typeof state.kind === "string" && state.kind ? state.kind : null,
    measured,
    leaseHeldBy: leaseHolder(dir, o.self),
  };
}
