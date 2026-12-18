#!/usr/bin/env node
// PreToolUse(Bash) gate for the migration orchestrator.
//
// The orchestrator must never run bash directly — every command goes through
// the `runner` subagent (Task tool). This hook enforces that, but ONLY in the
// narrow case where it matters, so the plugin stays invisible everywhere else:
//
//   - Main thread, no active migration in the cwd tree → ALLOW. Unrelated
//     sessions that merely have the plugin enabled are never touched.
//   - Active migration, ANY thread → DENY the two things no agent may do
//     (see `guardrail` below): deploy, or move the workspace's branch.
//   - Inside any subagent (runner/porter/fixer/builder…) → otherwise ALLOW.
//     Those agents legitimately run bash; Claude Code sets `agent_type` when a
//     hook fires in a subagent, absent on the main thread.
//   - Main thread + active migration (`.parity/migration.json`, phase != done)
//     → DENY, telling the model to dispatch via subagent_type:"runner".
//
// Fails OPEN on any error (bad JSON, missing node features, unreadable state):
// a migration gate must never be able to wedge a user's shell.

import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { activeMigration } from "./lib/state.mjs";

const allow = () => process.exit(0);
const deny = (reason) => {
  process.stdout.write(
    JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: reason,
      },
    }),
  );
  process.exit(0);
};

// Prefixes that run a binary or package script without being the command.
const LAUNCHERS = new Set(["npx", "bunx", "pnpx", "exec", "env", "sudo", "nohup"]);
const SUBLAUNCH = {
  bun: ["x", "run"],
  pnpm: ["exec", "dlx", "run"],
  yarn: ["dlx", "run"],
  npm: ["exec", "run", "run-script"],
};

// Words of each `;`/`&`/`&&`/`||`/`|` segment, quoted strings blanked first so a
// `grep "wrangler deploy"` or a commit message naming it is never the command.
// ponytail: no subshells/heredocs; a deploy hidden in `$(…)` or `sh -c` passes.
function segments(cmd) {
  const bare = cmd.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "''");
  return bare
    .split(/;|&&|\|\||\||&|\n/)
    .map((s) => s.trim().split(/\s+/).filter(Boolean))
    .filter((w) => w.length);
}

// Strip `FOO=bar`, `npx`, `bun run`… so words[0] is what actually runs.
function unwrap(words) {
  let w = words;
  for (;;) {
    while (w.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(w[0])) w = w.slice(1);
    const head = w[0]?.split("/").pop();
    // `parity exec -- <cmd>` runs <cmd> and only summarizes it: the deploy and server vetoes must
    // read through it. (The stdin form's heredoc lines are already bare in the Bash call.)
    if (head === "parity" && w[1] === "exec") w = w.slice(w[2] === "--" ? 3 : 2);
    else if (LAUNCHERS.has(head)) w = w.slice(1);
    else if (SUBLAUNCH[head]?.includes(w[1])) w = w.slice(2);
    else if (head === "yarn" && w.length > 1)
      w = w.slice(1); // `yarn deploy` runs the script
    else return w;
  }
}

// The checkout the orchestrator itself sits in: nearest dir holding `.git`.
function checkoutOf(dir) {
  for (let d = dir; d && d !== dirname(d); d = dirname(d)) {
    if (existsSync(join(d, ".git"))) return d;
  }
  return null;
}

// A server that never exits, run in the foreground, parks the runner (and the orchestrator waiting
// on it) until someone notices: `bunx vite preview` held a run ~50 min. Heartbeats kept `parity
// watch` happy the whole time, so only the command itself can be refused.
const SERVE_SCRIPTS = /^(dev|preview|serve|start)(:.*)?$/;
const PKG_MANAGERS = new Set(["bun", "npm", "pnpm", "yarn"]);
function isServer(words) {
  const [bin, ...a] = words;
  if (!bin) return false;
  const name = bin.split("/").pop().replace(/@.*$/, "");
  if (SERVE_SCRIPTS.test(name)) return true; // `bun run dev` after unwrap
  if (PKG_MANAGERS.has(name)) return SERVE_SCRIPTS.test(a[0] ?? "");
  if (name === "vite") return !a[0] || a[0].startsWith("-") || ["dev", "preview", "serve"].includes(a[0]);
  if (name === "wrangler") return a[0] === "dev";
  if (["next", "astro", "nuxt"].includes(name)) return ["dev", "start", "preview"].includes(a[0]);
  if (["http-server", "live-server", "serve"].includes(name)) return true;
  return (name.startsWith("python") && a.join(" ").includes("http.server")) || (name === "php" && a[0] === "-S");
}

// Reason string when `cmd` would block the shell forever, else null. `timeout …`, `nohup`, `setsid`,
// `tmux` and a trailing `&` all make it safe. ponytail: no subshells; `bash -c '…'` hides its body.
// Is the text at `idx` inside the command a `timeout <N> …` wraps? A real command word (`--connect-timeout`,
// `echo timeout` and a `timeout` in an earlier `;`-separated command do not count), followed by a duration,
// with no unquoted separator between it and `idx`. Quoted bodies (`timeout 9 bash -c '…'`) are inside it.
const TIMEOUT_CMD = /(?:^|[;&|\n(]|&&|\|\|)[ \t]*(?:[A-Za-z_]\w*=\S*[ \t]+)*(?:\S*\/)?timeout[ \t]+(?:-\S+[ \t]+)*\d+(?:\.\d+)?[smhd]?(?=\s|$)/g;
function wrapped(cmd, idx) {
  const pre = cmd.slice(0, idx);
  const last = [...pre.matchAll(TIMEOUT_CMD)].at(-1);
  if (!last) return false;
  let tail = pre.slice(last.index + last[0].length).replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "''");
  const open = tail.search(/['"]/); // an unclosed quote: its body is what the timeout wraps
  if (open >= 0) tail = tail.slice(0, open);
  return !/[;&|\n]/.test(tail);
}
function blocksForever(cmd) {
  const bare = cmd.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "''").replace(/[0-9]*>&[0-9-]|&>/g, " ");
  // ANY `until`/`while` loop needs a bound: one that waits on a background task's output sat 1h20 on a
  // run (the curl-only rule missed it). Read from the RAW command so a `bash -c '…'` body is seen too.
  // Allowed: `timeout` anywhere, a counter/clock in the condition, `while read` (finite input).
  // Only a `timeout <N>` command word that wraps the loop exempts it (see `wrapped`).
  for (const m of cmd.matchAll(/\b(until|while)\b([^\n]*?)(?:;|\n)\s*do\b/g)) {
      if (wrapped(cmd, m.index)) continue;
      const cond = m[2];
      if (/^\s*(IFS=\S*\s+)?read\b/.test(cond) || /-lt\b|-le\b|-gt\b|-ge\b|\bSECONDS\b|\bseq\b/.test(cond)) continue;
      return "an unbounded `until`/`while` loop never ends if what it waits for never happens. Bound it: `timeout 120 bash -c 'until <cond>; do sleep 2; done'` (or a counter: `for i in $(seq 60); do <cond> && break; sleep 2; done`), and report failure when it times out. To wait for a background task's output use the Task tool's own mechanism, never an open-ended loop";
    }
  // Other open-ended waits, in the command or in a `bash -c '…'` body. A trailing `&` backgrounds them.
  {
    // `parity exec -- tail -f x` waits exactly like `tail -f x`: the wrapper must not hide it from the `^`/separator anchor below.
    const unwrapped = bare.replace(/(^|[;&|\n(]\s*)parity\s+exec\s+(?:--\s+)?/g, "$1");
    const bodies = [unwrapped, ...[...cmd.matchAll(/\b(?:ba|z)?sh\s+-c\s+(?:'([^']*)'|"((?:\\.|[^"\\])*)")/g)].filter((m) => !wrapped(cmd, m.index)).map((m) => m[1] ?? m[2])];
    for (const body of bodies)
      for (const m of body.matchAll(/(?:^|[;&|\n(])\s*(sleep\s+infinity|tail\s+(?:-\w*[fF]\w*|--follow)\b|wait)\b[^;&|\n]*/g)) {
        if (body[m.index + m[0].length] === "&" && body[m.index + m[0].length + 1] !== "&") continue;
        return `\`${m[0].replace(/^[;&|\n(\s]+/, "").trim()}\` waits with no bound. Wrap it: \`timeout 120 <cmd>\`; for a background task's result use the Task tool's own mechanism`;
      }
  }
  const parts = bare.split(/(&&|\|\||;|\n|&)/);
  for (let i = 0; i < parts.length; i += 2) {
    if (parts[i + 1] === "&") continue; // backgrounded
    for (const piece of parts[i].split("|")) {
      const w = piece.trim().split(/\s+/).filter(Boolean);
      if (w.some((x) => ["nohup", "setsid", "tmux", "timeout"].includes(x.split("/").pop()))) continue;
      if (isServer(unwrap(w)))
        return `\`${w.join(" ")}\` is a server that never exits; in the foreground it blocks this shell forever. Start it detached with a pidfile and probe it separately: \`nohup <cmd> > .parity/jobs/<name>.log 2>&1 & echo $! > .parity/jobs/<name>.pid\` (or \`tmux new -d -s <name> '<cmd>'\`), then \`timeout 60 bash -c 'until curl -sf http://localhost:PORT/; do sleep 2; done'\`; stop it with \`kill $(cat <pidfile>)\``;
    }
  }
  return null;
}

function guardrail(cmd, cwd, workspace) {
  const blocked = blocksForever(cmd);
  if (blocked) return blocked;
  let here = cwd;
  for (const raw of segments(cmd)) {
    const words = unwrap(raw);
    const [bin, ...args] = words;
    if (!bin) continue;
    const name = bin.split("/").pop().replace(/@.*$/, "");
    if (name === "cd" && args[0]) {
      here = resolve(here, args[0]);
      continue;
    }

    // Deploys belong to the deco control plane (the `deployer` agent). A
    // `--dry-run` only builds the bundle and uploads nothing, so it stays
    // allowed: it is how a size or binding problem gets checked locally.
    const deployVerb = args[0] === "versions" ? args[1] : args[0];
    if (
      name === "wrangler" &&
      ["deploy", "publish"].includes(deployVerb) &&
      !args.includes("--dry-run")
    ) {
      return "a manual `wrangler deploy` publishes outside the deco control plane";
    }
    if (/^(deploy|sync:kv)(:|$)/.test(name)) {
      return `\`${words.join(" ")}\` deploys or syncs live content`;
    }

    // Killing by NAME or PORT hits whatever matches, and on a shared machine that
    // includes the main checkout's dev server (a fixer "stopping its dev server"
    // sent it SIGTERM). Only a pid the agent started itself (`$!`, a pidfile it
    // wrote) is safe to signal; looking one up by port/name is not.
    const looksUp = (ws) => ws.some((w) => /lsof|pgrep|pidof|fuser/.test(w));
    if (
      ["pkill", "killall"].includes(name) ||
      (name === "fuser" && args.includes("-k")) ||
      (name === "kill" && looksUp(args)) ||
      (name === "xargs" && args.includes("kill"))
    ) {
      return `\`${words.join(" ")}\` signals processes found by name or port, which can be another agent's or the main checkout's dev server`;
    }

    // Branch moves in the orchestrator's own checkout. Worktrees and temp
    // clones resolve to a different checkout and stay allowed.
    let dir = here;
    let rest = args;
    if (name === "git") {
      while (rest[0]?.startsWith("-")) {
        if (rest[0] === "-C" && rest[1]) dir = resolve(dir, rest[1]);
        rest = rest.slice(rest[0] === "-C" || rest[0] === "-c" ? 2 : 1);
      }
    }
    if (!workspace || checkoutOf(dir) !== workspace) continue;
    const [sub, ...subArgs] = rest;
    const moves =
      (name === "gh" && sub === "pr" && subArgs[0] === "checkout") ||
      (name === "git" && sub === "switch") ||
      (name === "git" && sub === "branch" && subArgs.some((a) => /^-(m|M|-move)$/.test(a))) ||
      // `git checkout -- f` / `git checkout f` restore a file; anything that
      // is not an existing path names a branch or commit.
      (name === "git" &&
        sub === "checkout" &&
        !subArgs.includes("--") &&
        subArgs.some((a) =>
          a.startsWith("-") ? /^-[bB]$|^--(orphan|detach)$/.test(a) : !existsSync(resolve(dir, a)),
        ));
    if (moves) return `\`${words.join(" ")}\` moves the orchestrator's workspace branch`;
  }
  return null;
}

let input;
try {
  input = JSON.parse(readFileSync(0, "utf8"));
} catch {
  allow();
}

const cwd = input.cwd || process.cwd();
const active = activeMigration(cwd);
if (!active) allow();
const { phase } = active.state;

let broken = null;
try {
  const workspace = checkoutOf(dirname(dirname(active.file)));
  // The unbounded-wait answer is complete on its own; the suffix below is about kills, deploys and branches.
  const wait = blocksForever(String(input.tool_input?.command ?? ""));
  if (wait) deny(`parity guardrail: ${wait}`);
  broken = guardrail(String(input.tool_input?.command ?? ""), cwd, workspace);
} catch {
  /* fail open */
}
if (broken) {
  deny(
    `parity guardrail: ${broken}. Kill only a pid you started yourself (\`$!\`). ` +
      `Deploys and live switches belong to the deco control ` +
      `plane (dispatch \`deployer\`); branch work happens in a worktree ` +
      `(\`git worktree add <dir> -b <branch> <base>\`) or a temp clone, never in the ` +
      `orchestrator's workspace (to restore a file: \`git checkout <ref> -- <path>\`). See "Guardrails" in the migration-orchestrator skill.`,
  );
}

// In a subagent, bash is expected — that's the whole point of the runner.
if (input.agent_type) allow();

// Active migration on the main thread → force delegation.
deny(
  `parity: a migration is active (phase="${phase}"). The orchestrator must not run ` +
    `bash directly — invoke the Task tool with subagent_type:"runner" and pass this ` +
    `command as its cmd (see the migration-orchestrator skill). This gate fires only ` +
    `on the main thread during an active migration; subagents and other sessions are ` +
    `unaffected.`,
);
