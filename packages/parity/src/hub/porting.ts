/**
 * Porting, running (#967): one `porter` per pending component of the pages in scope, landed by code, then the
 * target's build, with a `builder` while it is red.
 *
 * It decides nothing: `routePorting` does, from the record. This holds the lease, carries each answer out,
 * writes down what happened and asks again. The record is `port-start` / `port-end` in the event log, the
 * plan's rows, the questions and the batch's branch on the remote, so a loop that was killed goes on from there.
 *
 * A component is `done` in the plan only here, after its commits, its file and the target's gates said so on the
 * batch's branch (a gate already red there before it does not judge it: `check`). Nothing starts this on its own: `runPorting` is what the run loop calls for the phase.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { agentKitRoot } from "../agent-kit.ts";
import { brief } from "../agent-runtime/redact.mjs";
import { capacityExitCode } from "../commands/capacity.ts";
import { emitEvent, emitStatusChange } from "../events.ts";
import { skillPart } from "../llm/skill.ts";
import { UNTRUSTED_DATA_RULE, wrapUntrusted } from "../llm/untrusted.ts";
import {
  appBrief,
  appsByHandles,
  appsOfComponent,
  appsView,
  leftOutAppOf,
} from "../migrate/app-decisions.ts";
import { loadInventory } from "../migrate/inventory.ts";
import { openStatesFact } from "../migrate/open-states-plan.ts";
import { withOpenings } from "../migrate/open-states-show.ts";
import {
  type MigrationPlan,
  type PlanComponent,
  key,
  loadPlan,
  savePlan,
  setComponentProvenance,
  setComponentStatus,
} from "../migrate/plan.ts";
import { type SourceProject, findTokenFiles } from "../migrate/sources/project.ts";
import { getTarget } from "../migrate/targets/index.ts";
import { pageSlug, registeredSections, routeOf, sectionName } from "../migrate/vtex/decofile.ts";
import { commerceBrief, vtexAccountOf } from "../migrate/vtex/public-commerce.ts";
import { type ParkInput, answerQuestion, parkQuestion, readQuestions } from "../questions.ts";
import { openSteps } from "../steps/ledger.ts";
import type { MigrationBundle } from "../types/migrate.ts";
import { agentToolsFor } from "./agent-tools.ts";
import { type Merger, ghMerger, hubMerge } from "./auto-merge.ts";
import { recordComponentShots, saidComponent } from "./component-shot.ts";
import { bindWorker } from "./container-worker.ts";
import { sectionBase } from "./content-compose.ts";
import { contractGate } from "./contract.ts";
import { readEvents, readJson } from "./data.ts";
import { claimLock, newRec, releaseLock, withWriteLock } from "./dir-lock.ts";
import { remoteDefault, targetBranch } from "./dispatch-git.ts";
import { roomSomewhere } from "./machines.ts";
import { machineCapacity } from "./milestones.ts";
import { type GitAccess, withGitAccess } from "./org-git.ts";
import { type Json, closeAgent, resultOf } from "./page-loop-record.ts";
import {
  AGENT_LIMITS,
  goldenDir,
  goldenPending,
  pageEvents,
  productionVaries,
  selfCheckOf,
  selfCheckOn,
} from "./page-loop-steps.ts";
import { type PageLoopOutcome, parityProcess } from "./page-loop.ts";
import {
  type PortFacts,
  type PortFactsInput,
  factsLines,
  portFacts,
  portFactsApart,
} from "./port-facts.ts";
import { portingGit } from "./porting-git.ts";
import { type PortingInput, batchOf, loadPorting, runsOf, targetFile } from "./porting-input.ts";
import { MAX_REVIEWS, type PortingDecision, benchRouteIn, routePorting } from "./porting-router.ts";
import { ghCall } from "./pr-state.ts";
import {
  keyOfTask,
  localPreviewOff,
  previewPlaceFree,
  reservePreview,
  stopPreview,
} from "./preview-run.ts";
import { redactSecrets } from "./redact.ts";
import { type RepoDigest, digestFor } from "./repo-digest.ts";
import { assignSectionKeys, folded, portedBy } from "./section-keys.ts";
import { captureOf, selfCheckBrief } from "./self-check.ts";
import { lendKnowing } from "./shared-findings.ts";
import { sourceRules } from "./source-rules.ts";
import {
  type LocalWorkerOptions,
  type TaskResult,
  type Worker,
  type WorkerTask,
  componentBranch,
  lendTo,
} from "./worker.ts";

/** Every one throws when GitHub does not answer: that is not "no PR". */
export interface PortingGitHub {
  /** The newest PR of the branch. `head`: the commit it holds, the one that was merged when it is. */
  find(
    branch: string,
  ): Promise<{ pr: number; state: "open" | "merged" | "closed"; head: string } | null>;
  open(pr: { branch: string; base: string; title: string; body: string }): Promise<number>;
}

export interface PortingDeps {
  worker: Worker;
  github: PortingGitHub;
  /** How the hub merges the batch's PR where the contract allows it (`auto-merge.ts`). Absent: a person is asked. */
  merger?: Merger;
  /** The clone of the target that the worker's checkouts belong to. */
  repoDir: string;
  /** The picture of each port's component at its commit (`component-shot.ts`); injected by tests. */
  shots?: typeof recordComponentShots;
  /** A component's facts (`port-facts.ts`): in a process of their own in the hub. Absent: made in this one (tests). */
  facts?: (i: PortFactsInput) => Promise<PortFacts>;
  /** The rest is injected by tests. */
  admits?: () => boolean;
  pollMs?: number;
  renewMs?: number;
}

/** As a page loop's. `stop`: nothing in scope is pending and the last batch is merged (`ported`), or `owner`. */
export type PortingOutcome = PageLoopOutcome;
type End = Pick<PortingOutcome, "end" | "why" | "reason" | "resetAt">;

/** A home and a product page take about a hundred. Past this, something repeats that the counters do not see. */
/** Starts the note of a row skipped because its app is left out; the same words find it again. */
const APP_LEFT_OUT = "left out with its app";
const MAX_DECISIONS = 600;
const PM = /^(bun|npm|pnpm|yarn)$/;

const nameOf = (d: PortingDecision): string =>
  d.do === "port"
    ? `port ${d.component} #${d.attempt}`
    : d.do === "build" || d.do === "builder" || d.do === "review"
      ? `${d.do} ${d.sha.slice(0, 8)}`
      : d.do === "land" || d.do === "skip"
        ? `${d.do} ${d.component}`
        : d.do === "park"
          ? `park ${d.question.blocks}`
          : d.do === "wait"
            ? `wait ${d.for}`
            : d.do === "stop"
              ? `stop ${d.why}`
              : d.do;

/** The last porting's end, for the run router's input: what is on record, never a guess. */
export function lastPorting(
  events: Array<{ type: string; [k: string]: unknown }>,
): Pick<PortingOutcome, "end" | "why" | "reason"> | null {
  const e = events.filter((x) => x.type === "porting-end").at(-1);
  return e
    ? {
        end: e.end as PortingOutcome["end"],
        why: e.why as string | undefined,
        reason: String(e.reason ?? ""),
      }
    : null;
}

export async function runPorting(
  o: { dir: string; signal?: AbortSignal },
  deps: PortingDeps,
): Promise<PortingOutcome> {
  const dir = resolve(o.dir);
  const signal = o.signal ?? new AbortController().signal;
  const loopId = `porting-${randomUUID()}`;
  const decisions: string[] = [];
  const g = portingGit(deps.repoDir);
  const nap = () => delay(deps.pollMs ?? 15_000, undefined, { signal }).catch(() => {});
  const openIds = () =>
    readQuestions(dir)
      .filter((q) => q.status === "open")
      .map((q) => q.id);
  const over = (e: End, kept: PortingOutcome["kept"] = []): PortingOutcome => ({
    ...{ ...e, questions: openIds(), decisions, kept, loopId },
  });
  const gate = contractGate(dir);
  if (gate) return over({ end: "failed", reason: `porting did not start: ${gate}` });
  // No time limit: a component takes most of an hour, and a dead holder is told by its pid.
  const lock = join(dir, "porting.lock");
  const rec = newRec();
  if (!claimLock(lock, Number.POSITIVE_INFINITY, rec))
    return over({ end: "paused", reason: "another porting loop runs this migration" });

  let ledger: ReturnType<typeof openSteps> | undefined;
  /** The target's bench route at the last head read, read again only when the head moves; ports are told it. */
  let bench: { sha: string; at: string | null } | undefined;
  const inFlight = new Map<string, Promise<void>>();
  let ending: End | null = null;
  const finish = (e: End) => {
    ending ??= e;
  };
  const ask = (q: ParkInput) => {
    const r = parkQuestion(dir, q);
    if (!r.ok) throw new Error(`the question could not be written: ${r.error}`);
  };
  const load = (): PortingInput => {
    const hubAdmits = deps.admits ?? (() => room(dir));
    const s = loadPorting(dir, hubAdmits);
    // The same test as the one that reserves the preview in `port`.
    if (selfCheckOn(s.state) && !localPreviewOff(s.state) && !goldenPending(dir))
      s.previewRoom = () => previewPlaceFree(dir);
    const more = deps.worker.elsewhere?.("porter");
    if (!more) return s;
    const live = s.runs.filter((r) => r.outcome === undefined).length;
    const max = s.maxParallel;
    return {
      ...s,
      maxParallel: max + more.ceiling,
      admits: () => roomSomewhere({ live, max, hubAdmits, more }),
    };
  };
  const lend = (task: WorkerTask, signals: string[] = []) =>
    lendKnowing(dir, task, signals, (t) => lendTo(deps.worker, t, signal, deps.renewMs));

  // ---- the batch --------------------------------------------------------------------------------------
  const baseBranch = async () => {
    const base = targetBranch(dir) ?? (await remoteDefault(deps.repoDir, "origin"));
    if (!base) throw new Error("origin's default branch cannot be read, so there is no base");
    return base;
  };
  /** The open batch and where its branch is. The event comes first: a branch nobody recorded would be lost. */
  async function batch(): Promise<{ id: string; branch: string; sha: string }> {
    let b = batchOf(readEvents(dir));
    if (!b) {
      const n = readEvents(dir).filter((e) => e.type === "port-batch").length + 1;
      const id = `port-${n}-${randomBytes(3).toString("hex")}`;
      emitEvent(dir, "port-batch", { batch: id, branch: `parity/${id}` });
      b = { id, branch: `parity/${id}`, landed: [], files: [] };
    }
    const there = await g.remote(b.branch);
    if (there && (b.landed.length || b.fixed)) return { ...b, sha: there };
    // Deleted on the remote, by a closed PR for example: what landed on it is still in this clone.
    const sha = b.sha ?? (await g.remote(await baseBranch()));
    if (!sha) throw new Error("the target's base branch is not on the remote");
    // With nothing on it yet it moves to where the target is now. Refused = a stopped builder left work there.
    if (there !== sha)
      try {
        await g.push(sha, b.branch);
      } catch (e) {
        if (!there) throw e;
        return { ...b, sha: there };
      }
    return { ...b, sha };
  }
  const headOf = async (s: PortingInput) => {
    if (s.batch?.landed.length || s.batch?.fixed) return (await batch()).sha;
    const sha = await g.remote(await baseBranch());
    if (!sha) throw new Error("the target's base branch is not on the remote");
    return sha;
  };
  /** Where `port` did its work: under the batch it started on, which is not the open one after a merge. */
  const branchOfPort = (port: string, name: string, b: { branch: string }) => {
    const events = readEvents(dir);
    const was = events.find((e) => e.type === "port-start" && e.id === port)?.batch;
    const there = events.find((e) => e.type === "port-batch" && e.batch === was)?.branch;
    return componentBranch(typeof there === "string" ? { branch: there } : b, name);
  };
  const checkBranch = (b: { branch: string }) => `${b.branch}-check`;

  /** What became of the batch's PR since the last look. GitHub says it, never an answer. */
  async function syncPr(): Promise<void> {
    const b = batchOf(readEvents(dir));
    if (!b?.pr) return;
    const pr = await deps.github.find(b.branch);
    if (pr?.pr !== b.pr) return;
    const asked = (blocks: string) =>
      readQuestions(dir).find((x) => x.blocks === blocks && x.status === "open");
    if (pr.state === "open") {
      if (!b.closed) return;
      // Reopened on GitHub: recorded again, so it is open, and the question about its closing is moot.
      emitEvent(dir, "port-pr", { batch: b.id, pr: b.pr, reopened: true });
      const q = asked(`porting: closed PR ${b.pr}`);
      if (q)
        answerQuestion(dir, q.id, "retry", { by: "porting", note: "GitHub says it is open again" });
      return;
    }
    if (pr.state === "closed") {
      if (!b.closed) emitEvent(dir, "port-closed", { batch: b.id, pr: b.pr });
      return;
    }
    // Merged while landings went on: what landed after the commit GitHub merged is not in the target. Those
    // components are pending again and land on the next batch, from the branch they were ported on.
    const lands = readEvents(dir).filter(
      (e) => e.type === "port-end" && e.step === "land" && e.outcome === "ok" && e.batch === b.id,
    );
    const late: typeof lands = [];
    for (const e of lands)
      if (typeof e.sha !== "string" || !(await g.contains(pr.head, e.sha))) late.push(e);
    for (const e of late)
      emitEvent(dir, "port-stale", {
        ...{ id: e.id, batch: b.id, component: e.component, pr: b.pr },
        reason: `it landed after PR ${b.pr} was merged at ${pr.head.slice(0, 8)}`,
      });
    const again = [...new Set(late.map((e) => String(e.component)))];
    emitEvent(dir, "port-merged", { batch: b.id, pr: b.pr, head: pr.head, late: again });
    for (const c of again)
      setStatus(c, "pending", { by: "orchestrator", note: `not in the merged PR ${b.pr}` });
    const q = asked(`porting: merge PR ${b.pr}`);
    if (q) answerQuestion(dir, q.id, "merged", { by: "porting", note: "GitHub says it is merged" });
    // Everything on them is in the PR. A branch that stays costs nothing but a longer list.
    const done = b.landed.filter((c) => !again.includes(c));
    await g.remove([checkBranch(b), ...done.map((c) => componentBranch(b, c))]).catch(() => {});
  }

  async function openPr(s: PortingInput): Promise<void> {
    const b = s.batch as NonNullable<PortingInput["batch"]>;
    // Closing a PR often deletes its branch: this puts it back.
    await batch();
    const found = await deps.github.find(b.branch);
    const base = await baseBranch();
    const left = s.plan.components.filter((c) => c.status === "skipped").map((c) => c.name);
    const blind = readEvents(dir).flatMap((e) =>
      e.type === "port-end" &&
      e.step === "land" &&
      e.outcome === "ok" &&
      e.batch === b.id &&
      Array.isArray(e.redBefore) &&
      e.redBefore.length
        ? [`${e.component} (${e.redBefore.map((x) => `\`${x}\``).join(", ")})`]
        : [],
    );
    const list = (names: string[]) => names.map((n) => `- ${n}`).join("\n");
    const pr =
      found && found.state !== "closed"
        ? found.pr
        : await deps.github.open({
            ...{ branch: b.branch, base },
            title: b.landed.length
              ? `feat: port ${b.landed.length} component${b.landed.length === 1 ? "" : "s"}`
              : "fix: make the build pass",
            body: [
              ...(b.landed.length
                ? [
                    `Ported from the source, one commit range and one merge per component:\n\n${list(b.landed)}`,
                  ]
                : []),
              `The target builds and passes its gates at ${s.head ?? "the last commit that was built"}. How the pages look against production is measured after the merge.`,
              ...(blind.length
                ? [
                    `Landed while a gate already failed on the batch, so that gate could not judge it:\n\n${list(blind)}`,
                  ]
                : []),
              ...(left.length ? [`Left out by the owner:\n\n${list(left)}`] : []),
              ...(s.missing.length
                ? [`Named by the milestone and not in the plan:\n\n${list(s.missing)}`]
                : []),
            ].join("\n\n"),
          });
    emitEvent(dir, "port-pr", { batch: b.id, pr });
    await syncPr();
  }

  /**
   * The batch's PR is ready: the hub merges it where the contract lets it (`auto-merge.ts`), and the question is
   * not asked. Otherwise it is, with why the hub did not. It stands on the reviewer, the build and the target's
   * gates (the build step runs every gate: `build`), all on the PR's head. QA is not in it, said out loud: QA
   * cannot judge a component before its page exists, so it judges each page of the batch in that page's loop,
   * right after, and no page is done without it (`router.ts`).
   */
  async function mergeFirst(q: ParkInput, s: PortingInput): Promise<ParkInput | null> {
    const b = s.batch;
    if (!b?.pr || q.blocks !== `porting: merge PR ${b.pr}`) return q;
    const r = await hubMerge(
      {
        dir,
        state: s.state,
        pr: b.pr,
        prRepo: s.state.target?.repo,
        verdicts: s.runs
          .filter((x) => /^(build|review)$/.test(x.step) && x.outcome !== undefined)
          .flatMap((x) => {
            const v = { outcome: x.outcome === "rejected" ? "changes" : String(x.outcome) };
            const at = { sha: x.sha, id: x.id };
            if (x.step === "review") return [{ step: "reviewer", ...v, ...at }];
            // One run is both: the build step runs every gate on the commit it builds.
            return [
              { step: "build", ...v, ...at },
              { step: "gates", ...v, ...at },
            ];
          }),
        extra: ["gates"],
        what: `porting batch ${b.id}`,
        qaFollowsOn: pagesOf(s, b.landed),
        signal,
      },
      deps.merger,
    );
    if (r.status === "off") return q;
    if (r.status === "stopped") return null;
    if (r.status === "refused")
      return { ...q, question: `${q.question} The hub did not merge it: ${r.reason}.` };
    await syncPr();
    return null;
  }

  // ---- one component ----------------------------------------------------------------------------------
  interface Ended {
    outcome: string;
    reason?: string;
    [k: string]: unknown;
  }
  /** Its start is on the record before anything runs, and its end whatever happens. */
  function start(about: Record<string, unknown>, f: (id: string) => Promise<Ended>): void {
    const id = `d-${randomUUID()}`;
    emitEvent(dir, "port-start", { id, ...about });
    const ended = f(id)
      .catch((e): Ended => ({ outcome: "error", reason: (e as Error).message }))
      .then(({ reason, ...end }) => {
        // Stopped by us: whatever it says is about being stopped.
        const outcome = signal.aborted && end.outcome !== "ok" ? "aborted" : end.outcome;
        emitEvent(dir, "port-end", {
          ...{ id, ...about, ...end, outcome },
          reason: reason && brief(reason, 1_500),
        });
      })
      .catch((e) => finish({ end: "failed", reason: (e as Error).message }))
      .finally(() => inFlight.delete(id));
    inFlight.set(id, ended);
  }

  async function port(d: Extract<PortingDecision, { do: "port" }>, s: PortingInput): Promise<void> {
    const b = await batch();
    const branch = componentBranch(b, d.component);
    // Made here and not by the worker, which starts a new branch at the target's base.
    let from = await g.remote(branch);
    if (!from) {
      await g.push(b.sha, branch);
      from = b.sha;
    }
    // Its own preview, reserved and not built: the porter serves each of its commits there (`parity preview up`).
    // None when nothing can serve it, or when the run measures ports without the self check (`selfCheck: false`).
    // Nor while production is being recorded: the check waits for the recording, and a preview would build for nothing.
    const on = selfCheckOn(s.state) && !localPreviewOff(s.state) && !goldenPending(dir);
    const key = keyOfTask(branch);
    const preview = on ? await reservePreview(dir, { key, kind: "task", branch }) : undefined;
    const prompt = porterPrompt(dir, deps.repoDir, s, {
      ...{ ...d, branch, batch: b.branch },
      preview: preview && { url: preview.url, key },
      facts: await factsFor(dir, s, d.component, deps.facts),
      repo: await digestFor(dir, g, from, s.state.target?.platform ?? s.plan.target.name),
      bench: bench?.at ?? undefined,
    });
    const at = s.plan.components.findIndex((c) => c.name === d.component);
    const agentTools = agentToolsFor(dir, s.state, at + d.attempt, {
      ...{ cand: preview?.url, prodUrl: s.state.source?.prodUrl ?? s.plan.url },
      ...{ pages: pagesOf(s, [d.component]), selector: s.plan.components[at]?.selector },
    });
    const about = { batch: b.id, step: "port", component: d.component, slot: d.slot };
    const limits = AGENT_LIMITS.porter as { maxTurns: number; maxBudgetUsd: number };
    start(about, async (id) => {
      let out: TaskResult | undefined;
      try {
        out = await lend(
          {
            ...{ id, isolation: `port-slot-${d.slot}`, branch, write: true },
            job: {
              ...{ agent: "porter", prompt, ...limits },
              task: { phase: "porting", component: d.component, attempt: d.attempt },
              ...(agentTools ? { agentTools } : {}),
            },
          },
          refusals(s, d.component).map((r) => r.reason ?? ""),
        );
        return {
          ...dispatched(id, "porter", out),
          selfCheck: selfCheckOf(resultOf(out.text), on),
        };
      } finally {
        // Its picture, before its preview goes: a person sees what it made, whatever it reported.
        const shot = out && !signal.aborted;
        if (shot) {
          const tip = await g.tip(branch).catch(() => null);
          await (deps.shots ?? recordComponentShots)(
            dir,
            {
              ...{ id, agent: "porter", component: d.component, attempt: d.attempt, branch },
              sha: tip && tip !== from ? tip : null,
              said: saidComponent(resultOf(out?.text)),
              prodSelector: s.plan.components.find((c) => c.name === d.component)?.selector,
              pages: pagesOf(s, [d.component]),
            },
            { repoDir: deps.repoDir, signal },
          );
        }
        // Ended or parked, the task's preview goes: the batch is measured after its merge, not here.
        if (preview || shot) await stopPreview(dir, key).catch(() => false);
      }
    });
  }

  /**
   * The `reviewer` on the batch PR's head, as the page loop gives it a card's PR. A refusal goes back to the
   * porters of the components it names (by the file each one landed, or its name): they are pending again, and
   * their next attempt is told why (`refusals`). A refusal that names none of them is the person's, at the merge.
   */
  async function review(
    d: Extract<PortingDecision, { do: "review" }>,
    s: PortingInput,
  ): Promise<void> {
    const b = s.batch as NonNullable<PortingInput["batch"]>;
    start({ batch: b.id, step: "review", sha: d.sha }, async (id) => {
      // The commit the judge was given: a merge stands only on verdicts about the head it merges.
      emitEvent(dir, "judge-head", { id, agent: "reviewer", pr: b.pr, sha: d.sha });
      const out = await lend({
        ...{ id, isolation: "port-review", branch: b.branch, write: false, sha: d.sha },
        job: {
          ...{ agent: "reviewer", prompt: reviewPrompt(dir, s, b, d) },
          ...(AGENT_LIMITS.reviewer as { maxTurns: number; maxBudgetUsd: number }),
          task: { phase: "porting", attempt: d.attempt },
        },
      });
      const ended = dispatched(id, "reviewer", out);
      if (out.status !== "done") return ended;
      const v = readEvents(dir).find((e) => e.type === "review-verdict" && e.id === id);
      const reasons = Array.isArray(v?.reasons) ? v.reasons.map(String) : [];
      // Approved with a blocker is the reviewer that could not read the diff (`agents/reviewer.md`): nothing judged.
      if (v?.verdict === "approve" && !reasons.length) return { ...ended, outcome: "ok" };
      if (v?.verdict !== "changes")
        return {
          ...ended,
          outcome: "inconclusive",
          reason: reasons.join("; ") || "the reviewer gave no verdict",
        };
      const keys = Array.isArray(v.keys) ? v.keys.map(String) : [];
      const said = [...reasons, ...keys].join("\n");
      const files = landedFiles(b.id);
      // The last refusal the bound allows is the person's: a port it would pay for is one nobody reviews.
      const before = s.runs.filter(
        (r) => r.step === "review" && r.batch === b.id && r.outcome === "rejected",
      ).length;
      const sent = (before + 1 >= MAX_REVIEWS ? [] : b.landed).filter((c) => {
        const f = files.get(c);
        return (f && said.includes(f)) || new RegExp(`\\b${escapeRe(c)}\\b`, "i").test(said);
      });
      const why = reasons.join("; ");
      for (const c of sent)
        setStatus(c, "pending", {
          by: "orchestrator",
          note: `the reviewer refused PR ${b.pr}: ${brief(why, 300)}`,
        });
      return { ...ended, outcome: "rejected", reason: why, sent };
    });
  }
  /** Each component that landed on `batch`, and the file it landed. */
  const landedFiles = (batch: string) =>
    new Map(
      readEvents(dir).flatMap((e) =>
        e.type === "port-end" && e.step === "land" && e.outcome === "ok" && e.batch === batch
          ? [[String(e.component), String(e.file ?? "")] as const]
          : [],
      ),
    );

  /** How an agent's end counts. Its own "yes" is only what makes code look; its "no" is a no. */
  function dispatched(id: string, agent: string, out: TaskResult): Ended {
    if (out.status !== "done") closeOpenAgent(id, agent, out.status, out.reason);
    const said = resultOf(out.text);
    const usage = out.limit === "usage";
    if (usage)
      finish({
        ...{
          end: "paused",
          why: "usage-limit",
          reason: out.reason ?? "the usage limit is reached",
        },
        ...(out.resetAt ? { resetAt: out.resetAt } : {}),
      });
    if (out.status === "parked")
      finish({ end: "waiting", reason: out.reason ?? `the ${agent} waits for the owner` });
    const never = out.status !== "lost" && !out.sessionId;
    return {
      outcome: usage
        ? "usage"
        : out.status === "done"
          ? out.ok === false
            ? "failed"
            : "ok"
          : /^(lost|aborted|parked)$/.test(out.status)
            ? out.status
            : "failed",
      reason: out.status === "done" ? text(said.notes ?? said.needs) : (out.reason ?? out.status),
      // No session began, so nothing was bought. Null = something was, and nobody can say how much.
      costUsd: never ? 0 : (out.costUsd ?? null),
      turns: never ? 0 : (out.turns ?? null),
      ...(said.provenance === "library" || said.provenance === "built"
        ? { provenance: said.provenance }
        : {}),
    };
  }
  const closeOpenAgent = (id: string, agent: string, status: string, reason?: string) => {
    if (readEvents(dir).some((e) => e.type === "agent-start" && e.id === id))
      closeAgent(dir, { id, agent, page: "" }, status, reason);
  };

  /**
   * Each gate's exit at `tree`, from the record: the last run of that gate there. Absent = never ran there. Only
   * a run of every gate in order (`full`): a gate can read what an earlier one writes (a code generator, then the
   * type check), and alone it fails on any tree; a record from before that rule has no `full`. `afterBuild`:
   * the build step's too, whose gates ran after the build had written its output, so a port's check, which runs
   * none, is not held to them.
   */
  const gatesOn = (tree: string, afterBuild = false): Map<string, number> => {
    const at = new Map<string, number>();
    for (const e of readEvents(dir))
      if (
        e.type === "port-gates" &&
        e.tree === tree &&
        e.full === true &&
        (afterBuild || e.build !== true) &&
        Array.isArray(e.gates)
      )
        for (const r of e.gates as GateRun[])
          if (typeof r.exit === "number") at.set(r.gate, r.exit);
    return at;
  };
  /**
   * Every gate, in order, on `branch`, which is at `sha`, and each exit is written down by tree. `error` = they
   * did not get to say anything; a gate that printed no exit is that too, never a pass nor a failure.
   */
  async function runGates(
    id: string,
    o: { pm: string; branch: string; sha: string; gates: string[]; generate?: Generate },
  ): Promise<
    | { error: string }
    | { rejected: string }
    | { runs: GateRun[]; logs: Map<string, string>; sha: string }
  > {
    const tree = await g.tree(o.sha);
    const nonce = randomBytes(8).toString("hex");
    const script = [
      // A verdict filed under a tree has to be about that tree.
      `[ "$(git rev-parse 'HEAD^{tree}')" = "${tree}" ] || exit 97`,
      ...(o.generate ? [generateScript(o.generate, nonce)] : []),
      gateScript(o.gates, nonce),
      ...(o.generate ? [printFiles(o.generate.files, nonce)] : []),
    ].join("\n");
    const r = await lend({
      ...{
        id,
        isolation: "port-check",
        branch: o.branch,
        write: false,
        now: true,
        step: "gate",
        sha: o.sha,
      },
      job: { setup: [o.pm, "install"], argv: ["sh", "-c", script] },
    });
    if (r.status !== "done") return { error: r.reason ?? r.status };
    if (r.exit === 97) return { error: `the checkout was not at ${o.sha}` };
    const output = r.output ?? "";
    if (o.generate && (r.exit === 95 || r.exit === 96))
      return { rejected: generatorRefusal(o.generate, output, r.exit) };
    // The gates ran on the tree the generator left: their verdicts are that tree's, and so is the landing.
    let sha = o.sha;
    if (o.generate) {
      const files = readFiles(output, o.generate.files, nonce);
      if ("error" in files) return files;
      // One the tree has and the generator did not write would land as it was merged: stale, or one side's.
      for (const f of files.none)
        if ((await g.show(o.sha, f)) !== null)
          return { rejected: `the target's generator \`${o.generate.command}\` wrote no ${f}` };
      sha = await g.rewrite(o.sha, files.put);
    }
    const read = readGates(output, o.gates, nonce);
    const runs = o.gates.map((gate) => ({ gate, exit: read.get(gate)?.exit ?? null }));
    const at = sha === o.sha ? tree : await g.tree(sha);
    emitEvent(dir, "port-gates", { id, sha, tree: at, gates: runs, full: true });
    const silent = runs.filter((x) => x.exit === null).map((x) => x.gate);
    if (silent.length)
      return {
        error: `${silent.map((x) => `\`${x}\``).join(", ")} printed no exit: ${output.slice(-600)}`,
      };
    return { runs, logs: new Map([...read].map(([k, v]) => [k, v.log])), sha };
  }

  /**
   * The target's own gates on the port merged into the batch (`sha`, on `branch`), against the batch's `base`.
   * Each gate is judged alone: one that passed on the base and fails with the port rejects it. One that failed on
   * the base already cannot say by its exit whether the port added to it (a from-scratch tree is red until the
   * build step fixes it, and the components not ported yet are often why), so the port lands and `redBefore`
   * names those gates; the build step runs every gate again before the PR. File names in the output are no
   * sounder: a port that imports a component nobody ported yet errs in its own file and is not wrong.
   */
  async function check(
    id: string,
    s: PortingInput,
    o: { branch: string; sha: string; base: string; regenerate?: boolean },
  ): Promise<Ended & { sha?: string }> {
    const { packageManager: pm } = s.state.conventions ?? {};
    if (!PM.test(pm ?? ""))
      return {
        ...{ outcome: "error" },
        reason: "conventions.packageManager is not recorded, so nothing can be installed or run",
      };
    const own = gatesOf(s.state);
    // With no gate on record the build is the least a port has to pass. "No gates" is never a pass.
    const gates = own.length ? own : [`${pm} run build`];
    const made = landingOf(s)?.generated;
    const generate =
      o.regenerate && made ? { command: made.run(pm), files: made.files } : undefined;
    // Any gate to run is all of them, in order (`gatesOn`). A tree whose generated files are stale is not the one
    // that lands, so what was said about it is not asked: the generator runs, and the gates on what it wrote.
    const known = generate ? new Map<string, number>() : gatesOn(await g.tree(o.sha));
    let logs: Map<string, string> | undefined;
    let sha = o.sha;
    if (gates.some((x) => !known.has(x))) {
      const ran = await runGates(id, { pm, branch: o.branch, sha: o.sha, gates, generate });
      if ("error" in ran) return { outcome: "error", reason: ran.error };
      if ("rejected" in ran) return { outcome: "rejected", reason: ran.rejected };
      for (const r of ran.runs) known.set(r.gate, r.exit as number);
      logs = ran.logs;
      sha = ran.sha;
    }
    const red = gates.filter((x) => known.get(x) !== 0);
    if (!red.length) return { outcome: "ok", sha };
    // Asked of the base only when a gate is red here, and once per tree: a green batch costs no second run, and
    // the base is mostly the tree the last landing was judged on.
    const before = gatesOn(await g.tree(o.base));
    if (red.some((x) => !before.has(x))) {
      await g.push(o.base, o.branch, true);
      const ran = await runGates(id, { pm, branch: o.branch, sha: o.base, gates });
      if ("error" in ran)
        return { outcome: "error", reason: `on the batch before it: ${ran.error}` };
      if ("rejected" in ran) return { outcome: "error", reason: ran.rejected };
      for (const r of ran.runs) before.set(r.gate, r.exit as number);
    }
    const broke = red.filter((x) => before.get(x) === 0);
    if (!broke.length) return { outcome: "ok", redBefore: red, sha };
    // A verdict read from the record has no log here: the next attempt runs the gate on a new tree anyway.
    const said = broke.map(
      (x) =>
        `\`${x}\` exited ${known.get(x)} and passed before this port: ${(logs?.get(x) ?? "").slice(-1_200 / broke.length)}`,
    );
    return { outcome: "rejected", reason: `the target's gates failed: ${said.join("\n")}` };
  }

  async function land(d: Extract<PortingDecision, { do: "land" }>, s: PortingInput): Promise<void> {
    // A person may have merged the PR while this was ported: then it lands on a new batch, never the merged one.
    await syncPr();
    const b = await batch();
    start({ batch: b.id, step: "land", component: d.component, port: d.port }, async (id) => {
      const row = s.plan.components.find((c) => key(c.name) === key(d.component));
      if (!row)
        return { outcome: "error", reason: `the plan has no component ${d.component} any more` };
      const declared = landingOf(s);
      const ready = await g.prepare({
        ...{ batch: b.sha, branch: branchOfPort(d.port, d.component, b), port: d.port },
        component: d.component,
        file: targetFile(deps.repoDir, s.plan.target.name ?? s.state.target?.platform ?? null, row),
        again: s.runs.some(
          (r) =>
            r.step === "land" && r.outcome === "ok" && key(r.component ?? "") === key(d.component),
        ),
        files: declared && {
          registries: declared.registries,
          generated: declared.generated?.files ?? [],
        },
      });
      if ("rejected" in ready) return { outcome: "rejected", reason: ready.rejected };
      if ("conflict" in ready)
        return {
          ...{ outcome: "conflict" },
          reason: `it conflicts with what landed on ${b.branch} meanwhile: ${ready.conflict}`,
        };
      let sha = "merge" in ready ? ready.merge : ready.landed;
      let said: (Ended & { sha?: string }) | undefined;
      if ("merge" in ready) {
        await g.push(sha, checkBranch(b), true);
        const regenerate = ready.regenerate;
        said = await check(id, s, { branch: checkBranch(b), sha, base: b.sha, regenerate });
        if (said.outcome !== "ok") return said;
        // With its generated files made again on the merged tree, when they were stale (`prepare`).
        sha = said.sha ?? sha;
        await g.push(sha, b.branch);
      }
      const ran = readEvents(dir).find((e) => e.type === "port-end" && e.id === d.port);
      markDone(d.component, ran?.provenance as "library" | "built" | undefined);
      // `redBefore`: gates that failed on the batch already, so they did not judge this one (`check`).
      return {
        outcome: "ok",
        sha,
        file: ready.file,
        ...(said?.redBefore ? { redBefore: said.redBefore } : {}),
      };
    });
  }

  // ---- the build --------------------------------------------------------------------------------------
  const buildLog = (sha: string) => join(dir, "briefs", `port-build-${sha.slice(0, 12)}.log`);

  /** The target's build at `sha`. Green = it exited 0 on that very commit, and wrote something. */
  async function build(sha: string, s: PortingInput): Promise<void> {
    const b = s.batch?.landed.length || s.batch?.fixed ? s.batch : null;
    const files = batchOf(readEvents(dir))?.files ?? [];
    start({ batch: b?.id, step: "build", sha }, async (id) => {
      // A fix that takes a component out builds too.
      for (const file of files)
        if (!(await g.size(sha, file)))
          return { outcome: "rejected", reason: `${file} was ported and is gone from the branch` };
      const pm = s.state.conventions?.packageManager;
      if (!PM.test(pm ?? ""))
        return { outcome: "error", reason: "conventions.packageManager is not recorded" };
      // The PR says the target passes its gates, so green is every gate too, not the build alone. Every gate already
      // seen green on this tree (the last landing's check, mostly) is not run again; any other runs them all, in
      // order (`gatesOn`), a red one for its log.
      const tree = await g.tree(sha);
      const known = gatesOn(tree, true);
      const all = gatesOf(s.state);
      const gates = all.every((x) => known.get(x) === 0) ? [] : all;
      const nonce = randomBytes(8).toString("hex");
      const script = [
        '[ "$(git rev-parse HEAD)" = "$1" ] || exit 97',
        // HOME is an empty directory of this task (`commandEnv`).
        'touch "$HOME/.before" || exit 97',
        `(${pm} run build) || exit 1`,
        'find . \\( -name node_modules -o -name .git \\) -prune -o -type f -newer "$HOME/.before" -print | grep . >/dev/null || exit 98',
        ...(gates.length ? [gateScript(gates, nonce)] : []),
      ].join("\n");
      const r = await lend({
        ...{
          id,
          isolation: "port-check",
          branch: b?.branch ?? null,
          write: false,
          step: "build",
          sha,
        },
        job: { setup: [pm, "install"], argv: ["sh", "-c", script, "build", sha] },
      });
      if (r.status !== "done") return { outcome: "error", reason: r.reason ?? r.status };
      if (r.exit === 97) return { outcome: "error", reason: `the checkout was not at ${sha}` };
      if (r.exit === 98)
        return {
          outcome: "error",
          reason: "the build exited 0 and wrote no file: it built nothing",
        };
      const rejected = (text: string) => {
        const log = redactSecrets(text).slice(-200_000);
        mkdirSync(join(dir, "briefs"), { recursive: true });
        writeFileSync(buildLog(sha), log);
        return {
          outcome: "rejected",
          reason: log.slice(-1_200) || "it failed and printed nothing",
        };
      };
      if (r.exit !== 0) return rejected(r.output ?? "");
      if (!gates.length) return { outcome: "ok" };
      const read = readGates(r.output ?? "", gates, nonce);
      const runs = gates.map((gate) => ({ gate, exit: read.get(gate)?.exit ?? null }));
      emitEvent(dir, "port-gates", { id, sha, tree, gates: runs, full: true, build: true });
      const silent = runs.filter((x) => x.exit === null).map((x) => `\`${x.gate}\``);
      if (silent.length)
        return {
          outcome: "error",
          reason: `the build passed and ${silent.join(", ")} printed no exit`,
        };
      const red = runs.filter((x) => x.exit !== 0);
      if (!red.length) return { outcome: "ok" };
      return rejected(
        red
          .map(
            (x) =>
              `The build passed; the gate \`${x.gate}\` exited ${x.exit}:\n${read.get(x.gate)?.log ?? ""}`,
          )
          .join("\n\n"),
      );
    });
  }

  /** It works on the batch's branch itself: nothing else runs beside it, and the build judges what it did. */
  async function fixBuild(
    d: Extract<PortingDecision, { do: "builder" }>,
    s: PortingInput,
  ): Promise<void> {
    const b = await batch();
    const pm = s.state.conventions?.packageManager;
    const why = s.runs.filter((r) => r.step === "build" && r.sha === d.sha).at(-1)?.reason ?? "";
    const log = existsSync(buildLog(d.sha)) ? readFileSync(buildLog(d.sha), "utf8") : why;
    const prompt = [
      `build_cmd: ${pm} run build`,
      `gates: ${JSON.stringify(gatesOf(s.state))}`,
      `dev_cmd: ${pm} run dev`,
      `branch: ${b.branch}`,
      ...(log === why ? [] : [`log_file: ${buildLog(d.sha)}`]),
      `Conventions (target repo): ${JSON.stringify(s.state.conventions?.rules ?? [])}`,
      "",
      skillPart("dispatch", "building", { attempt: d.attempt }),
      "",
      UNTRUSTED_DATA_RULE,
      "error_output, its end:",
      wrapUntrusted("build log", log.slice(-6_000)),
    ].join("\n");
    const limits = AGENT_LIMITS.builder as { maxTurns: number; maxBudgetUsd: number };
    // `from`: where it started, so that a builder killed after its push is told from one that changed nothing.
    start({ batch: b.id, step: "builder", from: b.sha }, async (id) => {
      const out = await lend(
        {
          ...{ id, isolation: "port-check", branch: b.branch, write: true },
          job: {
            ...{ agent: "builder", prompt, ...limits },
            task: { phase: "build-green", attempt: d.attempt },
          },
        },
        [log.slice(-6_000)],
      );
      const end = dispatched(id, "builder", out);
      const sha = await g.tip(b.branch);
      if (!sha || sha === b.sha)
        return end.outcome === "ok"
          ? { ...end, outcome: "failed", reason: "the builder committed nothing" }
          : end;
      if (sha !== (await g.remote(b.branch))) await g.push(sha, b.branch);
      return { ...end, sha };
    });
  }

  /** The target's bench route, once, on the batch's branch before any port (`routePorting`'s `bench`). */
  async function addBench(s: PortingInput): Promise<void> {
    const b = await batch();
    const pm = s.state.conventions?.packageManager;
    const target = getTarget(s.state.target?.platform ?? s.plan.target.name ?? "");
    const prompt = [
      "target: the bench route",
      "",
      "## Task brief",
      `References: skills/knowledge/parity/bench-harness.md${target ? `, skills/target-${target.id}/SKILL.md` : ""}`,
      `build_cmd: ${pm} run build`,
      `gates: ${JSON.stringify(gatesOf(s.state))}`,
      `branch: ${b.branch}`,
      `Conventions (target repo): ${JSON.stringify(s.state.conventions?.rules ?? [])}`,
      "",
      skillPart("dispatch", "bench-route"),
    ].join("\n");
    const limits = AGENT_LIMITS.porter as { maxTurns: number; maxBudgetUsd: number };
    start({ batch: b.id, step: "bench", from: b.sha }, async (id) => {
      const out = await lend({
        ...{ id, isolation: "port-check", branch: b.branch, write: true },
        job: { ...{ agent: "porter", prompt, ...limits }, task: { phase: "porting", attempt: 1 } },
      });
      const end = dispatched(id, "porter", out);
      const sha = await g.tip(b.branch);
      if (!sha || sha === b.sha)
        return end.outcome === "ok"
          ? { ...end, outcome: "failed", reason: "the bench route was not committed" }
          : end;
      if (sha !== (await g.remote(b.branch))) await g.push(sha, b.branch);
      return { ...end, sha };
    });
  }

  function setStatus(
    name: string,
    to: "done" | "skipped" | "pending",
    o: { note?: string; by: "orchestrator" | "human" },
  ) {
    const from = withWriteLock(dir, () => {
      const plan = loadPlan(dir);
      const row = plan?.components.find((c) => key(c.name) === key(name));
      if (!plan || !row) throw new Error(`the plan has no component ${name}`);
      const was = row.status;
      setComponentStatus(plan, name, to, { source: o.by, note: o.note });
      savePlan(dir, plan);
      return was;
    });
    emitStatusChange(dir, { kind: "component", name, from, to }, "porting");
  }
  function markDone(name: string, provenance?: "library" | "built") {
    setStatus(name, "done", { by: "orchestrator" });
    // The rows that are the same section key as this one: ported with it, under that key (`section-keys.ts`).
    const plan = loadPlan(dir);
    for (const other of plan ? portedBy(plan) : [])
      setStatus(other, "done", {
        by: "orchestrator",
        note: `ported with ${folded(plan as NonNullable<typeof plan>)
          .get(other)
          ?.join(", ")}, under the same section key`,
      });
    if (!provenance) return;
    withWriteLock(dir, () => {
      const plan = loadPlan(dir);
      if (plan && setComponentProvenance(plan, name, provenance)) savePlan(dir, plan);
    });
  }

  /** Where a lost builder left its batch's branch, when that is not where it started. */
  async function pushed(was?: Record<string, unknown>): Promise<string | undefined> {
    const branch = readEvents(dir).find(
      (e) => e.type === "port-batch" && e.batch === was?.batch,
    )?.branch;
    if (typeof was?.from !== "string" || typeof branch !== "string") return undefined;
    const sha = await g.tip(branch);
    if (!sha || sha === was.from) return undefined;
    if (sha !== (await g.remote(branch))) await g.push(sha, branch);
    return sha;
  }

  /**
   * The section keys the content will name, on the plan's rows, before any porter starts (`section-keys.ts`). The
   * keys the target registers are read where the next port starts: the open batch's branch, else the base.
   */
  async function decideSectionKeys(): Promise<void> {
    const state = readJson<Json>(join(dir, "migration.json")) ?? {};
    if (getTarget(state.target?.platform ?? "")?.id !== "faststore-deco-file") return;
    const b = batchOf(readEvents(dir));
    const at = (b && (await g.remote(b.branch))) ?? (await g.remote(await baseBranch()));
    const index = at ? await g.show(at, ".deco/index.ts") : null;
    const r = assignSectionKeys(dir, state, index === null ? null : registeredSections(index));
    if (r.status === "assigned")
      decisions.push(`section keys: ${r.added.length} added, ${r.unmapped.length} unmapped`);
  }

  /**
   * No porter for a component whose own app the owner left out (#1067), and the row comes back when the owner
   * takes that decision back: only a row skipped HERE, known by its note, so another skip stays the owner's.
   */
  function skipLeftOutApps(): void {
    const inv = loadInventory(dir);
    if (!inv) return;
    const view = appsView(dir, inv);
    const leftOut = view.apps.some((a) => a.decision === "leave-out" && a.by === "owner");
    for (const c of loadPlan(dir)?.components ?? []) {
      // A row the DOM named has no section to be found by: the app that drew it, when the whole row is the app's.
      const drawn = () =>
        appsByHandles(view, htmlOf(captureOf(dir, c)?.file)).find(
          (x) => !x.nested && x.app.decision === "leave-out" && x.app.by === "owner",
        )?.app;
      const app =
        leftOutAppOf(view, inv, namesOf(c)) ??
        (leftOut && !appsOfComponent(view, inv, namesOf(c)).length ? drawn() : undefined);
      if (app && c.status === "pending")
        setStatus(c.name, "skipped", {
          by: "human",
          note: `${APP_LEFT_OUT} ${app.id}: ${app.why}`,
        });
      else if (!app && c.status === "skipped" && c.reference?.note?.startsWith(APP_LEFT_OUT))
        setStatus(c.name, "pending", { by: "human", note: "its app is no longer left out" });
    }
  }

  // ---- the loop ---------------------------------------------------------------------------------------
  try {
    // Nothing may throw between the lease and its release: in the hub the process lives on, and so would the lease.
    ledger = openSteps(dir, loopId);
    emitEvent(dir, "porting-start", { id: loopId });
    // Only the holder of the lease may: it is what says that nobody works on these any more.
    for (const e of runsOf(readEvents(dir)).filter((r) => r.outcome === undefined)) {
      closeOpenAgent(
        e.id,
        e.step === "builder" ? "builder" : "porter",
        "lost",
        "its loop ended without closing it",
      );
      const was = readEvents(dir).find((x) => x.type === "port-start" && x.id === e.id);
      // Killed between the plan and this event: the row is `done` only when it had landed.
      const row = loadPlan(dir)?.components.find((c) => c.name === e.component);
      const landed = e.step === "land" && row?.status === "done";
      // Killed after its push: the fix is on the batch's branch, and only a `sha` here says it is to be built.
      const moved = e.step === "builder" || e.step === "bench" ? await pushed(was) : undefined;
      emitEvent(dir, "port-end", {
        ...{ id: e.id, batch: was?.batch, step: e.step, component: e.component, slot: e.slot },
        ...{ outcome: landed ? "ok" : "lost", reason: "its loop ended without closing it" },
        ...(moved ? { sha: moved } : {}),
      });
    }
    await syncPr();
    skipLeftOutApps();
    await decideSectionKeys();
    let last = "";
    while (!ending && !signal.aborted) {
      const s = load();
      // Read when nothing of ours can move it. What becomes of a closed PR is the owner's to say first.
      if (!inFlight.size && !s.batch?.closed) {
        s.head = await headOf(s);
        if (bench?.sha !== s.head)
          bench = { sha: s.head, at: benchRouteIn(await g.files(s.head)) ?? null };
        s.bench = { at: bench.at };
      }
      const d = routePorting(s);
      // A wait is asked again at every poll; the ledger needs it once.
      const line = JSON.stringify(d);
      if (line !== last)
        ledger.record({ type: "router-decision", decision: d, reason: nameOf(d), state: {} });
      last = line;
      if (d.do === "stop") {
        if (d.why === "owner") ask(d.again);
        finish({ end: "stop", why: d.why, reason: d.reason });
      } else if (d.do === "wait") {
        if (d.for === "answer") finish({ end: "waiting", why: "answer", reason: d.reason });
        // The machine frees up without telling us; a task of ours does tell.
        else await Promise.race([...inFlight.values(), nap()]);
      } else {
        decisions.push(nameOf(d));
        if (decisions.length > MAX_DECISIONS)
          finish({ end: "stuck", reason: `${MAX_DECISIONS} decisions and no end: see ${loopId}` });
        else if (d.do === "park") {
          const q = await mergeFirst(d.question, s);
          if (q) ask(q);
        } else if (d.do === "skip")
          setStatus(d.component, "skipped", {
            by: "human",
            note: `left out by the owner (${d.question})`,
          });
        else if (d.do === "pr") await openPr(s);
        else if (d.do === "build") await build(d.sha, s);
        else if (d.do === "builder") await fixBuild(d, s);
        else if (d.do === "bench") await addBench(s);
        else if (d.do === "land") await land(d, s);
        else if (d.do === "review") await review(d, s);
        else await port(d, s);
      }
    }
  } catch (e) {
    finish({ end: "failed", reason: (e as Error).message });
  }
  let kept: PortingOutcome["kept"] = [];
  let end: End = { end: "failed", reason: "" };
  try {
    while (inFlight.size) await Promise.all(inFlight.values());
    kept = await deps.worker
      .close()
      .catch((e) => [{ path: "worktrees", why: (e as Error).message }]);
  } finally {
    const why = String((signal.reason as Error)?.message ?? signal.reason);
    end = ending ?? { end: "paused", why: "stopped", reason: why };
    // `questions`: what it leaves open, so the run waits on those and not on whatever is open later.
    emitEvent(dir, "porting-end", {
      ...{ id: loopId, ...end, reason: brief(end.reason, 600) },
      questions: openIds(),
    });
    releaseLock(lock, rec.token);
    await ledger?.close();
  }
  return over(end, kept);
}

/** One gate's exit on a commit; null = it printed none, so nobody can say. */
interface GateRun {
  gate: string;
  exit: number | null;
}
/** `conventions.gates`, the commands that are on record. */
const gatesOf = (state: Json): string[] =>
  ((state.conventions?.gates ?? []) as unknown[]).filter(
    (c): c is string => typeof c === "string" && !!c.trim(),
  );
/**
 * Each gate in a shell of its own, its output then a line with its exit. The line carries a nonce the gate
 * cannot know, so nothing a gate prints passes for an exit. Every exit again on a last line: a container gives
 * back only the tail of the output, and later gates can print enough to cut the first one's line.
 */
export const gateScript = (gates: string[], nonce: string): string =>
  // The newline first: output that does not end in one would swallow the line.
  [
    ...gates.map(
      (c, i) => `(${c}\n) 2>&1\ns=$?; e${i}=$s; printf '\\n%s %s %s\\n' ${nonce} ${i} "$s"`,
    ),
    `printf '\\n%s exits %s\\n' ${nonce} "${gates.map((_, i) => `$e${i}`).join(" ")}"`,
  ].join("\n");
/** What `gateScript` printed: each gate's exit and the output before it. A gate with no line is absent. */
export function readGates(
  output: string,
  gates: string[],
  nonce: string,
): Map<string, { exit: number; log: string }> {
  const out = new Map<string, { exit: number; log: string }>();
  let log: string[] = [];
  for (const line of output.split("\n")) {
    const all = new RegExp(`^${nonce} exits ((?:\\d+ )*\\d+)$`).exec(line);
    if (all?.[1]) {
      // The last line: each exit, whether its own line survived or not; a log cut away is empty.
      const exits = all[1].split(" ").map(Number);
      if (exits.length === gates.length)
        gates.forEach((gate, i) => {
          out.set(gate, { exit: exits[i] as number, log: out.get(gate)?.log ?? "" });
        });
      continue;
    }
    const m = new RegExp(`^${nonce} (\\d+) (\\d+)$`).exec(line);
    const gate = m ? gates[Number(m[1])] : undefined;
    if (!m || gate === undefined) {
      log.push(line);
      continue;
    }
    // Less the newline `gateScript` put before the line.
    out.set(gate, { exit: Number(m[2]), log: log.join("\n").replace(/\n$/, "") });
    log = [];
  }
  return out;
}

/** What the target's generator is run as on a landing (`Target.landing.generated`), with its package manager. */
interface Generate {
  command: string;
  files: string[];
}
/** The target's own files every port writes (#1078): read by its id, never named here. */
const landingOf = (s: PortingInput) =>
  getTarget(s.plan.target.name ?? s.state.target?.platform ?? "")?.landing;

const quoted = (a: string) => `'${a.replace(/'/g, `'\\''`)}'`;
/**
 * The generator, before the gates, so they judge what it wrote. 95 = it failed; 96 = it changed a tracked file the
 * target does not declare as generated, so the tree the gates judge would not be the one that lands. Compared with
 * what was changed before it ran: an install may rewrite a lockfile, as it does for every check.
 */
const generateScript = (g: Generate, nonce: string): string => {
  const others = `git diff --name-only -- . ${g.files.map((f) => quoted(`:(exclude)${f}`)).join(" ")}`;
  return [
    `b=$(${others})`,
    `(${g.command}\n) 2>&1 || { s=$?; printf '\\n%s generator %s\\n' ${nonce} "$s"; exit 95; }`,
    `a=$(${others})`,
    `[ "$a" = "$b" ] || { printf '\\n%s changed\\n%s\\n' ${nonce} "$a"; exit 96; }`,
  ].join("\n");
};
/**
 * Each generated file, last, one line each, base64: a container gives back only the tail of the output, so the
 * gates' logs cannot push it out. One the output lost is a missing line, which is no landing, never a stale file.
 */
const printFiles = (files: string[], nonce: string): string =>
  files
    .map(
      (f, i) =>
        `if [ -f ${quoted(f)} ]; then printf '\\n%s file ${i} ' ${nonce}; base64 < ${quoted(f)} | tr -d '\\n'; printf '\\n'; else printf '\\n%s none ${i}\\n' ${nonce}; fi`,
    )
    .join("\n");
function readFiles(
  output: string,
  files: string[],
  nonce: string,
): { put: Record<string, Buffer>; none: string[] } | { error: string } {
  const put: Record<string, Buffer> = {};
  const none = new Set<string>();
  for (const line of output.split("\n")) {
    const m = new RegExp(`^${nonce} (file|none) (\\d+)(?: ([A-Za-z0-9+/=]*))?$`).exec(line);
    const f = m ? files[Number(m[2])] : undefined;
    if (!m || f === undefined) continue;
    if (m[1] === "none") none.add(f);
    else put[f] = Buffer.from(m[3] ?? "", "base64");
  }
  const lost = files.filter((f) => !(f in put) && !none.has(f));
  if (lost.length)
    return { error: `the generated ${lost.join(", ")} did not come back in the check's output` };
  return { put, none: [...none] };
}
function generatorRefusal(g: Generate, output: string, exit: number): string {
  const tail = output.slice(-1_200);
  return exit === 95
    ? `the target's generator \`${g.command}\` failed on the merged tree, so its generated ${g.files.join(", ")} cannot be made: ${tail}`
    : `the target's generator \`${g.command}\` changed files it does not declare, so the tree the gates judge would not be the one that lands: ${tail}`;
}

const room = (dir: string) => {
  const max = readJson<Json>(join(dir, "migration.json"))?.budget?.maxParallel;
  return capacityExitCode(machineCapacity(dir, max)) === 0;
};
const text = (v: unknown) => (typeof v === "string" && v ? v : undefined);

// ---- what a porter is told ----------------------------------------------------------------------------

/** How the last attempts at a component ended. */
const refusals = (s: PortingInput, component: string) =>
  s.runs
    .filter(
      (r) =>
        (r.component === component && /^(failed|rejected|conflict)$/.test(r.outcome ?? "")) ||
        // The reviewer of the batch sent it back: what it said is what the porter fixes.
        (r.step === "review" && r.sent?.includes(component)),
    )
    .slice(-2);

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** The plan's pages that show any of `components`: the pages whose loop QA judges them in. */
export function pagesOf(s: Pick<PortingInput, "plan">, components: string[]): string[] {
  const names = new Set(
    s.plan.components
      .filter((c) => components.some((n) => key(n) === key(c.name)))
      .flatMap((c) => [c.name, c.liveName ?? c.name].map(key)),
  );
  return s.plan.pages
    .filter((p) => p.components?.some((c) => names.has(key(c))))
    .map((p) => p.path);
}

/** What the page loop gives a card's reviewer (`promptFor`), for the batch's PR. */
export function reviewPrompt(
  dir: string,
  s: PortingInput,
  b: NonNullable<PortingInput["batch"]>,
  d: { sha: string; attempt: number },
): string {
  const { state, plan } = s;
  const facts: Record<string, unknown> = {
    target_dir: "the current directory",
    plan_path: join(dir, "migration-plan.json"),
    plan_dir: dir,
    source_dir: s.sourceDir,
    prod_url: state.source?.prodUrl ?? plan.url,
    pages: pagesOf(s, b.landed).join(", ") || undefined,
    routes_file: existsSync(join(dir, "routes.json")) ? join(dir, "routes.json") : undefined,
    pr_number: b.pr,
    repo: state.target?.repo,
    head: d.sha,
    base_branch: state.target?.branch,
    branch: b.branch,
    components: b.landed.join(", ") || undefined,
  };
  return [
    `target: porting batch ${b.id}`,
    "",
    "## Task brief",
    skillPart("dispatch", "review-batch", { head: d.sha.slice(0, 8), attempt: d.attempt }),
    ...Object.entries(facts).flatMap(([k, v]) =>
      v === undefined || v === null ? [] : [`${k}: ${v}`],
    ),
    "",
    `Conventions (target repo): ${JSON.stringify(state.conventions?.rules ?? [])}`,
    `Gates (target repo): ${JSON.stringify(state.conventions?.gates ?? [])}`,
    `The branch already has PR ${b.pr}: do not open another one.`,
  ].join("\n");
}

export function porterPrompt(
  dir: string,
  targetDir: string,
  s: PortingInput,
  d: {
    component: string;
    attempt: number;
    branch: string;
    batch: string;
    /** Its own preview (`preview-run.ts`); absent = nothing serves one, or the run measures without the self check. */
    preview?: { url: string; key: string };
    /** The files made for it (`port-facts.ts`): absent = not made for this prompt. */
    facts?: PortFacts;
    /** The target repository at the commit it starts from (`repo-digest.ts`): absent = not made for this prompt. */
    repo?: { line: string; digest?: RepoDigest };
    /** The target's bench route at the batch's head, there for every port; absent = none, or not read. */
    bench?: string;
  },
): string {
  const { plan, state, sourceDir } = s;
  const row = plan.components.find((c) => c.name === d.component);
  const files = s.components.find((c) => c.name === d.component)?.files ?? [];
  if (!row) throw new Error(`the plan has no component ${d.component}`);
  const target = plan.target.name ?? state.target?.platform ?? null;
  const project = join(dir, plan.source.project?.file ?? "source-project.json");
  const detail = files.length
    ? readJson<SourceProject>(project)?.components?.[row.name]
    : undefined;
  const names = [row.name, ...(row.liveName ? [row.liveName] : [])];
  const pages = plan.pages.filter((p) =>
    p.components?.some((c) => names.some((n) => key(n) === key(c))),
  );
  // Only the pages it is measured on have to be in the recording.
  const paths = pages.slice(0, 1).map((p) => p.path);
  const kit = agentKitRoot();
  const captured = captureOf(dir, row);
  const varies = paths[0] ? productionVaries(goldenDir(dir, paths), paths[0]) : null;
  const references = [
    target && `skills/target-${getTarget(target)?.id ?? target}/SKILL.md`,
    `skills/source-${state.source?.kind ?? plan.source.kind}/SKILL.md`,
    // A live-only run has no `skills/source-live-only`: what the live site is (scout's `liveKind`, `vtex-io`) is the
    // playbook of what a port from it silently drops.
    state.source?.kind === "live-only" && `skills/source-${state.source?.liveKind}/SKILL.md`,
  ].filter((p) => p && existsSync(join(kit, p)));
  const facts: Record<string, unknown> = {
    component: JSON.stringify(row),
    source_dir: files.length ? sourceDir : "none: build it from the capture and the live page",
    source_files: files.join(", ") || undefined,
    source_project: detail ? project : undefined,
    token_files: files.length && sourceDir ? findTokenFiles(sourceDir).join(", ") : undefined,
    capture: captured?.file,
    prod_url: state.source?.prodUrl ?? plan.url,
    pages: pages.map((p) => p.path).join(", ") || "every page",
    // Only a scope that is there: the route rules of its file are dropped without one (`agent-brief.ts`).
    routes_file: existsSync(join(dir, "routes.json")) ? join(dir, "routes.json") : undefined,
    target: JSON.stringify({ name: target, dir: "the current directory" }),
    target_file: targetFile(targetDir, target, row) ?? "where the target's conventions put it",
    // A store nobody gave us the account of: its public APIs are where product, listing, search and cart come from.
    commerce: liveVtexCommerce(dir, state, target),
    branch: d.branch,
    batch_branch: d.batch,
    ...sectionFacts(dir, plan, row),
    content_block: contentBlock(state, target, row, targetFile(targetDir, target, row), pages),
    // The app it comes from (#1067): a reused third party is integrated, never rebuilt from its markup.
    app: appFacts(dir, row, captured?.file),
    cand_url: d.preview?.url,
    preview_key: d.preview?.key,
    golden_dir: goldenDir(dir, paths),
    // Where production differs from itself on the page it is measured on (#908).
    production_varies: varies?.fact,
    // What opens from it (a drawer, a minicart): captured closed it is a shell, so the open capture rides beside it.
    open_states: openStatesFact(row),
    bench_route: d.bench,
  };
  const before = refusals(s, d.component);
  return [
    `target: component=${JSON.stringify(d.component)}`,
    "",
    "## Task brief",
    `Why now: it is pending in the plan. Attempt ${d.attempt}.`,
    ...(references.length ? [`References: ${references.join(", ")}`] : []),
    ...Object.entries(facts).flatMap(([k, v]) => (v ? [`${k}: ${v}`] : [])),
    ...(d.facts ? factsLines(d.facts) : []),
    ...(d.repo ? [d.repo.line] : []),
    ...(detail?.propsBlock ? ["", "Its props in the source:", detail.propsBlock] : []),
    ...(before.length
      ? ["", "What came back from the last attempts:", ...before.map((r) => `- ${r.reason}`)]
      : []),
    "",
    `Conventions (target repo): ${JSON.stringify(state.conventions?.rules ?? [])}`,
    `Gates (target repo): ${JSON.stringify(state.conventions?.gates ?? [])}`,
    ...sourceRules(state, plan, [row]),
    ...(varies?.part ?? []),
    // Shared by the whole site (its header), it is where the page's own events are pushed: it gets every kind of page.
    ...pageEvents(dir, row.scope === "global" ? plan.pages : pages),
    "",
    skillPart("dispatch", "porting", { batch: d.batch }),
    "",
    selfCheckBrief({
      ...{ agent: "porter", on: selfCheckOn(state), preview: d.preview, planDir: dir },
      ...{ goldenDir: goldenDir(dir, paths), prodUrl: state.source?.prodUrl ?? plan.url },
      recording: goldenPending(dir),
      ...{ component: row.name, selector: row.selector, opens: row.opens?.length },
      pages: pages.map((p) => ({ path: p.path, kind: p.kind })),
      interactions: captured?.interactions,
      benchRoute: d.repo?.digest ? d.repo.digest.benchRoute : undefined,
    }),
  ].join("\n");
}

/**
 * The facts of a component's port (`port-facts.ts`), from the same page, recording and capture its brief names.
 * Made before the porter starts, so the minutes it used to spend rebuilding them are spent once, here, by code.
 */
async function factsFor(
  dir: string,
  s: PortingInput,
  component: string,
  make: (i: PortFactsInput) => Promise<PortFacts> = portFacts,
): Promise<PortFacts | undefined> {
  const row = s.plan.components.find((c) => c.name === component);
  if (!row) return undefined;
  const names = [row.name, ...(row.liveName ? [row.liveName] : [])];
  const page = s.plan.pages.find((p) =>
    p.components?.some((c) => names.some((n) => key(n) === key(c))),
  )?.path;
  const facts = await make({
    ...{ dir, component: row.name, selector: row.selector ?? undefined, page },
    ...{
      captureFile: captureOf(dir, row)?.file,
      goldenDir: page ? goldenDir(dir, [page]) : undefined,
    },
    prodUrl: s.state.source?.prodUrl ?? s.plan.url,
  });
  // What opens from it, shown from the recording (offline, made fresh each time: it reads only files on disk).
  const opens = row.opens?.map((o) => o.id) ?? [];
  return opens.length ? withOpenings(facts, dir, join(dir, "golden"), opens) : facts;
}

/**
 * What a port of the content's section keys is told (`section-keys.ts`): the key it registers, the props the
 * decofiles carry under it, and the rows it ports with it. Nothing when the keys were not decided for this run.
 */
function sectionFacts(
  dir: string,
  plan: MigrationPlan,
  row: PlanComponent,
): Record<string, string> {
  const keys = row.sectionKeys;
  if (!keys) return {};
  if (!keys.length)
    return {
      section_keys:
        "none: no section of the content maps this component. Keep its own name; no page's decofile names it yet",
    };
  const props = readEvents(dir)
    .filter((e) => e.type === "section-keys")
    .at(-1)?.props as Record<string, string[]> | undefined;
  const files = keys.map((k) => `src/components/sections/${sectionName(k)}.tsx`);
  const also = [...folded(plan)].filter(([, by]) => by.includes(row.name)).map(([n]) => n);
  return {
    register_as: keys.join(", "),
    section_keys: `${keys.map((k, i) => `${k} (${files[i]})`).join(", ")}: the exact key in .deco/index.ts and SECTIONS, the one the pages' decofiles name. Under another name the page renders without it`,
    content_props: JSON.stringify(Object.fromEntries(keys.map((k) => [k, props?.[k] ?? []]))),
    ...(also.length
      ? { also_ports: `${also.join(", ")}: the same section key, ported once, here` }
      : {}),
  };
}

/**
 * Where a port of a live-only run saves its content, when the hub composes the pages from it (`content-compose.ts`):
 * the block's name, and the slug of each page it is on, so that both sides spell them the same. Undefined elsewhere,
 * and where the section keys were decided: there the content step writes the content itself.
 */
function contentBlock(
  state: Json,
  target: string | null,
  row: PlanComponent,
  file: string | null,
  pages: Array<{ path: string; kind: string }>,
): string | undefined {
  if (state.source?.confirmed !== "live-only" || row.sectionKeys || !file) return undefined;
  if (!target || getTarget(target)?.liveContent !== "decofiles") return undefined;
  const name = `.deco/blocks/${sectionBase(file)}`;
  const slugs = [...new Set(pages.map((p) => `${routeOf(p)} = ${pageSlug(routeOf(p))}`))];
  const other =
    row.scope !== "global" && slugs.length > 1
      ? `; for a page whose content differs from it, ${name}-<page slug>.json (page slugs: ${slugs.join(", ")})`
      : "";
  return `${name}.json${other}. Never create or edit a pages-*.json: the hub composes the pages from these`;
}

/** Every name a row is known by, to find its section in the inventory. */
const namesOf = (row: PlanComponent): string[] =>
  [row.name, row.liveType, row.liveName, ...(row.aliases ?? [])].filter(
    (x): x is string => typeof x === "string",
  );

/** The markup in a row's capture file (`captureOf`); empty when there is none. */
const htmlOf = (captured: string | undefined) =>
  String(readJson<{ html?: unknown }>(captured ?? "")?.html ?? "");

/**
 * The `app:` line of a brief: the apps the component's section comes from, with their decisions. `captured`: the
 * row's capture (`captureOf`), whose markup names the app when no name of the row is a section of the inventory.
 */
function appFacts(dir: string, row: PlanComponent, captured?: string): string | undefined {
  const inv = loadInventory(dir);
  if (!inv) return undefined;
  const view = appsView(dir, inv);
  const named = appsOfComponent(view, inv, namesOf(row));
  const apps = named.length ? named : appsByHandles(view, htmlOf(captured));
  return apps.length ? apps.map((a) => appBrief(a.app, a.nested)).join(" ") : undefined;
}

/**
 * The commerce line of a port's brief on a live-only VTEX IO run into a target that reads the store's account
 * (`bootstrap.account` of its adapter): undefined elsewhere, and when no account was found, which the template step
 * already said.
 */
function liveVtexCommerce(dir: string, state: Json, target: string | null): string | undefined {
  if (state.source?.confirmed !== "live-only" || state.source?.liveKind !== "vtex-io")
    return undefined;
  if (!target || !getTarget(target)?.bootstrap?.account) return undefined;
  const found = vtexAccountOf(dir, state);
  return found ? commerceBrief(found) : undefined;
}

/**
 * Porting with everything it runs on, for the run loop, the hub and the CLI: the same options as
 * `runPageLoopIn` (`commands/loop-page.ts`). `git` puts its pushes and its PR on the organization's GitHub.
 */
export function runPortingIn(
  dirIn: string,
  o: Pick<LocalWorkerOptions, "credential" | "tools" | "approvals"> & {
    git?: () => GitAccess;
    signal: AbortSignal;
  },
): Promise<PortingOutcome> {
  const dir = resolve(dirIn);
  const repoDir = dirname(dir);
  const repo = readJson<Json>(join(dir, "migration.json"))?.target?.repo;
  const { credential, tools, approvals } = o;
  return withGitAccess(o.git, async () =>
    runPorting(
      { dir, signal: o.signal },
      {
        worker: await bindWorker({ dir, repoDir, credential, tools, approvals }),
        github: portingGitHub(repoDir, repo),
        merger: ghMerger((args) => ghCall(args, repoDir, 60_000)),
        repoDir,
        facts: (i) => portFactsApart(i, parityProcess(dir), o.signal),
      },
    ),
  );
}

// ---- the real GitHub ----------------------------------------------------------------------------------

export function portingGitHub(repoDir: string, repo?: string): PortingGitHub {
  const at = repo ? ["--repo", repo] : [];
  return {
    find: async (branch) => {
      const args = ["pr", "list", ...at, "--head", branch, "--state", "all", "--limit", "1"];
      const json = ["--json", "number,state,headRefOid"];
      const [pr] = JSON.parse(await ghCall([...args, ...json], repoDir, 30_000));
      return pr ? { pr: pr.number, state: pr.state.toLowerCase(), head: pr.headRefOid } : null;
    },
    open: async ({ branch, base, title, body }) => {
      const args = ["pr", "create", ...at, "--head", branch, "--base", base];
      const url = await ghCall([...args, "--title", title, "--body", body], repoDir, 60_000);
      const pr = Number(/\/pull\/(\d+)/.exec(url)?.[1]);
      if (!pr) throw new Error(`gh did not say which PR it opened: ${url.slice(0, 200)}`);
      return pr;
    },
  };
}
