#!/usr/bin/env node
// PreToolUse(playwright-mcp) gate: during an active migration whose `.parity/routes.json` exists,
// the browser may only navigate inside the allow-list. This is the "boundary" the agents' prose
// rules cannot be: a sweeper that wanders into the storefront is stopped before the request.
//
//   - No active migration, or no routes.json → ALLOW (opt-in, the plugin stays invisible).
//   - routes.json present but invalid/empty → DENY with the reason (never "no scope", never
//     "nothing allowed" in silence: the owner must see it).
//   - navigate / tabs(new,url) with a URL whose path is outside the list → DENY.
//   - run_code_unsafe / evaluate that navigates (goto, location, window.open) → DENY: a script can
//     leave the list without a URL this hook can read. Click-driven wandering is bounded by the
//     final-URL guard in the checks, not here.
//
// The matcher (lib/routes-scope.mjs) mirrors src/scope/routes.ts `inScope`; tests/plugin/routes-scope-guard.test.ts
// runs both over one table so they cannot drift. Fails OPEN on any unreadable input except the
// explicit invalid-routes.json case.

import { readFileSync } from "node:fs";
import { readScope, routesReason } from "./lib/routes-scope.mjs";
import { activeMigration } from "./lib/state.mjs";

const allow = () => process.exit(0);
const deny = (reason) => {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason },
    }),
  );
  process.exit(0);
};

function main() {
  let input;
  try {
    input = JSON.parse(readFileSync(0, "utf8"));
  } catch {
    return allow();
  }
  const mig = activeMigration(input.cwd ?? process.cwd());
  if (!mig) return allow();
  const r = readScope(mig.file);
  const reason = routesReason(input.tool_name, input.tool_input, r);
  return reason ? deny(reason) : allow();
}

if (import.meta.url === `file://${process.argv[1]}`) {
  try {
    main();
  } catch {
    allow();
  }
}
