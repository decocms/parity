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
import { inStep, stepProgress } from "../step-progress.ts";
import type { ApprovalVerifier } from "./approval-seal.ts";
import { catalogProcess, runCatalog } from "./catalog.ts";
import { runClientNotes } from "./client-notes.ts";
import { bindWorker } from "./container-worker.ts";
import { cmsProcess, runContent } from "./content.ts";
import { runConventions } from "./conventions.ts";
import { readEvents, readJson } from "./data.ts";
import { runDiscovery } from "./discovery.ts";
import { runDriftNow } from "./drift-now.ts";
import { runFrameworkUpgrade } from "./framework-upgrade.ts";
import { PERF_BRANCH, runPerfOptimization } from "./go-live-perf.ts";
import { runGoLiveSources } from "./go-live-sources.ts";
import { runGoLive } from "./go-live.ts";
import { runGolden } from "./golden-step.ts";
import { runInventory } from "./inventory-step.ts";
import { runNavStrategy } from "./nav-strategy.ts";
import { runBaseline, runFinalMeasure } from "./optimize.ts";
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
import { GITHUB_BLOCKS, type RunStep, STEP_ENDS, type StepId } from "./run-router.ts";
import { runScaffold } from "./scaffold.ts";
import { runTargetRepo, targetPreflight } from "./target-repo.ts";
import { runTemplateBootstrap } from "./template-bootstrap.ts";
import { runTranspile } from "./transpile.ts";
import { type Worker, runProcess } from "./worker.ts";
import { runWorkflows } from "./workflows.ts";

export interface RunAccess {
  credential?: () => OrgCredential;
  tools?: (agent: string) => OrgTools;
  /** The organization's GitHub for every `git` and `gh` of a step (org-git.ts). Absent = the machine's. */
  git?: () => GitAccess;
  approvals?: ApprovalVerifier;
}

/**
 * The events a step ends a try with. The verification and the go-live write their own shapes (their `-start` is no
 * end); the router reads a wait for those from the open question itself (`run-router.ts`, `github`).
 */
export const ENDS: Record<Exclude<RunStep, "porting">, readonly string[]> = {
  ...(Object.fromEntries(Object.entries(STEP_ENDS).map(([k, v]) => [k, [v.event]])) as Record<
    StepId,
    string[]
  >),
  verification: ["verify-round-end"],
  "go-live-sources": ["golive-sources-end", "golive-sources-error"],
  "drift-now": ["drift-now-end"],
  "perf-optimization": ["perf-opt-end"],
  "go-live": ["golive-end"],
};

/** A step's `git` and `gh`, each said while it runs, by its first words: the rest is flags and checkout paths. */
const saidRun: typeof runProcess = (argv, o) => {
  const words = argv.slice(argv[0] === "git" ? argv.indexOf("-C") + 2 : 1);
  const label = [argv[0], ...words.filter((w) => !/^-|=/.test(w)).slice(0, 2)].join(" ");
  stepProgress({ what: "command", label });
  return runProcess(argv, o);
};

export function runSteps(dir: string, a: RunAccess): Pick<RunLoopDeps, "steps" | "preflight"> {
  /**
   * A step in the organization's GitHub scope. With no credential to use, before it starts or (for a step whose end
   * is what `gh` and git said, `refusals`) once GitHub refused the one it had, it ends waiting on one question that
   * names what is missing: a retry cannot mend either, and two failures in a row would only ask the same thing later
   * and less clearly.
   */
  const guarded = (
    step: Exclude<RunStep, "porting">,
    f: () => Promise<unknown>,
    o: { refusals?: boolean } = {},
  ) =>
    withGitAccess(a.git, async () => {
      const missing = gitAccessError();
      if (missing) return waitForGitHub(dir, step, missing);
      const ends = () => readEvents(dir).filter((e) => ENDS[step].includes(e.type));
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
      // Production only, over plain HTTP: no GitHub, no model, so none of `guarded`'s credential questions.
      inventory: async (signal) => {
        try {
          await inStep(dir, "inventory", () => runInventory({ dir, signal }));
        } catch (e) {
          emitEvent(dir, STEP_ENDS.inventory.event, {
            status: "failed",
            reason: (e as Error).message,
          });
        }
      },
      plan: (signal) =>
        guarded("plan", () =>
          inStep(dir, "plan", () =>
            runPlan({ dir, signal }, { parity: parityProcess(dir, a.credential) }),
          ),
        ),
      // Production only, as the inventory: no GitHub and no model.
      golden: async (signal) => {
        try {
          await inStep(dir, "golden", () =>
            runGolden({ dir, signal }, { parity: parityProcess(dir, a.credential) }),
          );
        } catch (e) {
          emitEvent(dir, STEP_ENDS.golden.event, {
            status: "failed",
            reason: (e as Error).message,
          });
        }
      },
      // An optimize run's two measurements: production and previews over plain HTTP, no GitHub and no model.
      baseline: async (signal) => {
        try {
          await runBaseline({ dir, signal }, { parity: parityProcess(dir, a.credential) });
        } catch (e) {
          emitEvent(dir, STEP_ENDS.baseline.event, {
            status: "failed",
            reason: (e as Error).message,
          });
        }
      },
      "final-measure": async (signal) => {
        try {
          await runFinalMeasure({ dir, signal }, { parity: parityProcess(dir, a.credential) });
        } catch (e) {
          emitEvent(dir, STEP_ENDS["final-measure"].event, {
            status: "failed",
            reason: (e as Error).message,
          });
        }
      },
      "client-notes": (signal) =>
        guarded("client-notes", () =>
          runClientNotes({ dir, signal }, { parity: parityProcess(dir, a.credential) }),
        ),
      "target-repo": (signal) =>
        withEnv("target-repo", (env) =>
          inStep(dir, "target-repo", () => runTargetRepo({ dir, signal }, { env, run: saidRun })),
        ),
      template: (signal) =>
        withEnv("template", (env) =>
          inStep(dir, "template", () =>
            runTemplateBootstrap({ dir, signal }, { env, run: saidRun }),
          ),
        ),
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
      catalog: (signal) =>
        guarded("catalog", () =>
          runCatalog(
            { dir, credential: a.credential, tools: a.tools, approvals: a.approvals, signal },
            { catalog: catalogProcess(dir, a.tools) },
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
        guarded(
          "verification",
          async () => {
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
          },
          { refusals: true },
        ),
      workflows: (signal) =>
        withEnv("workflows", (env) =>
          runWorkflows(
            { dir, credential: a.credential, tools: a.tools, approvals: a.approvals, signal },
            { env },
          ),
        ),
      transpile: (signal) => withEnv("transpile", (env) => runTranspile({ dir, signal }, { env })),
      "framework-upgrade": (signal) =>
        withEnv("framework-upgrade", (env) => runFrameworkUpgrade({ dir, signal }, { env })),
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
        guarded(
          "go-live-sources",
          async () => {
            const s = readJson<{ round?: unknown }>(join(dir, "migration.json"));
            const key = `g${Number(s?.round) || 0}`;
            emitEvent(dir, "golive-sources-start", { key });
            try {
              await runGoLiveSources({ dir, signal }, { parity: parityProcess(dir, a.credential) });
            } catch (e) {
              emitEvent(dir, "golive-sources-error", { key, reason: (e as Error).message });
            }
          },
          { refusals: true },
        ),
      // An admin's ask, at the round boundary the router chose. Its end is written by it, a throw included.
      "drift-now": (signal) =>
        guarded("drift-now", () =>
          runDriftNow({ dir, signal }, { parity: parityProcess(dir, a.credential) }),
        ),
      "perf-optimization": (signal) =>
        guarded(
          "perf-optimization",
          async () => {
            const held = (e: unknown) =>
              emitEvent(dir, "perf-opt-end", {
                ...{ status: "inconclusive", reason: (e as Error).message },
                ...{ kept: false, branch: PERF_BRANCH },
              });
            const target = dirname(dir);
            const repo = readJson<{ target?: { repo?: string } }>(join(dir, "migration.json"))
              ?.target?.repo;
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
          },
          { refusals: true },
        ),
      "go-live": (signal) =>
        guarded(
          "go-live",
          async () => {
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
          },
          { refusals: true },
        ),
    },
    // No credential, or one GitHub refused, waits on the steps' one question and not on the preflight's own.
    preflight: (signal, what) =>
      withGitAccess(a.git, async () => {
        let why: string | null;
        try {
          why = await targetPreflight({ dir, signal }, { env: gitChildEnv(process.env) });
        } catch (e) {
          why = (e as Error).message;
        }
        const missing = gitAccessError();
        if (why && inGitScope() && (missing || REFUSED.test(why)))
          waitForGitHub(dir, what, missing ?? `GitHub refused it: ${clip(why)}`);
        return why;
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

const clip = (s: string) => s.replace(/\s+/g, " ").trim().slice(0, 300);

/**
 * Parks the question (or finds the one still open) and, for a step of `STEP_ENDS`, ends it waiting on it. Its id.
 * `step`: a run step, or `page <path>` from the preflight. The reason comes from the credential store or from what
 * `gh`/git printed, neither of which holds the token.
 */
function waitForGitHub(dir: string, step: string, why: string): string {
  const open = readQuestions(dir).find((q) => q.status === "open" && q.blocks === GITHUB_BLOCKS);
  const parked = open
    ? null
    : parkQuestion(dir, {
        code: "github-credential",
        cause: { step, reason: clip(why) },
        kind: "hard-stop",
        phase: "run",
        step,
        blocks: GITHUB_BLOCKS,
        applied: "blocked",
        options: ["retry"],
        question: `The organization's GitHub credential cannot be used, so ${step} cannot reach the repository: ${clip(why)}. An admin of the organization adds or replaces it in Configurações › Credenciais › GitHub; then answer "retry". The run never uses the machine's own GitHub login instead.`,
      });
  const id = open?.id ?? (parked?.ok ? parked.value.id : undefined);
  if (step in STEP_ENDS)
    emitEvent(dir, STEP_ENDS[step as StepId].event, {
      status: "waiting",
      reason: `no usable GitHub credential: ${clip(why)}`,
      ...(id ? { question: id } : {}),
    });
  return id ?? "";
}

/**
 * What a step's end said when it failed on GitHub refusing its token, or null. The verification's and the go-live
 * sources' error lines have no status, and an optimization that could not run ends `inconclusive`.
 */
function refusedBy(end: Record<string, unknown> | undefined): string | null {
  const reason = typeof end?.reason === "string" ? end.reason : "";
  const failed =
    end?.status === undefined || end.status === "failed" || end.status === "inconclusive";
  return end && failed && REFUSED.test(reason) ? clip(reason) : null;
}
