import { spawn } from "node:child_process";
/**
 * The inside of a container worker (`container-worker.ts`): one task in on stdin, its result out on stdout.
 * It is the local worker in a fresh clone (`localWorker`), so the checkout, the commits, the pushes and the
 * WIP save are the same code in both, and what the container did counts once it is on the remote.
 *
 * Its credentials come on stdin and never in its environment block: `docker inspect` prints a container's
 * `-e` values to whoever can reach the daemon, and `/proc/1/environ` shows them to every process of the
 * container. An `argv` task gets none at all: what it reads comes in a git bundle after the line.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { emitEvent } from "../events.ts";
import { getPackageVersion } from "../util/version.ts";
import { closedApprovals } from "./approval-seal.ts";
import { HERE, PARITY_AT, SOURCE_AT, safeRel } from "./container-brief.ts";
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
  /** An agent only: the GitHub token for its fetch and push, its Claude credential, its tools. */
  git?: string;
  claude?: Record<string, string>;
  tools?: { env: Record<string, string | undefined>; secrets: Record<string, string> };
  beatMs?: number;
  /** What the brief names under `.parity/` and the runs, by path under the task's root, in base64 (`container-brief.ts`). */
  ship?: Record<string, string>;
  /** What the agent was asked to write under `.parity/`: given back after it. */
  back?: string[];
  /** The source's cut: a tar of it follows the line, and lands in the task's `source/`. */
  source?: string;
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
}

export async function runWorkerTask(
  raw: Buffer,
  o: {
    root: string;
    signal: AbortSignal;
    say: (line: { beat: true } | TaskOutput) => void;
    dispatch?: LocalWorkerOptions["dispatch"];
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
  const root = mkdtempSync(join(o.root, "task-"));
  const dir = join(root, PARITY_AT);
  const repoDir = join(root, "repo");
  mkdirSync(dir, { recursive: true });
  for (const [rel, b64] of Object.entries(input.ship ?? {}))
    if (safeRel(rel)) {
      mkdirSync(dirname(join(root, rel)), { recursive: true });
      writeFileSync(join(root, rel), Buffer.from(b64, "base64"));
    }
  const back = (input.back ?? []).filter(safeRel);
  for (const rel of back) mkdirSync(dirname(join(dir, rel)), { recursive: true });
  if (input.source) await untar(raw.subarray(nl + 1), join(root, SOURCE_AT));
  // The brief was written with the hub's paths mapped to `HERE`: this is where they are.
  if (!("argv" in input.task.job))
    input.task.job.prompt = input.task.job.prompt.split(HERE).join(root);
  for (const [name, text] of Object.entries(input.files))
    if (/^[\w.-]+$/.test(name)) writeFileSync(join(dir, name), text);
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
  if (input.remote) await at("remote", "add", "origin", input.remote);
  else {
    const bundle = join(root, "in.bundle");
    writeFileSync(bundle, raw.subarray(nl + 1));
    await at("remote", "add", "origin", bundle);
    // The hub bundles its own `refs/remotes/origin/*`: they land where a clone would have put them.
    await at("config", "remote.origin.fetch", "+refs/remotes/origin/*:refs/remotes/origin/*");
  }
  // `githubEnv()`, what an agent reaches GitHub with when the organization gave no tools, reads it here.
  if (input.git && !input.tools) process.env.GH_TOKEN = input.git;
  const { claude, tools } = input;
  const worker = localWorker({
    dir,
    repoDir,
    credential: claude ? () => ({ label: "container", env: claude }) : undefined,
    tools: tools ? () => tools : undefined,
    // A yes is a seal only the hub's memory can check, and this process is not the hub.
    approvals: closedApprovals("an approval is not taken in a container worker"),
    dispatch: o.dispatch,
    beatMs: input.beatMs,
  });
  const result = await withGitAccess(
    input.git ? () => ({ token: input.git as string }) : undefined,
    () => worker.run(input.task, { signal: o.signal, beat: () => o.say({ beat: true }) }),
  );
  const read = (names: string[]) =>
    Object.fromEntries(
      names.flatMap((f) =>
        existsSync(join(dir, f)) ? [[f, readFileSync(join(dir, f), "utf8")]] : [],
      ),
    );
  return { result, files: read(GIVEN_BACK), back: read(back) };
}

/** The source's tree from the bytes after the line. Its paths come from the hub's own `git archive`. */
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
      code === 0 ? done() : fail(new Error(`tar of the source exited ${code}: ${err}`)),
    );
    child.stdin.end(bytes);
  });
}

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
 * Appends what an agent's container gave back to the hub's `.parity/`. It is not taken at its word: what runs in
 * there (the agent's shell, the target's code) can write on the same stdout, and the event log is what the routers
 * decide from. So only the lines a dispatch writes about itself count, and only under this task's id and agent; a
 * command has nothing to give back. `back` is the hub's own list of paths: the container names none.
 */
export function takeBack(
  dir: string,
  t: WorkerTask,
  got: Pick<TaskOutput, "files" | "back">,
  back: string[] = [],
): void {
  if ("argv" in t.job) return;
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
  for (const { type, ...data } of lines("events.jsonl")) {
    const own = Object.hasOwn(OWN_EVENTS, String(type)) && OWN_EVENTS[String(type)];
    if (!own || data[own] !== t.id || (data.agent ?? data.by ?? agent) !== agent) continue;
    emitEvent(dir, String(type), data);
  }
  for (const u of lines("llm-usage.jsonl"))
    appendFileSync(join(dir, "llm-usage.jsonl"), `${JSON.stringify(u)}\n`);
  for (const rel of back) {
    const text = got.back?.[rel];
    if (typeof text !== "string") continue;
    mkdirSync(dirname(join(dir, rel)), { recursive: true });
    writeFileSync(join(dir, rel), text);
  }
}
