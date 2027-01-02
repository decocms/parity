// What no agent may put in a shell, as pure functions of the command: shared by the plugin's Bash gate
// (hooks/require-runner.mjs) and the hub's dispatch policy (packages/parity/src/hub/dispatch-policy.ts),
// so a deploy, a kill or an endless wait is recognised the same way in both.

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
export function segments(cmd) {
  const bare = cmd.replace(/'[^']*'|"(?:\\.|[^"\\])*"/g, "''");
  return bare
    .split(/;|&&|\|\||\||&|\n/)
    .map((s) => s.trim().split(/\s+/).filter(Boolean))
    .filter((w) => w.length);
}

// Strip `FOO=bar`, `npx`, `bun run`… so words[0] is what actually runs.
export function unwrap(words) {
  let w = words;
  for (;;) {
    // `out=$(parity preview up)`: the program is in this word. Dropped with it, `preview up` read as a server.
    const into = /^[A-Za-z_]\w*=\$\(([^)]+)$/.exec(w[0] ?? "");
    if (into) w = [into[1], ...w.slice(1)];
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
  // `faststore dev|start` is a FastStore v4 target's own server (`@faststore/cli`), run without a package script.
  if (["next", "astro", "nuxt", "faststore"].includes(name)) return ["dev", "start", "preview"].includes(a[0]);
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
export function blocksForever(cmd) {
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

const nameOf = (bin) => (bin ?? "").split("/").pop().replace(/@.*$/, "");

// Deploys belong to the deco control plane (the `deployer` agent). A `--dry-run` only builds the
// bundle and uploads nothing, so it stays allowed: it is how a size or binding problem gets checked
// locally. `words` start at what actually runs (see `unwrap`).
export function deployReason(words) {
  const [bin, ...args] = words;
  const name = nameOf(bin);
  const verb = args[0] === "versions" ? args[1] : args[0];
  if (name === "wrangler" && ["deploy", "publish"].includes(verb) && !args.includes("--dry-run"))
    return "a manual `wrangler deploy` publishes outside the deco control plane";
  if (/^(deploy|sync:kv)(:|$)/.test(name)) return `\`${words.join(" ")}\` deploys or syncs live content`;
  return null;
}

// Killing by NAME or PORT hits whatever matches, and on a shared machine that includes the main
// checkout's dev server (a fixer "stopping its dev server" sent it SIGTERM). Only a pid the agent
// started itself (`$!`, a pidfile it wrote) is safe to signal; looking one up by port/name is not.
export function killReason(words) {
  const [bin, ...args] = words;
  const name = nameOf(bin);
  if (
    ["pkill", "killall"].includes(name) ||
    (name === "fuser" && args.includes("-k")) ||
    (name === "kill" && args.some((w) => /lsof|pgrep|pidof|fuser/.test(w))) ||
    (name === "xargs" && args.includes("kill"))
  )
    return `\`${words.join(" ")}\` signals processes found by name or port, which can be another agent's or the main checkout's dev server`;
  return null;
}
