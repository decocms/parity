#!/usr/bin/env node
// SessionStart (every source) — tell the parity CLI it is called from this plugin (#907).
//
// Claude Code exports CLAUDE_PLUGIN_ROOT to hooks, never to the commands the agents run through the Bash
// tool, which is where nearly every `parity` call comes from. A 1.x CLI reads this root's plugin.json and
// refuses a 0.x plugin with one sentence instead of half-running a migration it can no longer keep
// (packages/parity/src/plugin-handshake.ts). Every source, `resume` included: the env file is per session.
// Fails open and silent: without it the CLI only sees the plugin's hooks.

import { appendFileSync } from "node:fs";

const file = process.env.CLAUDE_ENV_FILE;
const root = process.env.CLAUDE_PLUGIN_ROOT;
if (file && root) {
  try {
    appendFileSync(file, `export PARITY_PLUGIN_ROOT='${root.replaceAll("'", "'\\''")}'\n`);
  } catch {
    /* no env file: nothing to tell */
  }
}
process.exit(0);
