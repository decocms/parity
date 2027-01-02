import { readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Refuses a 1.x CLI called by a 0.x Claude Code plugin (#907). The plugin's skills, hooks and agents drive
 * commands and state that 1.x no longer keeps; a run that half-works from there leaves a `.parity/` neither the
 * plugin nor the hub can resume, so it stops before doing anything, with what to do instead.
 *
 * Which processes the plugin starts, and how each is told apart:
 *   - its hooks: Claude Code exports `CLAUDE_PLUGIN_ROOT` to them, and to whatever they spawn (`parity capacity`,
 *     `parity route check`, the queue sync);
 *   - the commands its agents run through the Bash tool: Claude Code exports nothing of the plugin there, so the
 *     plugin's own SessionStart hook writes `PARITY_PLUGIN_ROOT` into the session (`hooks/plugin-env.mjs`). A 0.x
 *     plugin older than that hook is seen only through its hooks.
 * The version is the plugin's own `plugin.json` under that root, not a variable a person could forget to unset.
 *
 * Never refused:
 *   - a person in a terminal: neither variable is there;
 *   - an agent the hub dispatches: its environment is built from an allow-list (`INHERITED` in
 *     `hub/dispatch.ts`) that carries neither, even when the hub itself was started from a plugin session;
 *   - the hub's own Claude sessions (its chat and its tasks), which say so with `PARITY_HUB_SESSION`: a CLI from
 *     npm has no plugin to give them, so Claude Code loads the one the person installed, maybe a 0.x, and "go to the
 *     hub" would be said inside the hub;
 *   - the plugin of this very checkout, which is not an old one.
 */
export interface HandshakeInput {
  cliVersion: string;
  env: Record<string, string | undefined>;
  /** This CLI's repository root when it runs from a checkout; the plugin found there is its own. */
  ownRoot?: string;
}

const major = (v: unknown) =>
  typeof v === "string" ? Number(/^v?(\d+)\./.exec(v)?.[1]) : Number.NaN;

function readPluginJson(root: string) {
  try {
    return JSON.parse(readFileSync(join(root, ".claude-plugin", "plugin.json"), "utf8"));
  } catch {
    return null;
  }
}

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

// The guide is not in the npm package (docs/ is not published), so the address is GitHub's. It is on the default
// branch from the release that makes the CLI 1.x, which is the only CLI that prints this.
const GUIDE = "https://github.com/decocms/parity/blob/main/packages/parity/docs/moving-to-1.0.md";

/** The one sentence that ends the process, or null to go on. */
export function pluginRefusal(i: HandshakeInput): string | null {
  if (!(major(i.cliVersion) >= 1) || i.env.PARITY_HUB_SESSION) return null;
  for (const root of new Set([i.env.PARITY_PLUGIN_ROOT, i.env.CLAUDE_PLUGIN_ROOT])) {
    if (!root) continue;
    if (i.ownRoot && real(root) === real(i.ownRoot)) continue;
    const plugin = readPluginJson(root);
    // Another plugin's hook (CLAUDE_PLUGIN_ROOT is set for every plugin) that happens to call parity.
    if (plugin?.name !== "parity" || major(plugin.version) !== 0) continue;
    return `parity ${i.cliVersion} no longer runs from the parity Claude Code plugin ${String(plugin.version)}: finish this migration with the 0.x CLI (\`npm i -g @decocms/parity@0\`), end this session and continue it in the hub (\`parity hub\`), or, with no migration here, remove the plugin (\`/plugin\`); how to move: ${GUIDE}`;
  }
  return null;
}

/** The checkout this file runs from (src/ and dist/ are both one level below the package). */
function ownRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
}

export function enforcePluginHandshake(cliVersion: string): void {
  const why = pluginRefusal({ cliVersion, env: process.env, ownRoot: ownRoot() });
  if (!why) return;
  console.error(why);
  process.exit(1);
}
