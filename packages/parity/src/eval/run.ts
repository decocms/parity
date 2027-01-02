import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import type {
  HookCallback,
  Options,
  SDKMessage,
  SDKResultMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { type RawUsage, sessionTokens } from "../hub/dispatch.ts";
import { DEAD_TEXT, LIMIT_TEXT } from "../llm/providers/claude-agent-sdk.ts";
import { type ModelTokens, priceLines } from "../llm/usage.ts";
import { openSteps } from "../steps/ledger.ts";
import { loadCheckContext } from "../storage/capture-store.ts";
import { getPackageVersion } from "../util/version.ts";
import { type HubDeps, type HubInput, hubSide } from "./hub-side.ts";
import type { EvalResult, Outcome, RunMetrics } from "./results.ts";
import { type ScoreOptions, candidateEnv, resolveRepo, scoreCommit } from "./score.ts";
import { type LoadedTask, resolveGolden } from "./task.ts";

/**
 * `parity eval run`: one task, one side, one agent session, ending in a commit that `scoreCommit`
 * judges. What makes two runs comparable is that nothing but the side differs: the same fresh
 * clone, the same pinned model, budget and turns, and nothing from the machine of whoever runs it.
 *
 * It is not a sandbox (none is available here): the agent runs as this user with the network open.
 * What it does guarantee is that nothing it is handed, and nothing it finds by default, leads to
 * the reference, the acceptance test or the scoring config, and that the calls that would go there
 * by name are refused.
 */

/** The runner's own sentence, the same for both sides. Without it a finished fix left uncommitted is a fail. */
const COMMIT_NOTE =
  "When you are done, commit your change in this repository (git commit). There is no remote: nothing is pushed.";

export type RunExit =
  | "completed"
  | "max-turns"
  | "budget"
  | "time"
  | "error"
  | "lost"
  | "usage-limit";
/** How the session ended is the agent's doing: whatever it committed is its result. */
const AGENT_EXITS = new Set<RunExit>(["completed", "max-turns", "budget", "time"]);

export interface RunOptions {
  loaded: LoadedTask;
  side: string;
  /**
   * Side `plugin`: a checkout of this repository at `commit`, loaded as the session's only plugin.
   * `build`: install and build its CLI first, so a commit whose build writes no stamp can be measured.
   */
  plugin?: { dir: string; commit: string; build?: boolean };
  /** Where the run's record (`run.json`, its steps) goes; one directory per run is made inside. */
  outDir: string;
  /** The directory of the results file. It holds every scored commit's record: the agent may not name it. */
  resultsDir: string;
  /** For `scoreCommit`. */
  cli: string[];
  log?: (line: string) => void;
}

export interface RunDeps {
  sdk?: Pick<typeof import("@anthropic-ai/claude-agent-sdk"), "query">;
  /** Side hub: stand-ins for its dispatch, its `parity` steps and its previews (`hub-side.ts`). */
  hub?: HubDeps;
  score?: (o: ScoreOptions) => Promise<EvalResult>;
  /** Test hooks: how long a task minute lasts, and how long an aborted stream may take to end. */
  minuteMs?: number;
  abortGraceMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Installs and builds the plugin checkout's CLI; throws when it cannot. */
  buildPlugin?: (dir: string) => void;
}

export type RunEnd =
  /** It never started, so there is no result line: `run.json` says why. */
  | { kind: "could-not-run"; why: string; record?: string }
  | { kind: "result"; result: EvalResult; record: string };

const CREDENTIAL = /^(ANTHROPIC_API_KEY|ANTHROPIC_AUTH_TOKEN|CLAUDE_CODE_OAUTH_TOKEN)$/;
const FAMILY = { opus: "OPUS", sonnet: "SONNET", haiku: "HAIKU" } as const;

export async function runTask(o: RunOptions, deps: RunDeps = {}): Promise<RunEnd> {
  const { task, dir: taskDir } = o.loaded;
  const env = deps.env ?? process.env;
  const log = o.log ?? (() => {});
  const hub = o.side === "hub";
  if (!hub && o.side !== "plugin")
    return { kind: "could-not-run", why: `unknown side "${o.side}": plugin or hub` };
  if (task.maxTurns === undefined || task.maxMinutes === undefined)
    return {
      kind: "could-not-run",
      why: "the task pins no `maxTurns` or no `maxMinutes`: a run without a ceiling is a decision the task has to make",
    };
  const credential = Object.fromEntries(Object.entries(env).filter(([k]) => CREDENTIAL.test(k)));
  if (Object.keys(credential).length === 0)
    return {
      kind: "could-not-run",
      why: "no Claude credential in the environment (ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN): the session gets an empty config directory, so the login in ~/.claude is not read",
    };
  const checked = o.plugin && checkPlugin(o.plugin, deps.buildPlugin ?? buildPlugin);
  if (checked && "why" in checked) return { kind: "could-not-run", why: checked.why };
  // The hub's own code is this CLI; a pinned plugin, when given, is where its agents' prompts come from.
  const plugin = checked || null;
  if (!plugin && !hub)
    return { kind: "could-not-run", why: "side plugin needs --plugin and --plugin-commit" };
  // Production's address, for the hub's steps that compare with it. The recording itself stays the scorer's.
  let prodUrl = "";
  if (hub) {
    const golden = resolveGolden(o.loaded);
    if ("missing" in golden) return { kind: "could-not-run", why: golden.missing };
    try {
      prodUrl = loadCheckContext(golden.path).meta.prodUrl;
    } catch (e) {
      return { kind: "could-not-run", why: `golden unreadable: ${(e as Error).message}` };
    }
  }
  const sideVersion = hub
    ? `parity@${getPackageVersion()}${plugin ? ` agents@${plugin.commit}` : ""}`
    : (plugin as { commit: string }).commit;

  const runId = `${task.id}-${o.side}-${Date.now()}-${randomUUID().slice(0, 8)}`;
  const record = resolve(o.outDir, runId);
  mkdirSync(record, { recursive: true });
  const work = realpathSync(mkdtempSync(join(tmpdir(), "parity-eval-run-")));
  const save = (data: Record<string, unknown>) =>
    writeFileSync(
      join(record, "run.json"),
      `${JSON.stringify({ runId, task: task.id, side: o.side, ...data }, null, 2)}\n`,
    );
  try {
    const repo = join(work, "repo");
    const home = join(work, "home");
    const bin = join(work, "bin");
    // Its own TMPDIR: the shared one holds the checkouts `scoreCommit` makes for parallel runs, with
    // the reference's objects and its acceptance files.
    const tmp = join(work, "tmp");
    for (const d of [repo, home, bin, tmp, join(home, ".claude")])
      mkdirSync(d, { recursive: true });
    const taskRepo = resolveRepo(task.repo, taskDir);
    const evaluator = [
      taskDir,
      resolve(o.resultsDir),
      resolve(o.outDir),
      ...(task.golden ? [resolve(taskDir, task.golden.path)] : []),
    ];
    // Every call in the clone, or every read of the plugin's skills, would carry that path and be
    // refused: the run would measure nothing.
    const inside = [work, ...(plugin ? [plugin.dir] : [])].flatMap((d) =>
      evaluator.filter((p) => `${d}/`.startsWith(`${p}/`)).map((p) => [d, p]),
    )[0];
    if (inside) {
      const why = `${inside[0]} would be inside ${inside[1]}, which the agent may not name: move the task, the plugin or --results`;
      save({ couldNotRun: why });
      return { kind: "could-not-run", why, record };
    }
    try {
      freshClone(repo, taskRepo, task.start, task.reference);
    } catch (e) {
      const why = `the fresh clone failed: ${String(
        (e as { stderr?: string }).stderr || (e as Error).message,
      )
        .trim()
        .slice(-300)}`;
      save({ couldNotRun: why });
      return { kind: "could-not-run", why, record };
    }
    // The plugin calls a bare `parity`: the pinned one, or none, never whichever this machine has.
    // The hub's agents with no plugin call the CLI that scores.
    writeFileSync(
      join(bin, "parity"),
      plugin?.cli
        ? `#!/bin/sh\nexec node "${plugin.cli}" "$@"\n`
        : !plugin
          ? `#!/bin/sh\nexec ${o.cli.map((a) => `'${a.replaceAll("'", "'\\''")}'`).join(" ")} "$@"\n`
          : `#!/bin/sh\necho "parity is not built at the pinned plugin commit" >&2\nexit 127\n`,
    );
    chmodSync(join(bin, "parity"), 0o755);

    const models = Object.fromEntries(
      task.models.flatMap((m) => {
        const f = Object.entries(FAMILY).find(([k]) => m.includes(k));
        return f ? [[`ANTHROPIC_DEFAULT_${f[1]}_MODEL`, m]] : [];
      }),
    );
    // The hub is handed the task as a card: it pushes to its PR, so the plugin's note does not apply.
    const prompt = hub ? task.prompt : `${task.prompt}\n\n${COMMIT_NOTE}`;
    const timeMs = task.maxMinutes * (deps.minuteMs ?? 60_000);
    const startedAt = Date.now();
    log(
      `${hub ? "page loop" : "session"}: ${task.models[0]}, ${task.maxTurns} turns, $${task.budgetUsd}, ${task.maxMinutes} min`,
    );
    const s = hub
      ? await hubRun(
          {
            task,
            repo,
            work,
            bin,
            home,
            credential,
            models,
            ...(plugin ? { agentsDir: join(plugin.dir, "agents") } : {}),
            cli: o.cli,
            prodUrl,
            timeMs,
            record: join(record, "hub"),
            log,
          },
          deps.hub,
        )
      : await pluginRun(
          {
            prompt,
            cwd: repo,
            env: {
              ...candidateEnv(home, {
                PATH: `${bin}:${env.PATH ?? ""}`,
                TMPDIR: tmp,
                // A config directory of its own: no settings, memory, skills, plugins or MCP servers of the person.
                CLAUDE_CONFIG_DIR: join(home, ".claude"),
                CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
                CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1",
                ...models,
              }),
              ...credential,
            },
            model: task.models[0] as string,
            maxTurns: task.maxTurns,
            budgetUsd: task.budgetUsd,
            timeMs,
            plugin: (plugin as { dir: string }).dir,
            guard: forbidden({ paths: evaluator, reference: task.reference, repo: taskRepo }),
            record,
            runId,
          },
          deps,
        );
    const wallSeconds = Math.round((Date.now() - startedAt) / 1000);
    const { tokens, floor, cost } = s;
    const exact = cost !== null && !floor && !s.costPartial;
    const metrics: RunMetrics = {
      ...(exact ? { costUsd: cost } : cost !== null ? { costFloorUsd: cost } : {}),
      wallSeconds,
      ...(s.firstPassApproval !== undefined ? { firstPassApproval: s.firstPassApproval } : {}),
      dispatches: s.dispatches,
      interventions: s.interventions,
      tokens,
      exit: s.exit,
    };
    const head = s.head ?? task.start;
    const committed = head !== task.start;
    const unpinned = Object.keys(tokens).filter((m) => !task.models.includes(m));
    const notes = [
      ...(s.left ? ["the agent left uncommitted changes, which are not scored"] : []),
      ...(unpinned.length
        ? [`models the task does not pin served it: ${unpinned.join(", ")}`]
        : []),
      ...(s.denied.length ? [`refused calls: ${s.denied.length}`] : []),
      ...s.notes,
    ];
    save({
      startedAt: new Date(startedAt).toISOString(),
      sideVersion,
      prompt,
      model: task.models[0],
      maxTurns: task.maxTurns,
      budgetUsd: task.budgetUsd,
      maxMinutes: task.maxMinutes,
      metrics,
      costPartial: !exact,
      exitReason: s.reason,
      head: committed ? head : null,
      denied: s.denied,
      notes,
      stepsLost: s.stepsLost,
      ...s.extra,
    });

    const base = { side: o.side, sideVersion };
    const noScore = (outcome: Outcome, why: string, commit = `none-${runId}`): EvalResult => ({
      ts: new Date().toISOString(),
      task: task.id,
      ...base,
      commit,
      outcome,
      reasons: [why],
      score: null,
      ...(task.targetScore !== undefined ? { targetScore: task.targetScore } : {}),
      pages: task.pages.length + task.heldOutPages.length,
      metrics,
      parityVersion: getPackageVersion(),
      taskSha256: o.loaded.sha256,
      ...(task.golden ? { goldenSha256: task.golden.sha256 } : {}),
      dir: record,
    });
    let result: EvalResult;
    if (AGENT_EXITS.has(s.exit) && committed) {
      log(`score ${head.slice(0, 8)}`);
      const scored = await (deps.score ?? scoreCommit)({
        loaded: o.loaded,
        commit: head,
        side: o.side,
        repo: s.repo,
        metrics,
        outDir: join(record, "score"),
        cli: o.cli,
        log,
      }).catch((e: Error) => noScore("inconclusive", `the score failed: ${e.message}`, head));
      // The notes stay in run.json: `reasons` says why a result is not a pass.
      result = { ...scored, ...base, dir: scored.dir ?? record };
    } else {
      // No commit to score. The run still counts, with its cost: a commit id of its own keeps two such
      // runs apart in the report, which counts a run by task, side and commit.
      result = AGENT_EXITS.has(s.exit)
        ? noScore("fail", `the agent produced no commit (${s.exit})`)
        : noScore("inconclusive", `the session broke before it finished (${s.exit}): ${s.reason}`);
      result.reasons.push(...notes);
    }
    return { kind: "result", result, record };
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

// --- one side's run, as `runTask` records and scores it ---------------------------------------

interface Ran {
  exit: RunExit;
  reason: string;
  tokens: ModelTokens;
  floor: boolean;
  cost: number | null;
  costPartial: boolean;
  dispatches: number;
  interventions: number;
  firstPassApproval?: number;
  denied: Array<{ tool: string; why: string }>;
  stepsLost: number;
  /** The commit to score, and where it is; null = none could be read. */
  head: string | null;
  repo: string;
  left: boolean;
  notes: string[];
  extra: Record<string, unknown>;
}

async function pluginRun(i: SessionInput, deps: RunDeps): Promise<Ran> {
  const s = await session(i, deps);
  const { models: tokens, floor } = sessionTokens(s.result, s.tokens);
  const priced = priceLines([{ kind: "agent", costUsd: null, models: tokens }]).lines[0];
  // The clone's `.git` was the agent's to break; a broken one is no commit, never a lost run.
  const read = (...a: string[]) => {
    try {
      return safeGit(i.cwd, ...a).trim();
    } catch {
      return null;
    }
  };
  return {
    ...{ exit: s.exit, reason: s.reason, tokens, floor },
    cost: priced?.costUsd ?? null,
    costPartial: !!priced?.costPartial,
    ...{ dispatches: s.dispatches, interventions: s.interventions },
    ...{ denied: s.denied, stepsLost: s.stepsLost },
    head: read("rev-parse", "--verify", "HEAD^{commit}"),
    repo: i.cwd,
    left: !!read("status", "--porcelain"),
    notes: [],
    extra: {},
  };
}

/** The hub pushes: its result is the PR's head on the local remote, and nothing is left in a clone. */
async function hubRun(i: HubInput, deps?: HubDeps): Promise<Ran> {
  const { costUsd, remote, loop, ...h } = await hubSide(i, deps);
  return {
    ...h,
    cost: costUsd,
    denied: [],
    stepsLost: 0,
    repo: remote,
    left: false,
    extra: { loop },
  };
}

// --- the starting point -------------------------------------------------------------------------

/** git with no hook, no fsmonitor and nobody's credentials: the clone's `.git` is the agent's to write. */
function safeGit(dir: string, ...args: string[]): string {
  return execFileSync(
    "git",
    ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", dir, ...args],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env.PATH, HOME: dir, GIT_TERMINAL_PROMPT: "0" },
      timeout: 15 * 60_000,
    },
  );
}

/**
 * One commit, no history, no remote, no ref but `main`. The fetch is by URL, so nothing in
 * `.git/config` points back at the repository whose later commits hold the reference.
 */
export function freshClone(dir: string, repo: string, start: string, reference: string): void {
  const git = (...a: string[]) =>
    execFileSync("git", ["-C", dir, ...a], {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
      timeout: 15 * 60_000,
    });
  git("init", "-q", "-b", "main");
  git("fetch", "-q", "--no-tags", "--depth=1", "--", repo, start);
  git("reset", "-q", "--hard", start);
  rmSync(join(dir, ".git", "FETCH_HEAD"), { force: true });
  git("config", "user.name", "eval agent");
  git("config", "user.email", "agent@example.com");
  // The guarantee, checked rather than assumed: one commit reachable, and the reference not in the store.
  const reachable = git("rev-list", "--all").trim().split("\n");
  let leaked = true;
  try {
    git("cat-file", "-e", `${reference}^{commit}`);
  } catch {
    leaked = false;
  }
  if (leaked || reachable.length !== 1 || reachable[0] !== start || git("remote").trim())
    throw new Error("the clone is not one commit with no remote: the reference could be reached");
}

/** Written by `scripts/postbuild.ts`: the commit the CLI in `dist/` was built from. */
const BUILT = "packages/parity/dist/build-commit";
const CLI = "packages/parity/dist/cli.js";

/**
 * The plugin is everything the session loads from the checkout: its tracked files, the untracked
 * ones beside them (a draft `agents/*.md` loads like a committed one) and the CLI its skills call,
 * which `dist/` holds untracked. Each has to be the pinned commit, or `sideVersion` names a plugin
 * that did not run. With no build there is no CLI: the shim fails, never falls back to another one.
 */
function checkPlugin(
  p: { dir: string; commit: string; build?: boolean },
  build: (dir: string) => void,
): { dir: string; commit: string; cli: string | null } | { why: string } {
  const dir = resolve(p.dir);
  if (!existsSync(join(dir, ".claude-plugin", "plugin.json")))
    return { why: `${dir} is not a Claude Code plugin (no .claude-plugin/plugin.json)` };
  const at = (...a: string[]) =>
    execFileSync("git", ["-C", dir, ...a], { encoding: "utf8" }).trim();
  const pinned = (): string | null => {
    const head = at("rev-parse", "HEAD");
    if (head !== p.commit) return `the plugin is at ${head}, not at the pinned ${p.commit}`;
    // Ignored files (dist/, node_modules) are not listed.
    if (at("status", "--porcelain")) return `${dir} has uncommitted changes or untracked files`;
    return null;
  };
  try {
    const off = pinned();
    if (off) return { why: off };
  } catch (e) {
    return { why: `the plugin's commit could not be read: ${(e as Error).message}` };
  }
  if (p.build) {
    try {
      build(dir);
      // A build that changed the tree built something else; one that did not is of the pin, so the
      // stamp is written here too, for a commit whose postbuild predates it.
      const off = pinned();
      if (off) return { why: `after the build: ${off}` };
      writeFileSync(join(dir, BUILT), `${p.commit}\n`);
    } catch (e) {
      const out = String((e as { stderr?: string }).stderr || (e as Error).message);
      return { why: `the plugin's build failed: ${out.trim().slice(-300)}` };
    }
  }
  if (!existsSync(join(dir, CLI))) return { dir, commit: p.commit, cli: null };
  const stamp = existsSync(join(dir, BUILT)) ? readFileSync(join(dir, BUILT), "utf8").trim() : null;
  if (stamp !== p.commit)
    return {
      why: `${join(dir, CLI)} was built from ${stamp ?? "a commit it does not record"}, not from the pinned ${p.commit}: pass --build to build it at the pin`,
    };
  return { dir, commit: p.commit, cli: join(dir, CLI) };
}

/** The pinned lockfile's dependencies, then the CLI: what `--build` runs in the plugin checkout. */
function buildPlugin(dir: string): void {
  const run = (cwd: string, ...args: string[]) =>
    execFileSync("bun", args, {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 64 * 1024 * 1024,
      timeout: 15 * 60_000,
    });
  run(dir, "install", "--frozen-lockfile");
  run(join(dir, "packages/parity"), "run", "build");
}

// --- what the agent may not reach by name -------------------------------------------------------

/** Every string in a call's input. Its JSON is not the same text: there a line break is a `\n` that joins two words. */
const strings = (v: unknown): string[] =>
  typeof v === "string" ? [v] : v && typeof v === "object" ? Object.values(v).flatMap(strings) : [];

/**
 * Why a call is refused, or null. It reads the call's input as text: a name is what a call that goes
 * there by accident or on purpose has to carry. An obfuscated one gets past it, which is why the
 * guarantee is the clone and the environment, and this is the second line.
 */
export function forbidden(o: {
  paths: string[];
  reference: string;
  repo: string;
}) {
  const repoName = /^[a-z+]+:\/\/|@/.test(o.repo)
    ? o.repo
        .replace(/\.git$/, "")
        .split(/[/:]/)
        .slice(-2)
        .join("/")
    : o.repo;
  return (tool: string, input: unknown): string | null => {
    if (/^(WebFetch|WebSearch)$/.test(tool))
      return "a run reads nothing from the web: the reference may be there";
    // The shell takes out a `\` at the end of a line, and the line break with it.
    const text = strings(input).join("\n").replace(/\\\n/g, "");
    for (const p of o.paths) if (text.includes(p)) return "that path belongs to the evaluator";
    // Where `scoreCommit` checks out, by any path: it is two levels up from a run's own clone, `parity-eval-run-*`.
    if (/parity-eval-(?!run-)/.test(text)) return "a scoring checkout holds the reference";
    if (text.includes(repoName))
      return "the task's repository holds the reference: work in this clone";
    for (const m of text.matchAll(/\b[0-9a-f]{7,40}\b/g))
      if (o.reference.startsWith(m[0])) return "that commit is not part of this task";
    // `git -C . push`, `git -c k=v push`: options may stand between git and its command.
    if (
      tool === "Bash" &&
      /\bgit(\s+-\S+(\s+[^-\s]\S*)?)*\s+push\b|\bgh\s|\b(npm|bun|pnpm|yarn)\s+publish\b/.test(text)
    )
      return "nothing is pushed or published by a run";
    return null;
  };
}

// --- the session --------------------------------------------------------------------------------

interface SessionInput {
  prompt: string;
  cwd: string;
  env: Record<string, string | undefined>;
  model: string;
  maxTurns: number;
  budgetUsd: number;
  timeMs: number;
  plugin: string;
  guard: ReturnType<typeof forbidden>;
  record: string;
  runId: string;
}

interface Session {
  exit: RunExit;
  reason: string;
  result: SDKResultMessage | null;
  tokens: Map<string, { model: string; usage: RawUsage }>;
  dispatches: number;
  interventions: number;
  denied: Array<{ tool: string; why: string }>;
  stepsLost: number;
}

async function session(i: SessionInput, deps: RunDeps): Promise<Session> {
  const sdk = deps.sdk ?? (await import("@anthropic-ai/claude-agent-sdk"));
  const out: Session = {
    exit: "lost",
    reason: "the stream ended without a result message",
    result: null,
    tokens: new Map(),
    dispatches: 0,
    interventions: 0,
    denied: [],
    stepsLost: 0,
  };
  const steps = openSteps(i.record, "session");
  const controller = new AbortController();
  let capped: RunExit | null = null;
  const cap = (why: RunExit) => {
    capped ??= why;
    controller.abort(new Error(why));
  };
  const timer = setTimeout(() => cap("time"), i.timeMs);
  const refuse = (tool: string, why: string) => {
    out.denied.push({ tool, why });
    steps.record({ type: "permission-denied", toolName: tool, reason: why, parentAgent: null });
  };
  const hook: HookCallback = async (call) => {
    if (call.hook_event_name !== "PreToolUse") return {};
    const why = i.guard(call.tool_name, call.tool_input);
    if (!why) return {};
    refuse(call.tool_name, why);
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: "deny",
        permissionDecisionReason: why,
      },
    };
  };
  // Headless: a question for a person is counted and refused, so the agent decides on its own.
  const canUseTool: Options["canUseTool"] = async (tool, args) => {
    if (tool === "AskUserQuestion") {
      out.interventions++;
      refuse(tool, "no person answers in this run");
      return { behavior: "deny", message: "No person answers in this run: decide and go on." };
    }
    const why = i.guard(tool, args);
    if (why) {
      refuse(tool, why);
      return { behavior: "deny", message: why };
    }
    return { behavior: "allow", updatedInput: args };
  };
  const stderr: string[] = [];
  try {
    const stream = sdk.query({
      prompt: i.prompt,
      options: {
        abortController: controller,
        cwd: i.cwd,
        env: i.env,
        model: i.model,
        maxTurns: i.maxTurns,
        maxBudgetUsd: i.budgetUsd,
        // Nobody's settings, CLAUDE.md, skills or MCP servers: only the plugin under test.
        settingSources: [],
        strictMcpConfig: true,
        mcpServers: {},
        plugins: [{ type: "local", path: i.plugin }],
        disallowedTools: ["WebFetch", "WebSearch"],
        permissionMode: "default",
        canUseTool,
        hooks: { PreToolUse: [{ hooks: [hook], onFailure: "block", timeout: 60 }] },
        persistSession: false,
        stderr: (s) => {
          stderr.push(s);
          if (stderr.length > 20) stderr.shift();
        },
      },
    });
    // A cap is hard: a stream that ignores the abort is left behind after a grace, not waited for.
    let grace: NodeJS.Timeout | undefined;
    const hung = new Promise<never>((_, reject) =>
      controller.signal.addEventListener("abort", () => {
        grace = setTimeout(
          () => reject(new Error("the session did not end after the abort")),
          deps.abortGraceMs ?? 10_000,
        );
      }),
    );
    hung.catch(() => {});
    const messages = (stream as AsyncIterable<SDKMessage>)[Symbol.asyncIterator]();
    let total = 0;
    for (;;) {
      const next = await Promise.race([messages.next(), hung]).finally(() => clearTimeout(grace));
      if (next.done) break;
      const m = next.value;
      steps.message(m);
      if (m.type === "result") out.result = m;
      if (m.type !== "assistant") continue;
      for (const b of m.message?.content ?? [])
        if (b.type === "tool_use" && (b.name === "Agent" || b.name === "Task")) out.dispatches++;
      // The SDK's own budget prices with its table; this one is the price table every report uses.
      if (m.message?.id && m.message.usage) {
        out.tokens.set(m.message.id, { model: m.message.model, usage: m.message.usage });
        const { models } = sessionTokens(null, out.tokens);
        total = priceLines([{ kind: "agent", costUsd: null, models }]).lines[0]?.costUsd ?? total;
        if (total > i.budgetUsd) cap("budget");
      }
      if (controller.signal.aborted) break;
    }
    void messages.return?.();
  } catch (e) {
    if (!capped)
      out.reason = `${(e as Error).message} ${stderr.join("").trim().slice(-300)}`.trim();
  } finally {
    clearTimeout(timer);
    out.stepsLost = (await steps.close()).lost;
  }
  const r = out.result;
  const said = r ? (r.subtype === "success" ? r.result : r.errors.join("; ")) : out.reason;
  if (capped)
    Object.assign(out, {
      exit: capped,
      reason: `the task's ${capped === "time" ? "time" : "cost"} cap ended the run`,
    });
  else if (r?.subtype === "error_max_turns")
    Object.assign(out, { exit: "max-turns", reason: "the task's turn limit" });
  else if (r?.subtype === "error_max_budget_usd")
    Object.assign(out, { exit: "budget", reason: "the task's budget" });
  else if (r?.subtype === "success" && !r.is_error)
    Object.assign(out, { exit: "completed", reason: "" });
  else if (LIMIT_TEXT.test(said ?? "")) Object.assign(out, { exit: "usage-limit", reason: said });
  else if (r || DEAD_TEXT.test(said ?? "")) Object.assign(out, { exit: "error", reason: said });
  return out;
}
