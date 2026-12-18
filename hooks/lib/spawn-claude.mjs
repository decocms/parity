// The one place that starts a detached `claude -p` writing to .parity/resume.log.
// Shared by the usage-limit resumer (which resumes a session) and the context
// restart (which starts a fresh one), so flags and logging cannot drift apart.

import { spawn } from "node:child_process";
import { closeSync, openSync } from "node:fs";
import { join } from "node:path";

export const CLAUDE = process.env.PARITY_CLAUDE_BIN ?? "claude";

// orchestrator → agent → runner and no deeper (hooks/delegation-guard.mjs says why). Forced, not
// defaulted: a 3 exported in the user's shell would leave a layer nobody budgeted for.
const SPAWN_DEPTH = { CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "2" };

/**
 * Detached, output to a log (never the env): the caller is about to exit and
 * the run lasts as long as the migration does. Resolves true once spawned.
 * `session` = a session id to resume, or undefined for a FRESH session.
 */
export async function spawnClaudeLogged({ parityDir, cwd, env, prompt, session }) {
  const args = [
    ...(session ? ["--resume", session] : []),
    "--permission-mode",
    "acceptEdits",
    "-p",
    prompt,
  ];
  const log = openSync(join(parityDir, "resume.log"), "a");
  try {
    const child = spawn(CLAUDE, args, {
      cwd,
      env: { ...(env ?? process.env), ...SPAWN_DEPTH },
      detached: true,
      stdio: ["ignore", log, log],
    });
    const ok = await new Promise((res) => {
      child.once("spawn", () => res(true));
      child.once("error", () => res(false));
    });
    child.unref();
    return ok;
  } finally {
    closeSync(log);
  }
}
