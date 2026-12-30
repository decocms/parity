/**
 * What each agent of `agents/` is given besides its prompt and its tools: one place, so that widening an
 * agent's reach is a line somebody reviews. What it may DO with it is `dispatch-policy.ts`.
 */
import type { McpHttpServerConfig } from "@anthropic-ai/claude-agent-sdk";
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

/**
 * The MCP servers a dispatch can connect to, under the name the front matter of an agent uses in
 * `mcp__<name>__<tool>`. The same address as the plugin's `.mcp.json`, which the npm package does not carry.
 * A line here gives the server to every agent that names it; no other agent connects to it.
 *
 * The control plane and Playwright are left out on purpose: `deployer` and `sweeper` are not dispatched yet.
 */
export const MCP_SERVERS: Record<string, McpHttpServerConfig> = {
  plugin_parity_context7: { type: "http", url: "https://mcp.context7.com/mcp" },
};

/** What the agent's tool list asks for: the servers to pass, and the ones this hub has no address for. */
export function serversOf(tools: string[]) {
  const names = [...new Set(tools.flatMap((t) => /^mcp__(.+?)__/.exec(t)?.[1] ?? []))];
  const known = names.filter((n) => Object.hasOwn(MCP_SERVERS, n));
  return {
    // `alwaysLoad`: its tools are in the first prompt, for which the SDK waits up to 5 s. Otherwise they wait
    // behind a tool search that no agent has. `timeout`, per call: the SDK's own default is practically none, and
    // a call never answered would hold the page for good (turns and dollars do not count time).
    servers: Object.fromEntries(
      known.map((n) => [n, { ...MCP_SERVERS[n], alwaysLoad: true, timeout: 60_000 }]),
    ) as Record<string, McpHttpServerConfig>,
    missing: names.filter((n) => !known.includes(n)),
  };
}
