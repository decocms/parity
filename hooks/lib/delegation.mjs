// Who a parity agent may dispatch: the runner, and nobody else. Shared by the plugin's gate
// (hooks/delegation-guard.mjs, which says why) and the hub's dispatch policy.

export const bare = (s) => String(s ?? "").replace(/^parity:/, "");

/** Why `caller` may not dispatch `target`, or null. */
export function delegationReason(caller, target) {
  if (bare(caller) === "runner")
    return "the runner never dispatches another agent. Run the command and return the summary.";
  if (bare(target) === "runner") return null;
  return (
    `\`${bare(caller)}\` may dispatch only \`parity:runner\` (for a command with long output), ` +
    `not ${target ? `\`${target}\`` : "a default or forked agent"}. Do the work yourself, or end your reply ` +
    "and let the orchestrator dispatch the right agent."
  );
}
