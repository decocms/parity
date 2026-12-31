import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { judgedNothing } from "../agent-runtime/parity-result.mjs";
import { readEvents, readJsonl } from "../hub/data.ts";
import { type DispatchInput, dispatch } from "../hub/dispatch.ts";
import { branchFor } from "../hub/page-loop-steps.ts";
import { type GitHub, type PageLoopDeps, runPageLoop } from "../hub/page-loop.ts";
import type { RouterCard } from "../hub/router.ts";
import { WRITERS } from "../hub/router.ts";
import { localWorker, runProcess } from "../hub/worker.ts";
import { type ModelTokens, type UsageLine, priceLines, uniqueAgents } from "../llm/usage.ts";
import { readQuestions } from "../questions.ts";
import type { RunExit } from "./run.ts";
import {
  type Started,
  candidateEnv,
  freePort,
  killGroup,
  runToEnd,
  start,
  waitReady,
} from "./score.ts";
import type { EvalTask } from "./task.ts";

/**
 * The hub side of `parity eval run` (#911): the real page loop (`runPageLoop`, router, worker, dispatch) on
 * the same fresh clone the plugin side gets, with everything outside this machine replaced by a local
 * stand-in. A fix task becomes what the hub knows how to work on: a migration of one page whose queue
 * holds one card, the task's prompt, with no route, so the router takes its default chain and
 * `route check` adds what the diff owes. Nothing here decides a step: what differs from a real
 * migration is only where a push lands, where a PR is read and where its preview is served.
 *
 *   - the remote is a bare repository holding the start commit only, so the reference stays out of reach;
 *   - a PR is a branch on it, numbered in the order it was first asked for;
 *   - a preview is the PR's head built and served here with the task's own `serve` commands;
 *   - `route check` reads that branch's diff instead of `gh pr diff`;
 *   - the hub hands the merge to a person, as it always does. That question is where a run ends, and the
 *     PR's head is what gets scored, like the plugin side's last commit.
 */

/** The one card. Its id names the branch the loop makes for it (`branchFor`). */
const CARD = "eval-task";

export interface HubDeps {
  /** Stand-ins for tests: a scripted dispatch, `parity` commands and previews. */
  dispatch?: typeof dispatch;
  parity?: PageLoopDeps["parity"];
  preview?: GitHub["preview"];
  input?: PageLoopDeps["input"];
  pollMs?: number;
}

export interface HubInput {
  task: EvalTask;
  /** The fresh clone of the start commit (`freshClone`). */
  repo: string;
  /** The run's own directory; everything made here goes in it and is removed with it. */
  work: string;
  /** Holds the `parity` shim; a `gh` that refuses is added. */
  bin: string;
  home: string;
  credential: Record<string, string | undefined>;
  /** `ANTHROPIC_DEFAULT_<FAMILY>_MODEL`, the same pinning the plugin side's subagents get. */
  models: Record<string, string>;
  /** The pinned plugin's `agents/`, when one is given. */
  agentsDir?: string;
  /** This CLI, for the loop's `parity` steps: the same pinned version that scores. */
  cli: string[];
  prodUrl: string;
  timeMs: number;
  /** Where the loop's `.parity/` is copied when it ends: the evidence of the run. */
  record: string;
  log: (line: string) => void;
}

interface HubRun {
  exit: RunExit;
  reason: string;
  tokens: ModelTokens;
  /** Some dispatch's tokens are a floor (a cut session): its cost is too. */
  floor: boolean;
  costUsd: number | null;
  costPartial: boolean;
  dispatches: number;
  interventions: number;
  firstPassApproval: number | undefined;
  /** The PR's head on the local remote; null when the loop pushed nothing. */
  head: string | null;
  /** Where `head` is: the bare remote. */
  remote: string;
  notes: string[];
  loop: Record<string, unknown>;
}

/** git with no hook and nobody's credentials, as `safeGit`: the clone and the remote are the agents' to write. */
const git = (dir: string, ...args: string[]) =>
  execFileSync(
    "git",
    ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", "-C", dir, ...args],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
      env: { PATH: process.env.PATH, HOME: dir, GIT_TERMINAL_PROMPT: "0" },
      maxBuffer: 64 << 20,
    },
  ).trim();
const tryGit = (dir: string, ...args: string[]) => {
  try {
    return git(dir, ...args);
  } catch {
    return null;
  }
};

/** What the build step runs (`planStep`): the task's own commands say it, then the lockfile. Unknown = a person is asked. */
function packageManager(task: EvalTask, repo: string): string | undefined {
  const said = /^(bun|npm|pnpm|yarn)\b/.exec(task.serve.build ?? task.serve.install ?? "")?.[1];
  if (said) return said;
  const locks: Array<[string, string]> = [
    ["bun.lock", "bun"],
    ["bun.lockb", "bun"],
    ["pnpm-lock.yaml", "pnpm"],
    ["yarn.lock", "yarn"],
    ["package-lock.json", "npm"],
  ];
  return locks.find(([f]) => existsSync(join(repo, f)))?.[1];
}

/**
 * Share of the cards whose every review approved: a review verdict of `changes` on a card is a
 * second pass. A card no judge looked at is not counted, and with none the share is not measured.
 */
export function firstPassApproval(dir: string): number | undefined {
  const verdicts = new Map<string, boolean>();
  for (const e of readEvents(dir)) {
    if (e.type !== "review-verdict" || typeof e.card !== "string" || judgedNothing(e)) continue;
    verdicts.set(e.card, (verdicts.get(e.card) ?? true) && e.verdict === "approve");
  }
  if (!verdicts.size) return undefined;
  return [...verdicts.values()].filter(Boolean).length / verdicts.size;
}

/**
 * The PR's preview, here: its head checked out from the local remote, installed, built and served with
 * the task's commands. One server at a time, the last head's: a step only ever judges the current one.
 * A build that fails is a deploy that failed, which the loop sends back to the writer with its log. One that
 * the task's cap stops is not: it says nothing about the commit.
 */
function localPreviews(
  task: EvalTask,
  remote: string,
  root: string,
  log: (l: string) => void,
  signal: AbortSignal,
) {
  const seen = new Map<string, Awaited<ReturnType<GitHub["preview"]>>>();
  let live: { sha: string; stop: () => void } | null = null;
  const stop = () => {
    live?.stop();
    live = null;
  };
  const capped = async <T>(s: Started, wait: (s: Started) => Promise<T>): Promise<T> => {
    const kill = () => killGroup(s.child);
    signal.addEventListener("abort", kill, { once: true });
    try {
      return await wait(s);
    } finally {
      signal.removeEventListener("abort", kill);
    }
  };
  const preview: GitHub["preview"] = async (sha) => {
    const known = seen.get(sha);
    if (known && ("failed" in known || live?.sha === sha)) return known;
    stop();
    if (signal.aborted) return null;
    const src = mkdtempSync(join(root, "preview-"));
    const home = join(src, ".home");
    mkdirSync(home);
    const failed = (why: string) => {
      const r = { failed: `the preview of ${sha.slice(0, 8)} ${why}` };
      seen.set(sha, r);
      return r;
    };
    try {
      git(src, "init", "-q");
      git(src, "fetch", "-q", "--no-tags", "--depth=1", "--", remote, sha);
      git(src, "checkout", "-q", "--detach", sha);
    } catch (e) {
      return failed(`could not be checked out: ${(e as Error).message.slice(-300)}`);
    }
    const port = await freePort();
    const env = candidateEnv(home, { PORT: String(port) });
    for (const [name, cmd] of [
      ["install", task.serve.install],
      ["build", task.serve.build],
    ] as const) {
      if (!cmd) continue;
      log(`preview ${sha.slice(0, 8)} ${name}: ${cmd}`);
      const r = await capped(start("sh", ["-c", cmd], src, env), (s) => runToEnd(s, 15 * 60_000));
      if (signal.aborted) return null;
      if (r.code !== 0) return failed(`${name} exited ${r.code}: ${r.out.slice(-300)}`);
    }
    const server = start("sh", ["-c", task.serve.start], src, env);
    const url = `http://localhost:${port}`;
    const ready = await capped(server, (s) => waitReady(s, url + (task.pages[0] ?? "/")));
    if (signal.aborted) {
      killGroup(server.child);
      return null;
    }
    if (ready !== "up") {
      killGroup(server.child);
      return failed(`did not answer (${ready}): ${server.output().slice(-300)}`);
    }
    live = { sha, stop: () => killGroup(server.child) };
    seen.set(sha, { url });
    return { url };
  };
  return { preview, close: stop };
}

export async function hubSide(i: HubInput, deps: HubDeps = {}): Promise<HubRun> {
  const { task, repo, work } = i;
  const page = task.pages[0] as string;
  const remote = join(work, "remote.git");
  const dir = join(work, ".parity");
  mkdirSync(dir);
  git(work, "init", "-q", "--bare", "-b", "main", remote);
  // The clone is one commit deep (`freshClone`), and so is the remote: nothing before the start.
  git(remote, "config", "receive.shallowUpdate", "true");
  git(repo, "remote", "add", "origin", remote);
  git(repo, "push", "-q", "origin", "main");
  git(repo, "fetch", "-q", "origin");

  // `gh` on this machine is somebody's login: no call of the run reaches GitHub, whatever it names.
  writeFileSync(
    join(i.bin, "gh"),
    `#!/bin/sh\necho "gh: there is no GitHub in an eval run; the PR is a branch on origin" >&2\nexit 1\n`,
    { mode: 0o755 },
  );
  const noGh = join(work, "gh-config");
  mkdirSync(noGh);
  const PATH = `${i.bin}:${process.env.PATH ?? ""}`;

  const pm = packageManager(task, repo);
  const confirmedAt = new Date().toISOString();
  const put = (name: string, v: unknown) => writeFileSync(join(dir, name), JSON.stringify(v));
  put("migration-plan.json", {
    url: i.prodUrl,
    timestamp: confirmedAt,
    source: { kind: "live-only", label: "Live only", dir: null, notes: [] },
    target: { name: "eval" },
    pages: [{ path: page, kind: "page", status: "code", components: [] }],
    components: [],
  });
  put("migration.json", {
    ...{ phase: "fix", round: 0, stage: "pages" },
    source: { prodUrl: i.prodUrl },
    // No `repo`: nothing the loop or an agent is handed names one on GitHub.
    target: { branch: "main" },
    // Headless, as the plugin side: a judgement call is decided by the policy, not asked.
    autonomy: { mode: "autonomous", confirmedAt, decisions: "delegated" },
    budget: { fixRounds: 1, maxParallel: 1 },
    parity: { target: task.targetScore ?? 95 },
    conventions: { ...(pm ? { packageManager: pm } : {}), rules: [], gates: [] },
    queue: [
      {
        id: CARD,
        title: task.prompt.split("\n")[0]?.slice(0, 120),
        summary: task.prompt,
        ...{ status: "todo", severity: "high", page, round: 0 },
      },
    ],
  });

  // ---- the stand-ins ------------------------------------------------------------------------------
  const prs: string[] = [];
  const headOf = (branch: string) =>
    tryGit(remote, "rev-parse", "-q", "--verify", `refs/heads/${branch}^{commit}`);
  const halt = new AbortController();
  const previews = localPreviews(task, remote, work, i.log, halt.signal);
  const github: GitHub = {
    sync: async () => {},
    find: async (branch) => {
      if (!headOf(branch)) return null;
      return (prs.indexOf(branch) + 1 || prs.push(branch)) as number;
    },
    head: async (pr) => {
      const branch = prs[pr - 1];
      const sha = branch && headOf(branch);
      if (!branch || !sha) throw new Error(`there is no PR ${pr} in this run`);
      return { branch, sha };
    },
    preview: deps.preview ?? previews.preview,
  };
  const scrubbed = Object.fromEntries(
    Object.entries(process.env).filter(([k]) => !/^(GH|GITHUB)_\w*TOKEN$/.test(k)),
  );
  const cliProcess: PageLoopDeps["parity"] = (args, signal) =>
    runProcess([...i.cli, ...args], {
      cwd: work,
      signal,
      env: { ...scrubbed, PATH, GH_CONFIG_DIR: noGh },
    });
  const parity: PageLoopDeps["parity"] = async (args, signal) => {
    if (args[0] !== "route" || args[1] !== "check")
      return (deps.parity ?? cliProcess)(args, signal);
    // The diff the PR would show, from the remote it lives on.
    const n = Number(args[args.indexOf("--pr") + 1]);
    const branch = prs[n - 1];
    const file = join(work, `pr-${n}.diff`);
    writeFileSync(file, (branch && tryGit(remote, "diff", `main...${branch}`)) || "");
    return (deps.parity ?? cliProcess)([...args, "--diff-files", file], signal);
  };

  // ---- the task's ceilings, over the whole loop ---------------------------------------------------
  let capped: RunExit | null = null;
  const cap = (why: RunExit) => {
    capped ??= why;
    halt.abort(new Error(`the task's ${why === "max-turns" ? "turns" : why} cap`));
  };
  const timer = setTimeout(() => cap("time"), i.timeMs);
  const spent = { usd: 0, turns: 0 };
  const agentEnv = {
    PATH,
    HOME: i.home,
    CLAUDE_CONFIG_DIR: join(i.home, ".claude"),
    GH_CONFIG_DIR: noGh,
    ...i.models,
  };
  const run = deps.dispatch ?? dispatch;
  /**
   * Each agent keeps its own ceiling (`AGENT_LIMITS`), cut to what the task has left: the task's
   * budget and turns are one pool for the whole loop, as they are one session's on the plugin side.
   */
  const pooled = async (input: DispatchInput) => {
    const usd = task.budgetUsd - spent.usd;
    const turns = (task.maxTurns as number) - spent.turns;
    const out = await run(
      {
        ...input,
        maxBudgetUsd: Math.min(input.maxBudgetUsd, usd),
        maxTurns: Math.min(input.maxTurns, turns),
        credential: () => ({ label: "eval", env: i.credential }),
        env: agentEnv,
      },
      i.agentsDir ? { agentsDir: i.agentsDir } : {},
    );
    spent.usd += out.costUsd ?? 0;
    spent.turns += out.turns ?? 0;
    if (spent.usd >= task.budgetUsd) cap("budget");
    else if (spent.turns >= (task.maxTurns as number)) cap("max-turns");
    return out;
  };

  let outcome: Awaited<ReturnType<typeof runPageLoop>> | null = null;
  let thrown: string | null = null;
  try {
    outcome = await runPageLoop(
      { dir, page, signal: halt.signal },
      {
        worker: localWorker({ dir, repoDir: repo, dispatch: pooled }),
        github,
        parity,
        ...(deps.input ? { input: deps.input } : {}),
        ...(deps.pollMs !== undefined ? { pollMs: deps.pollMs } : {}),
      },
    );
  } catch (e) {
    thrown = (e as Error).message;
  } finally {
    clearTimeout(timer);
    previews.close();
    cpSync(dir, i.record, {
      recursive: true,
      filter: (src) => !src.startsWith(join(dir, "worktrees")),
    });
  }

  // ---- what it took, from its own records ---------------------------------------------------------
  const lines = uniqueAgents(
    readJsonl<Partial<UsageLine>>(join(dir, "llm-usage.jsonl")).filter((l) => l.kind === "agent"),
  );
  const priced = priceLines(lines).lines;
  const tokens: ModelTokens = {};
  for (const l of lines)
    for (const [m, t] of Object.entries(l.models ?? {})) {
      tokens[m] ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
      const s = tokens[m];
      s.input += t.input;
      s.output += t.output;
      s.cacheRead += t.cacheRead;
      s.cacheWrite += t.cacheWrite;
    }
  const costs = priced.map((l) => l.costUsd);
  const costUsd = costs.some((c) => c != null)
    ? costs.reduce<number>((a, c) => a + (c ?? 0), 0)
    : null;
  const starts = readEvents(dir).filter((e) => e.type === "agent-start" && e.source === "dispatch");
  // The merge is the hub's hand-over, as the commit is the plugin side's: the one question that is not
  // a person being needed.
  const questions = readQuestions(dir);
  const asked = questions.filter((q) => q.step !== "merge");
  const handedOver = questions.some((q) => q.step === "merge" && q.status === "open");
  const head = headOf(branchFor([{ id: CARD } as RouterCard]));
  const end = outcome
    ? `${outcome.end}${outcome.why ? ` (${outcome.why})` : ""}: ${outcome.reason}`
    : `the loop threw: ${thrown}`;
  const exit: RunExit =
    capped ??
    (!outcome
      ? "error"
      : outcome.end === "failed"
        ? "error"
        : outcome.end === "paused"
          ? outcome.why === "usage-limit"
            ? "usage-limit"
            : "lost"
          : "completed");
  const wrote = starts.filter((e) => WRITERS.has(String(e.agent).replace(/^parity:/, ""))).length;
  return {
    exit,
    reason: exit === "completed" ? "" : end,
    tokens,
    floor: lines.some((l) => l.costPartial),
    costUsd,
    costPartial: priced.some((l) => l.costUsd == null || l.costPartial),
    dispatches: starts.length,
    interventions: asked.length,
    firstPassApproval: firstPassApproval(dir),
    head: head && head !== task.start ? head : null,
    remote,
    notes: [
      ...(handedOver ? [] : [`the loop did not reach the merge: ${end}`]),
      ...(outcome?.kept.length
        ? [`worktrees the loop kept: ${outcome.kept.map((k) => k.why).join("; ")}`]
        : []),
      ...(asked.length ? [`questions for a person: ${asked.length}`] : []),
      ...(wrote ? [] : ["no writer was dispatched"]),
    ],
    loop: {
      end: outcome?.end ?? "threw",
      why: outcome?.why,
      reason: outcome?.reason ?? thrown,
      decisions: outcome?.decisions ?? [],
      questions: questions.map((q) => ({ id: q.id, step: q.step, status: q.status })),
      loopId: outcome?.loopId,
      packageManager: pm ?? null,
    },
  };
}
