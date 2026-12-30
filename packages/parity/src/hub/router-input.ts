/**
 * The router's input, read from a `.parity/` directory through the readers the hub already has.
 * Apart from `router.ts` so the decision stays a pure function that a replay can feed by hand.
 */
import { join, resolve } from "node:path";
import { CAPACITY_DEFAULTS } from "../commands/capacity-tolerances.ts";
import type { CapacityReport } from "../commands/capacity.ts";
import { stagnation } from "../commands/loop.ts";
import { loadMilestones } from "../commands/milestones.ts";
import { findGate, recorded } from "../commands/route.ts";
import type { MigrationEvent } from "../events.ts";
import { normPath } from "../migrate/coverage.ts";
import { pageScoresOfRecord } from "../migrate/page-score.ts";
import { loadPlan } from "../migrate/plan.ts";
import { readQuestions } from "../questions.ts";
import { resolveCapabilities } from "../scope/capabilities.ts";
import { resolveRoutesScope } from "../scope/routes.ts";
import { discoverRuns } from "../storage/fs.ts";
import { pairRuns } from "../timeline/compute.ts";
import { defaultOutput, liveRule, readEvents, readJson } from "./data.ts";
import { machineCapacity } from "./milestones.ts";
import { queueOf } from "./queue-overlay.ts";
import { parseQueueItem, prNumbers } from "./queue.ts";
import type { RouterCard, RouterResults, RouterRun, RouterState } from "./router.ts";

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const time = (v: unknown) =>
  typeof v === "string" && Number.isFinite(Date.parse(v)) ? Date.parse(v) : undefined;

/** What the log says ran: agents from start/stop, the two commands that leave an event of their own. */
function runsOf(
  events: MigrationEvent[],
  cards: RouterCard[],
  repo: string | undefined,
  now: number,
): RouterRun[] {
  const alive = liveRule(events, now);
  const verdicts = events.filter((e) => e.type === "review-verdict");
  const agents = pairRuns(events).runs.map((r): RouterRun => {
    // A gate that says "changes" stops with `ok: false`: without its verdict it would read as a dead dispatch.
    const v = verdicts.find(
      (e) => (r.id && e.id === r.id) || (r.agentId && e.agentId === r.agentId),
    );
    const outcome = v
      ? v.verdict === "approve"
        ? "ok"
        : v.detail === "inconclusive"
          ? "inconclusive"
          : "changes"
      : r.stopMs === undefined
        ? alive(r)
          ? undefined
          : "lost"
        : r.ok === undefined
          ? "unreported"
          : r.ok
            ? "ok"
            : "failed";
    return {
      id: r.key,
      step: r.agent.replace(/^parity:/, ""),
      // A batch names its cards joined with "+", as its PR does.
      cards:
        r.card
          ?.split("+")
          .map((c) => c.trim())
          .filter(Boolean) ?? [],
      page: r.page,
      component: r.component,
      round: r.round,
      startMs: r.startMs,
      stopMs: r.stopMs,
      outcome,
    };
  });
  const commands = events.flatMap((e): RouterRun[] => {
    const at = Date.parse(e.ts);
    const base = { id: `${e.type}-${e.seq}`, startMs: at, stopMs: at };
    if (e.type === "findings-filed" && e.source === "triage")
      return [
        {
          ...base,
          step: "file-findings",
          cards: [],
          round: num(e.round) ?? undefined,
          outcome: "ok",
        },
      ];
    if (e.type !== "route-check") return [];
    const pr = Number(e.pr);
    const mine = cards.filter(
      (c) => c.id === e.card || (pr > 0 && prNumbers(c.pr, repo).includes(pr)),
    );
    return [
      {
        ...base,
        step: "route-check",
        cards: mine.map((c) => c.id ?? c.title),
        outcome: e.verdict === "ok" ? "ok" : e.verdict === "missing" ? "changes" : "inconclusive",
        missing: Array.isArray(e.missing)
          ? e.missing.filter((m): m is string => typeof m === "string")
          : [],
      },
    ];
  });
  return [...agents, ...commands];
}

export interface LoadOptions {
  now: number;
  /** The name this loop leases the page under (`claimRow`'s `by`). */
  worker: string;
  output?: string;
  /** Injected by tests; read from the machine otherwise. */
  capacity?: CapacityReport;
  /**
   * The commands this loop ran (`measure`, `build`, `gate`, `merge`…). No event says today that one
   * of them started or ended for a card, so whoever carries the decisions out has to hand them back:
   * without them a command that keeps failing has no attempt to count.
   */
  commands?: RouterRun[];
}

/** Throws when the migration, its plan or the page cannot be read: an unreadable state is not an empty one. */
export function loadRouterInput(
  dirIn: string,
  page: string,
  o: LoadOptions,
): { state: RouterState; results: RouterResults } {
  const dir = resolve(dirIn);
  const output = o.output ?? defaultOutput(dir);
  // biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
  const state = readJson<Record<string, any>>(join(dir, "migration.json"));
  if (!state) throw new Error(`cannot read ${join(dir, "migration.json")}`);
  const plan = loadPlan(dir);
  const row = plan?.pages.find((p) => normPath(p.path) === normPath(page));
  if (!plan || !row)
    throw new Error(plan ? `the plan has no page ${page}` : `no migration-plan.json in ${dir}`);

  const events = readEvents(dir);
  const repo = typeof state.target?.repo === "string" ? state.target.repo : undefined;
  const cards = queueOf(dir, state).flatMap((raw): RouterCard[] => {
    const c = parseQueueItem(raw);
    if (!c) return [];
    const { mergedAt, prState } = raw as { mergedAt?: unknown; prState?: unknown };
    // Several PRs on one card: a step is resolved only when every one of them says so.
    const gates = prNumbers(c.pr, repo).map((n) => findGate(state, String(n)) ?? {});
    const steps = c.route?.map((s) => s.step) ?? ["build", "reviewer", "qa"];
    return [
      {
        ...c,
        mergedAtMs: time(mergedAt),
        prClosed: prState === "closed",
        recorded: gates.length ? steps.filter((s) => gates.every((g) => recorded(s, g))) : [],
      },
    ];
  });

  const { milestones } = loadMilestones(dir, output);
  const gated = milestones.filter(
    (m) => m.resolved.includes(row.path) && (m.attainment || m.targetInvalid),
  );
  const milestone = gated.find((m) => m.id === state.activeMilestone) ?? gated[0];

  const read = pageScoresOfRecord(dir, output, [row.path]).get(row.path);
  const at = read && time(discoverRuns(dir, output).find((r) => r.id === read.runId)?.timestamp);
  const maxParallel = num(state.budget?.maxParallel) ?? CAPACITY_DEFAULTS.maxParallel.value;

  return {
    state: {
      now: o.now,
      page: row.path,
      worker: o.worker,
      round: num(state.round) ?? 0,
      fixRounds: num(state.budget?.fixRounds),
      tokenLimit: num(state.budget?.tokens),
      maxParallel,
      // A milestone target that is not a score is the owner's typo to fix, not a gate to fall back from.
      target: milestone ? (milestone.attainment?.target ?? null) : num(state.parity?.target),
      confirmed: state.autonomy?.mode === "autonomous" && !!state.autonomy.confirmedAt,
      delegated: state.autonomy?.decisions === "delegated",
      stackPrs: state.budget?.stackPrs === true,
      fixMode: state.qa?.fixMode ?? "plugin",
      optimizeRound: num(state.perf?.optimizeRound),
      plan,
      cards,
      runs: [...runsOf(events, cards, repo, o.now), ...(o.commands ?? [])],
      questions: readQuestions(dir),
      decisions: Array.isArray(state.decisions) ? state.decisions : [],
      routes: resolveRoutesScope(dir),
      capabilities: resolveCapabilities(dir),
    },
    results: {
      // A run with no readable time cannot be placed before or after a fix, so it proves nothing.
      reading:
        read?.runId && at !== undefined ? { score: read.score, runId: read.runId, atMs: at } : null,
      stagnation: stagnation(events),
      capacity: o.capacity ?? machineCapacity(dir, maxParallel),
      tokensUsed: num(events.filter((e) => e.type === "budget-usage").at(-1)?.used),
    },
  };
}
