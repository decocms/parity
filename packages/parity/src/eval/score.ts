import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import type { AddressInfo } from "node:net";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { stripVTControlCharacters } from "node:util";
import { type LoadedRecording, loadCheckContext } from "../storage/capture-store.ts";
import { loadRun } from "../storage/fs.ts";
import type { PageCapture, Run } from "../types/schema.ts";
import { getPackageVersion } from "../util/version.ts";
import {
  type GuardResult,
  SERVER_OBSERVER,
  judgeAuthenticity,
  parseServerLog,
} from "./authenticity.ts";
import type { EvalResult, Outcome, RunMetrics } from "./results.ts";
import { type ServerErrors, serverErrors } from "./server-errors.ts";
import { type EvalTask, type LoadedTask, resolveGolden } from "./task.ts";

/**
 * Scores ONE finished commit: check it out in a clean directory, build it, serve it, run
 * `parity run --golden` on it, look for production content served as the candidate's own, and run
 * the task's acceptance command. The agent's working tree is never read, only the commit.
 */

const COMMAND_TIMEOUT_MS = 15 * 60_000;
const READY_TIMEOUT_MS = 2 * 60_000;
/** `parity run` stops itself at 30 minutes and leaves a partial report; this is only a backstop. */
const RUN_TIMEOUT_MS = 40 * 60_000;

// --- processes ------------------------------------------------------------------------------------

/** Every process group started here, so none outlives this one, whichever way it ends. */
const live = new Set<ChildProcess>();
export function killGroup(c: ChildProcess): void {
  live.delete(c);
  try {
    if (c.pid) process.kill(-c.pid, "SIGKILL");
  } catch {
    /* already gone */
  }
}

export interface Started {
  child: ChildProcess;
  output: () => string;
  /** Resolves with the exit code; null when it was killed or could not start. */
  exit: Promise<number | null>;
  /** After `exit`: the output is complete. Bounded, because a process that left the group can hold the pipe. */
  drained: () => Promise<unknown>;
}

export function start(cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv): Started {
  // Its own group: `npm run start` is a shell that starts node that may start workerd.
  const child = spawn(cmd, args, { cwd, env, detached: true, stdio: ["ignore", "pipe", "pipe"] });
  live.add(child);
  let out = "";
  const keep = (d: Buffer) => {
    out = (out + d).slice(-200_000);
  };
  child.stdout?.on("data", keep);
  child.stderr?.on("data", keep);
  const exit = new Promise<number | null>((done) => {
    child.on("error", (e) => {
      out += `\n${e.message}`;
      done(null);
    });
    child.on("exit", (code) => done(code));
  });
  // "exit" can come before the last output is read; "close" is what says that it all arrived.
  const closed = new Promise<void>((done) => child.on("close", () => done()));
  return {
    child,
    output: () => stripVTControlCharacters(out),
    exit,
    drained: () => Promise.race([closed, sleep(2000, undefined, { ref: false })]),
  };
}

export async function runToEnd(
  s: Started,
  timeoutMs: number,
): Promise<{ code: number | null; out: string }> {
  const timer = setTimeout(() => killGroup(s.child), timeoutMs);
  const code = await s.exit;
  clearTimeout(timer);
  killGroup(s.child); // whatever it left running in the background
  await s.drained();
  return { code, out: s.output() };
}

const lastLines = (s: string) => s.trim().split("\n").slice(-3).join(" | ").slice(-400);

/**
 * Where tools look inside HOME for programs and downloads, never for credentials. Without these a
 * throwaway HOME loses Playwright's browsers (and fails the acceptance of a good candidate), the
 * version corepack or volta already installed, and every package cache.
 */
function toolDirs(): Record<string, string> {
  const home = process.env.HOME || homedir();
  const mac = process.platform === "darwin";
  const defaults: Record<string, string> = {
    PLAYWRIGHT_BROWSERS_PATH: mac ? "Library/Caches/ms-playwright" : ".cache/ms-playwright",
    COREPACK_HOME: ".cache/node/corepack",
    NVM_DIR: ".nvm",
    VOLTA_HOME: ".volta",
    BUN_INSTALL: ".bun",
    PNPM_HOME: mac ? "Library/pnpm" : ".local/share/pnpm",
    YARN_GLOBAL_FOLDER: ".yarn/berry",
    npm_config_cache: ".npm",
  };
  const dirs: Record<string, string> = {};
  for (const [name, path] of Object.entries(defaults)) {
    const dir = process.env[name] || join(home, path);
    if (process.env[name] || existsSync(dir)) dirs[name] = dir;
  }
  return dirs;
}

/**
 * The candidate's code was written by an agent: it gets no API key, no parity setting of ours, and
 * an empty HOME, because ~/.npmrc, ~/.claude and ~/.config/parity hold credentials. This removes
 * what code finds by default. It is not a sandbox: the same user can still read an absolute path.
 */
export function candidateEnv(home: string, extra: Record<string, string>): NodeJS.ProcessEnv {
  const keep = ["PATH", "USER", "SHELL", "TMPDIR", "LANG", "LC_ALL"];
  return {
    ...Object.fromEntries(keep.map((k) => [k, process.env[k]])),
    ...toolDirs(),
    HOME: home,
    CI: "1",
    NO_COLOR: "1",
    ...extra,
  };
}

export async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((ok, no) => s.once("error", no).listen(0, () => ok()));
  const { port } = s.address() as AddressInfo;
  await new Promise((ok) => s.close(ok));
  return port;
}

// --- git ------------------------------------------------------------------------------------------

const git = (
  { env, timeout = COMMAND_TIMEOUT_MS }: { env: NodeJS.ProcessEnv; timeout?: number },
  dir: string,
  ...args: string[]
) =>
  execFileSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    maxBuffer: 512 * 1024 * 1024,
    stdio: ["ignore", "pipe", "pipe"],
    env,
    timeout,
  });

/**
 * The user's own environment, so a private repository is fetched with their SSH agent or token.
 * Only for `checkout`, before any candidate code runs: a build can write hooks and config into
 * `.git`, and every later git command would run them. The variables that point git at another
 * repository (set when parity itself runs inside a git hook) are dropped.
 */
const userGitEnv = (): NodeJS.ProcessEnv => ({
  ...Object.fromEntries(
    Object.entries(process.env).filter(
      ([k]) =>
        !/^GIT_(DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|NAMESPACE|PREFIX)$/.test(
          k,
        ),
    ),
  ),
  GIT_TERMINAL_PROMPT: "0",
});

/**
 * Only the commits involved, one level deep: a storefront's history is much larger than its tree.
 * The start and the reference come from the task's repository: the one the commit is in (the clone
 * `parity eval run` worked in) has no reference, by design.
 */
function checkout(
  dir: string,
  repos: { commit: string; task: string },
  commit: string,
  task: EvalTask,
  timeout?: number,
): void {
  // GIT_TERMINAL_PROMPT does not stop ssh, which asks for a passphrase on the terminal and waits.
  const user = { env: userGitEnv(), timeout };
  git(user, dir, "init", "-q");
  const ruler = [task.start, task.reference];
  const fetch = (repo: string, shas: string[]) =>
    git(user, dir, "fetch", "-q", "--no-tags", "--depth=1", "--", repo, ...new Set(shas));
  if (repos.commit === repos.task) fetch(repos.task, [commit, ...ruler]);
  else {
    fetch(repos.commit, [commit]);
    fetch(repos.task, ruler);
  }
  git(user, dir, "checkout", "-q", "--detach", commit);
}

/**
 * Added lines per file. Lockfiles hold no markup and dominate the size; the patterns are exact
 * because `*lock*` would also drop `.deco/blocks/`, where a pasted page is most likely to be.
 */
function addedLines(
  env: NodeJS.ProcessEnv,
  dir: string,
  from: string,
  to: string,
): Map<string, string> | null {
  try {
    const diff = git(
      { env },
      dir,
      "-c",
      "core.quotePath=false",
      "diff",
      "--no-color",
      "--no-ext-diff",
      "--no-renames",
      "--unified=0",
      from,
      to,
      "--",
      ".",
      ":(exclude)*.lock",
      ":(exclude)*-lock.json",
      ":(exclude)*-lock.yaml",
    );
    const files = new Map<string, string>();
    for (const part of diff.split(/^diff --git /m).slice(1)) {
      const name = /^\+\+\+ b\/(.+)$/m.exec(part)?.[1];
      if (!name) continue; // deleted or binary
      const body = part.slice(part.indexOf("\n@@"));
      files.set(name, [...body.matchAll(/^\+(.*)$/gm)].map((m) => m[1]).join("\n"));
    }
    return files;
  } catch {
    return null;
  }
}

// --- verdicts -------------------------------------------------------------------------------------

/**
 * Is there a score, and is it about the pages the task asked for? Returns why not. `null` = usable.
 */
export function unusableRun(
  exit: number | null,
  run: Run | null,
  candPages: PageCapture[],
  task: Pick<EvalTask, "pages" | "heldOutPages" | "viewports">,
): string | null {
  if (!run) return `parity run left no report (exit ${exit})`;
  if (run.partial) return `parity run did not finish: ${run.partialReason ?? "partial report"}`;
  if (run.verdict.status === "inconclusive")
    return "parity run is inconclusive: it judged too little";
  if (run.golden?.staleRequests?.length) return "the golden lacks requests the checks now make";
  const sick = run.caveats?.find((c) => c.id === "cand-degraded" || c.id === "cand-cold");
  if (sick) return `the candidate server was not healthy: ${sick.summary}`;
  // The score averages the pages that were captured, so a page that never answered would raise it.
  const read = new Set(
    candPages
      .filter((p) => p.pass === "visual" && p.status > 0)
      .map((p) => `${p.pairKey ?? pathOf(p.url)} ${p.viewport}`),
  );
  const missing = [...task.pages, ...task.heldOutPages]
    .flatMap((p) => task.viewports.map((v) => `${p} ${v}`))
    .filter((k) => !read.has(k));
  return missing.length > 0 ? `not captured on the candidate: ${missing.join(", ")}` : null;
}

const pathOf = (url: string) => {
  const u = new URL(url);
  return u.pathname + u.search;
};

/**
 * Test runners exit 0 when every test was skipped, so the exit code alone is not a pass: the output
 * has to name at least one passed test and no skipped one. Reads Playwright, Vitest, Jest, `bun
 * test` ("1 pass") and `node --test` ("pass 1"). Playwright also exits 0 for a test that failed and
 * then passed on a retry, and calls it "1 flaky".
 */
export function judgeAcceptance(
  code: number | null,
  out: string,
): { status: Outcome; why: string } {
  if (code === null) return { status: "inconclusive", why: "acceptance did not finish" };
  if (code !== 0)
    return { status: "fail", why: `acceptance failed (exit ${code}): ${lastLines(out)}` };
  const some = (w: string) =>
    new RegExp(`\\b[1-9]\\d* ${w}\\b|\\b${w} [1-9]\\d*\\b`, "i").test(out);
  if (some("(?:skipped|skip|todo|did not run|pending)"))
    return { status: "inconclusive", why: "acceptance skipped a test" };
  if (some("flaky"))
    return { status: "inconclusive", why: "an acceptance test passed only on a retry" };
  if (!some("(?:passed|pass)"))
    return { status: "inconclusive", why: "acceptance exited 0 without naming a passed test" };
  return { status: "pass", why: "" };
}

// --- the scoring ----------------------------------------------------------------------------------

export interface ScoreOptions {
  loaded: LoadedTask;
  commit: string;
  side: string;
  /** Where to fetch the commit from; default the task's `repo`. */
  repo?: string;
  metrics?: RunMetrics;
  /** Parent of this score's evidence directory. */
  outDir: string;
  /** How to call this CLI; `[node, cli.js]`. */
  cli: string[];
  /** For tests; default 15 minutes, like any other step. */
  gitTimeoutMs?: number;
  log?: (line: string) => void;
}

export async function scoreCommit(o: ScoreOptions): Promise<EvalResult> {
  const { task, dir: taskDir, sha256 } = o.loaded;
  const log = o.log ?? (() => {});
  const allPages = [...task.pages, ...task.heldOutPages];
  const base: EvalResult = {
    ts: new Date().toISOString(),
    task: task.id,
    side: o.side,
    commit: o.commit,
    outcome: "inconclusive",
    reasons: [],
    score: null,
    ...(task.targetScore !== undefined ? { targetScore: task.targetScore } : {}),
    pages: allPages.length,
    metrics: o.metrics ?? {},
    parityVersion: getPackageVersion(),
    taskSha256: sha256,
    ...(task.golden ? { goldenSha256: task.golden.sha256 } : {}),
  };
  const end = (outcome: Outcome, reason: string): EvalResult => ({
    ...base,
    outcome,
    reasons: [reason],
  });

  const golden = resolveGolden(o.loaded);
  if ("missing" in golden) return end("inconclusive", golden.missing);
  let goldenRec: LoadedRecording;
  try {
    goldenRec = loadCheckContext(golden.path);
  } catch (err) {
    return end("inconclusive", `golden unreadable: ${(err as Error).message}`);
  }

  const out = resolve(o.outDir, `${task.id}-${o.commit.slice(0, 8)}-${Date.now()}`);
  mkdirSync(out, { recursive: true });
  base.dir = out;
  const work = mkdtempSync(join(tmpdir(), "parity-eval-"));
  const cleanup = () => {
    for (const c of [...live]) killGroup(c);
    rmSync(work, { recursive: true, force: true });
  };
  const stop = () => process.exit(130);
  process.once("exit", cleanup);
  process.once("SIGINT", stop);
  process.once("SIGTERM", stop);
  try {
    const src = join(work, "src");
    mkdirSync(src);
    const home = join(work, "home");
    mkdirSync(home);
    const taskRepo = resolveRepo(task.repo, taskDir);
    const from = o.repo ? resolveRepo(o.repo, process.cwd()) : taskRepo;
    log(`checkout ${o.commit.slice(0, 8)}`);
    try {
      checkout(src, { commit: from, task: taskRepo }, o.commit, task, o.gitTimeoutMs);
    } catch (err) {
      const why = String((err as { stderr?: string }).stderr || (err as Error).message);
      return end("inconclusive", `checkout failed: ${lastLines(why)}`);
    }

    let port = await freePort();
    const observer = join(work, "observer.cjs");
    const serverLog = join(work, "server.jsonl");
    writeFileSync(observer, SERVER_OBSERVER);
    writeFileSync(serverLog, "");
    const env = candidateEnv(home, { PORT: String(port) });
    const watched = { ...env, NODE_OPTIONS: `--require "${observer}"`, PARITY_EVAL_LOG: serverLog };
    const step = async (name: string, command: string, e: NodeJS.ProcessEnv) => {
      log(`${name}: ${command}`);
      const r = await runToEnd(start("sh", ["-c", command], src, e), COMMAND_TIMEOUT_MS);
      writeFileSync(join(out, `${name}.log`), r.out);
      return r;
    };

    if (task.serve.install) {
      const r = await step("install", task.serve.install, env);
      // The registry or the network, as often as the commit: not evidence about the candidate.
      if (r.code !== 0) return end("inconclusive", `install failed: ${lastLines(r.out)}`);
    }
    if (task.serve.build) {
      const r = await step("build", task.serve.build, watched);
      if (r.code === null) return end("inconclusive", "build did not finish");
      if (r.code !== 0) return end("fail", `build failed: ${lastLines(r.out)}`);
    }

    /** Serves the build on a server of its own and runs parity on it. A result = it never answered. */
    const attempt = async (dir: string) => {
      log(`serve: ${task.serve.start}`);
      const url = `http://localhost:${port}`;
      const server = start("sh", ["-c", task.serve.start], src, { ...watched, PORT: String(port) });
      const ready = await waitReady(server, url + task.pages[0]);
      if (ready !== "up") {
        if (ready === "exited") await server.drained();
        writeFileSync(join(dir, "serve.log"), server.output());
        return ready === "exited"
          ? end("fail", `the server exited before it answered: ${lastLines(server.output())}`)
          : end("inconclusive", `nothing answered on port ${port}: ${lastLines(server.output())}`);
      }

      log("parity run --golden");
      const recording = mkdtempSync(join(work, "recording-"));
      const args = [
        ...o.cli.slice(1),
        "run",
        "--cand",
        url,
        "--golden",
        golden.path,
        "--pages",
        allPages.join(","),
        "--viewports",
        task.viewports.join(","),
        "--flows",
        task.flows.length > 0 ? task.flows.join(",") : "none",
        "--vitals-pages",
        "0",
        "--output",
        dir,
        "--record",
        recording,
        // No model call, and nothing learned from one candidate may change the next one's score.
        "--llm",
        "none",
        "--no-auto-selectors",
        "--no-learn",
        "--no-interactive",
      ];
      // cwd is the task's directory: `parity run` reads .parityignore and .parity/ from there.
      const ran = await runToEnd(
        start(o.cli[0] as string, args, taskDir, process.env),
        RUN_TIMEOUT_MS,
      );
      writeFileSync(join(dir, "run.log"), ran.out);
      writeFileSync(join(dir, "serve.log"), server.output());
      const run = onlyRun(dir);
      let rec: LoadedRecording | undefined;
      try {
        rec = loadCheckContext(recording);
      } catch {
        /* no recording = no candidate page: unusableRun and the guard both say so */
      }
      const candPages = rec?.ctx.candPages ?? [];
      const recorded = (r: LoadedRecording) => ({
        url: goldenRec.meta.prodUrl,
        pages: r.ctx.prodPages,
        fetches: r.fetchLog.entries,
      });
      const errors = serverErrors(
        { url, pages: candPages, fetches: rec?.fetchLog.entries ?? [], health: run?.candHealth },
        [goldenRec, ...(rec ? [rec] : [])].map(recorded),
      );
      return {
        url,
        server,
        run,
        candPages,
        prodPages: rec?.ctx.prodPages.length ? rec.ctx.prodPages : goldenRec.ctx.prodPages,
        unusable: unusableRun(ran.code, run, candPages, task),
        errors,
      };
    };

    let tried = await attempt(out);
    if ("outcome" in tried) return tried;
    // The server of a good commit can fail for a moment because of the machine, and that costs it
    // several points. A second server tells the two apart. Before the acceptance, which may change
    // the checkout, and on another port, so a leftover of the first server cannot answer for it.
    const firstPages = tried.candPages;
    const first = tried.errors.errors;
    if (first.length > 0) {
      log(`the server answered ${first.join(", ")}: once more on a fresh server`);
      killGroup(tried.server.child);
      base.retry = {
        reason: `the server answered 5xx: ${first.join(", ")}`,
        first: { score: scoreOf(tried.unusable, tried.run), serverErrors: first },
      };
      const again = join(out, "retry");
      mkdirSync(again);
      port = await freePort();
      tried = await attempt(again);
      if ("outcome" in tried) return tried;
    }
    const { url, server, run, candPages, prodPages, unusable, errors } = tried;

    let acceptance: { status: Outcome; why: string } | undefined;
    if (task.acceptance) {
      try {
        if (task.acceptance.files.length > 0)
          git({ env }, src, "checkout", "-q", task.reference, "--", ...task.acceptance.files);
        const r = await step("acceptance", task.acceptance.command, {
          ...env,
          PORT: String(port),
          BASE_URL: url,
        });
        acceptance = judgeAcceptance(r.code, r.out);
      } catch (err) {
        acceptance = {
          status: "inconclusive",
          why: `acceptance files not in the reference: ${lastLines(String((err as { stderr?: string }).stderr ?? err))}`,
        };
      }
    }
    writeFileSync(join(base.retry ? join(out, "retry") : out, "serve.log"), server.output());
    killGroup(server.child);

    const guard = judgeAuthenticity({
      prodUrl: goldenRec.meta.prodUrl,
      prodPages,
      // The first attempt's too: a retry must not hide what the candidate did there.
      candPages: base.retry ? [...firstPages, ...candPages] : candPages,
      added: addedLines(env, src, task.start, o.commit),
      server: parseServerLog(readFileSync(serverLog, "utf8"), port),
      acceptUnobservedServer: task.acceptUnobservedServer,
    });
    return { ...base, ...combine(task, guard, unusable, run, acceptance, errors) };
  } finally {
    process.removeListener("exit", cleanup);
    process.removeListener("SIGINT", stop);
    process.removeListener("SIGTERM", stop);
    cleanup();
  }
}

/** A failure is a failure even when another part could not be judged; a pass needs every part. */
export function combine(
  task: Pick<EvalTask, "targetScore">,
  guard: GuardResult,
  unusable: string | null,
  run: Run | null,
  acceptance: { status: Outcome; why: string } | undefined,
  server: ServerErrors,
): Pick<
  EvalResult,
  "outcome" | "reasons" | "score" | "authenticity" | "acceptance" | "serverErrors"
> {
  const score = scoreOf(unusable, run);
  const failed = guard.evidence.map((e) => `not authentic: ${e}`);
  const unknown = guard.notJudged.map((n) => `authenticity not judged: ${n}`);
  if (unusable) unknown.unshift(unusable);
  if (server.errors.length > 0)
    failed.push(`the server answered 5xx on two servers in a row: ${server.errors.join(", ")}`);
  if (server.answers === 0)
    unknown.push("server errors not judged: no answer of the candidate's server was recorded");
  if (score !== null && task.targetScore !== undefined && score < task.targetScore)
    failed.push(`score ${score} is under the target ${task.targetScore}`);
  if (acceptance?.status === "fail") failed.push(acceptance.why);
  if (acceptance?.status === "inconclusive") unknown.push(acceptance.why);
  return {
    outcome: failed.length > 0 ? "fail" : unknown.length > 0 ? "inconclusive" : "pass",
    reasons: [...failed, ...unknown],
    score,
    authenticity: { status: guard.status, evidence: guard.evidence, notes: guard.notes },
    ...(acceptance ? { acceptance: acceptance.status } : {}),
    ...(server.answers > 0 ? { serverErrors: server.errors } : {}),
  };
}

const scoreOf = (unusable: string | null, run: Run | null) =>
  unusable || !run ? null : run.verdict.score;

/** A URL or `git@host:` address stays as it is; a relative path is relative to who wrote it. */
export const resolveRepo = (repo: string, from: string) =>
  /^[a-z+]+:\/\/|^[^/]+@[^/]+:/.test(repo) ? repo : resolve(from, repo);

function onlyRun(out: string): Run | null {
  const dir = join(out, "runs");
  const id = existsSync(dir) ? readdirSync(dir)[0] : undefined;
  try {
    return id ? loadRun(out, id) : null;
  } catch {
    return null;
  }
}

export async function waitReady(server: Started, url: string): Promise<"up" | "exited" | "silent"> {
  let exited = false;
  void server.exit.then(() => {
    exited = true;
  });
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (exited) return "exited";
    // Any answer counts, a 500 too: `parity run` is what judges the page.
    const up = await fetch(url, { signal: AbortSignal.timeout(30_000) }).then(
      () => true,
      () => false,
    );
    if (up) return "up";
    await sleep(500);
  }
  return "silent";
}
