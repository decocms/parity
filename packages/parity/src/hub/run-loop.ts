/**
 * A whole migration's loop (#965): pages in order, and around them the phases, until the run router says stop.
 *
 * It decides nothing. It holds the run's lease, asks `runRoute()`, carries the answer out, writes down what
 * happened, and asks again. Everything the next answer depends on is on disk (the state, the plan, the
 * questions, each page loop's start and end), so a loop that was killed goes on where its record stops.
 *
 * A page is closed by the page loop, called in this process. Several go side by side while the run has agents free
 * (`MAX_PAGES`, `run-router.ts`); every other decision but a page's close waits until none does.
 *
 * Nothing starts this on its own: `parity loop run --run` does.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { hostname } from "node:os";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { emitEvent, emitStatusChange } from "../events.ts";
import { recoverGolden } from "../migrate/golden.ts";
import { findPage, loadPlan, savePlan } from "../migrate/plan.ts";
import { type ParkInput, parkQuestion, readQuestionLines, readQuestions } from "../questions.ts";
import { openSteps } from "../steps/ledger.ts";
import { defaultOutput, readJson } from "./data.ts";
import { alive, claimLock, newRec, releaseLock, withWriteLock } from "./dir-lock.ts";
import { recordFeedbackSignals } from "./feedback-signals.ts";
import { syncGoLiveList } from "./go-live-list.ts";
import { endMarked, hubMark } from "./hub-mark.ts";
import { addMissingPages } from "./missing-pages.ts";
import { patchState } from "./page-loop-record.ts";
import type { PageLoopOutcome } from "./page-loop.ts";
import { ensureBranchPreview, localPreviewOff, stopPreviews } from "./preview-run.ts";
import { leaseHolder, loadRunInput, runLease } from "./run-router-input.ts";
import {
  GITHUB_BLOCKS,
  LOOP_PHASES,
  type RunDecision,
  type RunStep,
  STEP_ENDS,
  runRoute,
} from "./run-router.ts";
import { type PaneAlive, pluginSession } from "./run-start.ts";

export interface RunLoopDeps {
  /** One page's loop, to its end. `runPageLoopIn` in the CLI and the hub; a script in tests. */
  page: (page: string, signal: AbortSignal) => Promise<PageLoopOutcome>;
  /**
   * Each step of the run, to its end (`run-steps.ts` in the CLI and the hub). Its end event is the record the
   * router reads, whatever this returns.
   */
  steps: Partial<Record<RunStep, (signal: AbortSignal) => Promise<unknown>>>;
  /**
   * `targetPreflight`: null when the run may write to the target's branch, else why not. Asked before every
   * step or page loop that writes to the target; a refusal parks a question, never passes. `what`: the step, or
   * `page <path>`, for the question it may park itself (no usable GitHub credential: run-steps.ts).
   */
  preflight: (signal: AbortSignal, what: string) => Promise<string | null>;
  /** The rest is injected by tests. */
  input?: typeof loadRunInput;
  paneAlive?: PaneAlive;
  now?: () => number;
  pollMs?: number;
}

export interface RunLoopOutcome {
  /**
   * `stop`: the router's (`why`). `waiting`: a person has to answer. `paused`: a shutdown, or another loop
   * holds the run; the next start goes on. A usage limit does not end it: it waits, holding the lease. `stuck`: it stopped making progress and asked.
   * `failed`: it could not go on.
   */
  end: "stop" | "waiting" | "paused" | "stuck" | "failed";
  why?: string;
  reason: string;
  questions: string[];
  /** What it carried out, in order. */
  decisions: string[];
  /** Its decisions in the step ledger: `steps/<id>.jsonl`. */
  runId: string;
  /** Feedback signals about parity it recorded at its end (`hub/feedback-signals.ts`). */
  feedback?: number;
}

/** The steps that write to the target repository; the target-repo step runs its own preflight. */
const WRITES_TARGET: ReadonlySet<RunStep> = new Set<RunStep>([
  "template",
  "workflows",
  "transpile",
  "framework-upgrade",
  "porting",
  "perf-optimization",
]);
const PREFLIGHT = "run: preflight";
/**
 * Steps the loop starts and does not wait for: the inventory and production's recording read production only, and
 * nothing in the setup phases needs either, so they go on beside it. The router is told they are running
 * (`RunState.running`) and waits for them where a phase needs them; a loop that ends waits for them first, so their
 * end is on record.
 */
const BACKGROUND: ReadonlySet<RunStep> = new Set<RunStep>(["inventory", "golden"]);

/** A run of a dozen pages takes a few dozen; past this, something repeats in a way the check below misses. */
const MAX_DECISIONS = 500;
type End = Pick<RunLoopOutcome, "end" | "why" | "reason">;

export const runNameOf = (d: RunDecision): string =>
  d.do === "step"
    ? d.step === "phase"
      ? `phase ${d.to}`
      : d.step === "round"
        ? `round ${d.round} [${d.pages.join(",")}]`
        : d.step === "advance"
          ? `advance ${d.to ?? "site"}`
          : d.step === "candidate"
            ? `candidate ${d.url}`
            : `${d.step} ${d.page}`
    : d.do === "page"
      ? `page ${d.page} #${d.attempt}`
      : d.do === "run"
        ? `${d.step} #${d.attempt}`
        : d.do === "park"
          ? `park ${d.question.blocks}`
          : d.do === "wait"
            ? `wait ${d.for}`
            : `stop ${d.why}`;

export async function runRunLoop(
  o: { dir: string; signal?: AbortSignal },
  deps: RunLoopDeps,
): Promise<RunLoopOutcome> {
  const dir = resolve(o.dir);
  const now = deps.now ?? Date.now;
  const pollMs = deps.pollMs ?? 15_000;
  const runId = `run-${randomUUID()}`;
  const by = `${hostname()}/${runId}`;
  const signal = o.signal ?? new AbortController().signal;
  const decisions: string[] = [];
  /** Feedback signals its page loops recorded. */
  let recorded = 0;
  /** Background steps in flight; each promise settles (never rejects) once its step ended. */
  const running = new Map<RunStep, Promise<void>>();
  /** Measurements already read for pages the plan lacks (`missing-pages.ts`). */
  const measuredRuns = new Set<string>();
  /** The pages whose loop runs now, as the background steps. */
  const inHand = new Map<string, Promise<void>>();
  const halt = new AbortController();
  // A background step or a page that ends is news for the router: the nap ends with it.
  const nap = (ms: number) =>
    Promise.race([
      delay(ms, undefined, { signal }).catch(() => {}),
      ...running.values(),
      ...inHand.values(),
    ]);
  const openIds = () =>
    readQuestions(dir)
      .filter((q) => q.status === "open")
      .map((q) => q.id);

  // ---- the run's lease ------------------------------------------------------------------------------
  // Held for as long as this process lives, with no time limit: a run lasts days, and the hub runs it on
  // one machine, where a dead process is told by its pid. Each page has its own heartbeat lease besides.
  const lock = runLease(dir);
  const rec = { ...newRec(), by, mark: hubMark() };
  // Read before the claim replaces it: a holder found dead is a hub killed under its run, and what it left running
  // carries its mark.
  const before = readJson<{ pid?: number; pst?: string; mark?: string; by?: string }>(lock);
  if (!claimLock(lock, Number.POSITIVE_INFINITY, rec))
    return {
      end: "paused",
      // With its pid: the one thing a person can find it by, and stop it with, on this machine.
      reason: `${leaseHolder(dir) ?? "another run loop"}${before?.pid ? ` (pid ${before.pid})` : ""} runs this migration`,
      questions: openIds(),
      decisions,
      runId,
    };
  // The plugin's session holds no lease file, only its pane (`run-start.ts`). Asked here and not only by the hub's
  // start: `parity loop run --run` comes in by this door too, and two conductors on one migration undo each other.
  const plugin = pluginSession(dir, deps.paneAlive);
  if (plugin) {
    releaseLock(lock, rec.token);
    return {
      ...{ end: "paused", reason: `${plugin}: end that session before the hub conducts it` },
      ...{ questions: openIds(), decisions, runId },
    };
  }
  // Its agents and commands first: a fixer of the dead hub still running would push beside the one this run starts.
  if (before?.mark && before.mark !== rec.mark && !alive(Number(before.pid), before.pst)) {
    const got = await endMarked(before.mark);
    if (got.status === "unknown" || got.ended.length)
      emitEvent(dir, "orphans-ended", {
        ...{ id: runId, of: before.by ?? `pid ${before.pid}` },
        ...(got.status === "ok" ? { pids: got.ended } : { status: "unknown", reason: got.reason }),
      });
  }
  // A recording of production being swapped in when the holder died: finished, or the old one put back, before
  // anything measures without one and records production again.
  recoverGolden(dir);
  // A preview on record now was left by a holder that died: only the lease's holder serves them, and it found
  // the lease free. Closed by pid and directory (`preview-run.ts`); the branch's comes back when a step needs it.
  // A person's live preview is the hub's, not the lease holder's (component-live.ts): it outlives a pause.
  await stopPreviews(dir, { skip: "live" }).catch(() => []);
  const holds = () => {
    try {
      return JSON.parse(readFileSync(lock, "utf8")).token === rec.token;
    } catch {
      return false;
    }
  };
  let ledger: ReturnType<typeof openSteps> | undefined;
  const ask = (q: ParkInput) => {
    const r = parkQuestion(dir, q);
    if (!r.ok) throw new Error(`the question could not be written: ${r.error}`);
  };

  /**
   * The same decision on the same record would be carried out for ever: what it did was written in a way the
   * router does not read. A decision's facts are the record it was made from (the page's last loop, the
   * question it read), so the same pair twice means nothing it depends on moved.
   */
  const asked = new Set<string>();
  const stuckOn = "run: loop";
  /**
   * "Where is the candidate?" is asked of a person only when the hub cannot serve it: with nothing deploying the
   * target, the migration branch's preview is the candidate (`preview-run.ts` records it as `parity.preview`). When
   * it does not build, the question carries why, so the person sees the log before an address is asked of them.
   */
  const served = async (d: Extract<RunDecision, { do: "park" }>): Promise<boolean> => {
    if (localPreviewOff(readJson(join(dir, "migration.json")))) return false;
    const got = await ensureBranchPreview(dir, { repoDir: dirname(dir), signal });
    if ("url" in got) {
      emitEvent(dir, "candidate-recorded", { url: got.url, sha: got.sha, by: "hub-preview" });
      return true;
    }
    d.question.question = `${d.question.question} The hub could not serve the migration branch itself: ${"failed" in got ? got.failed : got.refused}`;
    return false;
  };
  let ending: End | null = null;
  const finish = (e: End) => {
    ending ??= e;
  };

  /**
   * A page closed or reopened: its row in the plan, through the plan's lock and nothing else of it, then
   * where the run stands. The row is matched again under the lock: a plan that moved meanwhile is the router's
   * to read on the next call, so a row no longer in the state the decision saw is left alone.
   */
  const pageStep = (d: Extract<RunDecision, { step: "close" | "reopen" }>) => {
    const at = new Date(now()).toISOString();
    const from = withWriteLock(dir, () => {
      const plan = loadPlan(dir);
      const row = plan && findPage(plan, d.page);
      if (!plan || !row) throw new Error(`the plan has no page ${d.page}`);
      const was = row.status ?? "pending";
      if (d.step === "close") {
        if (was === "done") return null;
        row.closed = { ...d.closed, by: runId, at, from: was };
        row.status = "done";
      } else {
        if (was !== "done" || !row.closed) return null;
        row.closed.reopened = {
          ...d.reading,
          ...(d.cards ? { cards: d.cards } : {}),
          at,
          to: d.to,
        };
        row.status = d.to;
      }
      savePlan(dir, plan);
      return was;
    });
    if (from === null) return;
    emitStatusChange(
      dir,
      { kind: "page", name: d.page, from, to: d.step === "close" ? "done" : d.to },
      "run-loop",
    );
    if (d.step === "reopen") {
      emitEvent(dir, "page-reopened", {
        page: d.page,
        ...d.reading,
        ...(d.cards ? { cards: d.cards } : {}),
        to: d.to,
        by: runId,
        reason: d.reason,
      });
      return;
    }
    patchState(
      dir,
      ["currentPage"],
      (s) => {
        s.currentPage = d.next;
      },
      "run-loop",
    );
    emitEvent(dir, "page-closed", {
      page: d.page,
      ...d.closed,
      next: d.next,
      by: runId,
      reason: d.reason,
    });
  };

  /**
   * A new round, or the next milestone in a round of its own: the verification and the hunt are found by round
   * number, so the round moves in both, and only forward. `round-start` is written before the round: killed in
   * between, the router opens the round again; the other way round, the pages' old loops would count for it.
   */
  const roundStep = (d: Extract<RunDecision, { step: "round" | "advance" }>) => {
    if (d.step === "round")
      emitEvent(dir, "round-start", {
        round: d.round,
        pages: d.pages,
        // The source drift's asks it takes the cards of (`drift-now.ts`): read so that none opens a second round.
        ...(d.drift ? { drift: d.drift } : {}),
        // The owner's tasks it works (`owner-tasks.ts`), for the same reason.
        ...(d.tasks ? { tasks: d.tasks } : {}),
        // The new recordings of production it measures again (`golden-again.ts`), for the same reason.
        ...(d.golden ? { golden: d.golden } : {}),
        by: runId,
        reason: d.reason,
      });
    patchState(
      dir,
      d.step === "advance" ? ["round", "activeMilestone"] : ["round"],
      (s) => {
        s.round = Math.max(Number(s.round) || 0, d.round);
        if (d.step === "advance") s.activeMilestone = d.to;
      },
      "run-loop",
    );
    if (d.step === "advance")
      emitEvent(dir, "milestone-change", {
        from: d.from,
        to: d.to,
        reason: "verified",
        by: "run-loop",
      });
  };

  // From here on nothing may throw past the release below: in the hub the process lives on, and a lease left
  // behind would refuse every later start until it restarts.
  try {
    ledger = openSteps(dir, runId);
    emitEvent(dir, "run-loop-start", { id: runId, by });
    // A line that does not parse is read past, and it may be a question someone parked by hand (the plugin's
    // models wrote them with a heredoc): the run would go on as if it had never been asked (#907).
    const { torn } = readQuestionLines(dir);
    if (torn)
      throw new Error(
        `${join(dir, "questions.jsonl")} has ${torn} line${torn > 1 ? "s" : ""} that cannot be read: one may be an open question. Repair or remove ${torn > 1 ? "them" : "it"}, then start the run again`,
      );
    // As in the page loop: only a "retry" goes on after it said it made no progress.
    const old = readQuestions(dir)
      .filter((q) => q.blocks === stuckOn)
      .at(-1);
    if (old?.status === "open")
      finish({ end: "waiting", why: "answer", reason: `${old.id} is open: ${old.question}` });
    else if (old && old.answer?.trim().toLowerCase() !== "retry") {
      const reason = `${old.id} was answered "${old.answer}"`;
      ask({
        ...{
          code: "run-loop-restarted",
          kind: "hard-stop",
          phase: "run",
          options: ["retry", "stop"],
        },
        ...{ applied: "blocked", blocks: stuckOn },
        question: `The run loop was started again, and it stays stopped because ${reason}. Go on with it?`,
      });
      finish({ end: "stop", why: "owner", reason });
    }
    let last = "";
    while (!ending && !signal.aborted) {
      if (!holds()) {
        finish({ end: "paused", reason: "the run's lease was taken or removed" });
        // Whoever has the lease now works the pages: two loops on one would undo each other.
        halt.abort(new Error("the run's lease was taken or removed"));
        break;
      }
      // The go-live list and the tag manager's card, before the decision that may pick up its card. A checklist
      // it cannot read is never overwritten, and it holds nothing here: the go-live screen and gate say it.
      try {
        syncGoLiveList({ dir });
      } catch {}
      const read = () =>
        (deps.input ?? loadRunInput)(dir, {
          now: now(),
          self: rec.token,
          running: [...running.keys()],
          inHand: [...inHand.keys()],
        });
      let input = read();
      // Before the router decides: a page a new measurement shows missing is work of this run, not of a later one.
      // An optimize run ports no page.
      if (LOOP_PHASES.includes(input.phase ?? "") && input.kind !== "optimize") {
        const runs = Object.values(input.measured).flatMap((m) => m.reading?.runId ?? []);
        if (addMissingPages(dir, defaultOutput(dir), runs, measuredRuns).length) input = read();
      }
      const d = runRoute(input);
      const line = JSON.stringify([runNameOf(d), d.reason]);
      // A wait is asked again at every poll; the ledger needs it once.
      if (d.do !== "wait" || line !== last)
        ledger.record({ type: "router-decision", decision: d, reason: d.reason, state: d.facts });
      // Said once per wait, with until when: the screens show it, and a run killed meanwhile finds the same
      // time again in the record it came from.
      if (d.do === "wait" && d.for === "limit" && line !== last)
        emitEvent(dir, "run-loop-wait", {
          id: runId,
          for: d.for,
          ...(d.until ? { until: new Date(d.until).toISOString() } : {}),
          reason: d.reason,
        });
      last = line;
      if (d.do === "stop") finish({ end: "stop", why: d.why, reason: d.reason });
      else if (d.do === "wait") {
        // Only a person moves either: an answer, or the owner's confirmation of the contract.
        if (d.for === "answer" || d.for === "contract")
          finish({ end: "waiting", why: d.for, reason: d.reason });
        // The usage limit lifts by itself, at a time on record or at a probe: held for, with the lease, and asked
        // again at each poll in between (a person may free an account meanwhile). Someone else's loop frees the
        // page or the run without telling us: look again after a while.
        else await nap(d.until ? Math.max(0, Math.min(pollMs, d.until - now())) : pollMs);
      } else {
        decisions.push(runNameOf(d));
        const key = JSON.stringify([runNameOf(d), d.facts]);
        if (asked.has(key) || decisions.length > MAX_DECISIONS) {
          const why = `"${runNameOf(d)}" was decided again although nothing it depends on changed`;
          ask({
            ...{
              code: "run-loop-stuck",
              kind: "hard-stop",
              phase: "run",
              options: ["retry", "stop"],
            },
            ...{ applied: "blocked", blocks: stuckOn },
            question: `The run loop makes no progress: ${why}. Look at ${runId} in the step ledger, then start it again?`,
          });
          finish({ end: "stuck", reason: why });
          break;
        }
        asked.add(key);
        if (d.do === "page" || (d.do === "run" && WRITES_TARGET.has(d.step))) {
          // Asked again at each write: a protection can be removed while the run goes on.
          const refused = await deps.preflight(signal, d.do === "page" ? `page ${d.page}` : d.step);
          if (refused) {
            // The GitHub credential's question, parked by the preflight itself, is the one to wait on: a second
            // one about the same credential would be answered "retry" and change nothing.
            const open = readQuestions(dir).find(
              (q) => (q.blocks === PREFLIGHT || q.blocks === GITHUB_BLOCKS) && q.status === "open",
            );
            if (!open)
              ask({
                ...{ code: "run-preflight", kind: "hard-stop", phase: "run", options: ["retry"] },
                ...{ applied: "blocked", blocks: PREFLIGHT, cause: { reason: refused } },
                question: `The run does not write to the target: ${refused}. Fix it, then answer "retry".`,
              });
            finish({ end: "waiting", why: "answer", reason: `preflight: ${refused}` });
            break;
          }
        }
        if (d.do === "park" && d.question.blocks === "run: candidate" && (await served(d)))
          continue;
        if (d.do === "park") ask(d.question);
        else if (d.do === "run") {
          const step = deps.steps[d.step];
          if (!step) throw new Error(`this run loop was started with no way to run ${d.step}`);
          // Several steps write only their end: without a start on the log, the hub cannot say which setup steps run
          // side by side nor for how long (the cockpit's live list of the setup).
          emitEvent(dir, "run-step-start", { id: runId, step: d.step, attempt: d.attempt });
          // A try that ends because the run stopped (a person's pause, the hub shutting down) wrote its end as the step
          // saw it, most often a failure ("exit null"): said after it, so it is not counted as one (`paused` in the
          // router's state) and the screens say "pausada", not that parity crashed.
          const paused = (at: { step: string; attempt: number }) => {
            if (signal.aborted) emitEvent(dir, "run-step-paused", { id: runId, ...at });
          };
          const at = { step: d.step, attempt: d.attempt };
          if (BACKGROUND.has(d.step)) {
            const id = d.step;
            running.set(
              id,
              step(signal)
                .then(
                  () => {},
                  // Its end is its record: a throw is written as a failed end, or the router would wait on it.
                  (e) => {
                    if (id in STEP_ENDS)
                      emitEvent(dir, STEP_ENDS[id as keyof typeof STEP_ENDS].event, {
                        status: "failed",
                        reason: (e as Error).message,
                      });
                  },
                )
                .finally(() => {
                  paused(at);
                  running.delete(id);
                }),
            );
          } else
            try {
              await step(signal);
            } finally {
              paused(at);
            }
        } else if (d.do === "step" && (d.step === "round" || d.step === "advance")) roundStep(d);
        else if (d.do === "step" && d.step === "candidate") {
          // A person's answer: written where every reader of the candidate looks (`candidateOf`), never over one
          // recorded meanwhile.
          patchState(
            dir,
            ["parity"],
            (s) => {
              if (!s.parity?.preview) s.parity = { ...s.parity, preview: d.url };
            },
            "run-loop",
          );
          emitEvent(dir, "candidate-recorded", {
            url: d.url,
            from: d.facts.question,
            by: "run-loop",
          });
        } else if (d.do === "step" && d.step !== "phase") pageStep(d);
        else if (d.do === "step") {
          const from = (d.facts.phase as string | undefined) ?? null;
          patchState(
            dir,
            ["phase"],
            (s) => {
              s.phase = d.to;
            },
            "run-loop",
          );
          emitEvent(dir, "phase-change", {
            ...{ phase: d.to, from, by: "run-loop", reason: d.reason },
            // Which pages porting is entered for: the only record of a slice (`slices.ts`).
            ...(d.slice ? { slice: d.slice } : {}),
            // The phases it goes past, each with why: the record that none of them was skipped in silence.
            ...(d.notNeeded ? { notNeeded: d.notNeeded } : {}),
            // Why an optimize run's rounds ended, with its numbers: what the final measurement and the screen read.
            ...(d.stop ? { stop: d.stop } : {}),
          });
        } else {
          patchState(
            dir,
            ["currentPage"],
            (s) => {
              s.currentPage = d.page;
            },
            "run-loop",
          );
          // Its own start and end are its record: the router reads them, whatever it returns here.
          const { page } = d;
          const work = async () => {
            try {
              const out = await deps.page(page, AbortSignal.any([signal, halt.signal]));
              recorded += out.feedback ?? 0;
            } catch (e) {
              finish({ end: "failed", reason: (e as Error).message });
            } finally {
              inHand.delete(page);
            }
          };
          inHand.set(page, work());
        }
      }
    }
  } catch (e) {
    finish({ end: "failed", reason: (e as Error).message });
  }
  // A background step or a page still running ends before the loop does: its end is the record the next loop reads,
  // and the lease it runs under is this loop's. A pause ends the pages by the signal; any other end lets them finish.
  await Promise.allSettled([...running.values(), ...inHand.values()]);
  const end: End = ending ?? {
    end: "paused",
    why: "stopped",
    reason: String((signal.reason as Error)?.message ?? signal.reason ?? "stopped"),
  };
  // Its page loops recorded theirs; this catches what the run's own steps left, and counts nothing twice.
  const feedback = recorded + recordFeedbackSignals(dir);
  emitEvent(dir, "run-loop-end", { id: runId, ...end, feedback: feedback || undefined });
  // Before the lease goes: the next holder must not find a server of ours and take it for a left-over to judge on.
  await stopPreviews(dir, { skip: "live" }).catch(() => []);
  releaseLock(lock, rec.token);
  await ledger?.close();
  return { ...end, questions: openIds(), decisions, runId, feedback };
}
