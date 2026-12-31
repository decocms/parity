/**
 * The run loop's steps, bound to one migration and the organization's credentials, for its two callers
 * (`parity loop run --run` and the hub's start). One place, so a credential one of them forgot to pass is not
 * quietly the machine's login for that step.
 */
import { randomUUID } from "node:crypto";
import { dirname, join } from "node:path";
import { emitEvent } from "../events.ts";
import { parkQuestion, readQuestions } from "../questions.ts";
import type { OrgCredential, OrgTools } from "../server/hub-accounts.ts";
import type { ApprovalVerifier } from "./approval-seal.ts";
import { bindWorker } from "./container-worker.ts";
import { cmsProcess, runContent } from "./content.ts";
import { runConventions } from "./conventions.ts";
import { readEvents, readJson } from "./data.ts";
import { runDiscovery } from "./discovery.ts";
import { PERF_BRANCH, runPerfOptimization } from "./go-live-perf.ts";
import { runGoLiveSources } from "./go-live-sources.ts";
import { runGoLive } from "./go-live.ts";
import { runNavStrategy } from "./nav-strategy.ts";
import {
  type GitAccess,
  NoGitAccess,
  REFUSED,
  gitAccessError,
  gitChildEnv,
  inGitScope,
  withGitAccess,
} from "./org-git.ts";
import { github, parityProcess } from "./page-loop.ts";
import { runPlan } from "./plan-step.ts";
import { type PortingOutcome, runPortingIn } from "./porting.ts";
import { verifyRound } from "./round-hunt.ts";
import { verifyKey } from "./round-verify.ts";
import type { RunLoopDeps } from "./run-loop.ts";
import { STEP_ENDS, type StepId } from "./run-router.ts";
import { runScaffold } from "./scaffold.ts";
import { runTargetRepo, targetPreflight } from "./target-repo.ts";
import { runTemplateBootstrap } from "./template-bootstrap.ts";
import { runTranspile } from "./transpile.ts";
import type { Worker } from "./worker.ts";
import { runWorkflows } from "./workflows.ts";

export interface RunAccess {
  credential?: () => OrgCredential;
  tools?: (agent: string) => OrgTools;
  /** The organization's GitHub for every `git` and `gh` of a step (org-git.ts). Absent = the machine's. */
  git?: () => GitAccess;
  approvals?: ApprovalVerifier;
}

export function runSteps(dir: string, a: RunAccess): Pick<RunLoopDeps, "steps" | "preflight"> {
  /**
   * A step of `STEP_ENDS` in the organization's GitHub scope. With no credential to use, before it starts or (for a
   * step whose end is what `gh` and git said, `refusals`) once GitHub refused the one it had, it ends waiting on one question that names what is missing: a retry cannot
   * mend either, and two failures in a row would only ask the same thing later and less clearly.
   */
  const guarded = (step: StepId, f: () => Promise<unknown>, o: { refusals?: boolean } = {}) =>
    withGitAccess(a.git, async () => {
      const missing = gitAccessError();
      if (missing) return waitForGitHub(dir, step, missing);
      const ends = () => readEvents(dir).filter((e) => e.type === STEP_ENDS[step].event);
      const before = ends().length;
      await f();
      // This try's own end only: an older refusal was already asked about, and answered.
      const refused =
        o.refusals && inGitScope() && ends().length > before && refusedBy(ends().at(-1));
      if (refused) waitForGitHub(dir, step, `GitHub refused it: ${refused}`);
    });
  /**
   * The environment of a step's `git` and `gh`: an organization with no GitHub credential parks the question
   * above, and never falls back to the machine's.
   */
  const withEnv = (step: StepId, f: (env: NodeJS.ProcessEnv) => Promise<unknown>) =>
    guarded(
      step,
      async () => {
        let env: NodeJS.ProcessEnv;
        try {
          env = gitChildEnv(process.env);
        } catch (e) {
          if (e instanceof NoGitAccess) return waitForGitHub(dir, step, e.message);
          emitEvent(dir, STEP_ENDS[step].event, { status: "failed", reason: (e as Error).message });
          return;
        }
        return f(env);
      },
      { refusals: true },
    );
  return {
    steps: {
      discovery: (signal) =>
        guarded("discovery", () =>
          runDiscovery({
            dir,
            credential: a.credential,
            tools: a.tools,
            approvals: a.approvals,
            signal,
          }),
        ),
      plan: (signal) =>
        guarded("plan", () =>
          runPlan({ dir, signal }, { parity: parityProcess(dir, a.credential) }),
        ),
      "target-repo": (signal) =>
        withEnv("target-repo", (env) => runTargetRepo({ dir, signal }, { env })),
      template: (signal) =>
        withEnv("template", (env) => runTemplateBootstrap({ dir, signal }, { env })),
      conventions: (signal) =>
        withEnv("conventions", (env) =>
          runConventions(
            { dir, credential: a.credential, tools: a.tools, approvals: a.approvals, signal },
            { env },
          ),
        ),
      "nav-strategy": (signal) =>
        withEnv("nav-strategy", (env) =>
          runNavStrategy(
            { dir, credential: a.credential, tools: a.tools, approvals: a.approvals, signal },
            { env, parity: parityProcess(dir, a.credential) },
          ),
        ),
      content: (signal) =>
        withEnv("content", (env) =>
          runContent(
            { dir, credential: a.credential, tools: a.tools, approvals: a.approvals, signal },
            { env, cms: cmsProcess(dir, a.tools) },
          ),
        ),
      porting: (signal) =>
        withGitAccess(a.git, () =>
          recorded(dir, () =>
            runPortingIn(dir, {
              credential: a.credential,
              tools: a.tools,
              approvals: a.approvals,
              git: a.git,
              signal,
            }),
          ),
        ),
      verification: (signal) =>
        withGitAccess(a.git, async () => {
          // Its start is the run's record of a try: one with no end of its own was killed, never a pass.
          const s = readJson<{ round?: unknown; activeMilestone?: unknown }>(
            join(dir, "migration.json"),
          );
          const m = typeof s?.activeMilestone === "string" ? s.activeMilestone : null;
          const key = verifyKey(Number(s?.round) || 0, m);
          emitEvent(dir, "verify-round-start", { key });
          try {
            await verifyRound(
              { dir, credential: a.credential, tools: a.tools, approvals: a.approvals, signal },
              { parity: parityProcess(dir, a.credential) },
            );
          } catch (e) {
            emitEvent(dir, "verify-round-end", { key, reason: (e as Error).message });
          }
        }),
      workflows: (signal) =>
        withEnv("workflows", (env) =>
          runWorkflows(
            { dir, credential: a.credential, tools: a.tools, approvals: a.approvals, signal },
            { env },
          ),
        ),
      transpile: (signal) => withEnv("transpile", (env) => runTranspile({ dir, signal }, { env })),
      scaffold: (signal) =>
        withEnv("scaffold", (env) =>
          runScaffold(
            { dir, credential: a.credential, tools: a.tools, approvals: a.approvals, signal },
            { env },
          ),
        ),
      // The go-live, in the order the router asks for it. Each writes its own end; what throws is written as one
      // here, so the router counts it instead of deciding the same try again on the same record.
      "go-live-sources": (signal) =>
        withGitAccess(a.git, async () => {
          const s = readJson<{ round?: unknown }>(join(dir, "migration.json"));
          const key = `g${Number(s?.round) || 0}`;
          emitEvent(dir, "golive-sources-start", { key });
          try {
            await runGoLiveSources({ dir, signal }, { parity: parityProcess(dir, a.credential) });
          } catch (e) {
            emitEvent(dir, "golive-sources-error", { key, reason: (e as Error).message });
          }
        }),
      "perf-optimization": (signal) =>
        withGitAccess(a.git, async () => {
          const held = (e: unknown) =>
            emitEvent(dir, "perf-opt-end", {
              ...{ status: "inconclusive", reason: (e as Error).message },
              ...{ kept: false, branch: PERF_BRANCH },
            });
          const target = dirname(dir);
          const repo = readJson<{ target?: { repo?: string } }>(join(dir, "migration.json"))?.target
            ?.repo;
          // The page loop's worker and GitHub: perf-optimizer is dispatched as a page's writer is.
          let worker: Worker | undefined;
          try {
            worker = await bindWorker({
              ...{ dir, repoDir: target },
              ...{ credential: a.credential, tools: a.tools, approvals: a.approvals },
            });
            await runPerfOptimization(
              { dir, signal },
              {
                ...{ parity: parityProcess(dir, a.credential), worker },
                ...{ github: github(dir, target, repo), env: gitChildEnv(process.env) },
              },
            );
          } catch (e) {
            held(e);
          } finally {
            await worker?.close().catch(() => {});
          }
        }),
      "go-live": (signal) =>
        withGitAccess(a.git, async () => {
          try {
            await runGoLive(
              { dir, signal },
              { parity: parityProcess(dir, a.credential), env: gitChildEnv(process.env) },
            );
          } catch (e) {
            emitEvent(dir, "golive-end", {
              ...{ status: "failed", reason: (e as Error).message },
              ...{ failing: [], unknown: [], questions: [] },
            });
          }
        }),
    },
    preflight: (signal) =>
      withGitAccess(a.git, async () => {
        try {
          return await targetPreflight({ dir, signal }, { env: gitChildEnv(process.env) });
        } catch (e) {
          return (e as Error).message;
        }
      }),
  };
}

/**
 * Porting returns before its loop writes a record when its contract gate or its lock refuses, and throws when
 * the organization's GitHub cannot be had: either is written as its end here, so the router counts it as a
 * failure instead of deciding the same porting again on the same record. In a signed-in organization's scope, an
 * end for want of GitHub (none, or refused) waits on the question `waitForGitHub` parks instead.
 */
async function recorded(dir: string, f: () => Promise<PortingOutcome>): Promise<void> {
  const ends = () => readEvents(dir).filter((e) => e.type === "porting-end");
  const before = ends().length;
  const missing = gitAccessError();
  let out: Pick<PortingOutcome, "end" | "why" | "reason">;
  if (missing) out = { end: "failed", reason: missing };
  else
    try {
      out = await f();
    } catch (e) {
      out = { end: "failed", reason: (e as Error).message };
    }
  const own = ends().length > before ? ends().at(-1) : undefined;
  const reason = String(own ? (own.reason ?? "") : (out.reason ?? ""));
  const failed = (own ? own.end : out.end) === "failed";
  if (failed && inGitScope() && (missing || gitAccessError() || REFUSED.test(reason))) {
    const why = gitAccessError() ?? (missing || `GitHub refused it: ${clip(reason)}`);
    const question = waitForGitHub(dir, "porting", why);
    const id = `porting-${randomUUID()}`;
    emitEvent(dir, "porting-start", { id });
    emitEvent(dir, "porting-end", { id, end: "waiting", reason: why, questions: [question] });
    return;
  }
  if (own) return;
  const id = `porting-${randomUUID()}`;
  emitEvent(dir, "porting-start", { id });
  emitEvent(dir, "porting-end", { id, end: out.end, why: out.why, reason: out.reason });
}

/** What every step for want of GitHub waits on: one question, open until a person answers it. */
const GITHUB_BLOCKS = "run: github credential";
const clip = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 300);

/**
 * Parks the question (or finds the one still open) and, for a step of `STEP_ENDS`, ends it waiting on it. Its id.
 * The reason comes from the credential store or from what `gh`/git printed, neither of which holds the token.
 */
function waitForGitHub(dir: string, step: StepId | "porting", why: string): string {
  const open = readQuestions(dir).find((q) => q.status === "open" && q.blocks === GITHUB_BLOCKS);
  const parked = open
    ? null
    : parkQuestion(dir, {
        kind: "hard-stop",
        phase: "run",
        step,
        blocks: GITHUB_BLOCKS,
        applied: "blocked",
        options: ["retry"],
        question: `The organization's GitHub credential cannot be used, so ${step} cannot reach the repository: ${clip(why)}. An admin of the organization adds or replaces it in Configurações › Credenciais › GitHub; then answer "retry". The run never uses the machine's own GitHub login instead.`,
      });
  const id = open?.id ?? (parked?.ok ? parked.value.id : undefined);
  if (step !== "porting")
    emitEvent(dir, STEP_ENDS[step].event, {
      status: "waiting",
      reason: `no usable GitHub credential: ${clip(why)}`,
      ...(id ? { question: id } : {}),
    });
  return id ?? "";
}

/** What a step's end said when it failed on GitHub refusing its token, or null. */
function refusedBy(end: Record<string, unknown> | undefined): string | null {
  const reason = typeof end?.reason === "string" ? end.reason : "";
  return end?.status === "failed" && REFUSED.test(reason) ? clip(reason) : null;
}
