import { spawn } from "node:child_process";
/**
 * The inside of a container worker (`container-worker.ts`): one task in on stdin, its result out on stdout.
 * It is the local worker in a fresh clone (`localWorker`), so the checkout, the commits, the pushes and the
 * WIP save are the same code in both, and what the container did counts once it is on the remote.
 *
 * Its credentials come on stdin and never in its environment block: `docker inspect` prints a container's
 * `-e` values to whoever can reach the daemon, and `/proc/1/environ` shows them to every process of the
 * container. An `argv` task gets none at all: what it reads comes in a git bundle after the line. The model's
 * key never comes: `claude` is the hub's relay and a token for this task (`model-relay.ts`).
 *
 * It ends by itself at `ttlMs`, the hub alive or not: a hub that was killed cannot stop the containers it started.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { emitEvent } from "../events.ts";
import { getPackageVersion } from "../util/version.ts";
import { closedApprovals } from "./approval-seal.ts";
import {
  COMMITS_CAP,
  GIVEN_CAP,
  GOLDEN_AT,
  HERE,
  PARITY_AT,
  SOURCE_AT,
  safeRel,
} from "./container-brief.ts";
import { git } from "./dispatch-git.ts";
import { withGitAccess } from "./org-git.ts";
import {
  type LocalWorkerOptions,
  type TaskResult,
  type WorkerTask,
  localWorker,
} from "./worker.ts";

/** What the hub writes on the container's stdin, as one JSON line. */
export interface TaskInput {
  v: 1;
  /** The hub's parity: the line is its internal types, so both ends are one build. */
  version: string;
  task: WorkerTask;
  /** The remote it fetches from and pushes to; absent = a bundle follows the line. */
  remote?: string;
  /** The branch nothing is pushed to. Written as `target.branch`, because a bundle cannot say its default. */
  base: string;
  /** Files of the migration's `.parity/` that a dispatch reads (scope, capabilities). */
  files: Record<string, string>;
  author: { name: string; email: string };
  /** An agent only: the GitHub token for its fetch and push, the hub's model relay and its token, its tools. */
  git?: string;
  claude?: Record<string, string>;
  /** When the task stops, from its start, whether its hub still lives or not (`TASK_MAX_MS`). */
  ttlMs?: number;
  tools?: { env: Record<string, string | undefined>; secrets: Record<string, string> };
  beatMs?: number;
  /** What the brief names under `.parity/` and the runs, by path under the task's root, in base64 (`container-brief.ts`). */
  ship?: Record<string, string>;
  /** What the agent was asked to write under `.parity/`: given back after it. */
  back?: string[];
  /** Bytes of the golden recording's tar, first after the line. It lands in the task's `.parity/golden`. */
  golden?: number;
  /**
   * A joined worker's task names the recording instead (`golden-copy.ts`): which one the hub holds. The worker keeps
   * one copy of it, and the task's `.parity/golden` points at that copy.
   */
  goldenCopy?: string;
  /** The source's cut: a tar of it follows the line (and the recording's), and lands in the task's `source/`. */
  source?: string;
  /**
   * A joined worker's task (`joined-workers.ts`): bytes of a git bundle of the hub's clone, first after the line, which
   * is the task's remote. It reaches no GitHub: what the task pushes lands in a bare repository of its own, and its
   * branch goes back as `TaskOutput.commits`, for the hub to push.
   */
  code?: number;
  /**
   * A joined worker's agent runs on that worker's own login (`--own-account`): no `claude` comes, and the worker
   * hands the agent the credential it holds in memory (`runWorkerTask`'s `ownAccount`).
   */
  ownAccount?: true;
  /**
   * A joined worker's agent runs on an account of the hub's, sent with the task (the environment it goes in). Kept in
   * memory and given to the agent's process only; gone with the task.
   */
  lent?: Record<string, string>;
}

/** What it prints on stdout. Anything else there is somebody else's output. */
export const LINE = "parity-worker ";
/** The files it gives back. No questions: an approval is closed here, so a dispatch parks none. */
const GIVEN_BACK = ["events.jsonl", "llm-usage.jsonl"];
/** What a dispatch writes about itself, and which of its fields says which one it is. */
const OWN_EVENTS: Record<string, string> = {
  "agent-start": "id",
  "agent-stop": "id",
  "review-verdict": "id",
  "steps-lost": "dispatchId",
};

export interface TaskOutput {
  result: TaskResult;
  files: Record<string, string>;
  /** The files of `back`, by the same paths. */
  back?: Record<string, string>;
  /** With `TaskInput.code`: a git bundle (base64) of the task's branch as it pushed it, when it moved. */
  commits?: string;
  /**
   * With `TaskInput.goldenCopy`: the worker could not have the recording, why, and what the task did instead: read
   * live production (`live`, as a task whose recording is over a container's cap does), or nothing (`refused`, its
   * brief needs the recording past its `golden_dir:` line).
   */
  goldenMissing?: { reason: string; instead: "live" | "refused" };
}

/** The pieces of a task a worker times itself (`localWorker`): what the hub keeps of another machine's spans. */
const PIECES = new Set(["checkout", "install", "build", "gate", "command"]);
/** More than a task has (a checkout, an install, a command): a worker that sends more is not believed past it. */
export const PIECES_CAP = 16;
const PIECE_RESULT = /^(ok|done|failed|aborted|lost|exit -?\d{1,3})$/;
const PIECE_CACHE = new Set(["tree", "shared", "cold"]);

export interface Piece {
  kind: string;
  ms: number;
  result?: string;
  cache?: "tree" | "shared" | "cold";
}

/**
 * The checkout, install and command spans in a worker's own `events.jsonl`, as far as the hub believes them: a known
 * kind, this task's id, a closed span with a finite duration that is not negative, in the order they started, at most
 * `PIECES_CAP`. Only values the hub can check are copied (the kind, the duration, a result and a cache from a closed
 * list): a command's name, a commit and everything else it wrote are free text from another machine, and the hub
 * already knows the task's own. Its timestamps are not read at all: that machine's clock orders nothing here.
 */
export function piecesOf(text: string, task: string): { pieces: Piece[]; refused: number } {
  const starts = new Map<string, { at: number; e: Record<string, unknown> }>();
  const stops = new Map<string, Record<string, unknown>>();
  let refused = 0;
  const lines = String(text ?? "").split("\n");
  lines.forEach((l, i) => {
    if (!l.includes('"span-')) return;
    let e: Record<string, unknown>;
    try {
      e = JSON.parse(l);
    } catch {
      return;
    }
    if (!e || typeof e !== "object" || typeof e.spanId !== "string") return;
    // A stop names its span only by its id: it counts when its start is this task's.
    if (e.type === "span-stop" && !stops.has(e.spanId)) stops.set(e.spanId, e);
    if (e.type !== "span-start" || e.task !== task || starts.has(e.spanId)) return;
    // Its own `task` span is the hub's to time (`taken` → answer); anything else is not a kind it knows.
    if (PIECES.has(String(e.kind))) starts.set(e.spanId, { at: i, e });
    else if (e.kind !== "task") refused++;
  });
  const pieces: Array<Piece & { at: number }> = [];
  for (const [id, { at, e }] of starts) {
    const s = stops.get(id);
    const ms = s?.ms;
    // A start with no stop is a piece that never ended there: not a duration, and not a lie either.
    if (!s) continue;
    if (typeof ms !== "number" || !Number.isFinite(ms) || ms < 0) {
      refused++;
      continue;
    }
    const result =
      typeof s.result === "string" && PIECE_RESULT.test(s.result) ? s.result : undefined;
    // An install says what its cache held when it started: on the start line.
    const cache = PIECE_CACHE.has(String(e.cache)) ? (e.cache as Piece["cache"]) : undefined;
    pieces.push({ at, kind: String(e.kind), ms: Math.round(ms), result, cache });
  }
  pieces.sort((a, b) => a.at - b.at);
  refused += Math.max(0, pieces.length - PIECES_CAP);
  return { pieces: pieces.slice(0, PIECES_CAP).map(({ at: _, ...p }) => p), refused };
}

export async function runWorkerTask(
  raw: Buffer,
  o: {
    root: string;
    signal: AbortSignal;
    say: (line: { beat: true } | TaskOutput) => void;
    dispatch?: LocalWorkerOptions["dispatch"];
    /**
     * A joined worker's own login, held in its memory (`parity worker join --own-account`), for a task the hub sent
     * as `ownAccount`. Absent there, the task fails: it never falls back to whatever login this machine has.
     */
    ownAccount?: LocalWorkerOptions["credential"];
    /** Told the deadline, once read: the command makes sure the process ends past it. */
    deadline?: (ms: number) => void;
    /** For `TaskInput.goldenCopy`: the worker's copy of it (read-only, `golden-copy.ts`), or why it has none. */
    golden?: string | { missing: string };
  },
): Promise<TaskOutput> {
  const nl = raw.indexOf(10);
  const input = JSON.parse(raw.subarray(0, nl < 0 ? raw.length : nl).toString("utf8")) as TaskInput;
  if (input.v !== 1 || input.version !== getPackageVersion())
    return {
      result: {
        status: "failed",
        reason: `this image has parity ${getPackageVersion()} and the hub ${input.version}: build the image from the hub's checkout`,
      },
      files: {},
    };
  // Stopped as `docker stop` stops it: the dispatch saves and pushes its WIP, and the result is printed.
  const signal = input.ttlMs
    ? AbortSignal.any([o.signal, AbortSignal.timeout(input.ttlMs)])
    : o.signal;
  if (input.ttlMs) o.deadline?.(input.ttlMs);
  const root = mkdtempSync(join(o.root, "task-"));
  const dir = join(root, PARITY_AT);
  const repoDir = join(root, "repo");
  mkdirSync(dir, { recursive: true });
  // The brief and the files it names were written with the hub's paths mapped to `HERE`: this is where they are.
  const land = (text: string) => text.split(HERE).join(root);
  for (const [rel, b64] of Object.entries(input.ship ?? {}))
    if (safeRel(rel)) {
      const bytes = Buffer.from(b64, "base64");
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), bytes.includes(0) ? bytes : land(bytes.toString("utf8")));
    }
  const back = (input.back ?? []).filter(safeRel);
  for (const rel of back) mkdirSync(dirname(join(dir, rel)), { recursive: true });
  // The code's bundle comes first when it has a size of its own; without one (a container's `argv` task) it is the rest.
  const code = nl + 1 + (input.code ?? 0);
  const after = code + (input.golden ?? 0);
  if (input.golden) await untar(raw.subarray(code, after), join(dir, GOLDEN_AT));
  if (input.source) await untar(raw.subarray(after), join(root, SOURCE_AT));
  let goldenMissing: TaskOutput["goldenMissing"];
  if (input.goldenCopy && !("argv" in input.task.job)) {
    if (typeof o.golden === "string") symlinkSync(o.golden, join(dir, GOLDEN_AT));
    else {
      // What a container's task does when the recording is over its cap (`shipBrief`): without the line, its agent reads
      // production itself. A brief that names the recording elsewhere (a command to run on it) cannot do without it.
      const reason = (o.golden?.missing ?? "this worker was given no copy").slice(0, 300);
      const without = input.task.job.prompt.replace(/^golden_dir: .*\n?/m, "");
      const named = `${HERE}/${PARITY_AT}/${GOLDEN_AT}`.replace(/\./g, "\\.");
      if (new RegExp(`${named}(?![\\w.-])`).test(without))
        return {
          result: {
            status: "failed",
            reason: `the recording could not be had (${reason}), and the brief needs it`,
          },
          files: {},
          goldenMissing: { reason, instead: "refused" },
        };
      input.task.job.prompt = without;
      goldenMissing = { reason, instead: "live" };
    }
  }
  if (!("argv" in input.task.job)) input.task.job.prompt = land(input.task.job.prompt);
  for (const [name, text] of Object.entries(input.files))
    if (/^[\w.-]+$/.test(name)) writeFileSync(join(dir, name), land(text));
  const state = JSON.parse(input.files["migration.json"] ?? "{}") ?? {};
  writeFileSync(
    join(dir, "migration.json"),
    JSON.stringify({ ...state, target: { ...state.target, branch: input.base } }),
  );
  const must = async (args: string[]) => {
    const r = await git(root, args);
    if (!r.ok) throw new Error(`git ${args.slice(0, 2).join(" ")}: ${r.err}`);
  };
  await must(["init", "-q", repoDir]);
  const at = (...args: string[]) => must(["-C", repoDir, ...args]);
  await at("config", "user.name", input.author.name);
  await at("config", "user.email", input.author.email);
  const bare = join(root, "origin.git");
  /** What the bare repository held of the task's branch before the task: what the hub already has. */
  let sent: string[] = [];
  if (input.remote) await at("remote", "add", "origin", input.remote);
  else if (input.code) {
    const bundle = join(root, "in.bundle");
    writeFileSync(bundle, raw.subarray(nl + 1, code));
    // A remote the task can push to, as it pushes to GitHub: its default is the base, so the base stays unwritable.
    await must(["init", "-q", "--bare", bare]);
    await must(["-C", bare, "fetch", "-q", bundle, "+refs/remotes/origin/*:refs/heads/*"]);
    await must(["-C", bare, "symbolic-ref", "HEAD", `refs/heads/${input.base}`]);
    await at("remote", "add", "origin", bare);
    sent = (await git(bare, ["for-each-ref", "--format=%(objectname)", "refs/heads"])).out
      .split("\n")
      .filter(Boolean);
  } else {
    const bundle = join(root, "in.bundle");
    writeFileSync(bundle, raw.subarray(nl + 1));
    await at("remote", "add", "origin", bundle);
    // The hub bundles its own `refs/remotes/origin/*`: they land where a clone would have put them.
    await at("config", "remote.origin.fetch", "+refs/remotes/origin/*:refs/remotes/origin/*");
  }
  // `githubEnv()`, what an agent reaches GitHub with when the organization gave no tools, reads it here.
  if (input.git && !input.tools) process.env.GH_TOKEN = input.git;
  const { claude, tools, lent } = input;
  const own = input.ownAccount && !claude && !("argv" in input.task.job);
  const worker = localWorker({
    dir,
    repoDir,
    credential: claude
      ? () => ({ label: "container", env: claude })
      : lent
        ? () => ({ label: "hub", env: lent })
        : own
          ? (o.ownAccount ??
            (() => ({
              error: "the hub sent a task for this worker's own account, and it brought none",
            })))
          : undefined,
    ...(claude ? { modelRelay: true as const } : {}),
    tools: tools ? () => tools : undefined,
    // A yes is a seal only the hub's memory can check, and this process is not the hub.
    approvals: closedApprovals("an approval is not taken in a container worker"),
    dispatch: o.dispatch,
    beatMs: input.beatMs,
  });
  const result = await withGitAccess(
    input.git ? () => ({ token: input.git as string }) : undefined,
    () => worker.run(input.task, { signal, beat: () => o.say({ beat: true }) }),
  );
  // The preview its agent built is a server of its own process group: on a joined computer nothing else ends it.
  if (existsSync(join(dir, "previews.json")))
    await (await import("./preview-run.ts")).stopPreviews(dir);
  const read = (names: string[]) =>
    Object.fromEntries(
      names.flatMap((f) =>
        existsSync(join(dir, f)) ? [[f, readFileSync(join(dir, f), "utf8")]] : [],
      ),
    );
  const files = read(GIVEN_BACK);
  // In `HERE`'s terms again: the hub turns that into its own paths.
  const given = Object.fromEntries(
    Object.entries(read(back)).map(([f, text]) => [f, text.split(root).join(HERE)]),
  );
  // Over the cap the line would be cut by the hub anyway. Said here, where the file still has a name.
  const big = Object.entries({ ...files, ...given }).find(([, t]) => t.length > GIVEN_CAP);
  if (big)
    return {
      result: { status: "failed", reason: `its ${big[0]} is over ${GIVEN_CAP >> 20} MB` },
      files: {},
    };
  const cut = (s?: string) => s?.slice(-GIVEN_CAP / 4);
  let commits: string | undefined;
  if (input.code && input.task.write && input.task.branch) {
    const got = await branchBundle(bare, input.task.branch, sent);
    if (typeof got === "string") return { result: { status: "failed", reason: got }, files: {} };
    commits = got?.toString("base64");
  }
  return {
    result: { ...result, output: cut(result.output), reason: cut(result.reason) },
    files,
    back: given,
    ...(commits ? { commits } : {}),
    ...(goldenMissing ? { goldenMissing } : {}),
  };
}

/**
 * The task's branch as it pushed it into its bare remote, without what the hub sent: undefined when it did not move,
 * a string when it cannot be given back.
 */
async function branchBundle(
  bare: string,
  branch: string,
  sent: string[],
): Promise<Buffer | string | undefined> {
  const tip = await git(bare, ["rev-parse", "-q", "--verify", `refs/heads/${branch}^{commit}`]);
  if (!tip.ok || sent.includes(tip.out)) return undefined;
  const file = `${bare}.out.bundle`;
  const made = await git(
    bare,
    ["bundle", "create", file, `refs/heads/${branch}`, ...sent.map((s) => `^${s}`)],
    120_000,
  );
  if (!made.ok) return `git bundle: ${made.err}`;
  const bytes = readFileSync(file);
  if (bytes.length > COMMITS_CAP) return `its commits are over ${COMMITS_CAP >> 20} MB as a bundle`;
  return bytes;
}

/** A tree from the bytes after the line. Its paths come from the hub's own `git archive` or `tar`. */
function untar(bytes: Buffer, to: string): Promise<void> {
  mkdirSync(to, { recursive: true });
  return new Promise((done, fail) => {
    const child = spawn("tar", ["-x", "-C", to], { stdio: ["pipe", "ignore", "pipe"] });
    let err = "";
    child.stderr.on("data", (b: Buffer) => {
      err = (err + b).slice(-500);
    });
    child.once("error", fail);
    child.once("close", (code) =>
      code === 0 ? done() : fail(new Error(`tar -x exited ${code}: ${err}`)),
    );
    child.stdin.end(bytes);
  });
}

/** How long a task stopped by its deadline has to save and push its WIP before its process ends anyway. */
const DEADLINE_GRACE_MS = 120_000;

/** `parity worker-task`: what the container runs. Exit 0 = a result was printed, whatever it says. */
export async function workerTaskCommand(
  o: Pick<Parameters<typeof runWorkerTask>[1], "dispatch"> = {},
): Promise<number> {
  const stop = new AbortController();
  // `docker stop` and a lost lease: the dispatch then saves its WIP and pushes it before the result.
  for (const s of ["SIGTERM", "SIGINT"] as const)
    process.once(s, () => stop.abort(new Error(`stopped by ${s}`)));
  const say = (line: object) =>
    new Promise<void>((done) =>
      process.stdout.write(`${LINE}${JSON.stringify(line)}\n`, () => done()),
    );
  let out: TaskOutput;
  try {
    const chunks: Buffer[] = [];
    for await (const c of process.stdin) chunks.push(c as Buffer);
    out = await runWorkerTask(Buffer.concat(chunks), {
      root: process.env.PARITY_WORKER_ROOT || "/app",
      signal: stop.signal,
      say: (line) => void say(line),
      dispatch: o.dispatch,
      // Past the deadline the task had time to save its WIP; whatever still runs then is not waited for.
      deadline: (ms) => setTimeout(() => process.exit(124), ms + DEADLINE_GRACE_MS).unref(),
    });
  } catch (e) {
    out = {
      result: { status: "failed", reason: `worker-task: ${(e as Error).message}` },
      files: {},
    };
  }
  // Waited for: the process exits next, and a pipe may not have taken the whole line yet.
  await say(out);
  return 0;
}

/**
 * Appends what an agent's container gave back to the hub's `.parity/`. The routers decide from the event log, and
 * what runs in there (the agent's shell, the target's code, a gate's commands on the branch) runs as the same user
 * as the dispatch and can write the same files. So the filter keeps out other tasks' lines, other kinds of lines and
 * other agents': only the four a dispatch writes about itself, under this task's id and agent; usage lines only of
 * this dispatch, and only its last one, which the dispatch writes as it ends.
 *
 * It does not tell this task's real lines from forged ones under the same id: code in there can read the id and
 * write a `review-verdict`. What it stops: a second one (the task fails and none of its events is kept), and one from
 * a gate that did not end as `done`, which writes none: a command that kills its own gate gains nothing. What it does
 * not stop: a process left running that rewrites the real verdict, or the last usage line, in place before the entry
 * reads the file. Only another user for the agent's tools would, and the image's one user with no capability cannot
 * switch (`docs/hub.md`).
 *
 * Returns why the task failed, or null. `back` is the hub's own list of paths: the container names none.
 */
export function takeBack(
  dir: string,
  t: WorkerTask,
  got: TaskOutput,
  back: string[] = [],
  unmap = (text: string) => text,
  /** Who ran it, added to each line taken back (a joined worker's name): cost and time compared per worker. */
  by: Record<string, unknown> = {},
): string | null {
  if ("argv" in t.job) return null;
  const { agent } = t.job;
  const lines = (name: string) =>
    String(got.files?.[name] ?? "")
      .split("\n")
      .flatMap((l) => {
        try {
          const v = JSON.parse(l);
          return v && typeof v === "object" ? [v as Record<string, unknown>] : [];
        } catch {
          return [];
        }
      });
  // The dispatch names itself `parity:<agent>` in its start, stop and usage lines, and a verdict by the bare name.
  // Compared bare: compared as given, every real agent's own stop and cost was dropped, and the loop read each
  // agent that worked in a container as one that failed, and its spend as nothing.
  const bare = (name: unknown) => String(name).replace(/^parity:/, "");
  const own = lines("events.jsonl").filter(({ type, ...data }) => {
    const key = Object.hasOwn(OWN_EVENTS, String(type)) && OWN_EVENTS[String(type)];
    if (type === "review-verdict" && got.result?.status !== "done") return false;
    return key && data[key] === t.id && bare(data.agent ?? data.by ?? agent) === agent;
  });
  const usage = lines("llm-usage.jsonl")
    .filter((u) => u.kind === "agent" && u.dispatchId === t.id && bare(u.agent) === agent)
    .at(-1);
  if (usage)
    appendFileSync(join(dir, "llm-usage.jsonl"), `${JSON.stringify({ ...usage, ...by })}\n`);
  const verdicts = own.filter((e) => e.type === "review-verdict").length;
  if (verdicts > 1)
    return `its container gave back ${verdicts} verdicts for one task: something in there wrote one, and none is believed`;
  for (const { type, ...data } of own) emitEvent(dir, String(type), { ...data, ...by });
  for (const rel of back) {
    const text = got.back?.[rel];
    if (typeof text !== "string") continue;
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), unmap(text));
  }
  return null;
}
