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
 * own command line at run time, or a write by a program it does not know. A script can also edit
 * `.git/config` or a git hook; what the hub does about that is in `dispatch-git.ts`. It is a guard against an agent
 * that takes the wrong step, not a wall against one that hides the step. The walls are outside: branch
 * protection the hub's credential cannot bypass, a credential with no publish rights, an OS sandbox.
 * So where a command cannot be read, the answer is no, with the readable form in the reason.
 */
import { spawnSync } from "node:child_process";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { bare, delegationReason } from "../agent-runtime/delegation.mjs";
import { routesReason } from "../agent-runtime/routes-scope.mjs";
import { blocksForever, deployReason, killReason } from "../agent-runtime/shell-guard.mjs";
import type { RoutesResolution } from "../scope/routes.ts";
import { TAKEN_OUT } from "../server/org-tools.ts";
import {
  type KnownVars,
  MARK,
  type ShellCommand,
  type Word,
  isPlain,
  parseShell,
} from "./dispatch-shell.ts";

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
  /** Taking the organization's credential out of its tool, or putting another login in its place. */
  credential: "never",
  /** A command this file cannot read. */
  unreadable: "never",
  /** Content that goes live without the CMS's own review branch, a product catalog included. */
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
  /**
   * The organization's tokens in the agent's environment, by variable; empty = it was given none. Absent = the
   * dispatch is not an organization's, and the rules about them do not apply.
   */
  secrets?: Record<string, string>;
  /** The page whose CMS entry the owner approved creating (`DispatchInput.cmsCreate`). */
  cmsCreate?: string;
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
    if (p.secrets && readsProcess(input, cwd)) refuse("credential", WHOLE_ENV);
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
      if (p.secrets && handlesCredential(command, p.secrets)) refuse("credential", TOOL_ONLY);
      const endless = blocksForever(command);
      if (endless && input.run_in_background !== true) refuse("endless-wait", endless);
      shell(command, p, approvals, cwd, true);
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

// ---- the organization's credentials ---------------------------------------------------------------

const TOOL_ONLY =
  "`gh`, `git`, `parity cms` and `parity catalog` read their credential themselves, and it is the only one for this task. Run the tool without naming, printing or replacing it; if the tool is refused, say so in your reply.";
const LOGIN = [...TAKEN_OUT, "GH_CONFIG_DIR"].join("|");
const TOKEN = TAKEN_OUT.filter((k) => k.endsWith("_TOKEN")).join("|");
const LOGIN_NAME = new RegExp(`^(${LOGIN})$`);
const LOGIN_USE = new RegExp(
  `\\$\\{?[!#]?(${TOKEN})\\b|\\b(${LOGIN})=|\\b(env|ENV|ENVIRON)(\\.["']?|(\\?\\.)?\\[\\s*["'\`]|\\{\\s*["']?)(${LOGIN})\\b|\\b(unset|printenv|environ|getenv)\\b[^\\n;|&]*\\b(${LOGIN})\\b|\\benv\\s+(-[a-zA-Z]*[iu]|--(ignore-environment|unset))`,
);
/**
 * A request made by hand with the token would pass every approval below, which read the commands of the tools.
 * Text, like the rest of this file: a search for a variable's name is not a use of it.
 */
const handlesCredential = (command: string, secrets: Record<string, string>) =>
  LOGIN_USE.test(command) || Object.values(secrets).some((v) => command.includes(v));
/** `v=GH_TOKEN`: the name is only worth holding to read the variable through it. */
const HOLDS_NAME = new RegExp(`^\\w+=(${TOKEN})$`);
/** `${!v}`, and zsh's `${(P)v}`. `${!GH*}` and `${!list[@]}` give names and keys, not values. */
const INDIRECT = /\$\{(\(\w*P|!\w+(?!\w|[*@]\}|\[[*@]\]\}))/;
/** The same use after the shell took the quotes out (`GH_TOK''EN`), or through a second variable. */
const hidesCredential = ({ words, stdin }: ShellCommand, secrets: Record<string, string>) =>
  handlesCredential(texts(words).join(" "), secrets) ||
  words.some((w) => HOLDS_NAME.test(w.text)) ||
  [...words, stdin].some((w) => w?.dynamic && INDIRECT.test(w.text));

const WHOLE_ENV =
  "this prints the whole environment, and the organization's credential is in it. Read one variable by its name: `printenv NODE_ENV`, `process.env.NODE_ENV`.";

const PID = "/proc/(self|thread-self|\\d+|[^/]*[$*?[{][^/]*)";
/** `/proc/<pid>/root` is a link to `/`, so any path can start with it. */
const ROOT = `^(${PID}(/task/[^/]+)?/root)*`;
/** `/proc/<pid>/environ`, and a glob that finds it. */
const PROC_ENV = new RegExp(`${ROOT}${PID}/(task/[^/]+/)?(environ|(e[a-z]*)?[*?[{][^/]*)$`);
/** A directory whose recursive read reaches that file. */
const PROC_DIR = new RegExp(`${ROOT}(/|/proc|${PID}(/task(/[^/]+)?|/root)?)$`);
/** `if=/proc/…` and curl's `@/proc/…` name the file too. */
const inProc = (re: RegExp, path: string, cwd: string | null) =>
  re.test(posix.resolve(cwd ?? "/", path.replace(/^[^/]*[=@](?=\/)/, "")));
const isProcEnv = ({ text, dynamic }: Word, cwd: string | null) =>
  inProc(PROC_ENV, text, cwd) ||
  // `$p/environ`, and `environ` after a `cd` that cannot be read.
  (dynamic && /\$.*\/environ$/.test(text)) ||
  (cwd === null && /^(\.\/)?environ$/.test(text));

/** The same file through a tool that takes a path. A search of `/proc/<pid>` reads it without naming it. */
const readsProcess = ({ file_path, path }: Record<string, unknown>, cwd: string): boolean =>
  (typeof file_path === "string" && inProc(PROC_ENV, file_path, cwd)) ||
  (typeof path === "string" && (inProc(PROC_ENV, path, cwd) || inProc(PROC_DIR, path, cwd)));

/** Per launcher, the short options whose value is the next word, and how many operands come before the program. */
const WRAPS: Record<string, [valued: string, operands?: number]> = {
  env: ["uCP"],
  command: [""],
  builtin: [""],
  exec: ["a"],
  sudo: ["ugpCDhRrTtU"],
  doas: ["uC"],
  nohup: [""],
  setsid: [""],
  time: ["fo"],
  timeout: ["sk", 1],
  gtimeout: ["sk", 1],
  nice: ["n"],
  ionice: ["cnp"],
  stdbuf: ["ioe"],
  caffeinate: ["tw"],
  xargs: ["nPsLdEaRSIJ"],
  parallel: ["jnNLIa"],
  watch: ["n"],
  flock: ["wE", 1],
  script: ["", 1],
  npx: ["p"],
  bunx: ["p"],
  pnpx: ["p"],
  npm: ["w"],
  pnpm: ["CF"],
  yarn: [""],
  bun: [""],
  parity: [""],
  busybox: [""],
  toybox: [""],
  uv: ["pw"],
  poetry: ["CP"],
  pipenv: [""],
  conda: ["np"],
};
/** These run a program only after one of their subcommands. */
const BY_SUBCOMMAND = /^(npm|pnpm|yarn|bun|parity|uv|poetry|pipenv|conda)$/;
const LONG_VALUED =
  /^--(signal|kill-after|adjustment|unset|chdir|user|group|max-\w+|delimiter|arg-file|jobs|package|workspace|filter|prefix|cwd|dir|directory|project|python|with(-\w+)?|extra|env-file|name)$/;

/**
 * The command a launcher runs; empty when it was given none, null when `words` is no launcher.
 * `run` tries every word a launcher holds instead, which would read `timeout 9 grep env` as a run of `env`.
 */
function launched(words: Word[]): Word[] | null {
  const name = nameOf(words[0]);
  const wrap = Object.hasOwn(WRAPS, name) ? WRAPS[name] : undefined;
  if (!wrap) return null;
  const [valued, before = 0] = wrap;
  const takesNext = (a: string) =>
    LONG_VALUED.test(a) || (valued && new RegExp(`^-[a-zA-Z0-9]*[${valued}]$`).test(a));
  let i = 1;
  for (; words[i]?.text.startsWith("-"); i++) {
    const a = (words[i] as Word).text;
    if (name === "command" && /^-[a-z]*[vV]/.test(a)) return null; // it looks a program up
    const split = name === "env" ? /^(?:-[iv0]*S|--split-string(?:=|$))(.*)$/s.exec(a) : null;
    if (split) {
      const text = split[1] || words[++i]?.text || "";
      return launched([
        words[0] as Word,
        ...(parseShell(text)[0]?.words ?? []),
        ...words.slice(i + 1),
      ]);
    }
    if (takesNext(a)) i++;
  }
  if (name === "env") while (ASSIGNS.test(words[i]?.text ?? "")) i++;
  if (BY_SUBCOMMAND.test(name)) {
    if (!/^(exec|x|run|run-script|dlx)$/.test(words[i]?.text ?? "")) return null;
    for (i++; words[i]?.text.startsWith("-"); i++) if (takesNext((words[i] as Word).text)) i++;
  }
  return words.slice(i + before);
}

/** A read of the environment that names no variable, by the language of the inline code. */
const JS_PROCESS = `(\\bprocess|\\b(require|import)\\(\\s*["'\`](node:)?process["'\`]\\s*\\)\\)?)`;
/** `{ env }`, whole or with a rest. `{ env: { PORT } }` names what it takes. */
const JS_TAKES_ENV =
  "\\{[^{}]*\\benv\\b(?!\\s*:\\s*\\{(?![^{}]*\\.\\.\\.))[^;{}]*(\\{[^{}]*\\}[^;{}]*)?\\}";
const JS_ENV = [
  // `const { PORT } = process.env` names what it takes.
  `(?<!\\{(?![^{}]*\\b(?:${TOKEN})\\b)[^{}.]*\\}\\s*=\\s*)(${JS_PROCESS}|\\bBun|\\bimport\\.meta)\\s*(\\??\\.\\s*env\\b|\\[\\s*["'\`]env["'\`]\\s*\\])(?![\\w$])(?!\\s*(\\?\\.|\\.|\\[))`,
  "\\bDeno\\.env\\.toObject\\b",
  `${JS_TAKES_ENV}\\s*=\\s*(await\\s+|\\(await\\s+)?${JS_PROCESS}(?!\\s*\\??[.[])`,
  `\\bimport\\s*\\{[^{}]*\\benv\\b[^{}]*\\}\\s*from\\s*["'](node:)?process["']`,
].join("|");
const INLINE_ENV: Array<[RegExp, RegExp]> = [
  [/^(node|bun|deno|tsx|ts-node)$/, new RegExp(JS_ENV)],
  [/^[gmn]?awk$/, /(?<!\/)(?<!["']\s+in\s+)\bENVIRON\b(?!\s*\[)/],
  // `.env`, `{env: 1}` and `$env` are the input's or the caller's own.
  [
    /^((go|ja)?j|y)q$/,
    /(?<![\w.$/])env\b(?!\s*(\.\s*["\w]|\[\s*"|[:(]))|\$ENV\b(?!\s*(\.|\[\s*"))/,
  ],
  [
    /^python[\d.]*$/,
    /(?<!\bimport\s[\w\s,(]*)(?<!["']\s+(not\s+)?in\s+(os\.)?)\benvironb?\b(?!\s*(\[|\.(get|pop|setdefault)\b))/,
  ],
  [/^ruby$/, /\bENV\b(?!\s*(\[|\.(fetch|key\?|has_key\?|include\?|delete|store|values_at|slice)))/],
  [/^perl$/, /%\s*\{?\s*(::|main::)?ENV\b/],
];

/** The filter of a `jq`, without its strings (but those that hold code) and its `{name, env}`. */
function jqFilter(argv: string[]): string {
  const own = argv.filter(
    (_, i) =>
      !/^--(arg|argjson|slurpfile|rawfile|indent)$/.test(argv[i - 1] ?? "") &&
      !/^--(arg|argjson|slurpfile|rawfile)$/.test(argv[i - 2] ?? ""),
  );
  const filter = own.find((a) => !/^(-.*|e|ea|eval|eval-all)$/.test(a)) ?? "";
  return filter.replace(/"([^"\\]|\\[^(])*"/g, '""').replace(/\{[\w\s,]*\}/g, "{}");
}

/** The code an interpreter was handed: after `-e`/`-c`/`-p`/`eval`, or on its input when it runs no file. */
function inlineCode(name: string, args: Word[], c: ShellCommand, all: string): string {
  const argv = texts(args);
  if (name.endsWith("awk")) return argv.join("\n");
  if (/^((go|ja)?j|y)q$/.test(name)) return jqFilter(argv);
  const runsFile = operands(args).length > 0 && !argv.includes("-");
  const stdin = runsFile ? "" : (c.stdin?.text ?? (argv.every((a) => a === "-") ? all : ""));
  // `bun run rg -e …`: the option belongs to another program.
  const at = /^(run|x|exec|test)$/.test(argv[0] ?? "")
    ? -1
    : argv.findIndex((a) => /^(-\w*[ecpE]|--(eval|print)\b|eval$)/.test(a));
  return [...(at < 0 ? [] : argv.slice(at)), stdin].join("\n");
}

/** What makes a string in inline code a command. A bare `exec(` is also a regular expression's. */
const SPAWNS =
  /\b(system|popen\w*|spawn\w*|execSync|execFile\w*|exec[lv]\w*|subprocess|getoutput|getstatusoutput|child_process|open3|getline)\b|(?<![.\w])exec\b\s*\(?\s*["']|\$`/i;
/** Ruby and perl run what is in these. */
const TICKS = /(?:%x|\bqx)\s*[^\w\s]([^)}\]|/!]*)|`([^`]*)`/g;
/** `x["env"]` and `{"env": 1}` are keys. */
const STRINGS = /(?<![\w)\]]\s*\[\s*)(["'`])((?:\\.|(?!\1)[^\\])*)\1(?!\s*:)/gs;

/** Inline code that has a shell or a program print the environment: each command in it is read as one. */
function spawnsDump(name: string, code: string, x: Ctx): boolean {
  const ran = /^(ruby|perl)$/.test(name)
    ? [...code.matchAll(TICKS)].map((m) => m[1] ?? m[2] ?? "")
    : [];
  // `["sh", "-c", "env"]` is one command, not three.
  if (SPAWNS.test(code))
    for (const m of code.replace(/(["'`])\s*,\s*\[?\s*\1/g, " ").matchAll(STRINGS))
      ran.push(m[2] as string);
  return ran.some((command) => {
    try {
      shell(command, x.p, [], x.cwd);
    } catch (e) {
      if (!(e instanceof Refused)) throw e;
      // The string may be no command at all, so no other rule reads it.
      return e.verdict.action === "credential";
    }
    return false;
  });
}

/** `ps e`, `ps auxe`, `ps -E`: the environment of each process. `ps -e` is every process, and `-o etime` a column. */
function psPrintsEnv(argv: string[]): boolean {
  return argv.some((a, i) => {
    if (/(^|[,=])environ\b/.test(a)) return true;
    if (/^(-[a-zA-Z]*[oOpuUgGtCsSk]|[a-zA-Z]*[oOptUk]|--[a-z]+)$/.test(argv[i - 1] ?? ""))
      return false;
    if (/^-[a-zA-Z]/.test(a)) return a.replace(/[oOpuUgGtCsSk].*$/, "").includes("E");
    return /^[a-zA-Z]/.test(a) && a.replace(/[oOptUk].*$/, "").includes("e");
  });
}

/** Whether this command prints every variable, the credential with them, without naming one. */
function printsEnvironment(given: Word[], c: ShellCommand, x: Ctx): boolean {
  // Only a shell runs `set`; `npm run set` is a script of that name.
  let inShell = true;
  for (let words: Word[] | null = given; words; words = launched(words)) {
    const [bin, ...args] = words;
    if (!bin) return false;
    const name = nameOf(bin);
    const argv = texts(args);
    const none = !argv.some((a) => !/^[-+]/.test(a));
    if (name === "env" && launched(words)?.length === 0) return true;
    // `printenv NODE_$(…)`: a name only the shell knows can be the credential's.
    if (name === "printenv" && (none || args.some((w) => w.dynamic))) return true;
    // Its database lists the environment.
    if (/^g?make$/.test(name) && argv.some((a) => /^(-[^-CEfIjloW]*p|--print-da)/.test(a)))
      return true;
    if (name === "ps" && psPrintsEnv(argv)) return true;
    if (inShell) {
      if (name === "set" && !argv.length) return true;
      if (name === "export" && (none || argv.some((a) => /^-[a-z]*p/.test(a)))) return true;
      if (/^(declare|typeset)$/.test(name)) {
        // `-f` and `-F` print functions.
        if (none && !argv.some((a) => /^-[a-zA-Z]*[fF]/.test(a))) return true;
        if (
          argv.some((a) => /^-[a-zA-Z]*p/.test(a)) &&
          args.some((w) => w.dynamic || LOGIN_NAME.test(w.text))
        )
          return true;
      }
      if (name === "compgen" && /(^|\s)-([a-z]*[ve]|A\s*(variable|export))\b/.test(argv.join(" ")))
        return true;
    }
    const whole = INLINE_ENV.find(([lang]) => lang.test(name))?.[1];
    if (whole) {
      const code = inlineCode(name, args, c, x.all);
      if (whole.test(code) || /\/proc\/\S+\/environ\b/.test(code)) return true;
      if (spawnsDump(name, code, x)) return true;
    }
    if (!/^(command|builtin|time)$/.test(name)) inShell = false;
  }
  return false;
}

/** The files a command names, without the pattern of a search: that one is text. */
function filesNamed({ words, reads }: ShellCommand): Word[] {
  const at = words.findIndex((w) => /^([efz]?grep|rg|ag)$/.test(nameOf(w)));
  if (at < 0 || words.some((w) => /^(-\w*[ef]|--(regexp|file)\b)/.test(w.text)))
    return [...words, ...reads];
  const pattern = operands(words.slice(at + 1))[0];
  return [...words.filter((w) => w !== pattern), ...reads];
}

/** A search of a whole directory of `/proc`, the current one when it names none. */
const searchesProcess = (c: ShellCommand, cwd: string | null) =>
  c.words.some(
    (w, i) =>
      /^(rg|ag)$/.test(nameOf(w)) ||
      (/^[efz]?grep$/.test(nameOf(w)) &&
        c.words.slice(i).some((a) => /^(-[a-zA-Z]*[rR]|--(dereference-)?recursive$)/.test(a.text))),
  ) && [...filesNamed(c), { text: "." }].some((w) => inProc(PROC_DIR, w.text, cwd ?? "/unknown"));

// ---- files --------------------------------------------------------------------------------------

/**
 * The path with every link in the part that exists resolved: a link inside the worktree can lead out.
 * `native` also gives the name its case on disk: `.GIT/config` is `.git/config` on macOS and Windows.
 */
function real(path: string): string {
  try {
    return realpathSync.native(path);
  } catch {
    const up = dirname(path);
    return up === path ? path : join(real(up), basename(path));
  }
}
/** Where `path` is under `root`, one name each; null when it is outside. */
function under(root: string, path: string): string[] | null {
  const r = relative(real(root), path);
  const parts = r.split(sep);
  return parts[0] === ".." || isAbsolute(r) ? null : parts;
}
/** `.git`, and the other names Windows and macOS open it by. */
const DOT_GIT = /^(\.git|git~\d)[. ]*(:.*)?$/i;

/** Where agents/*.md tell an agent to leave its result, under `.parity/`. State, approvals, events and scope are not here. */
const AGENT_OUTPUT = ["briefs", "catalog", "hunt", "jobs", "qa"];

function mustBeInside(path: string, cwd: string, p: Policy): void {
  const full = real(resolve(cwd, path.replace(/^~(?=[\\/]|$)/, homedir())));
  if (under(p.scratch, full)) return;
  if (AGENT_OUTPUT.some((d) => under(join(p.dir, d), full))) return;
  const at = under(p.worktree, full);
  // The worktree usually sits inside `.parity/`, and the state files beside it are the hub's to write.
  if (at && !DOT_GIT.test(at[0] ?? "") && (!under(p.dir, full) || under(p.dir, real(p.worktree))))
    return;
  refuse(
    "outside-worktree",
    `${path} is outside this task's worktree (${p.worktree}). Write inside it, or under $TMPDIR for a temporary file.`,
  );
}

/** A path in a command: known → checked; half known → only a plain start inside the tree, or `$TMPDIR/`. */
function writable(w: Word, cwd: string | null, p: Line): void {
  if (/^\/dev\/(null|stdout|stderr|tty|fd\/\d+)$/.test(w.text)) return;
  const proven = p.launched ? undefined : PROVEN.get(w);
  const paths = proven ?? (w.dynamic || w.text.includes("..") ? undefined : [w.text]);
  if (proven && (cwd !== null || proven.every((v) => isAbsolute(v)))) {
    for (const v of proven) mustBeInside(v, cwd ?? p.worktree, p);
    return;
  }
  if (cwd === null && p.dirs && !p.launched && paths) {
    for (const dir of p.dirs) for (const v of paths) mustBeInside(v, dir, p);
    return;
  }
  const tmp = w.dynamic && /^\$(TMPDIR|\{TMPDIR\})(?=\/)/.exec(w.text);
  if (tmp && p.tmpMoved)
    refuse(
      "unreadable",
      "this command gives `$TMPDIR` another value, so a write under it cannot be read. Leave the variable as it is.",
    );
  // With its links resolved, like any path: one in the scratch directory can lead out of it.
  if (tmp && !w.text.includes("..")) {
    mustBeInside(p.scratch + w.text.slice(tmp[0].length), p.worktree, p);
    return;
  }
  if (w.dynamic && (/^[$`]|^$/.test(w.text) || w.text.includes("..")))
    refuse(
      "unreadable",
      w.text.includes(UNKNOWN.text)
        ? "changes the files its input names, which this policy cannot see. Use `find <dir> … -exec <command> {} +`."
        : 'writes to a path only the shell knows. Write the path out, start it with `$TMPDIR/`, or loop over literal words: `for u in a b; do curl -o "$u.webp" …; done`.',
    );
  if (cwd === null && !isAbsolute(w.text))
    refuse(
      "unreadable",
      'writes to a relative path after a `cd` that cannot be read. Write to `$TMPDIR/<file>`, or make `cd "$TMPDIR"` the only `cd`, in a command that sets no variable and makes no link.',
    );
  mustBeInside(w.text, cwd ?? p.worktree, p);
}

// ---- shell --------------------------------------------------------------------------------------

const SHELLS = /^(ba|z|da|k|fi)?sh$/;
/** Run another program given in their own arguments: every known program after them is judged as a command. */
const LAUNCHERS =
  /^(env|sudo|doas|command|builtin|exec|nohup|setsid|time|timeout|gtimeout|nice|ionice|stdbuf|caffeinate|xargs|parallel|watch|flock|script|npx|bunx|pnpx|bun|npm|pnpm|yarn|corepack|parity|busybox|toybox|uv|poetry|pipenv|conda)$/;
const KNOWN =
  /^(env|find|git|gh|hub|wrangler|parity|vtex-cms|catalog|vtex|vercel|netlify|eval|pkill|killall|fuser|kill|curl|wget|tee|cp|mv|rm|ln|rsync|sed|dd|touch|truncate|install|node|bun|deno|python[\d.]*|perl|ruby|xargs|npm|pnpm|yarn|make|script|((ba|z|da|k|fi)?sh))$/;
const RESERVED = /^([{}!]|if|then|else|elif|do|while|until|fi|done|for|case|esac|in|coproc)$/;
/** Code handed to an interpreter inline is not parsed, only searched. */
const INLINE_RISK =
  /\bgit\b[\s\S]{0,60}\bpush\b|\bgh\b[\s\S]{0,60}\bmerge\b|\/merge\b|mergePullRequest|wrangler[\s\S]{0,40}deploy|allow-main/;

/** Letters of curl that take no value. */
const CURL_FLAGS = "#0-6afgiIjklLMnNOpqRsSvZ";
/** An option of curl or wget that makes the request a write, also inside a cluster (`-sX`). */
const CURL_WRITE = new RegExp(
  `^(-[${CURL_FLAGS}]*[XdFT]|--(request|data|form|json|method|post|upload|body))`,
);

/** The next word is a script, or the file of one. Without `i`: what follows it there is the backup's suffix. */
const SED_SCRIPT = /^(-[nErsuz]*[ef]|--(expression|file))$/;
const DEPLOY_SCRIPT = /^(deploy|publish|release)([._-].*)?$/;

/** `wrangler@4`, `git.exe`, and `GIT`, which macOS and Windows run too. */
const nameOf = (w: Word | undefined) =>
  basename(w?.text ?? "")
    .replace(/(?<=.)@.*$/, "")
    .replace(/\.(exe|cmd|bat)$/i, "")
    .toLowerCase();
const operands = (ws: Word[]) => ws.filter((w) => !w.text.startsWith("-"));
const texts = (ws: Word[]) => ws.map((w) => w.text);
/** What an option was given: `-t X`, `-rtX`, `--long X`, `--long=X`. `flags`: letters without a value, which may stand before it. */
function values(args: Word[], flags: string, short: string, long: string): Word[] {
  const re = new RegExp(`^(?:-[${flags}]*?${short}|--${long}(?:=|$))(.*)$`, "s");
  return args.flatMap((w, i) => {
    const m = re.exec(w.text);
    if (!m) return [];
    return m[1] || w.text.endsWith("=") ? [{ ...w, text: m[1] ?? "" }] : args.slice(i + 1, i + 2);
  });
}
const UNKNOWN: Word = { text: "$INPUT", dynamic: true };

/** `xargs` and `parallel` put words from their input into the command: they become words only the shell knows. */
function fed(words: Word[]): Word[] {
  const launcher = nameOf(words[0]);
  if (!/^(xargs|parallel)$/.test(launcher)) return words;
  let token: string | undefined;
  let i = 1;
  for (; words[i]?.text.startsWith("-"); i++) {
    const a = (words[i] as Word).text;
    const m = /^(?:-[0oprtx]*[IJ]|-[0oprtx]*i(?=.)|--replace=)(.*)$/.exec(a);
    if (m) token = m[1] || words[++i]?.text;
    else if (/^(-[0oprtx]*i|--replace)$/.test(a)) token = "{}";
    else if (/^(-[0oprtx]*[nPsLdEaRSj]|--(max-\w+|delimiter|arg-file|jobs))$/.test(a)) i++;
  }
  if (i >= words.length) return words; // no command: it prints
  if (launcher === "parallel" && words.some((w) => w.text.includes("{}"))) token = "{}";
  if (!token) return [...words, UNKNOWN];
  return words.map((w, k) =>
    k >= i && w.text.includes(token)
      ? {
          text: w.text.replaceAll(token, UNKNOWN.text),
          // The script of `sh -c` is still text: it is read with the unknown word in it.
          dynamic: !/^-[a-z]*c$/.test(words[k - 1]?.text ?? ""),
        }
      : w,
  );
}

/** What one command line adds to the policy it is judged by. */
interface Line extends Policy {
  /** It gives `$TMPDIR` a value of its own. */
  tmpMoved?: boolean;
  /**
   * After a `cd` into `$TMPDIR`: every directory the shell can be in, the one it started in too, because a `cd` can
   * fail or not run. A relative write has to be allowed from each. The rest of the policy still reads "not known".
   */
  dirs?: string[];
  /** Judging what a launcher runs: it may start it elsewhere (`env -C /etc`), so nothing is proven for it. */
  launched?: true;
}

/**
 * Every value a word can have, when each variable in it has one this file can prove (`$TMPDIR`, a loop's over literal
 * words). Kept by the word itself: a piece cut from it (`-o$u`, `of=$u`) is another word, and not known. Only
 * `writable` and `cd` ask: a program, a branch or a script with a variable in it is refused as before.
 */
const PROVEN = new WeakMap<Word, string[]>();
const MAX_VALUES = 64;
/** Commands that can change a variable, or where the shell is, with no word here saying so; and `case`, whose `)` this parser takes for a subshell's. */
const SETS =
  /^(source|eval|trap|alias|builtin|function|declare|typeset|local|readonly|export|read|mapfile|readarray|getopts|unset|let|print|vared|coproc|select|wait|enable|emulate|setopt|shopt|chdir|case)$/;
/** These can put a link where a later write of the same line goes through. */
const LINKS = /^(ln|link|mv|rsync|ditto|tar|bsdtar|unzip|cpio|pax)$/;
const hides = (c: ShellCommand) => {
  const said = texts(c.words);
  const has = (name: string) => c.words.some((w) => nameOf(w) === name);
  return (
    said.some((t) => SETS.test(t) || /\bIFS\b/.test(t)) ||
    c.words.some((w) => LINKS.test(nameOf(w))) ||
    programWords(c.words)[0]?.text === "." ||
    (has("cp") && said.some((t) => t.startsWith("-"))) ||
    (has("set") && said.some((t) => /^[-+]\w*A/.test(t))) ||
    (has("printf") && c.words.some((w) => /^-v|^\$/.test(w.text)))
  );
};
/**
 * `TMPDIR=`, `read TMPDIR`, `printf -vTMPDIR`, `r=TMPDIR`; quotes inside an `eval` do not hide it. `env -i` and `sudo`
 * start a program without it, and `$TMPDIR/etc` is then `/etc`.
 */
const movesTmp = (commands: ShellCommand[]) =>
  commands.some(
    ({ words }) =>
      words.some((w) => /^(sudo|doas)$/.test(nameOf(w))) ||
      (words.some((w) => nameOf(w) === "env") &&
        words.some((w) => /^(-\w*i\w*|-|--ignore-environment)$/.test(w.text))) ||
      texts(words).some((t) =>
        /(^|[^\w.$])TMPDIR($|\+?=(?!=)|\[|\})|=TMPDIR$|^-\w*TMPDIR$/.test(
          t.replace(/["'\\]/g, "").replace(/\$(TMPDIR\b|\{TMPDIR\})/g, ""),
        ),
      ),
  );
/** A `cd` in or after a loop: the loop's next turn can start in another directory. */
const cdAfterLoop = (commands: ShellCommand[]) => {
  const has = (re: RegExp) => (c: ShellCommand) => c.words.some((w) => re.test(w.text));
  const loop = commands.findIndex(has(/^(for|while|until|repeat)$/));
  return loop >= 0 && commands.slice(loop).some(has(/^(cd|pushd|popd)$/));
};
const moves = (commands: ShellCommand[], name: string) => {
  const ref = new RegExp(`\\$(${name}\\b|\\{${name}\\})`, "g");
  const set = new RegExp(`(^|[^\\w.$-])${name}(\\+?=(?!=)|\\[|\\}|\\+\\+|--)|(\\+\\+|--)${name}$`);
  return commands.some((c) =>
    c.words.some(
      (w, i) =>
        set.test(w.text.replace(ref, "")) || (w.text === name && c.words[i - 1]?.text !== "for"),
    ),
  );
};

/** Fills `PROVEN` for a line, or leaves it all unknown. A second reading, so the first one stays what is judged. */
function prove(command: string, commands: ShellCommand[], p: Line): void {
  // After `$'…'` this parser and the shell can disagree on where a quote ends.
  if (/[\uE000\uE001]|\$'/.test(command) || commands.some(hides) || cdAfterLoop(commands)) return;
  const known: KnownVars = {
    vars: new Map(isPlain(p.scratch) ? [["TMPDIR", [p.scratch]]] : []),
    used: [],
  };
  const all = (cs: ShellCommand[]) => cs.flatMap((c) => [...c.words, ...c.writes]);
  const again = all(parseShell(command, known));
  const words = all(commands);
  if (again.length !== words.length) return;
  for (const [i, w] of words.entries()) {
    const marked = again[i] as Word;
    if (!w.dynamic || marked.dynamic) continue;
    let values = [""];
    // Odd parts are the indexes the marks hold.
    for (const [k, part] of marked.text.split(MARK).entries()) {
      const use = k % 2 ? known.used[Number(part)] : undefined;
      if (use && (use.name === "TMPDIR" ? p.tmpMoved : moves(commands, use.name))) values = [];
      const next = use ? use.values : [part];
      if (values.length * next.length > MAX_VALUES) values = [];
      values = values.flatMap((v) => next.map((n) => v + n));
    }
    if (values.length && values.every((v) => v && !v.startsWith("-") && !v.includes("..")))
      PROVEN.set(w, values);
  }
}

/** `top`: the agent's own line, not one inside it: what a nested shell was handed keeps the plain reading. */
function shell(
  command: string,
  given: Line,
  approvals: Verdict[],
  from: string | null,
  top = false,
): undefined {
  let commands: ShellCommand[];
  try {
    commands = parseShell(command);
  } catch (e) {
    return refuse("unreadable", `the command cannot be read (${(e as Error).message}).`);
  }
  const all = commands.map((c) => texts(c.words).join(" ")).join("\n");
  const line: Line = { ...given, tmpMoved: given.tmpMoved || movesTmp(commands), dirs: undefined };
  if (top) prove(command, commands, line);
  let cwd = from;
  let dirs: string[] | undefined;
  let moved = false;
  for (const c of commands) {
    const p: Line = { ...line, dirs };
    if (p.secrets) {
      if (hidesCredential(c, p.secrets)) refuse("credential", TOOL_ONLY);
      if (filesNamed(c).some((w) => isProcEnv(w, cwd)) || searchesProcess(c, cwd))
        refuse("credential", WHOLE_ENV);
    }
    for (const w of c.writes) writable(w, cwd, p);
    if (
      c.words.some((w) =>
        /^GIT_(CONFIG|DIR|WORK_TREE|COMMON_DIR|EXEC_PATH|NAMESPACE|TEMPLATE_DIR)\w*=/.test(w.text),
      )
    )
      refuse("push", "a git setting in the environment can redirect a push. Leave it out.");
    const x: Ctx = { p, approvals, cwd, all };
    let words = c.words;
    for (;;) {
      if (words[0]?.text === "case" && words[1]?.dynamic)
        refuse(
          "unreadable",
          'a `case` on a variable cannot be read here. Use `if grep -q "…" <<< "$x"; then …; fi`. `parity preview up` needs neither: it waits by itself.',
        );
      if (words[0]?.text === "function")
        words = words.slice(2); // its body follows its name
      else if (words[0] && ASSIGNS.test(words[0].text)) {
        setsProgram(words[0], x);
        words = words.slice(1);
      } else if (words[0]?.text === "time")
        words = launched(words) ?? []; // `-p` is an option of `time`, not the program
      else if (words[0] && RESERVED.test(words[0].text)) words = words.slice(1);
      else break;
    }
    if (!words.length) continue;
    if (words[0]?.text === "cd" || words[0]?.text === "pushd") {
      const [to, more] = operands(words.slice(1));
      const [dir] = (to && !more && PROVEN.get(to)) || [];
      dirs =
        dir && from !== null && (dirs || !moved) && isAbsolute(dir) && under(p.scratch, real(dir))
          ? [...(dirs ?? [from]), dir]
          : undefined;
      moved = true;
      cwd = !to || to.dynamic || cwd === null ? null : resolve(cwd, to.text);
      continue;
    }
    // `command cd /etc`: it moves this shell as well.
    if (words.some((w) => /^(cd|pushd)$/.test(w.text))) {
      dirs = undefined;
      moved = true;
    }
    run(words, c, x);
  }
}

const ASSIGNS = /^[A-Za-z_]\w*\+?=/;

/**
 * The program one simple command runs, read the way `shell` and `run` read it: past assignments, keywords and
 * launchers (`env X=1 timeout 60 npx parity probe` → `parity probe`). For a reader that counts programs
 * (`timeline/shell-usage.ts`): a second reading of launchers would count what this policy does not judge.
 * `parity` stops it, because `parity exec` is a command of its own to that reader.
 */
export function programWords(given: Word[]): Word[] {
  let words = given;
  for (;;) {
    if (words[0]?.text === "function") words = words.slice(2);
    else if (words[0] && (ASSIGNS.test(words[0].text) || RESERVED.test(words[0].text)))
      words = words.slice(1);
    else if (nameOf(words[0]) === "parity") return words;
    else {
      const inner = launched(words);
      if (!inner?.length) return words;
      words = inner;
    }
  }
}
export { nameOf as programName };
/** `GIT_EDITOR=…`: git runs the value, so it is judged as a command. */
function setsProgram(w: Word, x: Ctx): void {
  const m =
    /^(?:GIT_(?:SSH|SSH_COMMAND|ASKPASS|EXTERNAL_DIFF|EDITOR|SEQUENCE_EDITOR|PAGER|PROXY_COMMAND)|SSH_ASKPASS|PAGER|EDITOR|VISUAL)=(.+)$/s.exec(
      w.text,
    );
  if (m) nested({ ...w, text: m[1] as string }, "the program this variable names", x);
}

/** One simple command, and every known program that a launcher in it runs. */
function run(given: Word[], c: ShellCommand, x: Ctx): void {
  if (x.p.secrets && printsEnvironment(given, c, x)) refuse("credential", WHOLE_ENV);
  const words = fed(given);
  program(words, c, x);
  // `env X=1 timeout 60 git push`, `parity exec -- git push`.
  const launcher = nameOf(words[0]);
  if (!LAUNCHERS.test(launcher)) return;
  // `npm install vercel` names a program and does not run it; so does `uv pip install x`.
  if (/^(uv|poetry|pipenv|conda)$/.test(launcher) && !launched(words)) return;
  if (
    /^(npm|pnpm|yarn|bun)$/.test(launcher) &&
    /^(i|install|add|remove|why|view|info)$/.test(words[1]?.text ?? "")
  )
    return;
  if (
    (words[1]?.dynamic || launched(words)?.[0]?.dynamic) &&
    /^(env|command|exec|nohup|time|xargs|npx|bunx)$/.test(launcher)
  )
    refuse("unreadable", "the program it runs is only known to the shell. Write it out.");
  for (let i = 1; i < words.length; i++)
    if (KNOWN.test(nameOf(words[i]))) program(words.slice(i), c, inLauncher(x));
}

const inLauncher = (x: Ctx): Ctx => ({ ...x, p: { ...x.p, launched: true } });

/** A command inside the command. */
function nested(w: Word | undefined, what: string, x: Ctx): undefined {
  if (!w || w.dynamic) return refuse("unreadable", `${what} cannot be read. Write it out.`);
  return shell(w.text, x.p, x.approvals, x.cwd);
}

/** What `find` runs or deletes is under its starting paths, so they stand in for `{}`. */
function find(args: Word[], c: ShellCommand, x: Ctx): undefined {
  let i = 0;
  while (/^-([HLPEXdsxfD]+|O\d)$/.test(args[i]?.text ?? "")) i++;
  const from: Word[] = [];
  while (args[i] && !/^[-(!]/.test((args[i] as Word).text)) from.push(args[i++] as Word);
  if (!from.length) from.push({ text: ".", dynamic: false });
  for (; i < args.length; i++) {
    const a = (args[i] as Word).text;
    if (a === "-delete") for (const f of from) writable(f, x.cwd, x.p);
    else if (/^-f(print|ls)/.test(a)) writable(args[i + 1] ?? UNKNOWN, x.cwd, x.p);
    else if (/^-(exec|ok)(dir)?$/.test(a)) {
      const end = args.findIndex(
        (w, k) => k > i && (w.text === ";" || (w.text === "+" && args[k - 1]?.text === "{}")),
      );
      const words = args.slice(i + 1, end < 0 ? undefined : end);
      for (const f of from)
        if (words.length)
          run(
            words.map((w) =>
              w.text.includes("{}")
                ? { text: w.text.replaceAll("{}", f.text), dynamic: w.dynamic || f.dynamic }
                : w,
            ),
            c,
            inLauncher(x),
          );
      i += words.length;
    }
  }
}

interface Ctx {
  p: Line;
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

  const kill = killReason([name, ...argv]);
  if (kill) refuse("foreign-process", kill);

  if (name === "eval")
    return nested(
      { text: argv.join(" "), dynamic: args.some((a) => a.dynamic) },
      "what `eval` runs",
      x,
    );
  if (/^(env|export|declare|typeset|sudo)$/.test(name)) for (const w of args) setsProgram(w, x);
  if (name === "find") return find(args, c, x);
  if (SHELLS.test(name)) {
    const at = argv.findIndex((a) => /^-[a-z]*c[a-z]*$/i.test(a));
    if (at >= 0) return nested(operands(args.slice(at + 1))[0], `what \`${name} -c\` runs`, x);
    if (operands(args).length === 0 && !argv.some((a) => a.startsWith("--")))
      nested(c.stdin, `what \`${name}\` reads from its input`, x);
    const script = nameOf(operands(args)[0]);
    if (DEPLOY_SCRIPT.test(script))
      approvals.push({ action: "deploy", reason: `\`${script}\` is a deploy script` });
    return;
  }
  if (name === "script")
    for (const w of values(args, "a-zA-Z", "c", "command")) nested(w, "what `script -c` runs", x);
  if (/^(node|bun|deno|python[\d.]*|perl|ruby)$/.test(name)) {
    const code = [...argv, c.stdin?.text ?? ""].join("\n");
    if (INLINE_RISK.test(code))
      refuse(
        "unreadable",
        `inline ${name} code that pushes, merges or deploys. Run the command itself.`,
      );
  }
  // The hub's own door for an answer. Reading the name (`grep ANSWER_QUESTION`) is not using it.
  if (
    /^(curl|wget|node|bun|deno|python[\d.]*|perl|ruby)$/.test(name) &&
    /ANSWER_QUESTION/.test(
      [...argv, c.stdin?.text ?? "", argv.some((a) => a.endsWith("@-")) ? x.all : ""].join("\n"),
    )
  )
    refuse("owner-only", "answering a question is the owner's decision.");
  // The hub's door for the run contract.
  if (
    /^(curl|wget|node|bun|deno|python[\d.]*|perl|ruby)$/.test(name) &&
    /\/api\/contract\/confirm/.test(
      [...argv, c.stdin?.text ?? "", argv.some((a) => a.endsWith("@-")) ? x.all : ""].join("\n"),
    )
  )
    refuse("owner-only", "confirming the run contract is the owner's decision.");
  // `node dist/cli.js question answer`: the CLI under another name.
  if (/^(node|bun|deno|npx|bunx|pnpx|npm|pnpm|yarn|tsx)$/.test(name)) ownerCommand(args);
  if (name === "git") return git(args, x);
  if (name === "gh" || name === "hub") return gh(name, args, x);
  if (/^(curl|wget)$/.test(name)) {
    if (argv.some((a) => /api\.github\.com/.test(a)) && argv.some((a) => CURL_WRITE.test(a)))
      refuse("merge", "a write to the GitHub API by hand. Use `gh`, which this policy can read.");
    for (const w of name === "curl"
      ? values(args, CURL_FLAGS, "o", "output(?:-dir)?")
      : values(args, "a-zA-Z", "[OP]", "(?:output-document|directory-prefix)"))
      if (w.text !== "-") writable(w, cwd, p);
    return;
  }
  if (name === "vtex-cms") return cms(args, x);
  // `parity catalog` gets here too, as a program its launcher runs. No branch holds a product back.
  if (name === "catalog" && p.secrets) {
    const verb = operands(args)[0];
    if (
      (argv.includes("--yes") || args.some((a) => a.dynamic)) &&
      (verb?.dynamic || /^(load|rollback|import|assets)$/.test(verb?.text ?? ""))
    )
      approvals.push({
        action: "cms-publish",
        reason: `\`catalog ${argv.join(" ").slice(0, 200)}\` writes to the live store`,
      });
    return;
  }
  if (name === "parity") {
    const [a] = argv;
    if (a === "cms") return cms(args.slice(1), x);
    if (a === "exec" && c.stdin) return nested(c.stdin, "what `parity exec` runs", x);
    return ownerCommand(args);
  }
  const live = deployReason([name, ...argv]) ?? otherDeploy(name, argv);
  if (live) approvals.push({ action: "deploy", reason: live });

  const into = /^(cp|ln|install|mv)$/.test(name) ? values(args, "A-RT-Za-z", "t", "t[a-z-]*") : [];
  for (const w of into) writable(w, cwd, p);
  if (
    /^(tee|rm|rmdir|mv|touch|truncate|mkdir)$/.test(name) ||
    (name === "install" && argv.some((a) => /^(-[a-zA-Z]*d|--directory$)/.test(a)))
  ) {
    // `xargs mv -t dir`: what it moves away comes from the input too.
    for (const w of operands(args)) writable(w, cwd, p);
  } else if (/^(cp|ln|install|rsync)$/.test(name)) {
    const to = operands(args).at(-1);
    if (to && !into.length) writable(to, cwd, p);
  } else if (name === "dd") {
    for (const w of args)
      if (w.text.startsWith("of=")) writable({ ...w, text: w.text.slice(3) }, cwd, p);
  } else if (name === "sed" && argv.some((a) => /^(-[a-zA-Z]*i|--in-place)/.test(a)))
    // The first operand is the script, unless `-e` or `-f` gave it: then its value is no file to change.
    // BSD's `-i ''` leaves an empty one.
    for (const w of operands(args.filter((_, i) => !SED_SCRIPT.test(argv[i - 1] ?? "")))
      .filter((o) => o.text || o.dynamic)
      .slice(argv.some((a) => /^(-[nErsuz]*[ef]|--(expression|file))/.test(a)) ? 0 : 1))
      writable(w, cwd, p);
}

/** The `parity` commands that decide for the owner, wherever they start in `args`. */
function ownerCommand(args: Word[]): undefined {
  const ws = operands(args);
  const at = ws.findIndex((w, i) => {
    const verb = ws[i + 1];
    if (!verb || !/^(question|routes|capabilities)$/.test(w.text)) return false;
    return (
      verb.dynamic ||
      /^(question answer|routes set|capabilities (set|enable|disable))$/.test(
        `${w.text} ${verb.text}`,
      )
    );
  });
  if (at >= 0)
    refuse(
      "owner-only",
      `\`parity ${ws[at]?.text} ${ws[at + 1]?.text}\` is the owner's decision. Say what you need in your reply.`,
    );
  // The run contract (#966 a) is `autonomy` in migration.json, which `parity state` also writes: confirming
  // it, or widening what it authorises, is the owner's. A value it cannot read (`--file`) is the CLI's to
  // refuse: `parity state` writes no `autonomy` with PARITY_AGENT set (`commands/state.ts`).
  const st = ws.findIndex(
    (w, i) => w.text === "state" && /^(set|merge|append)$/.test(ws[i + 1]?.text ?? ""),
  );
  if (st >= 0 && ws.slice(st + 2).some((w) => w.dynamic || /autonomy/.test(w.text)))
    refuse(
      "owner-only",
      "the run contract (`autonomy`) is confirmed by the owner in the hub. Say what you need in your reply.",
    );
  // The run's dollar ceiling (`run-ceiling.ts`): the owner raises it, by answering its question or by hand.
  if (st >= 0 && ws.slice(st + 2).some((w) => /maxUsd/.test(w.text)))
    refuse(
      "owner-only",
      "the run's spending ceiling (`budget.maxUsd`) is the owner's. Say what you need in your reply.",
    );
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

function cms(args: Word[], { p, approvals }: Ctx): undefined {
  const argv = texts(args);
  const [sub, sub2] = argv.filter((a) => !a.startsWith("-"));
  const branch = argv[argv.indexOf("--branch") + 1];
  const noBranch = !argv.some((a) => /^--branch(=|$)/.test(a));
  const given = (flag: string) =>
    argv.flatMap((a, i) =>
      a === flag ? [argv[i + 1]] : a.startsWith(`${flag}=`) ? [a.slice(flag.length + 1)] : [],
    );
  // The name is the slug when none is given, and the CLI refuses a second entry of one name: held to it, a create
  // that is run again makes no second copy.
  const approvedCreate =
    p.cmsCreate !== undefined &&
    !args.some((a) => a.dynamic) &&
    given("--slug").length > 0 &&
    [...given("--slug"), ...given("--name")].every((v) => v === p.cmsCreate);
  const live =
    // It works by copying an entry, and the copy is born on `main` whatever `--branch` says.
    (sub === "create" && !approvedCreate) ||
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
  if (
    x.p.secrets &&
    group?.text === "auth" &&
    // `-at` is `-a -t`; what follows `-h` in a cluster is the host's name.
    (cmd !== "auth status" || argv.some((a) => /^(-[^-h]*t|--show-token)/.test(a)))
  )
    refuse("credential", TOOL_ONLY);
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
      const [key = "", ...value] = (next?.text ?? "").split("=");
      if (next && a === "-c" && RUNS_VALUE.test(key))
        value.join("=") && nested({ ...next, text: value.join("=") }, `\`${key}\``, x);
      else if (a !== "-c" || !HARMLESS.test(key))
        refuse(
          "push",
          "this git setting can redirect a push or make git run a program. Leave it out.",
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
  if (p.secrets && /^credential/.test(sub.text)) refuse("credential", TOOL_ONLY);
  if (
    /^(send-pack|http-push)$/.test(sub.text) ||
    (/^(subtree|svn)$/.test(sub.text) && /push|dcommit/.test(texts(rest).join(" ")))
  )
    refuse("push", `use \`git push ${ownPush(p)}\`.`);
  if (sub.text === "config" && !readsConfig(rest))
    refuse(
      "push",
      "a git setting can redirect a push or make git run a program, in every worktree of this repository. `git config` may only read here; for one command, `git -c user.name=…` works.",
    );
  // Text that git hands to a shell.
  if (/^(rebase|difftool|fetch|pull|clone|ls-remote|archive)$/.test(sub.text))
    for (const w of values(rest, "ir", "x", "(?:exec|extcmd|upload-pack)"))
      nested(w, `what \`git ${sub.text}\` runs`, { ...x, cwd: at });
  const verb = rest.findIndex((w) => w.text === (sub.text === "bisect" ? "run" : "foreach"));
  if (/^(bisect|submodule)$/.test(sub.text) && verb >= 0) {
    const ws = rest.slice(verb + 1).filter((w) => !/^(--recursive|--quiet|-q)$/.test(w.text));
    nested(
      { text: texts(ws).join(" "), dynamic: ws.some((w) => w.dynamic) },
      `what \`git ${sub.text}\` runs`,
      { ...x, cwd: at },
    );
  }
  if (/^(init|clone)$/.test(sub.text) && rest.some((w) => w.text.startsWith("--te")))
    refuse("push", "a template can install git hooks. Leave it out.");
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

/** Settings a single command may be given. A list of the dangerous ones would have to follow every git release. */
const HARMLESS =
  /^(user\.(name|email)|(color|advice|log|status|i18n|column)\.[\w.]+|(commit|tag)\.gpgsign|core\.(quotepath|autocrlf|safecrlf|eol|abbrev|whitespace|longpaths|ignorecase|filemode)|diff\.(algorithm|renames|renamelimit|context|noprefix|mnemonicprefix|colormoved)|merge\.(conflictstyle|renames|renamelimit|ff)|rebase\.(autosquash|autostash|updaterefs)|pull\.(rebase|ff)|fetch\.(prune|parallel)|init\.defaultbranch|rerere\.enabled|gc\.auto|grep\.(linenumber|patterntype))$/i;
/** Settings whose value git runs as a command: the value is judged. */
const RUNS_VALUE = /^(core\.(editor|pager)|sequence\.editor|pager\.\w+)$/i;

function readsConfig(rest: Word[]): boolean {
  const plain: Word[] = [];
  const flags: string[] = [];
  for (let i = 0; i < rest.length; i++) {
    const w = rest[i] as Word;
    if (!w.text.startsWith("-")) plain.push(w);
    else {
      flags.push(w.text);
      if (/^(-f|--(file|blob|type|default|url|value|comment))$/.test(w.text)) i++;
    }
  }
  const first = plain[0]?.text ?? "";
  if (/^(set|unset|edit|rename-section|remove-section)$/.test(first)) return false;
  if (/^(get|list)$/.test(first) || flags.some((f) => /^(--get|--list$|-l$)/.test(f))) return true;
  // `git config user.name` reads too, unless a flag says otherwise.
  return (
    plain.length === 1 &&
    !plain[0]?.dynamic &&
    flags.every((f) =>
      /^(-f|-z|--(global|system|local|worktree|null|name-only|show-origin|show-scope|includes|no-includes|bool|int|bool-or-int|path|no-type|(file|blob|type|default)(=.*)?))$/.test(
        f,
      ),
    )
  );
}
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
    else if (!a.text.startsWith("-")) refs.push(a);
    // The options that stay on this branch: git also takes the others shortened (`--mirr`).
    else if (
      !/^(-[ufvqn46]+|--(set-upstream|force|force-with-lease(=.*)?|force-if-includes|verbose|quiet|no-verify|verify|porcelain|progress|no-progress|dry-run|atomic|(no-)?thin|ipv[46]|push-option=.*|no-tags|no-follow-tags|(no-)?signed(=.*)?|no-recurse-submodules|recurse-submodules=(no|check)))$/.test(
        a.text,
      )
    )
      no(`\`${a.text}\` can reach other branches or tags.`);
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
