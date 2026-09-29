#!/usr/bin/env node
// SessionStart — tell the orchestrator where a paused run will come back.
//
// In the Conductor desktop app a usage limit cannot resume the run in the chat
// the user is watching: the Conductor API only reaches cloud workspaces, so
// resume-when-ready.mjs falls back to `claude --bg --resume`, a background
// session outside the chat. Without this notice the user finds a dead chat in
// the morning and concludes nothing ran. Printed only when it applies: local
// Conductor + active migration. Fails open and silent.

import { readFileSync } from "node:fs";
import { activeMigration } from "./lib/state.mjs";

let input = {};
try {
  input = JSON.parse(readFileSync(0, "utf8"));
} catch {
  /* no stdin — fall back to process.cwd() */
}

if (process.env.CONDUCTOR_IS_LOCAL === "1" && activeMigration(input.cwd || process.cwd())) {
  process.stdout.write(
    "\n## Unattended-resume notice\n\n" +
      "This session runs in the Conductor desktop app. If a usage limit ends a turn, " +
      "the migration resumes automatically once the limit clears, but as a background " +
      "session (`claude --bg --resume`), not in this chat. The Conductor API cannot " +
      "reach local workspaces. Tell the user this once: follow it with `claude agents` / " +
      "`claude attach <id>` or `.parity/events.jsonl`; for in-chat resume, run " +
      "overnight migrations in a Conductor cloud workspace.\n",
  );
}
process.exit(0);
