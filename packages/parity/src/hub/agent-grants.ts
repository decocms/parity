/**
 * What each agent of `agents/` is given besides its prompt and its tools: one place, so that widening an
 * agent's reach is a line somebody reviews. What it may DO with it is `dispatch-policy.ts`.
 */
import type { ToolKind } from "../server/org-tools.ts";

/**
 * The organization's credentials an agent's work cannot be done without (#909). All of them are required: a
 * dispatch with one missing does not start. The runner is not a reason to list one: it works in its caller's
 * process and has what the caller has.
 */
export const AGENT_CREDENTIALS: Record<string, readonly ToolKind[]> = {
  // They push the task's branch and open or update its PR.
  builder: ["github"],
  fallbacker: ["github"],
  fixer: ["github"],
  "perf-optimizer": ["github"],
  porter: ["github"],
  // They read the PR; security also commits its test to it.
  qa: ["github"],
  reviewer: ["github"],
  security: ["github"],
  // The only writers of a CMS and of a commerce catalog. Neither touches the repository.
  "catalog-migrator": ["nuvemshop"],
  "cms-writer": ["vtex-cms"],
  // They read what is on disk or on the public site, or leave files for somebody else to publish.
  briefer: [],
  "card-reviewer": [],
  deployer: [], // works through the control plane, which is not a credential of this list
  hunter: [],
  "parity-specialist": [],
  reconciler: [], // "Never commit to or push the target remote."
  runner: [],
  scout: [],
  "spa-strategist": [],
  sweeper: [],
  triager: [],
};

export function credentialsOf(agent: string): readonly ToolKind[] {
  const needs = Object.hasOwn(AGENT_CREDENTIALS, agent) ? AGENT_CREDENTIALS[agent] : undefined;
  // Not "none": an agent nobody decided about must not run as if somebody had.
  if (!needs)
    throw new Error(`no credentials are decided for the agent ${agent} (agent-grants.ts)`);
  return needs;
}
