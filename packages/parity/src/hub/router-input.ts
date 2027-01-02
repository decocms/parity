/**
 * The router's input, read from a `.parity/` directory through the readers the hub already has.
 * Apart from `router.ts` so the decision stays a pure function that a replay can feed by hand.
 */
import { join, resolve } from "node:path";
import { judgedNothing } from "../agent-runtime/parity-result.mjs";
import type { CapacityReport } from "../commands/capacity.ts";
import { stagnation } from "../commands/loop.ts";
import { loadMilestones } from "../commands/milestones.ts";
import { findGate, recorded } from "../commands/route.ts";
import { oneLine } from "../commands/summary.ts";
import { brief } from "../agent-runtime/redact.mjs";
import type { MigrationEvent } from "../events.ts";
import { normPath } from "../migrate/coverage.ts";
import { groupOfFinding } from "../checks/modules.ts";
import { goldenReplacedAtMs } from "../migrate/golden.ts";
import { type PageGroup, targetScoreOf } from "../migrate/milestones.ts";
import { issuesOn, pageScoresOfRecord, planRowOf, setAsideOn, waitingOn } from "../migrate/page-score.ts";
import { loadPlan } from "../migrate/plan.ts";
import { getTarget } from "../migrate/targets/index.ts";
import { type Question, readQuestions } from "../questions.ts";
import { groupIssues } from "../report/group-issues.ts";
import { resolveCapabilities } from "../scope/capabilities.ts";
import { resolveRoutesScope } from "../scope/routes.ts";
import { discoverRuns } from "../storage/fs.ts";
import { pairRuns } from "../timeline/compute.ts";
import { FLOOR, mergeScope } from "./auto-merge.ts";
import { defaultOutput, liveRule, readEvents, readJson } from "./data.ts";
import { hubLimits } from "./machines.ts";
import { machineCapacity } from "./milestones.ts";
import { leftToOwner } from "./page-loop-record.ts";
import { issuesFile } from "./page-loop-steps.ts";
import { queueOf } from "./queue-overlay.ts";
import { parseQueueItem, prNumbers } from "./queue.ts";
import type { RouterCard, RouterResults, RouterRun, RouterState } from "./router.ts";

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
const time = (v: unknown) =>
  typeof v === "string" && Number.isFinite(Date.parse(v)) ? Date.parse(v) : undefined;

/** The finding a card was made from, in the file its `findings` names (`<file>#<id>`). */
export function findingOf(dir: string, ref: unknown): unknown {
  const [, file, id] = /^([^#]+)#(.*)$/.exec(typeof ref === "string" ? ref : "") ?? [];
  // biome-ignore lint/suspicious/noExplicitAny: an agent wrote it, as a list or as `{issues}`
  const all = file ? readJson<any>(join(dir, file)) : null;
  const list = Array.isArray(all) ? all : all?.issues;
  return Array.isArray(list) ? list.find((i) => i?.id === id) : undefined;
}

const OUTCOMES = ["ok", "changes", "inconclusive", "failed", "lost", "unreported"] as const;
/** What a person's answer says about the step they did for the hub. Any other word is not a yes. */
const byPerson = (answer = "") =>
  /^(done|ok|passed)$/i.test(answer.trim())
    ? "ok"
    : /^(failed|changes|no)$/i.test(answer.trim())
      ? "changes"
      : "inconclusive";

/**
 * The commands of a page loop (`step-start` / `step-stop`, written by `page-loop-record.ts`).
 * `own` are the events two of those commands write themselves. Inside a pair they are its verdict and
 * not a second run; a pair that has none did not get to one, whatever its exit code was.
 */
function stepsOf(dir: string, events: MigrationEvent[], own: RouterRun[]): RouterRun[] {
  const seqOf = (r: RouterRun) => Number(r.id.split("-").at(-1));
  const taken = new Set<string>();
  // Two pages can file at once: each filing names the file it read, and a page has its own.
  const fileOf = new Map(
    events.flatMap((e) => (e.type === "findings-filed" ? [[Number(e.seq), e.file]] : [])),
  );
  const filesOf = (r: RouterRun, page: unknown) => {
    const file = fileOf.get(seqOf(r));
    return !file || typeof page !== "string" || file === issuesFile(dir, page, r.round ?? 0);
  };
  const steps = events.flatMap((s): RouterRun[] => {
    if (s.type !== "step-start") return [];
    const stop = events.find((e) => e.type === "step-stop" && e.id === s.id);
    const cards = Array.isArray(s.cards) ? s.cards.map(String) : [];
    const step = String(s.step);
    const round = num(s.round) ?? undefined;
    const said = own.find(
      (r) =>
        r.step === step &&
        !taken.has(r.id) &&
        seqOf(r) > Number(s.seq) &&
        seqOf(r) < Number(stop?.seq ?? Number.POSITIVE_INFINITY) &&
        (step === "route-check"
          ? r.cards.some((c) => cards.includes(c))
          : r.round === round && filesOf(r, s.page)),
    );
    if (said) taken.add(said.id);
    // Stopped by us, not by its own work: it is not an attempt.
    if (stop?.outcome === "aborted") return [];
    let outcome = stop && (OUTCOMES.find((o) => o === stop.outcome) ?? "unreported");
    if (outcome && outcome !== "failed" && outcome !== "lost" && WRITES_OWN.has(step))
      outcome = said?.outcome ?? "unreported";
    return [
      {
        id: String(s.id),
        step,
        cards,
        page: typeof s.page === "string" ? s.page : undefined,
        round,
        startMs: Date.parse(s.ts),
        stopMs: stop && Date.parse(stop.ts),
        outcome,
        ...(said?.missing ? { missing: said.missing } : {}),
        ...(outcome === "changes" && stop?.reason ? { why: brief(stop.reason, 300) } : {}),
      },
    ];
  });
  return [...steps, ...own.filter((r) => !taken.has(r.id))];
}
const reasonsOf = (v: unknown) =>
  Array.isArray(v) && v.length ? brief(v.join("; "), 300) : undefined;
const WRITES_OWN = new Set(["route-check", "file-findings"]);

/** What the log says ran: agents from start/stop, commands from theirs, and the steps a person did. */
function runsOf(
  dir: string,
  events: MigrationEvent[],
  cards: RouterCard[],
  questions: Question[],
  repo: string | undefined,
  now: number,
): RouterRun[] {
  // A pause (the account's limit, a shutdown, a question to the owner) is not an attempt that failed:
  // counted as one, two usage limits in a row would park a card nobody has judged.
  const paused = new Set(
    events.flatMap((e) =>
      e.type === "agent-stop" &&
      (e.status === "aborted" || e.status === "parked" || e.limit === "usage")
        ? [e.id]
        : [],
    ),
  );
  const alive = liveRule(events, now);
  const verdicts = events.filter((e) => e.type === "review-verdict");
  const unchanged = new Map(events.flatMap((e) => (e.type === "no-change" ? [[e.id, e]] : [])));
  const agents = pairRuns(events)
    .runs.filter((r) => !paused.has(r.id))
    .map((r): RouterRun => {
      // A gate that says "changes" stops with `ok: false`: without its verdict it would read as a dead dispatch.
      const v = verdicts.find(
        (e) => (r.id && e.id === r.id) || (r.agentId && e.agentId === r.agentId),
      );
      const outcome = v
        ? v.verdict === "approve"
          ? "ok"
          : judgedNothing(v)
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
      const still = r.id ? unchanged.get(r.id) : undefined;
      const why = still?.reason ?? (outcome === "changes" && reasonsOf(v?.reasons));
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
        ...(outcome === "changes" && Array.isArray(v?.keys) && v.keys.length
          ? { findings: v.keys.map(String) }
          : {}),
        // With a PR it is another fact: the commit that was refused still stands.
        ...(still ? (still.pr ? { stood: true } : { noChange: true }) : {}),
        ...(why ? { why: String(why) } : {}),
      };
    });
  const own = events.flatMap((e): RouterRun[] => {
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
  const people = questions.flatMap((q): RouterRun[] => {
    const at = time(q.ts);
    if (q.status !== "answered" || !q.step || at === undefined) return [];
    return [
      {
        id: q.id,
        step: q.step,
        cards: Array.isArray(q.cards) ? q.cards : [],
        page: q.page,
        round: q.round,
        startMs: at,
        stopMs: at,
        outcome: byPerson(q.answer),
      },
    ];
  });
  return [...agents, ...stepsOf(dir, events, own), ...people];
}

export interface LoadOptions {
  now: number;
  /** The name this loop leases the page under (`claimRow`'s `by`). */
  worker: string;
  output?: string;
  /** Injected by tests; read from the machine otherwise. */
  capacity?: CapacityReport;
  /**
   * What the page loops of this process have in flight, the caller's and the others'. The log learns of a
   * task only when it really begins (a worktree is made first), and another process's newer session makes a
   * live one look lost: for these ids the caller's word wins over the log's.
   */
  inFlight?: RouterRun[];
}

/** The visual score a page must reach (`belowTarget` has the other groups'): its milestone's (the active one first), else the contract's. */
export function targetOf(
  milestones: ReturnType<typeof loadMilestones>["milestones"],
  // biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
  state: Record<string, any>,
  path: string,
): number | null {
  const gated = milestones.filter(
    (m) => m.resolved.includes(path) && (m.attainment || m.targetInvalid),
  );
  const milestone = gated.find((m) => m.id === state.activeMilestone) ?? gated[0];
  // A milestone target that is not a score is the owner's typo to fix, not a gate to fall back from.
  return milestone ? (milestone.attainment?.target ?? null) : targetScoreOf(state);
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
  const questions = readQuestions(dir);
  const inFlight = o.inFlight ?? [];
  const repo = typeof state.target?.repo === "string" ? state.target.repo : undefined;
  const platform = state.target?.platform ?? state.platform ?? state.target?.name;
  const target = typeof platform === "string" ? getTarget(platform) : undefined;
  const cards = queueOf(dir, state).flatMap((raw): RouterCard[] => {
    const read = parseQueueItem(raw);
    if (!read) return [];
    // A target with no CMS keeps its content in the repository: a `cms-writer` has nowhere to write, and the card
    // would wait for a person. It is a change like any other, with a PR and the gates of one.
    const c =
      target && !target.cms && read.route
        ? {
            ...read,
            route: read.route.map((s) =>
              s.step === "cms-writer" ? { ...s, step: "fixer", agent: "fixer" } : s,
            ),
          }
        : read;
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

  const read = pageScoresOfRecord(dir, output, [row.path]).get(row.path);
  const ran = read && discoverRuns(dir, output).find((r) => r.id === read.runId);
  const at = time(ran?.timestamp);
  // ponytail: a card names an issue when its finding quotes the id, which is what the triager is told to do.
  // An id that another one starts with counts for both.
  const rows = (queueOf(dir, state) as Array<Record<string, unknown> | null>).map((c) => [
    String(c?.id ?? c?.title),
    JSON.stringify([c, findingOf(dir, c?.findings)]),
  ]);
  // What the run set aside as production's own variation is not work: off the list a triage cards from and an
  // unfiled issue is counted against, and said beside it (#908).
  const measured = () => {
    const report = readJson(ran?.reportPath ?? "") ?? {};
    const setAside = setAsideOn(report, row.path);
    // A link to a page not migrated yet is not work on this one: no card, and out of the score by the same rule.
    const waiting = waitingOn(report, row.path, plan).map((i) => ({
      id: i.id,
      waitsFor: i.waitsFor as string,
    }));
    const aside = new Set([...setAside, ...waiting.map((w) => w.id)]);
    const mine = issuesOn(report, row.path).filter((i) => !aside.has(i.id));
    // Not work of a page's loop: no target of the page moves with them, and a local candidate cannot show them fixed.
    const goLive = mine.filter((i) => groupOfFinding(i) === "goLive" && !i.inconclusive).map((i) => i.id);
    const issues = groupIssues(mine.filter((i) => groupOfFinding(i) !== "goLive")).map(
      ({ sample }) => ({
        id: sample.id,
        group: groupOfFinding(sample) as PageGroup,
        summary: oneLine(sample.summary),
        // No page's loop will ever build it: the plan lacks the page, or the link is wrong.
        ...(sample.waitsFor && !planRowOf(plan, sample.waitsFor)
          ? { missingFromPlan: sample.waitsFor }
          : {}),
        cards: rows.flatMap(([id, text]) =>
          text?.includes(JSON.stringify(sample.id).slice(1, -1)) ? [id as string] : [],
        ),
      }),
    );
    return {
      issues,
      ...(setAside.length ? { setAside } : {}),
      ...(waiting.length ? { waiting } : {}),
      ...(goLive.length ? { goLive } : {}),
    };
  };
  const stated = num(state.budget?.maxParallel) ?? undefined;

  return {
    state: {
      now: o.now,
      page: row.path,
      worker: o.worker,
      round: num(state.round) ?? 0,
      fixRounds: num(state.budget?.fixRounds),
      tokenLimit: num(state.budget?.tokens),
      maxParallel: hubLimits(dir, stated).max,
      target: targetOf(milestones, state, row.path),
      confirmed: state.autonomy?.mode === "autonomous" && !!state.autonomy.confirmedAt,
      delegated: state.autonomy?.decisions === "delegated",
      stackPrs: state.budget?.stackPrs === true,
      mergeFloor: "repo" in mergeScope(state, events) ? FLOOR : [],
      fixMode: state.qa?.fixMode ?? "plugin",
      optimizeRound: num(state.perf?.optimizeRound),
      plan,
      cards,
      runs: [
        ...runsOf(dir, events, cards, questions, repo, o.now).filter(
          (r) => !inFlight.some((f) => f.id === r.id),
        ),
        ...inFlight.map((r) => ({ ...r, own: true })),
      ],
      questions,
      decisions: Array.isArray(state.decisions) ? state.decisions : [],
      routes: resolveRoutesScope(dir),
      capabilities: resolveCapabilities(dir),
      qaOwedSince: qaOwed(events, row.path),
      recordingReplacedAt: goldenReplacedAtMs(state),
      leftToOwner: leftToOwner(events, normPath(row.path)),
    },
    results: {
      // A run with no readable time cannot be placed before or after a fix, so it proves nothing.
      reading:
        read?.runId && at !== undefined
          ? {
              ...{ score: read.score, groups: read.groups, runId: read.runId, atMs: at },
              ...(read.left ? { left: read.left } : {}),
              ...measured(),
            }
          : null,
      stagnation: stagnation(events),
      capacity: o.capacity ?? machineCapacity(dir, stated),
      tokensUsed: num(events.filter((e) => e.type === "budget-usage").at(-1)?.used),
    },
  };
}

/** When the hub last merged a porting batch that left QA to this page (`auto-merge.ts`, `qaFollowsOn`); null = never. */
export function qaOwed(events: MigrationEvent[], page: string): number | null {
  const at = events
    .filter(
      (e) =>
        e.type === "hub-merged" &&
        e.qa !== undefined &&
        Array.isArray(e.pages) &&
        e.pages.some((p) => typeof p === "string" && normPath(p) === normPath(page)),
    )
    .map((e) => Date.parse(e.ts))
    .filter(Number.isFinite);
  return at.length ? Math.max(...at) : null;
}
