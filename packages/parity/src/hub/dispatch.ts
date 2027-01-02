/**
 * One agent, one task, one worktree, over the Claude Agent SDK (#905). It runs what it is told: what
 * comes next is the router's decision, and nothing here loops.
 *
 * What holds for every dispatch, whatever happens to it:
 *   - `done` needs a success result message. An empty stream is `lost`, never a pass.
 *   - Every message reaches the step ledger, and the ledger is closed.
 *   - Work that did not finish is committed and pushed to the task's own branch, and the session id is
 *     recorded, so a later dispatch can go on (`resume`). A SIGKILL is the exception: the work is then
 *     only on this machine's disk, and an unmatched `agent-start` is what says so.
 */
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import type {
  EffortLevel,
  HookCallback,
  Options,
  SDKMessage,
  SDKResultMessage,
} from "@anthropic-ai/claude-agent-sdk";
import { agentKitRoot } from "../agent-kit.ts";
import { hubConfig, report } from "../agent-runtime/hub-lease.mjs";
import { GATES, result as parityResult, verdictOf } from "../agent-runtime/parity-result.mjs";
import { brief } from "../agent-runtime/redact.mjs";
import { parseResetMs } from "../agent-runtime/token-pool.mjs";
import { emitEvent } from "../events.ts";
import { closeReasons, startHalt } from "../halts.ts";
import { DEAD_TEXT, LIMIT_TEXT, leaseCredential } from "../llm/providers/claude-agent-sdk.ts";
import { skillPart } from "../llm/skill.ts";
import { type ModelTokens, appendAgentUsage, priceLines, sinceResume } from "../llm/usage.ts";
import { capabilitiesOff, offMessage, offOwner } from "../scope/capabilities.ts";
import { resolveRoutesScope } from "../scope/routes.ts";
import type { AccountRequest, OrgCredential, OrgTools } from "../server/hub-accounts.ts";
import { openSteps } from "../steps/ledger.ts";
import { namedCommands } from "../timeline/shell-usage.ts";
import { briefFacts, fitBrief } from "./agent-brief.ts";
import { serversOf } from "./agent-grants.ts";
import type { AgentServers, AgentTools } from "./agent-tools.ts";
import type { ApprovalVerifier } from "./approval-seal.ts";
import { readJsonl } from "./data.ts";
import { type ApprovalAnswer, askOwner } from "./dispatch-approval.ts";
import {
  type RepoFacts,
  type Wip,
  repoFacts,
  saveWip,
  sweepBoxFiles,
  targetBranch,
} from "./dispatch-git.ts";
import { LAYER, type Policy, type Verdict, judge } from "./dispatch-policy.ts";
import { dispatchTools } from "./dispatch-tools.ts";
import { PREVIEW_ASK, type PreviewAsk, answerPreviewAsks } from "./preview-ask.ts";
import type { PreviewAnswer } from "./preview-run.ts";
import { admitDispatch, releaseDispatch } from "./run-ceiling.ts";

export interface DispatchInput {
  /** The migration's `.parity/`. */
  dir: string;
  /** The caller's own id for this dispatch (`d-…`), so it can follow it in the log before it ends. Made here when absent. */
  id?: string;
  /** A file name in agents/, without `.md`. */
  agent: string;
  prompt: string;
  /** The task's worktree, already on the task's branch. */
  cwd: string;
  /** No default: an agent without a ceiling is a decision somebody has to make. */
  maxTurns: number;
  maxBudgetUsd: number;
  /** The session of an earlier dispatch of this task (`DispatchResult.sessionId`), on the machine and in the worktree it ran in. */
  resume?: string;
  /** Over the agent's front matter. */
  model?: string;
  effort?: EffortLevel;
  /** What it works on, as the events and the usage ledger name it. A batch joins its cards with "+". */
  task?: {
    phase?: string;
    round?: number;
    page?: string;
    component?: string;
    card?: string;
    attempt?: number;
  };
  /** Extra variables for the agent's process (a `GH_TOKEN` scoped to its repo). Nothing else is inherited but `INHERITED`. */
  env?: Record<string, string>;
  /**
   * The Claude credential of the migration's organization, asked for at each start (`orgAccess`). Given, it is
   * the only one: its error ends the dispatch, and neither the hub's pool nor this process's own login is used.
   */
  credential?: (request?: AccountRequest) => OrgCredential;
  /**
   * The credential is a token of the hub's model relay for this one task (`model-relay.ts`), set only by a container
   * worker's entry. The model's key never reached this process, so the agent's shell has nothing to hide, and the
   * env scrub, which on Linux needs a user namespace the container does not give, is not set. Everywhere else it is.
   */
  modelRelay?: true;
  /**
   * The organization's credentials for the tools this agent works with (`agent-grants.ts`), asked for at each start.
   * Given, they are the only ones: an error ends the dispatch, and the machine's variables are taken out.
   */
  tools?: (agent: string) => OrgTools;
  /**
   * Who may say yes to an approval (`approval-seal.ts`). The hub's seal when the hub runs it with sign-in on;
   * closed in another process with sign-in on; absent without sign-in, where the line is taken as the owner's.
   */
  approvals?: ApprovalVerifier;
  /**
   * Tools of the agent's front matter this dispatch may not call: the policy refuses them in `PreToolUse`, as any
   * tool not granted. For a write nobody approved yet (`SITE_CREATE` before the owner's yes): a prompt that says
   * "do not" is read by a model that also reads the client's files.
   */
  withhold?: string[];
  /** The page whose CMS entry the owner approved creating: its `cms create` needs no second yes (`dispatch-policy.ts`). */
  cmsCreate?: string;
  /** Its report is read for what it found out (`shared-findings.ts`), so it is told how to say it. */
  shares?: true;
  /** Its group in the pilot of the typed tools, and what they may measure (`agent-tools.ts`). Absent = not in it. */
  agentTools?: AgentTools;
  signal?: AbortSignal;
}

type DispatchStatus = "done" | "failed" | "limited" | "parked" | "aborted" | "lost";

export interface DispatchResult {
  status: DispatchStatus;
  dispatchId: string;
  /** Pass it back as `resume`. Null when no session began. */
  sessionId: string | null;
  /** Why it is not `done`. */
  reason?: string;
  /** `limited`: which ceiling. Its own two can be raised; `usage` is the account's, until `resetAt` when the SDK said it. */
  limit?: "budget" | "turns" | "usage";
  resetAt?: string;
  /** `parked`: the question the owner has to answer. */
  questionId?: string;
  /** The agent's own verdict (PARITY_RESULT). Undefined on a `done` dispatch = it reported none, which is not success. */
  ok?: boolean;
  /** Its last message. */
  text?: string;
  turns?: number;
  /** Priced from tokens; null = not measured or no price. A floor when `costPartial`. */
  costUsd: number | null;
  /** The tokens of `costUsd`, per model. */
  models?: ModelTokens;
  costPartial?: boolean;
  /** What happened to unfinished work; absent when `done`, unless the agent said `ok: false`. */
  wip?: Wip;
  /** Steps the ledger could not write. */
  stepsLost: number;
}

type Sdk = Pick<
  typeof import("@anthropic-ai/claude-agent-sdk"),
  "query" | "createSdkMcpServer" | "tool"
>;
export interface DispatchDeps {
  sdk?: Sdk;
  agentsDir?: string;
  /** How long an aborted query may take to end before it is left behind. */
  abortGraceMs?: number;
  /** How long an agent that gave its `PARITY_RESULT` may keep its query open before it is closed. */
  reportedGraceMs?: number;
  /** Runs the commands behind the typed tools (`agent-tools.ts`). */
  run?: Parameters<typeof import("./agent-tools.ts").agentServers>[1]["run"];
}

// ---- the agent's definition -----------------------------------------------------------------------

interface AgentFile {
  description: string;
  model?: string;
  effort?: EffortLevel;
  tools: string[];
  prompt: string;
}

export function loadAgent(name: string, agentsDir?: string): AgentFile {
  if (!/^[a-z][a-z-]*$/.test(name)) throw new Error(`"${name}" is not an agent name`);
  const file = join(agentsDir ?? join(agentKitRoot(), "agents"), `${name}.md`);
  if (!existsSync(file)) throw new Error(`no definition for agent "${name}": looked for ${file}`);
  const [, head, prompt] =
    /^---\n([\s\S]*?)\n---\n([\s\S]*)$/.exec(readFileSync(file, "utf8")) ?? [];
  const field = (k: string) => new RegExp(`^${k}:\\s*(.+)$`, "m").exec(head ?? "")?.[1]?.trim();
  const tools = /^\[(.*)\]$/
    .exec(field("tools") ?? "")?.[1]
    ?.split(",")
    .map((t) => t.trim())
    .filter(Boolean);
  // Without a list the SDK would hand over every tool it has.
  if (!prompt?.trim() || !tools?.length)
    throw new Error(`${file} has no prompt or no \`tools: [...]\` list in its front matter`);
  return {
    description: field("description")?.replace(/^"|"$/g, "") ?? name,
    model: field("model"),
    effort: field("effort") as EffortLevel | undefined,
    tools,
    prompt: prompt.trim(),
  };
}

// ---- its environment ------------------------------------------------------------------------------

/**
 * What a process needs to run at all. Everything else in the hub's environment stays in the hub. And the hub's mark,
 * by which the next hub finds what this one left running when it is killed (`hub-mark.ts`).
 */
export const INHERITED =
  /^(PARITY_HUB_MARK|PATH|HOME|USER|LOGNAME|SHELL|LANG|LC_\w+|TZ|TERM|SSH_AUTH_SOCK|XDG_\w+|CLAUDE_CONFIG_DIR|PLAYWRIGHT_BROWSERS_PATH|NODE_EXTRA_CA_CERTS|SSL_CERT_(FILE|DIR)|(HTTPS?|NO|https?|no)_(PROXY|proxy))$/;
/**
 * Every tree gets its own copy of the files it installs (#844). bun on Linux and pnpm hardlink them from their
 * cache, so an in-place edit under `node_modules` (an agent's patch, a build that rewrites a dependency) changes
 * the same file in every other worktree and in the cache, and bun hands the edited file to every later install
 * (measured with bun 1.4 and pnpm 9/10 on ext4). A clone (bun's default on macOS, pnpm's on APFS, btrfs, XFS)
 * is shared only until it is written, so it keeps both the isolation and the disk; on ext4 this costs one full
 * copy per tree, which npm and yarn 1 already make. bun reads its backend from no bunfig key and no variable of
 * its own, hence `BUN_OPTIONS`. pnpm 9-10 read only the `npm_config_` name (npm warns that it does not know it).
 */
export const UNSHARED_INSTALL: Record<string, string> = {
  ...(process.platform === "darwin" ? {} : { BUN_OPTIONS: "--backend=copyfile" }),
  npm_config_package_import_method: "clone-or-copy",
  pnpm_config_package_import_method: "clone-or-copy",
};
/** Where every package manager keeps what it downloads, and the install scripts it ran left behind. */
export const cacheEnv = (cache: string): Record<string, string> => ({
  BUN_INSTALL_CACHE_DIR: join(cache, "bun"),
  npm_config_cache: join(cache, "npm"),
  // pnpm keeps its store here; the name of its store setting differs between its versions.
  PNPM_HOME: join(cache, "pnpm"),
  // ...and the address and checksum of each package, which `PNPM_HOME` does not move: left in the real HOME an
  // agent keeps, one organization would choose what another's next install fetches. pnpm 9-10 read these names.
  npm_config_cache_dir: join(cache, "pnpm-cache"),
  npm_config_state_dir: join(cache, "pnpm-state"),
  YARN_CACHE_FOLDER: join(cache, "yarn"),
  YARN_GLOBAL_FOLDER: join(cache, "yarn-berry"),
  COREPACK_HOME: join(cache, "corepack"),
});

/**
 * `tools` is given for an organization's migration only (`forLoop`), and every step that starts an agent passes
 * it, through the worker or not (scaffold's builder runs its own install). The agent keeps the hub's HOME (Claude
 * Code's login and sessions are found there), so its installs would use the user's own cache, shared by every
 * organization on this machine: a dependency's install script of one would write what another's next install
 * runs. They use the migration's cache, the one its target's commands already fill (`commandEnv`). Without
 * sign-in nothing changes, so nobody downloads everything again. A cache per organization does not lock it: the
 * same OS user can still write the other's by its path (docs/hub.md, "One machine, several organizations").
 *
 * Except yarn 1's: two of its installs downloading into one cache fail each other (ENOENT in the cache), and an
 * agent's install takes no lock, while the page loop runs several agents and the hub's setups at once. So each
 * worktree has its own, which nothing else installs into: no lock to forget, at the price of one download per
 * worktree. A worker's worktree runs one task at a time (its `.lock`), so its folder can outlive the dispatch. Any
 * other tree (scaffold's, conventions', a temporary checkout, the target's own dir) may be shared or used once: its
 * yarn 1 cache is the dispatch's scratch, and goes with it. ponytail: a worktree's folder stays until the cache goes.
 */
function agentCache(input: DispatchInput, scratch: string): Record<string, string> {
  const root = join(resolve(input.dir), "worktrees");
  const cache = join(root, ".cache");
  const cwd = resolve(input.cwd);
  const own = dirname(cwd) === root && !basename(cwd).startsWith(".");
  const yarn = own ? join(cache, `yarn-${basename(cwd)}`) : join(scratch, "yarn");
  mkdirSync(cache, { recursive: true });
  return { ...cacheEnv(cache), YARN_CACHE_FOLDER: yarn };
}

/** The process's own Claude credential, used only when the hub leased none. */
export const CREDENTIAL = /^(ANTHROPIC_(API_KEY|AUTH_TOKEN|BASE_URL)|CLAUDE_CODE_OAUTH_TOKEN)$/;

function agentEnv(
  input: DispatchInput,
  id: string,
  scratch: string,
  leased: Record<string, string | undefined> | undefined,
  tools: Record<string, string | undefined> | undefined,
): Record<string, string | undefined> {
  const pick = (re: RegExp) =>
    Object.fromEntries(Object.entries(process.env).filter(([k]) => re.test(k)));
  return {
    ...pick(INHERITED),
    ...(leased ?? pick(CREDENTIAL)),
    TMPDIR: scratch,
    // zsh writes a here-document to its own prefix, `/tmp/zsh`, and not to TMPDIR. The sandbox refuses it, and with
    // it every `parity exec <<'EOF'` of the runner.
    TMPPREFIX: join(scratch, "zsh"),
    PARITY_AGENT: input.agent,
    // The agent reads pages nobody vetted: the model credential must not be in the shell it opens.
    ...(input.modelRelay ? {} : { CLAUDE_CODE_SUBPROCESS_ENV_SCRUB: "1" }),
    // `settingSources: []` does not cover the memory of earlier sessions in this directory.
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1",
    // The agent, its runner, and no deeper.
    CLAUDE_CODE_MAX_SUBAGENT_SPAWN_DEPTH: "1",
    ...UNSHARED_INSTALL,
    ...(input.tools ? agentCache(input, scratch) : {}),
    ...input.env,
    // What the agent's commands write to events.jsonl carries it (`emitEvent`), so the Sessions view can tell two
    // agents of one type apart. After `input.env`: the hub names the dispatch, not its caller.
    PARITY_DISPATCH_ID: id,
    ...(input.modelRelay ? {} : { [PREVIEW_ASK]: join(scratch, "preview") }),
    // `gh` would read the machine's login from its own directory: this one has none.
    ...(tools ? { ...tools, GH_CONFIG_DIR: join(scratch, "gh") } : {}),
  };
}

/**
 * Takes these values out of whatever is about to be recorded. The ledger and the events redact by shape, and a
 * short token of a commerce platform has none; here the value itself is known.
 */
function hider(values: string[]): <T>(v: T) => T {
  const inJson = values.map((v) => JSON.stringify(v).slice(1, -1));
  return (v) => {
    if (!values.length) return v;
    const text = JSON.stringify(v);
    const clean = inJson.reduce((t, x) => t.replaceAll(x, "[redacted]"), text);
    return clean === text ? v : JSON.parse(clean);
  };
}

/**
 * The prompts in agents/ were written for the plugin, where the agent makes its own worktree and the
 * knowledge they name sits under the plugin's root. A dispatch runs in the target's worktree, where
 * none of those paths resolve: `kit` says where they do.
 */
const houseRules = (repo: RepoFacts) =>
  skillPart("dispatch", "house-rules", {
    root: repo.root,
    kit: agentKitRoot(),
    onBranch: repo.branch ? `, on the branch \`${repo.branch}\`` : "",
    push: repo.pushTo.length
      ? `Push only with \`git push ${repo.pushTo[0]} HEAD:refs/heads/${repo.branch}\`.`
      : "This task pushes nothing.",
  });

// ---- shutdown -------------------------------------------------------------------------------------

/** The session of the process that dispatches: the readers of `events.jsonl` take a new one for a restart, so agents in parallel share it. */
const HUB_SESSION = `hub-${randomUUID()}`;
const ACTIVE = new Map<string, { abort: (why: string) => void; ended: Promise<unknown> }>();

/** Stop every dispatch of this process and wait until each one saved its work. For the hub's own shutdown. */
export async function stopDispatches(why: string): Promise<void> {
  const all = [...ACTIVE.values()];
  for (const d of all) d.abort(why);
  await Promise.allSettled(all.map((d) => d.ended));
}

let alone = false;
const onSignal = (signal: NodeJS.Signals) => {
  void stopDispatches(`the process got ${signal}`).then(() => {
    // Our listener took away the default (die); with nobody else listening, give it back.
    if (alone) process.kill(process.pid, signal);
  });
};
function track(id: string, entry: { abort: (why: string) => void; ended: Promise<unknown> }) {
  if (ACTIVE.size === 0) {
    alone = process.listenerCount("SIGTERM") + process.listenerCount("SIGINT") === 0;
    process.on("SIGTERM", onSignal);
    process.on("SIGINT", onSignal);
  }
  ACTIVE.set(id, entry);
}
function untrack(id: string) {
  ACTIVE.delete(id);
  if (ACTIVE.size) return;
  process.off("SIGTERM", onSignal);
  process.off("SIGINT", onSignal);
}

// ---- the dispatch ---------------------------------------------------------------------------------

/** Throws only on a call that could not start (no such agent, not a worktree, no ceiling); from then on every end is a result. */
export async function dispatch(
  input: DispatchInput,
  deps: DispatchDeps = {},
): Promise<DispatchResult> {
  for (const k of ["maxTurns", "maxBudgetUsd"] as const)
    if (!(Number.isFinite(input[k]) && input[k] > 0))
      throw new Error(`${k} must be a positive number`);
  const dir = resolve(input.dir);
  // Only the parts of its file that apply to this migration (`agent-brief.ts`): what it is told, and what
  // `expects` counts it on.
  const facts = briefFacts(dir);
  const fit = (a: AgentFile): AgentFile => ({ ...a, prompt: fitBrief(a.prompt, facts) });
  const def = fit(loadAgent(input.agent, deps.agentsDir));
  const runner = def.tools.includes("Agent") ? fit(loadAgent("runner", deps.agentsDir)) : null;
  const id = input.id ?? `d-${randomUUID()}`;
  // #903 (c): the ONE place an agent whose capability is off is refused. An invalid file throws: it is never "all on".
  // A refusal is written as the plugin's hook writes one (hooks/emit-agent-lifecycle.mjs): a start and a stop with
  // `signal: "denied"`. A stop with no start is an orphan nobody counts, and the loop's halts already read this
  // pair as no work (`NOT_WORK_SIGNALS`), so `parity agents` counts the refusal without the run seeming to move.
  let off: ReturnType<typeof offOwner>;
  try {
    off = offOwner(capabilitiesOff(dir), "agents", input.agent);
    if (off) throw new Error(offMessage(`the agent ${input.agent} was not started`, off));
  } catch (e) {
    const task = input.task ?? {};
    const agent = `parity:${input.agent}`;
    emitEvent(dir, "agent-start", {
      ...{ agent, id, task: brief(input.prompt, 120), ...task },
      ...{ model: input.model ?? def.model, session: HUB_SESSION, source: "dispatch" },
    });
    emitEvent(dir, "agent-stop", {
      ...{ agent, id, round: task.round, card: task.card, ok: false, signal: "denied" },
      capability: off?.capability,
      reason: brief((e as Error).message, 300),
      source: "dispatch",
    });
    throw e;
  }
  const repo = await repoFacts(input.cwd, targetBranch(dir));
  // The run's dollar ceiling (`run-ceiling.ts`). Checked here, and not before the await above: from this check to the
  // `agent-start` that counts this dispatch, nothing awaits, so agents started together cannot pass on one reading.
  const over = admitDispatch(dir, { id, maxBudgetUsd: input.maxBudgetUsd });
  if (over)
    return {
      ...{ status: "parked", dispatchId: id, sessionId: null, costUsd: 0, stepsLost: 0 },
      ...{ reason: over.reason, questionId: over.questionId },
    };

  const controller = new AbortController();
  const abort = (why: string) => controller.abort(new Error(why));
  // The reason as it is: `outcome` tells a deadline from a pause by it.
  const onAbort = () => {
    const why = input.signal?.reason;
    controller.abort(why instanceof Error ? why : new Error(String(why ?? "aborted")));
  };
  if (input.signal?.aborted) onAbort();
  else input.signal?.addEventListener("abort", onAbort, { once: true });
  const ended = run(input, deps, { id, dir, def, runner, repo, controller });
  track(id, { abort, ended });
  try {
    return await ended;
  } finally {
    untrack(id);
    releaseDispatch(dir, id);
    input.signal?.removeEventListener("abort", onAbort);
  }
}

interface Context {
  id: string;
  dir: string;
  def: AgentFile;
  runner: AgentFile | null;
  repo: RepoFacts;
  controller: AbortController;
}

/** What the stream said, as far as it got. */
interface Heard {
  sessionId: string | null;
  result: SDKResultMessage | null;
  thrown?: string;
  /** The account's limit, while the last word about it is a refusal. */
  usageLimit: { resetAt?: number } | null;
  parked?: string;
  text?: string;
  /** Servers the agent's front matter names and it worked without: name → why. */
  mcpDown?: Record<string, string>;
  tokens: Map<string, { model: string; usage: RawUsage }>;
}
export interface RawUsage {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

async function run(input: DispatchInput, deps: DispatchDeps, x: Context): Promise<DispatchResult> {
  const { id, dir, def, repo, controller } = x;
  const startedAt = Date.now();
  const agent = `parity:${input.agent}`;
  const model = input.model ?? def.model;
  const task = input.task ?? {};
  const steps = openSteps(dir, id);
  // Short on purpose: tools put a unix socket under TMPDIR, and macOS refuses a path over 103 bytes.
  const scratch = realpathSync(mkdtempSync(join(tmpdir(), "pd-")));
  const heard: Heard = { sessionId: null, result: null, usageLimit: null, tokens: new Map() };
  let out: DispatchResult = {
    status: "lost",
    dispatchId: id,
    sessionId: null,
    costUsd: null,
    stepsLost: 0,
  };
  let label: string | undefined;
  let onward: string | undefined;
  let hide = hider([]);
  let endAsks = () => {};
  try {
    emitEvent(dir, "agent-start", {
      agent,
      id,
      task: brief(input.prompt, 120),
      ...task,
      worktree: repo.root,
      model,
      session: HUB_SESSION,
      source: "dispatch",
      // Which group of the pilot it is in; `parity tools` compares the two.
      tools: input.agentTools?.use,
      // What it may cost at most: a running dispatch, or one nobody could price, counts at it (`run-ceiling.ts`).
      maxBudgetUsd: input.maxBudgetUsd,
      // The parity commands it was told to run, by name, as this version of its file and its brief say
      // (`parity tools`): the brief is not kept anywhere else, and the agent file changes between versions.
      expects: { agent: namedCommands(def.prompt), brief: namedCommands(input.prompt) },
    });
    const own = input.credential?.({ role: input.agent, model });
    const tools = input.tools?.(input.agent);
    const missing = [own, tools].flatMap((c) => (c && "error" in c ? [c.error] : []));
    const given = tools && "env" in tools ? tools : undefined;
    hide = hider(Object.values(given?.secrets ?? {}));
    const account = missing.length
      ? own && "error" in own && own.earliestAt && missing.length === 1
        ? { refused: own.error, earliestAt: own.earliestAt } // only resting: a limit to wait for, not a failure
        : { refused: missing.join("; "), unreachable: true as const }
      : own && "env" in own
        ? { env: own.env } // no label: the pool is not told about an account that is not its own
        : await leaseCredential(model, input.agent);
    if (account && "refused" in account) {
      // Fail closed: never fall back to another credential.
      out = { ...out, status: account.unreachable ? "failed" : "limited", reason: account.refused };
      if (!account.unreachable)
        out = {
          ...out,
          limit: "usage",
          ...(account.earliestAt ? { resetAt: account.earliestAt } : {}),
        };
    } else {
      label = account && "label" in account ? account.label : undefined;
      if (!input.modelRelay)
        endAsks = answerPreviewAsks(join(scratch, "preview"), (ask) =>
          servePreview(dir, repo, ask, controller.signal),
        );
      try {
        await consume(
          input,
          deps,
          x,
          {
            ...{ steps, scratch, model, hide, secrets: given?.secrets },
            env: agentEnv(input, id, scratch, account?.env, given?.env),
          },
          heard,
        );
      } catch (e) {
        heard.thrown = hide((e as Error).message || String(e));
      }
      out = { ...out, ...outcome(heard, controller.signal) };
    }
    if (out.limit === "usage" && own && "env" in own && own.limited) {
      own.limited(out.resetAt);
      const next = input.credential?.({ role: input.agent, model });
      if (next && "env" in next && next.label !== own.label) {
        // Another account can go on: the work waits a minute, not for this account's reset.
        onward = next.label;
        out.reason = `${out.reason}; "${own.label}" rests until ${out.resetAt ?? "it is tried again"} and the work goes on with "${next.label}"`;
        out.resetAt = new Date(Date.now() + 60_000).toISOString();
      } else if (next && "error" in next && next.earliestAt) out.resetAt = next.earliestAt;
    }
    await sweepBoxFiles(repo.root);
    if (out.status !== "done")
      out.wip = await saveWip(
        repo,
        `wip(${input.agent}): ${out.status} — ${brief(out.reason ?? "no reason given", 60)}\n\nDispatch ${id}, stopped before it finished.`,
      );
    // It finished and said it failed (a fixer whose gate failed in its worktree): its work is what the next
    // round starts from, and a person reads it on the branch. Left as a commit in this checkout, a container
    // worker deletes it with the clone and another machine never sees it. The router counts a failed write as
    // no write, so nothing judges or merges this push as the fix.
    else if (parityResult(out.text).ok === false) {
      const why = parityResult(out.text).signal ?? "no signal given";
      out.wip = await saveWip(
        repo,
        `wip(${input.agent}): reported a failure — ${brief(why, 60)}\n\nDispatch ${id}, ended with ok: false.`,
      );
    }
    out = {
      ...out,
      ...spent(dir, input, heard, { id, agent, model, ms: Date.now() - startedAt, out }),
    };
    if (own && "env" in own && out.costUsd) own.spent?.(out.costUsd, out.models);
  } catch (e) {
    // A bug in the closing steps must not turn into a dispatch nobody closed.
    out = { ...out, status: "failed", reason: `dispatch: ${(e as Error).message}` };
  }
  try {
    const said = parityResult(out.text);
    // The triager and the card reviewer report counts and no verdict: having reported is their `ok`.
    if (out.status === "done") out.ok = said.ok ?? ("ok" in said ? true : undefined);
    // After the usage line: whoever collects tokens at a stop then finds this dispatch counted.
    emitEvent(dir, "agent-stop", {
      agent,
      id,
      round: task.round,
      card: task.card,
      ok: out.status === "done" ? out.ok : false,
      signal:
        out.status === "done" ? said.signal : `${out.status}: ${brief(out.reason ?? "", 140)}`,
      probeGap: said.probeGap,
      toolsSkipped: said.toolsSkipped,
      durationMs: Date.now() - startedAt,
      status: out.status,
      reason: out.reason && brief(out.reason, 300),
      limit: out.limit,
      resetAt: out.resetAt,
      sessionId: out.sessionId,
      questionId: out.questionId,
      mcpDown: Object.keys(heard.mcpDown ?? {}).length ? heard.mcpDown : undefined,
      wip: out.wip && {
        sha: out.wip.sha,
        pushed: out.wip.pushed,
        left: out.wip.left.length,
        problem: out.wip.problem && brief(out.wip.problem, 200),
      },
      source: "dispatch",
    });
    const verdict =
      out.status === "done" && GATES.has(input.agent) ? verdictOf(out.text) : undefined;
    if (verdict)
      emitEvent(dir, "review-verdict", {
        ...task,
        verdict: verdict.verdict,
        by: input.agent,
        reasons: verdict.reasons,
        detail: verdict.detail,
        keys: verdict.keys,
        id,
      });
    if (out.limit === "usage" && !onward)
      startHalt(dir, "usage-limit", {
        detail: `dispatch ${id}`,
        resetAt: out.resetAt ? Date.parse(out.resetAt) : undefined,
      });
    else if (out.status === "done") closeReasons(dir, ["usage-limit"], `dispatch ${id} ran`);
    await tellHub(label, out, heard);
  } catch (e) {
    console.error(`[dispatch] ${id}: its end was not fully recorded: ${(e as Error).message}`);
  } finally {
    endAsks();
    rmSync(scratch, { recursive: true, force: true });
    out.stepsLost = (await steps.close()).lost;
  }
  return out;
}

/** What an agent may have the hub serve (`preview-ask.ts`): a commit of its own clone, as its own task's preview. */
async function servePreview(
  dir: string,
  repo: RepoFacts,
  ask: PreviewAsk,
  signal: AbortSignal,
): Promise<PreviewAnswer> {
  // Loaded when asked: `preview-run.ts` imports the worker, which imports this file.
  const { ensurePreview, keyOfTask, readPreviews } = await import("./preview-run.ts");
  const rec = readPreviews(dir).find((p) => p.key === ask.key);
  if (!rec || !repo.branch || rec.key !== keyOfTask(repo.branch))
    return { refused: `${ask.key} is not the preview of this task` };
  return ensurePreview(dir, {
    ...{ key: rec.key, kind: rec.kind, branch: rec.branch, sha: ask.sha },
    ...{ repoDir: repo.root, signal },
  });
}

/** The pilot's servers of a dispatch that is given them, and the part of its prompt that says so. */
async function typedTools(
  input: DispatchInput,
  deps: DispatchDeps,
  sdk: Sdk,
  { id, dir, repo, controller }: Pick<Context, "id" | "dir" | "repo" | "controller">,
  hide: <T>(v: T) => T,
): Promise<(AgentServers & { told: string }) | null> {
  if (input.agentTools?.use !== "mcp") return null;
  // Loaded when asked: these import the worker, which imports this file.
  const [{ agentServers }, { deliveryOf }] = await Promise.all([
    import("./agent-tools.ts"),
    import("./deliver.ts"),
  ]);
  // A porter's branch lands in the batch's pull request, which the hub opens.
  const pr = input.agent !== "porter";
  const delivery = await deliveryOf(dir, repo, { pr, orgTools: !!input.tools });
  const made = agentServers(sdk, {
    ...{ dir, tools: input.agentTools, delivery, hide, signal: controller.signal, run: deps.run },
    env: {
      ...Object.fromEntries(Object.entries(process.env).filter(([k]) => INHERITED.test(k))),
      // As its own shell would run them: an author may read its last measurement back (`measure-cache.ts`).
      PARITY_AGENT: input.agent,
      PARITY_DISPATCH_ID: id,
    },
  });
  const how =
    "off" in delivery
      ? skillPart("dispatch", "tools-no-deliver", { why: delivery.off })
      : pr
        ? skillPart("dispatch", "tools-deliver-pr")
        : skillPart("dispatch", "tools-deliver");
  return { ...made, told: `${skillPart("dispatch", "tools")}\n${how}` };
}

async function consume(
  input: DispatchInput,
  deps: DispatchDeps,
  { id, dir, def, runner, repo, controller }: Context,
  o: {
    steps: ReturnType<typeof openSteps>;
    scratch: string;
    model?: string;
    env: Record<string, string | undefined>;
    secrets?: Record<string, string>;
    hide: <T>(v: T) => T;
  },
  heard: Heard,
): Promise<void> {
  controller.signal.throwIfAborted();
  const sdk = deps.sdk ?? (await import("@anthropic-ai/claude-agent-sdk"));
  const { steps } = o;
  const { servers, missing } = serversOf(def.tools);
  heard.mcpDown = Object.fromEntries(missing.map((n) => [n, "not configured"]));
  const typed = await typedTools(input, deps, sdk, { id, dir, repo, controller }, o.hide);
  const policy: Policy = {
    agent: input.agent,
    tools: {
      // Granted here and not in its front matter: an agent in the other group, or in the plugin, has no such server.
      [input.agent]: [...def.tools, ...(typed?.names ?? [])].filter(
        (t) => !input.withhold?.includes(t),
      ),
      ...(runner ? { runner: runner.tools } : {}),
    },
    worktree: repo.root,
    scratch: o.scratch,
    dir: existsSync(dir) ? realpathSync(dir) : dir,
    branch: repo.branch,
    pushTo: repo.pushTo,
    aliases: repo.aliases,
    routes: { state: "none" },
    secrets: o.secrets,
    cmsCreate: input.cmsCreate,
  };
  /** Where the shell is, by call: the agent's and its runner's differ, and `canUseTool` is not told. */
  const cwds = new Map<string, string>();
  const verdictOn = (
    tool: string,
    args: Record<string, unknown>,
    caller?: string,
    toolUseId?: string,
  ): Verdict | null => {
    const cwd = cwds.get(toolUseId ?? "") ?? repo.root;
    if (heard.parked)
      return {
        action: "owner-only",
        reason: `this task is parked until the owner answers ${heard.parked}. Stop here.`,
      };
    try {
      // Read each time: the owner may narrow the scope while an agent runs.
      return judge(tool, args, { ...policy, routes: resolveRoutesScope(dir) }, { caller, cwd });
    } catch (e) {
      return {
        action: "unreadable",
        reason: `the policy failed on this call (${(e as Error).message}), so it is refused.`,
      };
    }
  };
  const denied = (
    toolName: string,
    reason: string,
    toolUseId?: string,
    agentId?: string,
    type?: string,
  ) =>
    steps.record({
      type: "permission-denied",
      toolName,
      reason,
      toolUseId,
      parentAgent: agentId ? { id: agentId, type: type ?? null, toolUseId: null } : null,
    });

  const guard: HookCallback = async (call, toolUseId) => {
    if (call.hook_event_name !== "PreToolUse") return {};
    if (call.cwd) cwds.set(call.tool_use_id, call.cwd);
    const v = verdictOn(
      call.tool_name,
      (call.tool_input ?? {}) as Record<string, unknown>,
      call.agent_type,
      call.tool_use_id,
    );
    if (!v) return {};
    const never = LAYER[v.action] === "never";
    // The SDK reports the denials of its rules and modes, and none of a hook's.
    if (never)
      denied(call.tool_name, `${v.action}: ${v.reason}`, toolUseId, call.agent_id, call.agent_type);
    return {
      hookSpecificOutput: {
        hookEventName: "PreToolUse",
        permissionDecision: never ? "deny" : "ask",
        permissionDecisionReason: `parity policy (${v.action}): ${v.reason}`,
      },
    };
  };

  // The owner's message to THIS session (Sessões, `kind: "message"`, `to` = this id), handed over after the
  // next tool call. It is the only way a hub dispatch hears anything once started: without it a question sent
  // while it ran waited for a reader that V1 does not have (session-ask.ts). Only the agent itself, never its
  // runner: the owner is talking to the session they picked.
  const told = new Set<string>();
  const relay: HookCallback = async (call) => {
    if (call.hook_event_name !== "PostToolUse" || call.agent_id) return {};
    const fresh = readJsonl<{ id?: unknown; text?: unknown; kind?: unknown; to?: unknown }>(
      join(dir, "inbox.jsonl"),
    ).filter(
      (m): m is { id: string; text: string } =>
        m.kind === "message" &&
        m.to === id &&
        typeof m.id === "string" &&
        typeof m.text === "string" &&
        !told.has(m.id),
    );
    if (!fresh.length) return {};
    for (const m of fresh) {
      told.add(m.id);
      emitEvent(dir, "chat-delivered", { message: m.id, to: id, via: "dispatch" });
    }
    return {
      hookSpecificOutput: {
        hookEventName: "PostToolUse",
        additionalContext: fresh
          .map((m) => skillPart("dispatch", "owner-message", { text: m.text }))
          .join("\n\n"),
      },
    };
  };

  const canUseTool: Options["canUseTool"] = async (toolName, args, call) => {
    const parentAgent = call.agentID ? { id: call.agentID, type: null, toolUseId: null } : null;
    // Judged again: were the hook not to run, this is still not a yes to everything. A call of a
    // subagent carries no agent name here, and the only subagent there is is the runner.
    const v = verdictOn(toolName, args, call.agentID ? "runner" : undefined, call.toolUseID);
    if (!v) return { behavior: "allow", updatedInput: args };
    if (LAYER[v.action] === "never") {
      denied(toolName, `${v.action}: ${v.reason}`, call.toolUseID, call.agentID);
      return { behavior: "deny", message: v.reason };
    }
    const at = { toolName, toolUseId: call.toolUseID, parentAgent };
    steps.record({
      ...at,
      type: "permission-requested",
      input: args,
      reason: `${v.action}: ${v.reason}`,
    });
    const where = cwds.get(call.toolUseID);
    let a: ApprovalAnswer;
    try {
      a = askOwner(
        dir,
        {
          verdict: v,
          tool: toolName,
          cwd: where && relative(repo.root, realpathSync(where)),
          input: args,
          agent: input.agent,
          task: repo.branch ?? repo.root,
          phase: input.task?.phase,
          blocks: input.task?.card ?? input.task?.page ?? id,
          dispatchId: id,
          toolUseId: call.toolUseID,
        },
        input.approvals,
      );
    } catch (e) {
      a = {
        state: "refused",
        reason: `the question could not be written (${(e as Error).message})`,
      };
    }
    const resolved = (outcome: "allow" | "deny" | "parked", reason: string, by?: string) =>
      steps.record({ ...at, type: "permission-resolved", outcome, reason, by });
    if (a.state === "approved") {
      resolved("allow", a.id, a.by);
      return { behavior: "allow", updatedInput: args };
    }
    if (a.state === "parked") {
      heard.parked = a.id;
      resolved("parked", a.id);
      return {
        behavior: "deny",
        interrupt: true,
        message: `Parked: the owner has to answer ${a.id}. The task continues after that.`,
      };
    }
    const reason = a.state === "denied" ? `the owner answered "${a.answer}" (${a.id})` : a.reason;
    resolved("deny", reason, a.state === "denied" ? a.by : undefined);
    return { behavior: "deny", message: `Not approved: ${reason}` };
  };

  const asSubagent = runner && {
    description: runner.description,
    prompt: [runner.prompt, houseRules(repo)].join("\n\n"),
    tools: runner.tools,
    model: runner.model,
  };
  const stderr: string[] = [];
  const stream = sdk.query({
    prompt: input.prompt,
    options: {
      abortController: controller,
      cwd: repo.root,
      env: o.env,
      systemPrompt: [
        def.prompt,
        houseRules(repo),
        ...(input.shares ? [skillPart("dispatch", "sharing")] : []),
        ...(typed ? [typed.told] : []),
      ].join("\n\n"),
      model: o.model,
      effort: input.effort ?? def.effort,
      maxTurns: input.maxTurns,
      maxBudgetUsd: input.maxBudgetUsd,
      resume: input.resume,
      // `tools` is what removes a tool. `allowedTools` only skips the question, and before `canUseTool`
      // is asked, so it stays unset: a tool named there would escape the approvals.
      // It holds for the subagents too, so the runner's are in it: without them the runner of an agent that has
      // no Bash has none either. What the agent itself may call is `judge`'s answer, by caller.
      tools: [...new Set([...def.tools, ...(runner?.tools ?? [])])].filter(
        (t) => !t.startsWith("mcp__"),
      ),
      // The prompts say `parity:runner`, its name in the plugin.
      agents: asSubagent ? { runner: asSubagent, "parity:runner": asSubagent } : {},
      permissionMode: "default",
      canUseTool,
      // Without `block`, a hook that throws lets the call through.
      hooks: {
        PreToolUse: [{ hooks: [guard], onFailure: "block", timeout: 60 }],
        PostToolUse: [{ hooks: [relay], timeout: 10 }],
      },
      // Nobody's settings, hooks, CLAUDE.md or MCP servers: the same dispatch is the same on every machine.
      settingSources: [],
      strictMcpConfig: true,
      mcpServers: { ...servers, parity: dispatchTools(sdk, dir), ...typed?.servers },
      // The prompt quotes findings and page text: an `@path` or a `/name` in it is not a command.
      verbatimPrompts: true,
      // A subagent's own text belongs in the ledger too.
      forwardSubagentText: true,
      stderr: (s) => {
        stderr.push(s);
        if (stderr.length > 20) stderr.shift();
      },
    },
  });

  // An abort that the query ignores must not hold the shutdown: past the grace it is left behind.
  let grace: NodeJS.Timeout | undefined;
  let leftover: NodeJS.Timeout | undefined;
  let reported = false;
  const hung = new Promise<never>((_, reject) => {
    controller.signal.addEventListener(
      "abort",
      () => {
        grace = setTimeout(
          () => reject(new Error("the query did not end after the abort")),
          deps.abortGraceMs ?? 10_000,
        );
      },
      { once: true },
    );
  });
  hung.catch(() => {});
  try {
    const messages = stream[Symbol.asyncIterator]();
    for (;;) {
      // The query stays open while a command the agent left in the background runs, up to its 30-minute limit, and
      // the landing waits. One that reported is done. One that did not may be waiting for that command: it is left.
      const said = reported
        ? new Promise<null>((ok) => {
            leftover = setTimeout(() => ok(null), deps.reportedGraceMs ?? 30_000);
          })
        : hung;
      const next = await Promise.race([messages.next(), hung, said]);
      clearTimeout(leftover);
      if (!next || next.done) break;
      const message = o.hide(next.value);
      steps.message(message);
      listen(message, heard);
      // Any word from the model after it reopens the question: a command that ended brought another turn.
      if (message.type === "result") reported = "ok" in parityResult(heard.text);
      else if (message.type === "assistant") reported = false;
      if (message.type === "system" && message.subtype === "init")
        for (const name of Object.keys(servers)) {
          // `pending`: it did not answer within the wait. It may still come, and that is not known here.
          const status = message.mcp_servers.find((s) => s.name === name)?.status ?? "not reported";
          if (status === "connected") delete heard.mcpDown[name];
          else heard.mcpDown[name] = status;
        }
    }
  } catch (e) {
    const tail = stderr.join("").trim().slice(-500);
    throw new Error(`${(e as Error).message}${tail ? ` — ${tail}` : ""}`);
  } finally {
    clearTimeout(grace);
    clearTimeout(leftover);
    stream.close?.();
    typed?.close();
  }
}

function listen(m: SDKMessage, heard: Heard): void {
  if ("session_id" in m && typeof m.session_id === "string" && m.session_id)
    heard.sessionId = m.session_id;
  if (m.type === "result") {
    heard.result = m; // the latest: a background task that ends later brings another turn and another result
    if (m.subtype === "success") heard.text = m.result;
  } else if (m.type === "rate_limit_event") {
    const { status, resetsAt } = m.rate_limit_info;
    heard.usageLimit =
      status === "rejected" ? { ...(resetsAt ? { resetAt: resetsAt * 1000 } : {}) } : null;
  } else if (m.type === "assistant") {
    if (m.error === "rate_limit") heard.usageLimit ??= {};
    // One API message arrives as several SDK messages, a block each, with the same usage.
    if (m.message?.id && m.message.usage)
      heard.tokens.set(m.message.id, { model: m.message.model, usage: m.message.usage });
  }
}

function outcome(
  heard: Heard,
  signal: AbortSignal,
): Partial<DispatchResult> & { status: DispatchStatus } {
  const { result: r, sessionId, text } = heard;
  const base = {
    sessionId,
    ...(text !== undefined ? { text } : {}),
    ...(r ? { turns: r.num_turns } : {}),
  };
  if (heard.parked)
    return {
      ...base,
      status: "parked",
      questionId: heard.parked,
      reason: `waits for the owner to answer ${heard.parked}`,
    };
  // A turn can also end "successfully" because a hook or a limit stopped it.
  const finished = !r?.terminal_reason || r.terminal_reason === "completed";
  if (r?.subtype === "success" && !r.is_error && finished) return { ...base, status: "done" };
  if (signal.aborted)
    return {
      ...base,
      // A pause is not counted as an attempt; an agent that ran into its deadline is one, or it is sent again forever.
      status: (signal.reason as Error)?.name === "TimeoutError" ? "failed" : "aborted",
      reason: String((signal.reason as Error)?.message ?? signal.reason),
    };
  if (r?.subtype === "error_max_budget_usd" || r?.terminal_reason === "budget_exhausted")
    return { ...base, status: "limited", limit: "budget", reason: "the dispatch spent its budget" };
  if (r?.subtype === "error_max_turns" || r?.terminal_reason === "max_turns")
    return {
      ...base,
      status: "limited",
      limit: "turns",
      reason: "the dispatch used all its turns",
    };

  const said = r ? (r.subtype === "success" ? r.result : r.errors.join("; ")) : heard.thrown;
  const words =
    said || (r ? `${r.subtype}${r.terminal_reason ? ` (${r.terminal_reason})` : ""}` : "");
  if (
    heard.usageLimit ||
    /^(five_hour_line_reached|blocking_limit)$/.test(r?.terminal_reason ?? "") ||
    LIMIT_TEXT.test(words)
  ) {
    const at = heard.usageLimit?.resetAt ?? parseResetMs(words, Date.now());
    return {
      ...base,
      status: "limited",
      limit: "usage",
      reason: words || "the account reached its usage limit",
      ...(at ? { resetAt: new Date(at).toISOString() } : {}),
    };
  }
  if (r || heard.thrown) return { ...base, status: "failed", reason: words };
  return { ...base, status: "lost", reason: "the stream ended without a result message" };
}

/**
 * Tokens by model: the result's `modelUsage` when it has any, else the sum of what the messages said.
 * The second is a floor (`floor`), from a session cut before its result, and a floor is better than "nothing".
 */
export function sessionTokens(
  result: SDKResultMessage | null,
  messages: Map<string, { model: string; usage: RawUsage }>,
): { models: ModelTokens; floor: boolean } {
  const models: ModelTokens = {};
  for (const [key, u] of Object.entries(result?.modelUsage ?? {})) {
    const split =
      (u.cacheCreationEphemeral5mInputTokens ?? 0) + (u.cacheCreationEphemeral1hInputTokens ?? 0);
    models[u.canonicalModel ?? key.replace(/\[.*\]$/, "")] = {
      input: u.inputTokens,
      output: u.outputTokens,
      cacheRead: u.cacheReadInputTokens,
      cacheWrite: u.cacheCreationInputTokens,
      // Only a full split: a partial one would price the rest as 5-minute and call it exact.
      ...(split === u.cacheCreationInputTokens
        ? { cacheWrite1h: u.cacheCreationEphemeral1hInputTokens ?? 0 }
        : {}),
    };
  }
  if (Object.values(models).some((t) => t.input + t.output + t.cacheRead + t.cacheWrite > 0))
    return { models, floor: false };
  const sum: ModelTokens = {};
  for (const { model, usage } of messages.values()) {
    sum[model] ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    const t = sum[model];
    t.input += usage.input_tokens ?? 0;
    t.output += usage.output_tokens ?? 0;
    t.cacheRead += usage.cache_read_input_tokens ?? 0;
    t.cacheWrite += usage.cache_creation_input_tokens ?? 0;
  }
  return { models: sum, floor: messages.size > 0 };
}

/** Its one line in the usage ledger. The router's ceilings are the caller's; this only counts. */
function spent(
  dir: string,
  input: DispatchInput,
  heard: Heard,
  o: { id: string; agent: string; model?: string; ms: number; out: DispatchResult },
): Pick<DispatchResult, "costUsd" | "costPartial" | "models"> {
  if (!heard.sessionId && !heard.result) return { costUsd: null }; // no process ever answered
  const session = sessionTokens(heard.result, heard.tokens);
  const floor = session.floor;
  let models = session.models;
  if (!floor) models = sinceResume(models, readJsonl(join(dir, "llm-usage.jsonl")), input.resume);
  const { attempt, phase, round, page, card, component } = input.task ?? {};
  try {
    const line = appendAgentUsage(dir, {
      ts: new Date().toISOString(),
      feature: `agent:${o.agent}`,
      provider: "claude-agent-sdk",
      requestedModel: o.model,
      ms: o.ms,
      outcome: o.out.status === "done" ? "ok" : "error",
      ...(o.out.status === "done"
        ? {}
        : { error: brief(`${o.out.status}: ${o.out.reason ?? ""}`, 200) }),
      ...(floor ? { costPartial: true } : {}),
      agent: o.agent,
      phase,
      round,
      page,
      card: card ?? component,
      attempt,
      dispatchId: o.id,
      sessionId: heard.sessionId ?? undefined,
      turns: heard.result?.num_turns,
      models,
    });
    const priced = priceLines([line]).lines[0];
    return {
      costUsd: priced?.costUsd ?? null,
      models: line.models,
      ...(priced?.costPartial ? { costPartial: true } : {}),
    };
  } catch (e) {
    console.error(`[dispatch] ${o.id}: usage not recorded: ${(e as Error).message}`);
    return { costUsd: null };
  }
}

/** The account pool learns from every process that used one of its accounts. */
async function tellHub(
  label: string | undefined,
  out: DispatchResult,
  heard: Heard,
): Promise<void> {
  const cfg = hubConfig();
  if (!label || !cfg) return;
  const used = Object.values(heard.result?.modelUsage ?? {});
  const sum = (k: "inputTokens" | "outputTokens" | "cacheCreationInputTokens") =>
    used.reduce((n, u) => n + u[k], 0);
  try {
    if (out.limit === "usage")
      await report(cfg, {
        label,
        event: "limited",
        ...(out.resetAt ? { resetAt: out.resetAt } : {}),
      });
    else if (out.status === "failed" && DEAD_TEXT.test(out.reason ?? ""))
      await report(cfg, { label, event: "failed" });
    else
      await report(cfg, {
        label,
        event: "ok",
        model: Object.keys(heard.result?.modelUsage ?? {})[0],
        usage: {
          input: sum("inputTokens"),
          output: sum("outputTokens"),
          cacheWrite: sum("cacheCreationInputTokens"),
        },
      });
  } catch {
    /* the dispatch already happened; a report the hub missed is no reason to fail it */
  }
}
