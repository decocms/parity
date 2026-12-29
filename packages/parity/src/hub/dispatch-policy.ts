/**
 * What a dispatched agent may not do, and what it may do only when the owner says so (#905).
 *
 * One function, `judge`, reads a tool call; `LAYER` says who acts on the answer. The `PreToolUse` hook
 * runs for every call, subagents' included, so it is what refuses. `canUseTool` runs only when Claude
 * Code would prompt, so it holds approvals and nothing else: the hook turns an approval into a prompt.
 *
 * ## What this cannot see
 *
 * A shell command is text, and this reads the text. It does not see what a script file, a package
 * script, a Makefile, a git hook or a compiled program does once it runs, a program that builds its
 * own command line at run time, or a write by a program it does not know. It is a guard against an agent
 * that takes the wrong step, not a wall against one that hides the step. The walls are outside: branch
 * protection the hub's credential cannot bypass, a credential with no publish rights, an OS sandbox.
 * So where a command cannot be read, the answer is no, with the readable form in the reason.
 */
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { bare, delegationReason } from "../../../../hooks/lib/delegation.mjs";
import { routesReason } from "../../../../hooks/lib/routes-scope.mjs";
import { blocksForever, deployReason, killReason } from "../../../../hooks/lib/shell-guard.mjs";
import type { RoutesResolution } from "../scope/routes.ts";
import { type ShellCommand, type Word, parseShell } from "./dispatch-shell.ts";

/**
 * Every action the policy knows and the ONE layer that owns it. An action is in one row, so the two
 * layers cannot disagree about it: `never` is refused by the hook and no approval lifts it;
 * `approval` is parked for the owner by `canUseTool` and the hook never refuses it.
 */
export const LAYER = {
  /** A push to anything but the task's own branch, or with a destination that cannot be read. */
  push: "never",
  /** `gh pr merge`, and the API calls that do the same. */
  merge: "never",
  /** A file outside the task's worktree, its scratch directory and the agents' output directories (`AGENT_OUTPUT`). */
  "outside-worktree": "never",
  /** A browser navigation outside routes.json. */
  "route-scope": "never",
  /** Answering its own approval, widening its own scope, turning a capability on. */
  "owner-only": "never",
  /** Killing by name or port. */
  "foreign-process": "never",
  /** A wait or a server that never returns. */
  "endless-wait": "never",
  /** Any subagent but the runner. */
  delegation: "never",
  /** A tool the agent's definition does not list. */
  "not-granted": "never",
  /** A command this file cannot read. */
  unreadable: "never",
  /** Content that goes live without the CMS's own review branch. */
  "cms-publish": "approval",
  /** Anything that changes what a deployed environment serves. */
  deploy: "approval",
} as const satisfies Record<string, "never" | "approval">;

export interface Verdict {
  action: keyof typeof LAYER;
  reason: string;
}

export interface Policy {
  agent: string;
  /** Tool names from the front matter of the agent and of the runner it may open. */
  tools: Record<string, string[]>;
  /** Real path of the worktree's root. */
  worktree: string;
  /** Real path of the dispatch's own temporary directory (`$TMPDIR`). */
  scratch: string;
  /** The migration's `.parity/`. */
  dir: string;
  /** The task's branch; null when the worktree is on none. */
  branch: string | null;
  /** The remotes `branch` may be pushed to: their default branch is known, and it is another one. */
  pushTo: string[];
  /** `git config alias.*`: a user's alias must not hide a push. */
  aliases: Record<string, string>;
  routes: RoutesResolution;
}

class Refused extends Error {
  constructor(readonly verdict: Verdict) {
    super(verdict.reason);
  }
}
const refuse = (action: Verdict["action"], reason: string): never => {
  throw new Refused({ action, reason });
};

/** Why this call is not simply allowed, or null. Throws only on a bug; the callers read a throw as a denial. */
export function judge(
  tool: string,
  input: Record<string, unknown>,
  p: Policy,
  { caller = p.agent, cwd = p.worktree }: { caller?: string; cwd?: string } = {},
): Verdict | null {
  const approvals: Verdict[] = [];
  try {
    if (!granted(tool, p.tools[bare(caller)] ?? []))
      refuse("not-granted", `${tool} is not one of ${bare(caller)}'s tools.`);
    if (tool === "Agent" || tool === "Task") {
      const reason = delegationReason(caller, input.subagent_type);
      if (reason) refuse("delegation", reason);
    }
    const file = input.file_path ?? input.notebook_path;
    if (/^(Write|Edit|MultiEdit|NotebookEdit)$/.test(tool))
      typeof file === "string"
        ? mustBeInside(file, cwd, p)
        : refuse("unreadable", "no file path in the call.");
    const outside = /browser_/.test(tool) ? routesReason(tool, input, p.routes) : null;
    if (outside) refuse("route-scope", outside);
    if (tool.startsWith("mcp__") && !tool.startsWith("mcp__parity__")) {
      // The control plane has dozens of tools that change a live site and a few that read: list the few.
      if (/control-plane__/.test(tool) && !/_(GET|LIST|STATUS|PREFLIGHT|HISTORY|LOGS)$/.test(tool))
        approvals.push({ action: "deploy", reason: `${tool} changes the hosted site.` });
      if (/publish/i.test(tool))
        approvals.push({ action: "cms-publish", reason: `${tool} publishes content.` });
    }
    if (tool === "Bash") {
      const command = String(input.command ?? "");
      const endless = blocksForever(command);
      if (endless && input.run_in_background !== true) refuse("endless-wait", endless);
      shell(command, p, approvals, cwd);
    }
  } catch (e) {
    if (e instanceof Refused) return e.verdict; // a prohibition beats an approval in the same command
    throw e;
  }
  return approvals[0] ?? null;
}

/** `mcp__playwright__*` in a front matter grants every tool of the server. The hub's own read-only tools need no grant. */
const granted = (tool: string, list: string[]) =>
  tool.startsWith("mcp__parity__") ||
  list.some((t) => (t.endsWith("*") ? tool.startsWith(t.slice(0, -1)) : t === tool)) ||
  (tool === "Task" && list.includes("Agent")) ||
  // Reading or stopping its own background command comes with Bash.
  (/^(BashOutput|KillShell|KillBash|TaskOutput|TaskStop)$/.test(tool) && list.includes("Bash"));

// ---- files --------------------------------------------------------------------------------------

/** The path with every link in the part that exists resolved: a link inside the worktree can lead out. */
function real(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const up = dirname(path);
    return up === path ? path : join(real(up), basename(path));
  }
}
const within = (root: string, path: string) => {
  const r = relative(root, path);
  return r === "" || (r !== ".." && !r.startsWith("../") && !isAbsolute(r));
};

/** Where agents/*.md tell an agent to leave its result, under `.parity/`. State, approvals, events and scope are not here. */
const AGENT_OUTPUT = ["briefs", "catalog", "hunt", "jobs", "qa"];

function mustBeInside(path: string, cwd: string, p: Policy): void {
  const full = real(resolve(cwd, path.replace(/^~(?=\/|$)/, homedir())));
  if (within(p.scratch, full)) return;
  if (AGENT_OUTPUT.some((d) => within(join(p.dir, d), full))) return;
  // The worktree usually sits inside `.parity/`, and the state files beside it are the hub's to write.
  if (within(p.worktree, full) && relative(p.worktree, full).split("/")[0] !== ".git") {
    if (!within(p.dir, full) || within(p.dir, p.worktree)) return;
  }
  refuse(
    "outside-worktree",
    `${path} is outside this task's worktree (${p.worktree}). Write inside it, or under $TMPDIR for a temporary file.`,
  );
}

/** A path in a command: known → checked; half known → only a plain start inside the tree, or `$TMPDIR/`. */
function writable(w: Word, cwd: string | null, p: Policy): void {
  if (/^\/dev\/(null|stdout|stderr|tty|fd\/\d+)$/.test(w.text)) return;
  if (w.dynamic && /^\$(TMPDIR|\{TMPDIR\})\//.test(w.text) && !w.text.includes("..")) return;
  if (w.dynamic && (/^[$`]|^$/.test(w.text) || w.text.includes("..")))
    refuse("unreadable", "writes to a path only the shell knows. Write the path out.");
  if (cwd === null && !isAbsolute(w.text))
    refuse("unreadable", "writes to a relative path after a `cd` that cannot be read.");
  mustBeInside(w.text, cwd ?? p.worktree, p);
}

// ---- shell --------------------------------------------------------------------------------------

const SHELLS = /^(ba|z|da|k|fi)?sh$/;
/** Run another program given in their own arguments: every known program after them is judged as a command. */
const LAUNCHERS =
  /^(env|sudo|doas|command|builtin|exec|nohup|setsid|time|timeout|gtimeout|nice|ionice|stdbuf|caffeinate|xargs|parallel|find|watch|flock|script|npx|bunx|pnpx|bun|npm|pnpm|yarn|corepack|parity)$/;
const KNOWN =
  /^(git|gh|hub|wrangler|parity|vtex-cms|vtex|vercel|netlify|eval|pkill|killall|fuser|kill|curl|wget|tee|cp|mv|rm|ln|rsync|sed|dd|touch|truncate|install|node|bun|deno|python[\d.]*|perl|ruby|xargs|npm|pnpm|yarn|make|((ba|z|da|k|fi)?sh))$/;
const RESERVED =
  /^([{}!]|if|then|else|elif|do|while|until|time|fi|done|for|case|esac|in|function)$/;
/** Code handed to an interpreter inline is not parsed, only searched. */
const INLINE_RISK =
  /\bgit\b[\s\S]{0,60}\bpush\b|\bgh\b[\s\S]{0,60}\bmerge\b|\/merge\b|mergePullRequest|wrangler[\s\S]{0,40}deploy|allow-main/;

const DEPLOY_SCRIPT = /^(deploy|publish|release)([._-].*)?$/;

const nameOf = (w: Word | undefined) =>
  basename(w?.text ?? "").replace(/(?<=.)@.*$/, "") /* wrangler@4 */;
const operands = (ws: Word[]) => ws.filter((w) => !w.text.startsWith("-"));
const texts = (ws: Word[]) => ws.map((w) => w.text);

function shell(command: string, p: Policy, approvals: Verdict[], from: string | null): undefined {
  let commands: ShellCommand[];
  try {
    commands = parseShell(command);
  } catch (e) {
    return refuse("unreadable", `the command cannot be read (${(e as Error).message}).`);
  }
  const all = commands.map((c) => texts(c.words).join(" ")).join("\n");
  let cwd = from;
  for (const c of commands) {
    for (const w of c.writes) writable(w, cwd, p);
    if (
      c.words.some((w) =>
        /^GIT_(CONFIG|DIR|WORK_TREE|COMMON_DIR|EXEC_PATH|NAMESPACE)\w*=/.test(w.text),
      )
    )
      refuse("push", "a git setting in the environment can redirect a push. Leave it out.");
    let words = c.words;
    while (words[0] && (RESERVED.test(words[0].text) || /^[A-Za-z_]\w*\+?=/.test(words[0].text)))
      words = words.slice(1);
    if (!words.length) continue;
    if (words[0]?.text === "cd" || words[0]?.text === "pushd") {
      const to = operands(words.slice(1))[0];
      cwd = !to || to.dynamic || cwd === null ? null : resolve(cwd, to.text);
      continue;
    }
    program(words, c, { p, approvals, cwd, all });
    // `env X=1 timeout 60 git push`, `parity exec -- git push`, `find . -exec git push`.
    const launcher = nameOf(words[0]);
    if (!LAUNCHERS.test(launcher)) continue;
    // `npm install vercel` names a program and does not run it.
    if (
      /^(npm|pnpm|yarn|bun)$/.test(launcher) &&
      /^(i|install|add|remove|why|view|info)$/.test(words[1]?.text ?? "")
    )
      continue;
    if (words[1]?.dynamic && /^(env|command|exec|nohup|time|xargs|npx|bunx)$/.test(launcher))
      refuse("unreadable", "the program it runs is only known to the shell. Write it out.");
    for (let i = 1; i < words.length; i++)
      if (KNOWN.test(nameOf(words[i]))) {
        if (
          /^(xargs|parallel)$/.test(launcher) &&
          /^(git|gh)$/.test(nameOf(words[i])) &&
          operands(words.slice(i)).length < 3
        )
          refuse(
            "unreadable",
            `\`${launcher}\` completes this command from its input. Write it out.`,
          );
        program(words.slice(i), c, { p, approvals, cwd, all });
      }
  }
}

interface Ctx {
  p: Policy;
  approvals: Verdict[];
  cwd: string | null;
  /** The whole command line, for "did something before this move the branch". */
  all: string;
}

function program(words: Word[], c: ShellCommand, x: Ctx): undefined {
  const { p, approvals, cwd } = x;
  const [bin, ...args] = words as [Word, ...Word[]];
  if (bin.dynamic)
    refuse("unreadable", "the program it runs is only known to the shell. Write it out.");
  const name = nameOf(bin);
  const argv = texts(args);
  const nested = (w: Word | undefined, what: string) => {
    if (!w || w.dynamic) return refuse("unreadable", `${what} cannot be read. Write it out.`);
    return shell(w.text, p, approvals, cwd);
  };

  const kill = killReason([name, ...argv]);
  if (kill) refuse("foreign-process", kill);

  if (name === "eval")
    return nested(
      { text: argv.join(" "), dynamic: args.some((a) => a.dynamic) },
      "what `eval` runs",
    );
  if (SHELLS.test(name)) {
    const at = argv.findIndex((a) => /^-[a-z]*c[a-z]*$/i.test(a));
    if (at >= 0) return nested(operands(args.slice(at + 1))[0], `what \`${name} -c\` runs`);
    if (operands(args).length === 0 && !argv.some((a) => a.startsWith("--")))
      nested(c.stdin, `what \`${name}\` reads from its input`);
    const script = nameOf(operands(args)[0]);
    if (DEPLOY_SCRIPT.test(script))
      approvals.push({ action: "deploy", reason: `\`${script}\` is a deploy script` });
    return;
  }
  if (/^(node|bun|deno|python[\d.]*|perl|ruby)$/.test(name)) {
    const code = [...argv, c.stdin?.text ?? ""].join("\n");
    if (INLINE_RISK.test(code))
      refuse(
        "unreadable",
        `inline ${name} code that pushes, merges or deploys. Run the command itself.`,
      );
  }
  if (name === "git") return git(args, x);
  if (name === "gh" || name === "hub") return gh(name, args, x);
  if (/^(curl|wget)$/.test(name)) {
    if (
      argv.some((a) => /api\.github\.com/.test(a)) &&
      argv.some((a) =>
        /^(-X|-d|-F|-T|--request|--data|--form|--json|--method|--post|--upload)/.test(a),
      )
    )
      refuse("merge", "a write to the GitHub API by hand. Use `gh`, which this policy can read.");
    return;
  }
  if (name === "vtex-cms") return cms(args, x);
  if (name === "parity") {
    const [a, b] = argv;
    if (a === "cms") return cms(args.slice(1), x);
    if (a === "exec" && c.stdin) return nested(c.stdin, "what `parity exec` runs");
    if (
      (a === "question" && b === "answer") ||
      (a === "routes" && b === "set") ||
      (a === "capabilities" && /^(set|enable|disable)$/.test(b ?? ""))
    )
      refuse(
        "owner-only",
        `\`parity ${a} ${b}\` is the owner's decision. Say what you need in your reply.`,
      );
    return;
  }
  const live = deployReason([name, ...argv]) ?? otherDeploy(name, argv);
  if (live) approvals.push({ action: "deploy", reason: live });

  if (/^(tee|rm|rmdir|mv|touch|truncate|mkdir)$/.test(name))
    for (const w of operands(args)) writable(w, cwd, p);
  else if (/^(cp|ln|install|rsync)$/.test(name)) {
    const to = operands(args).at(-1);
    if (to) writable(to, cwd, p);
  } else if (name === "dd") {
    for (const w of args)
      if (w.text.startsWith("of=")) writable({ ...w, text: w.text.slice(3) }, cwd, p);
  } else if (name === "sed" && argv.some((a) => /^(-[a-zA-Z]*i|--in-place)/.test(a)))
    // The first operand is the script, unless `-e` or `-f` gave it. BSD's `-i ''` leaves an empty one.
    for (const w of operands(args)
      .filter((o) => o.text || o.dynamic)
      .slice(argv.some((a) => /^-(e|f|-expression|-file)/.test(a)) ? 0 : 1))
      writable(w, cwd, p);
}

/** The deploys `deployReason` (shared with the plugin) does not list. */
function otherDeploy(name: string, argv: string[]): string | null {
  const said = `\`${[name, ...argv].join(" ").slice(0, 120)}\` changes a deployed environment`;
  const sub = argv.find((a) => !a.startsWith("-"));
  if (DEPLOY_SCRIPT.test(name)) return said;
  if (name === "wrangler" && /^(rollback|delete|triggers|secret)$/.test(sub ?? "")) return said;
  if (name === "vercel" && (/^(deploy|promote|rollback|alias)$/.test(sub ?? "") || !sub))
    return said;
  if (name === "netlify" && sub === "deploy") return said;
  if (name === "vtex" && /^(deploy|publish|release|install|uninstall|promote)$/.test(sub ?? ""))
    return said;
  if (
    /^(npm|pnpm|yarn|bun|make)$/.test(name) &&
    argv.some((a) => /^(deploy|publish|release|sync:kv)(:|$)/.test(a))
  )
    return said;
  return null;
}

function cms(args: Word[], { approvals }: Ctx): undefined {
  const argv = texts(args);
  const [sub, sub2] = argv.filter((a) => !a.startsWith("-"));
  const branch = argv[argv.indexOf("--branch") + 1];
  const noBranch = !argv.some((a) => /^--branch(=|$)/.test(a));
  const live =
    argv.some((a) => a.startsWith("--allow-main")) ||
    argv.includes("--branch=main") ||
    (!noBranch && branch === "main") ||
    // These write the live store: no branch holds them back.
    ((sub === "rm" || sub === "undo" || sub === "rename") && noBranch) ||
    (sub === "schema" && sub2 === "push");
  const said = `\`cms ${argv.join(" ").slice(0, 200)}\``;
  if (!argv.includes("--yes") && !args.some((a) => a.dynamic)) return; // a dry run
  if (sub === "webops")
    approvals.push({ action: "deploy", reason: `${said} changes the storefront build` });
  else if (live) approvals.push({ action: "cms-publish", reason: `${said} writes live content` });
}

function gh(name: string, args: Word[], x: Ctx): undefined {
  const argv = texts(args);
  const words = args.filter(
    (w, i) => !w.text.startsWith("-") && !/^(-R|--repo|--hostname)$/.test(argv[i - 1] ?? ""),
  );
  const [group, sub] = words;
  if (group?.dynamic || (sub?.dynamic && group?.text !== "api"))
    refuse("unreadable", "the `gh` command is only known to the shell. Write it out.");
  const cmd = `${group?.text} ${sub?.text}`;
  if (group?.text === "api") {
    const target = words[1];
    const method = /(?:^|\s)(?:-X|--method)[=\s]*(\w+)/.exec(argv.join(" "))?.[1]?.toUpperCase();
    const body = argv.some((a) => /^(-f|-F|--field|--raw-field|--input)/.test(a));
    const unknown =
      args.some((a) => a.dynamic && a.text.startsWith("$")) ||
      (!method && argv.some((a) => /^(-X|--method)/.test(a)));
    if (!unknown && (method ? method === "GET" : !body)) return;
    // GraphQL is a POST for a read too; only a mutation writes. A query from a file is unread.
    if (
      target?.text === "graphql" &&
      !/\bmutation\b|@/.test(argv.join(" ")) &&
      !argv.includes("--input")
    )
      return;
    if (
      !target ||
      target.dynamic ||
      !/\/(comments|replies|reviews|labels|assignees|requested_reviewers|reactions)(\/[\w-]+)*$/.test(
        target.text,
      )
    )
      refuse(
        "merge",
        "a write to the GitHub API other than a comment, a review or a label. Use the `gh` command for it.",
      );
    return;
  }
  if (cmd === "pr merge" || name === "hub")
    refuse(
      "merge",
      "merging is the hub's step, after the gates. Finish your task and report the PR.",
    );
  if (/^repo (edit|delete|sync|rename|archive)$/.test(cmd))
    refuse("merge", `\`gh ${cmd}\` changes the repository itself.`);
  if (/^(alias|extension)$/.test(group?.text ?? "") && !/^(list|search)$/.test(sub?.text ?? ""))
    refuse("unreadable", "a `gh` alias or extension can run anything.");
  if (
    group &&
    !/^(auth|browse|cache|completion|config|gist|help|issue|label|org|pr|project|release|repo|ruleset|run|search|secret|status|variable|version|workflow|alias|extension|attestation)$/.test(
      group.text,
    )
  )
    refuse(
      "unreadable",
      `\`gh ${group.text}\` is not a \`gh\` command: an alias or an extension cannot be read.`,
    );
  if (/^(workflow (run|enable)|run rerun|release (create|edit|upload|delete))$/.test(cmd))
    x.approvals.push({ action: "deploy", reason: `\`gh ${cmd}\` can start a deploy` });
}

/** Subcommands that leave the tree they run in as it was. */
const GIT_READS =
  /^(log|show|diff|status|rev-parse|rev-list|ls-files|ls-tree|ls-remote|grep|cat-file|blame|describe|merge-base|shortlog|fetch|for-each-ref|show-ref|name-rev|version|help)$/;

function git(args: Word[], x: Ctx, depth = 0): undefined {
  const { p } = x;
  let at = x.cwd;
  let i = 0;
  for (; args[i]?.text.startsWith("-"); i++) {
    const a = (args[i] as Word).text;
    const next = args[i + 1];
    if (a === "-C" || a === "--git-dir" || a === "--work-tree" || a === "--namespace") {
      if (a === "-C") at = !next || next.dynamic || at === null ? null : resolve(at, next.text);
      else at = null;
      i++;
    } else if (/^--(git-dir|work-tree|namespace|exec-path)=/.test(a)) at = null;
    else if (a === "-c" || a.startsWith("--config-env")) {
      if (configKey(next?.text ?? "") || next?.dynamic || a !== "-c")
        refuse(
          "push",
          "a git setting given on the command line can redirect a push. Leave it out.",
        );
      i++;
    }
  }
  const sub = args[i];
  const rest = args.slice(i + 1);
  if (!sub) return;
  if (sub.dynamic)
    refuse("unreadable", "the git subcommand is only known to the shell. Write it out.");
  const alias = Object.hasOwn(p.aliases, sub.text) ? p.aliases[sub.text] : undefined;
  if (alias !== undefined && depth < 5) {
    const tail = texts(rest).join(" ");
    if (alias.startsWith("!")) return shell(`${alias.slice(1)} ${tail}`, p, x.approvals, at);
    const own = parseShell(alias)[0]?.words ?? [];
    return git([...own, ...rest], { ...x, cwd: at }, depth + 1);
  }
  if (sub.text === "push") return push(rest, at, x);
  if (
    /^(send-pack|http-push)$/.test(sub.text) ||
    (/^(subtree|svn)$/.test(sub.text) && /push|dcommit/.test(texts(rest).join(" ")))
  )
    refuse("push", `use \`git push ${ownPush(p)}\`.`);
  if (sub.text === "config") {
    const key = operands(rest);
    const reads =
      rest.some((w) => /^(--get|--list|-l$)/.test(w.text)) ||
      /^(get|list)$/.test(key[0]?.text ?? "");
    if (!reads && key.length > 1 && key.some((w) => w.dynamic || configKey(w.text)))
      refuse("push", "this git setting can redirect a push.");
  }
  if (sub.text === "remote") {
    // The same settings by another door: `origin` would stop being the remote that was checked.
    const verb = operands(rest)[0];
    if (verb && (verb.dynamic || !/^(show|get-url|update|prune)$/.test(verb.text)))
      refuse("push", "changing a remote can redirect a push.");
  }
  if (!GIT_READS.test(sub.text)) {
    if (at === null)
      refuse("unreadable", "a git command in a directory that cannot be read. Write the path out.");
    else mustBeInside(".", at, p);
    if (/^(worktree|clone|init|archive|bundle)$/.test(sub.text))
      for (const w of operands(rest)) if (/^([/~]|\.\.(\/|$))/.test(w.text)) writable(w, at, p);
  }
}

const configKey = (s: string) =>
  /^(alias|remote|push|url|branch|include|includeif)\.|^core\.(hookspath|sshcommand|gitproxy|worktree)/i.test(
    s,
  );
const ownPush = (p: Policy) =>
  `${p.pushTo[0] ?? "origin"} HEAD:refs/heads/${p.branch ?? "<your branch>"}`;

/**
 * An allow-list: the only push is to the task's own branch, on a remote whose default branch is known
 * to be another one. A list of protected names would have to guess the default branch of every remote.
 */
function push(args: Word[], at: string | null, { p, all }: Ctx): undefined {
  const no = (why: string) =>
    refuse(
      "push",
      p.branch && p.pushTo.length
        ? `${why} The only push allowed is \`git push ${ownPush(p)}\`.`
        : `${why} This task has no branch it may push.`,
    );
  if (!p.branch || !p.pushTo.length) no("push refused.");
  const refs: Word[] = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i] as Word;
    if (a.dynamic) no("the push has a part only the shell knows.");
    if (/^(-o|--push-option)$/.test(a.text)) i++;
    else if (
      /^(--all|--branches|--mirror|--tags|--delete|--prune|--repo|--receive-pack|--exec)/.test(
        a.text,
      ) ||
      /^-[a-z]*d/.test(a.text)
    )
      no(`\`${a.text}\` reaches other branches.`);
    else if (!a.text.startsWith("-")) refs.push(a);
  }
  const [remote, ...specs] = texts(refs);
  if (!remote || !specs.length)
    no("without a remote and a branch, git's own settings choose the destination.");
  if (!p.pushTo.includes(remote as string))
    no(`\`${remote}\` is not a remote whose default branch is known.`);
  for (const spec of specs) {
    const [src, dst] = spec.replace(/^\+/, "").split(":") as [string, string | undefined];
    if (!src) no(`\`${spec}\` deletes a branch.`);
    let to = (dst ?? src).replace(/^refs\/heads\/|^heads\//, "");
    if (dst === undefined && (src === "HEAD" || src === "@")) {
      // Its destination is the branch checked out when it runs, which this same command may change.
      const moved =
        /\bgit\b.*\b(checkout|switch|branch|symbolic-ref|worktree|rebase|bisect)\b/.test(all);
      const now =
        at && !moved
          ? spawnSync("git", ["-C", at, "symbolic-ref", "--short", "-q", "HEAD"], {
              encoding: "utf8",
              timeout: 5000,
            }).stdout
          : "";
      to = String(now ?? "").trim();
    }
    if (to !== p.branch)
      no(`\`${spec}\` goes to ${to ? `\`${to}\`` : "a branch that cannot be read"}.`);
  }
}
