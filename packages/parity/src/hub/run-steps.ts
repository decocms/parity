/**
 * The run loop's steps, bound to one migration and the organization's credentials, for its two callers
 * (`parity loop run --run` and the hub's start). One place, so a credential one of them forgot to pass is not
 * quietly the machine's login for that step.
 */
import { emitEvent } from "../events.ts";
import type { OrgCredential, OrgTools } from "../server/hub-accounts.ts";
import type { ApprovalVerifier } from "./approval-seal.ts";
import { runConventions } from "./conventions.ts";
import { runDiscovery } from "./discovery.ts";
import { runNavStrategy } from "./nav-strategy.ts";
import { type GitAccess, gitChildEnv, withGitAccess } from "./org-git.ts";
import { parityProcess } from "./page-loop.ts";
import { runPlan } from "./plan-step.ts";
import type { RunLoopDeps } from "./run-loop.ts";
import { STEP_ENDS, type StepId } from "./run-router.ts";
import { runTargetRepo, targetPreflight } from "./target-repo.ts";
import { runTemplateBootstrap } from "./template-bootstrap.ts";

export interface RunAccess {
  credential?: () => OrgCredential;
  tools?: (agent: string) => OrgTools;
  /** The organization's GitHub for every `git` and `gh` of a step (org-git.ts). Absent = the machine's. */
  git?: () => GitAccess;
  approvals?: ApprovalVerifier;
}

export function runSteps(dir: string, a: RunAccess): Pick<RunLoopDeps, "steps" | "preflight"> {
  /**
   * The environment of a step's `git` and `gh`, or the step's end as a failure: an organization with no GitHub
   * credential fails the step with the reason, which the router counts, and never falls back to the machine's.
   */
  const withEnv = (step: StepId, f: (env: NodeJS.ProcessEnv) => Promise<unknown>) =>
    withGitAccess(a.git, async () => {
      let env: NodeJS.ProcessEnv;
      try {
        env = gitChildEnv(process.env);
      } catch (e) {
        emitEvent(dir, STEP_ENDS[step].event, { status: "failed", reason: (e as Error).message });
        return;
      }
      return f(env);
    });
  return {
    steps: {
      discovery: (signal) =>
        runDiscovery({
          dir,
          credential: a.credential,
          tools: a.tools,
          approvals: a.approvals,
          signal,
        }),
      plan: (signal) =>
        withGitAccess(a.git, () =>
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
