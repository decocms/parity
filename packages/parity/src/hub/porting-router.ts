/**
 * What the porting loop does next (#967): a pure function of the record. `porting-input.ts` reads the record,
 * `porting.ts` carries the answer out.
 *
 * One branch per batch. Each component is ported on a branch of its own, and CODE lands it on the batch's
 * branch, one at a time, after the target's gates found nothing it broke there. When nothing in scope is left and that branch
 * builds and passes every gate, the batch is one PR. Where the contract lets the hub merge, the `reviewer` judges
 * its head first (once per head); otherwise, or past the reviewer's bounds, a person merges it, as in the page loop. A PR per component would make each one wait for a person to
 * merge what it imports, and conflict on the files that register sections; stacked PRs per page break when the
 * first one is squashed.
 */
import { budgetVerdict } from "../commands/budget.ts";
import type { ParkInput, Question } from "../questions.ts";
import type { QuestionCause, QuestionCode } from "./question-words.ts";

/** Two failures are a question. A lost or stopped dispatch is no attempt: the budget bounds those. */
const MAX_ATTEMPTS = 2;
/** Counted apart: the port was good, and another one landed on the same lines first. */
const MAX_CONFLICTS = 2;
/** How often the builder may try on one red build before a person looks (`phases/porting.md`). */
const MAX_BUILDERS = 3;
/** How often in a row a check may give no verdict at all before a person is asked. */
const MAX_ERRORS = 2;
/** The reviewer's refusals of one batch that go back to its porters; the next one is a person's. */
export const MAX_REVIEWS = 2;

export interface PortComponent {
  name: string;
  /** It is ported alone, before the rest (`goesAlone`). */
  global: boolean;
  /** False once the plan says anything but `pending`. */
  todo: boolean;
  /** Its source file, then every local file that one imports, from the source repo's root. Empty = built from the capture. */
  files: string[];
  /** Why there is nothing to port it from. */
  unknown?: string;
}

export interface PortRun {
  id: string;
  step: "port" | "land" | "build" | "builder" | "review" | "bench";
  /** The commit a build or a review judged. */
  sha?: string;
  /** The batch it ran on: what a review is counted against. */
  batch?: string;
  /** A review that refused: the components it sent back to their porters. */
  sent?: string[];
  component?: string;
  /** The checkout a port ran in: its unfinished work is there. */
  slot?: number;
  startMs: number;
  /**
   * Undefined = running. A port: `ok`, `failed` (its own ceiling too), and what is no attempt: `lost`,
   * `aborted`, `usage`, `parked`. A landing: `ok`, `rejected` (the facts or a gate say no), `conflict`, and
   * what judged nothing: `error`, `lost`, `aborted`, and `stale`, a landing on a batch whose PR was merged
   * without it. A build has a landing's, a builder a port's. A review: `ok`, `rejected` (it asked for changes),
   * and what judged nothing: `inconclusive`, `failed`, `lost`, `aborted`, `usage`, `parked`. The bench step has a
   * port's.
   */
  outcome?: string;
  reason?: string;
  /** What a dispatch cost; null = nobody can say. */
  costUsd?: number | null;
  turns?: number | null;
}

export interface PortBatch {
  id: string;
  branch: string;
  /** The components that landed on it. */
  landed: string[];
  /** The builder changed something on it. */
  fixed?: boolean;
  pr?: number;
  /** GitHub says that PR was closed without a merge. */
  closed?: boolean;
  /** When that was recorded: an answer from before it is about an earlier closing. */
  closedMs?: number;
}

export interface PortLimits {
  usd: number;
  turns: number;
  dispatches: number;
}

export interface PortingState {
  /** In scope: the global ones first, then in the pages' order. */
  components: PortComponent[];
  /** Why the scope cannot be told. Never read as "nothing to port". */
  scope?: string;
  /** Oldest first. */
  runs: PortRun[];
  questions: Question[];
  batch: PortBatch | null;
  /** The commit that has to build: the batch's, or the target's own when no batch holds work. Null = not read now. */
  head?: string | null;
  /** The contract lets the hub merge the batch (`auto-merge.ts`): then the reviewer judges its head first. */
  review?: boolean;
  maxParallel: number;
  /** Has the machine room for one more agent beside those of this porting? The first never asks. Asked only when it matters: the answer costs a few processes. */
  admits: () => boolean;
  /**
   * Is a preview's place free for one more porter (`previewPlaceFree`)? Absent = its porters get no preview. Asked
   * before the dispatch, so a porter never sits in its seat waiting for a place only another seated porter frees.
   */
  previewRoom?: () => boolean;
  /**
   * The target's `/__parity/bench` route at the head ports start from: `at` its file, null = it has none. Absent =
   * not read now (only while nothing of ours runs).
   */
  bench?: { at: string | null };
  /** Across components, since the owner last allowed more. */
  limits: PortLimits;
  /** The contract's `budget.tokens`, over the whole migration. `limit` null = none is set. */
  tokens: { limit: number | null; used: number | null };
  /** The most one dispatch may cost, and what is charged for one that nobody can price. */
  ceiling: { usd: number; turns: number };
}

export type PortingDecision =
  | { do: "port"; component: string; attempt: number; slot: number }
  | { do: "land"; component: string; port: string }
  | { do: "skip"; component: string; question: string }
  | { do: "build"; sha: string }
  | { do: "builder"; sha: string; attempt: number }
  /** One agent adds the target's bench route on the batch's branch, before any port (`benchRouteIn`). */
  | { do: "bench" }
  | { do: "pr" }
  /** The `reviewer` on the batch PR's head. */
  | { do: "review"; sha: string; attempt: number }
  | { do: "park"; question: ParkInput }
  | { do: "wait"; for: "answer" | "running" | "machine"; reason: string }
  | { do: "stop"; why: "ported"; reason: string }
  /** The owner did not say "retry". `again` asks once more: an answer cannot be changed, so it is the way back. */
  | { do: "stop"; why: "owner"; reason: string; again: ParkInput };

const about = (component: string) => `porting: component ${component}`;
const said = (q?: Question) =>
  String(q?.answer ?? "")
    .trim()
    .toLowerCase();
const atMs = (q?: Question) => Date.parse(String(q?.ts ?? "")) || 0;
const plural = (n: number, what: string) => `${n} ${what}${n === 1 ? "" : "s"}`;

/** What is spent since `sinceMs`. A dispatch with no price counts as its whole ceiling, a running one too. */
export function spentOf(s: Pick<PortingState, "runs" | "ceiling">, sinceMs = 0): PortLimits {
  const paid = s.runs.filter((r) => /^(port|builder)$/.test(r.step) && r.startMs > sinceMs);
  return {
    usd: paid.reduce((n, r) => n + (r.costUsd ?? s.ceiling.usd), 0),
    turns: paid.reduce((n, r) => n + (r.turns ?? s.ceiling.turns), 0),
    dispatches: paid.length,
  };
}

const ask = (
  code: QuestionCode,
  blocks: string,
  question: string,
  options: string[],
  cause?: QuestionCause,
): ParkInput => ({
  ...{ code, kind: "hard-stop", phase: "porting", applied: "blocked" },
  ...{ question, options, blocks, ...(cause ? { cause } : {}) },
});

interface Open {
  c: PortComponent;
  last?: PortRun;
  slot?: number;
  failed: PortRun[];
  conflicts: number;
  /** The port to land, when that is its next step. */
  land?: string;
  q?: Question;
}

export function routePorting(s: PortingState): PortingDecision {
  const latest = (blocks: string) => s.questions.filter((q) => q.blocks === blocks).at(-1);
  const wait = (f: "answer" | "running" | "machine", reason: string): PortingDecision => ({
    ...{ do: "wait", for: f, reason },
  });
  /** Trouble that stops everything: asked, and only "retry" goes on. `trouble` gets the time of that "retry", to count from. */
  const stopper = (
    code: QuestionCode,
    blocks: string,
    options: string[],
    trouble: (sinceMs: number) => string | null,
  ): PortingDecision | null => {
    const q = latest(blocks);
    const retry = said(q) === "retry";
    const why = trouble(retry ? atMs(q) : 0);
    if (!why) return null;
    const question = ask(code, blocks, why, options);
    if (!q || retry) return { do: "park", question };
    if (q.status === "open") return wait("answer", `${q.id} is open: ${q.question}`);
    const reason = `${q.id} was answered "${q.answer}"`;
    return { do: "stop", why: "owner", reason, again: question };
  };

  const running = s.runs.filter((r) => r.outcome === undefined);
  const busy = () => wait("running", `${plural(running.length, "task")} in flight`);
  /** What is in flight is paid for: it ends before the run does. */
  const settled = (d: PortingDecision | null) => (d && running.length ? busy() : d);

  const scope = settled(
    stopper("porting-scope", "porting: scope", ["retry"], () => s.scope ?? null),
  );
  if (scope) return scope;

  /** What forbids one more agent, for what is `left` to do; null = nothing. */
  const funds = (left: string): PortingDecision | null => {
    const tokens = stopper("porting-tokens", "porting: tokens", ["retry", "stop"], () =>
      budgetVerdict(s.tokens.limit, s.tokens.used) === "spent"
        ? `The migration's token budget is spent (${s.tokens.used} of ${s.tokens.limit}) with ${left}. Raise budget.tokens, then answer "retry".`
        : null,
    );
    if (tokens) return tokens;
    return stopper("porting-budget", "porting: budget", ["retry", "stop"], (since) => {
      const used = spentOf(s, since);
      const fits =
        used.usd + s.ceiling.usd <= s.limits.usd &&
        used.turns + s.ceiling.turns <= s.limits.turns &&
        used.dispatches < s.limits.dispatches;
      return fits
        ? null
        : `Porting is at its limit with ${left}: $${used.usd.toFixed(2)} of $${s.limits.usd}, ${used.turns} of ${s.limits.turns} turns, ${used.dispatches} of ${s.limits.dispatches} dispatches, and one more may take $${s.ceiling.usd}. "retry" allows as much again.`;
    });
  };

  // ---- where each component stands --------------------------------------------------------------------
  const open = s.components
    .filter((c) => c.todo)
    .map((c): Open => {
      const q = latest(about(c.name));
      const mine = s.runs.filter((r) => r.component === c.name);
      // Landed and pending again: someone put it back, so everything up to that landing was another port.
      const landed = mine.map((r) => r.step === "land" && r.outcome === "ok").lastIndexOf(true);
      const answered = q && q.status !== "open" ? atMs(q) : 0;
      const runs = mine.slice(landed + 1).filter((r) => r.startMs > answered);
      const last = runs.at(-1);
      const port = runs.filter((r) => r.step === "port").at(-1);
      const unjudged =
        last?.step === "land" && /^(error|lost|aborted|stale)$/.test(last.outcome ?? "");
      return {
        ...{ c, last, q },
        slot: mine.filter((r) => r.slot !== undefined).at(-1)?.slot,
        failed: runs.filter((r) => r.outcome === (r.step === "port" ? "failed" : "rejected")),
        conflicts: runs.filter((r) => r.outcome === "conflict").length,
        land: unjudged || (last?.step === "port" && last.outcome === "ok") ? port?.id : undefined,
      };
    });
  const live = open.filter((o) => o.q?.status !== "open");
  for (const o of live) {
    const { name, unknown } = o.c;
    const answer = said(o.q);
    if (answer === "skip") return { do: "skip", component: name, question: String(o.q?.id) };
    if (unknown && answer !== "from-capture") {
      const how =
        '"retry" once the plan names it, "from-capture" to build it from the live page, "skip" to leave it out.';
      const options = ["retry", "from-capture", "skip"];
      return {
        do: "park",
        question: ask(
          "porting-component-unknown",
          about(name),
          `Component ${name}: ${unknown}. ${how}`,
          options,
        ),
      };
    }
    if (o.failed.length >= MAX_ATTEMPTS || o.conflicts > MAX_CONFLICTS) {
      const why = (o.failed.at(-1) ?? o.last)?.reason ?? "no reason was given";
      const tries = plural(o.failed.length + o.conflicts, "attempt");
      const what = `Component ${name} was not ported after ${tries}. The last one: ${why.slice(0, 900)}`;
      const cause = { count: o.failed.length + o.conflicts, reason: why.slice(0, 900) };
      return {
        do: "park",
        question: ask("porting-component-failed", about(name), what, ["retry", "skip"], cause),
      };
    }
  }

  // ---- landing: one at a time, on the batch's branch --------------------------------------------------
  const landingNow = running.some((r) => r.step === "land");
  if (running.some((r) => r.step !== "port" && r.step !== "land")) return busy();
  const taken = new Set(running.map((r) => r.slot));
  const atWork = (o: Open) => !!o.last && o.last.outcome === undefined;
  /** Its checkout is another agent's now: it cannot start, and what can goes on without it. */
  const held = (o: Open) => !atWork(o) && o.slot !== undefined && taken.has(o.slot);
  // While one takes the others' work into its branch, the batch stays where it is, or it conflicts again. Not while
  // it only waits for its checkout: every landing and every new port waited with it, for as long as that agent took.
  const merging = live.find((o) => o.conflicts && !o.land && !held(o));
  // A port may start beside a landing: one takes minutes, and with each component landing in turn no other agent
  // started meanwhile. What the landing moves under it is what any port beside it moves.
  const landing = live.filter((o) => o.land && !merging && !landingNow);
  const next = landing.find((o) => o.conflicts) ?? landing[0];
  if (next?.land) {
    const gate = stopper("porting-gate", "porting: gate", ["retry", "stop"], (since) => {
      const lands = s.runs.filter((r) => r.step === "land" && r.startMs > since).reverse();
      const judged = lands.findIndex((r) => r.outcome !== "error");
      const n = judged < 0 ? lands.length : judged;
      return n < MAX_ERRORS
        ? null
        : `The target's gates gave no verdict ${plural(n, "time")} in a row, so no ported component can land. The last time: ${lands[0]?.reason ?? "no reason was given"}`;
    });
    return settled(gate) ?? { do: "land", component: next.c.name, port: next.land };
  }

  // ---- porting ----------------------------------------------------------------------------------------
  const todo = live.filter((o) => !o.land && !atWork(o) && !held(o));
  // Every porter measures its component on the bench route, and two in parallel each wrote it: the second landing was
  // a conflict, and its porter was paid again to merge it. Added once, before the ports, each port starts from it.
  // One attempt that judged (a stopped hub's is none, two at most): a failed one leaves the ports as they were, and its
  // end is on the record.
  const benches = s.runs.filter((r) => r.step === "bench");
  if (
    todo.length &&
    s.bench?.at === null &&
    !running.length &&
    benches.length < 2 &&
    !benches.some((r) => /^(ok|failed)$/.test(r.outcome ?? ""))
  )
    return settled(funds("the bench route to add")) ?? { do: "bench" };
  if (todo.length) {
    const spent = settled(funds(`${plural(todo.length, "component")} left`));
    if (spent) return spent;
    const away = live.filter((o) => !todo.includes(o));
    const pick = merging && todo.includes(merging) ? merging : choose(s.components, todo, away);
    // The one that takes the others' work in needs the batch to stand still. And a ceiling of one is a promise that
    // each starts from what the last one landed, so none ever conflicts.
    if (!pick || (landingNow && (pick === merging || s.maxParallel === 1))) return busy();
    // A landing is no agent: it takes a turn of the machine (`admits`), not one of the ceiling.
    if (running.filter((r) => r.step === "port").length >= s.maxParallel) return busy();
    // git checks a branch out once, and its loose work is there: a component keeps its checkout.
    const slot = pick.slot ?? [...Array(s.maxParallel).keys()].find((k) => !taken.has(k));
    if (slot === undefined || taken.has(slot)) return busy();
    // Never for the first (as in `router.ts`): nothing of ours would end and free the machine, so it would wait forever.
    if (running.length && !s.admits())
      return wait("machine", "the machine has no room for one more agent");
    if (running.length && s.previewRoom && !s.previewRoom())
      return wait("machine", "every preview's place is held by a task at work");
    const attempt = pick.failed.length + pick.conflicts + 1;
    return { do: "port", component: pick.c.name, attempt, slot };
  }
  if (running.length) return busy();
  if (open.length)
    return wait(
      "answer",
      `${plural(open.length, "component")} left, each with an open question: ${open.map((o) => `${o.c.name} (${o.q?.id})`).join(", ")}`,
    );

  const red = s.head ? build(s.head) : null;
  if (red) return red;

  // ---- the batch's PR ---------------------------------------------------------------------------------
  const b = s.batch;
  if (!b || !(b.landed.length || b.fixed)) {
    const reason = "no component in scope is pending, and the target builds";
    return { do: "stop", why: "ported", reason };
  }
  if (!b.pr) return { do: "pr" };
  const holds = b.landed.length
    ? plural(b.landed.length, "ported component")
    : "a fix of the build";
  const what = `PR ${b.pr} with ${holds}`;
  if (b.closed) {
    const shut = `porting: closed PR ${b.pr}`;
    const q = latest(shut);
    // Only a "retry" given after this closing: a PR reopened and closed again has the same number, and the
    // owner has not said anything about the second time (the stopper below asks again).
    if (said(q) === "retry" && atMs(q) >= (b.closedMs ?? 0)) return { do: "pr" };
    return stopper(
      "porting-pr-closed",
      shut,
      ["retry", "stop"],
      () => `${what} was closed without a merge. "retry" opens another one from ${b.branch}.`,
    ) as PortingDecision;
  }
  // GitHub says whether it is merged, never the answer: "merged" on one that is open only asks again.
  const merge = `porting: merge PR ${b.pr}`;
  const q = latest(merge);
  if (q?.status === "open") return wait("answer", `${q.id} is open: ${q.question}`);
  let why = "";
  if (s.review && s.head) {
    const r = review(b, s.head);
    if (typeof r !== "string") return r;
    why = r;
  }
  const how = `${what} is ready${why}: merge it, answer "merged", and start the run again.`;
  return { do: "park", question: ask("porting-merge", merge, how, ["merged"]) };

  /**
   * The reviewer on `head`, once: a judged head is not judged again, only a new one is (a refusal sends its
   * components back to their porters, and their landings move the head). A string: there is nothing more to do, and
   * what a person should know (empty = it approved).
   */
  function review(b: PortBatch, head: string): PortingDecision | string {
    const mine = s.runs.filter((r) => r.step === "review" && r.batch === b.id);
    const here = mine.filter((r) => r.sha === head);
    if (here.some((r) => r.outcome === "ok")) return "";
    const refused = mine.filter((r) => r.outcome === "rejected").length;
    if (refused >= MAX_REVIEWS)
      return `, and the reviewer refused it ${plural(refused, "time")}, so a person decides`;
    if (here.some((r) => r.outcome === "rejected"))
      return ", and the reviewer refused it naming no component of the batch, so a person decides";
    if (here.length >= MAX_ERRORS)
      return `, and the reviewer gave no verdict on ${head.slice(0, 8)} ${plural(here.length, "time")} (${here.at(-1)?.outcome}: ${here.at(-1)?.reason ?? "no reason was given"})`;
    return { do: "review", sha: head, attempt: here.length + 1 };
  }

  /** What to do until `sha` builds; null = it does. Only an `ok` on this very commit says so. */
  function build(sha: string): PortingDecision | null {
    const builds = s.runs.filter((r) => r.step === "build");
    const last = builds.filter((r) => r.sha === sha).at(-1);
    if (last?.outcome === "ok") return null;
    const green = builds.filter((r) => r.outcome === "ok").at(-1)?.startMs ?? 0;
    let attempt = 1;
    const stuck = stopper("porting-build", "porting: build", ["retry", "stop"], (retried) => {
      const since = Math.max(green, retried);
      const recent = builds.filter((r) => r.startMs > since).reverse();
      const judged = recent.findIndex((r) => r.outcome !== "error");
      const silent = judged < 0 ? recent.length : judged;
      const reason = (recent[0] ?? last)?.reason ?? "no reason was given";
      const tried = s.runs.filter(
        (r) => r.step === "builder" && r.startMs > since && /^(ok|failed)$/.test(r.outcome ?? ""),
      );
      attempt = tried.length + 1;
      if (silent >= MAX_ERRORS)
        return `The target's build gave no verdict ${plural(silent, "time")} in a row, so nothing can be called green. The last time: ${reason}`;
      return last?.outcome === "rejected" && attempt > MAX_BUILDERS
        ? `The target does not build at ${sha.slice(0, 8)} after ${plural(tried.length, "attempt")} of the builder. The end of its log: ${reason.slice(-900)}`
        : null;
    });
    if (stuck) return stuck;
    if (last?.outcome !== "rejected") return { do: "build", sha };
    const spent = funds("a build that fails");
    if (spent) return spent;
    return { do: "builder", sha, attempt };
  }
}

/** The next component that can be ported beside `away`, the ones that are on their way to the batch's branch. */
function choose(all: PortComponent[], todo: Open[], away: Open[]): Open | undefined {
  // Everything uses the shared ones, and they set the patterns the others follow: alone, one by one.
  if (away.some((o) => o.c.global)) return undefined;
  const global = todo.find((o) => o.c.global);
  if (global) return away.length ? undefined : global;
  const coming = new Set([...todo, ...away].flatMap((o) => o.c.files.slice(0, 1)));
  const free = todo.filter((o) => !o.c.files.slice(1).some((f) => coming.has(f)));
  // They import each other: one has to be first.
  if (!free.length && !away.length) return todo[0];
  // Two ports that bring the same shared file over would each write it. What a closed one brought is there.
  const there = new Set(all.filter((c) => !c.todo).flatMap((c) => c.files));
  const held = new Set(away.flatMap((o) => o.c.files).filter((f) => !there.has(f)));
  return free.find((o) => !o.c.files.some((f) => held.has(f)));
}

/**
 * The file of the target's `/__parity/bench` route among a tree's paths, whatever the router's spelling: Next's
 * `app/%5F%5Fparity/bench/page.tsx` (a bare `_` folder is private, never a route), TanStack's
 * `routes/[__parity].bench.tsx`. Undefined = the target has none.
 */
export function benchRouteIn(paths: string[]): string | undefined {
  return paths.find((p) => {
    const plain = p.replace(/%5F/gi, "_").replace(/[[\]]/g, "");
    return /(^|\/)(app|routes|pages)\/(.+\/)?__parity[./]bench/.test(plain);
  });
}
