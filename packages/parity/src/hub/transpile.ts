/**
 * The transpiler in the hub (#966 f): where the source and target pair has a mechanical one (today `deco-fresh` →
 * `tanstack-deco`, `deco-migrate`), it runs once in the target checkout and what it produced is recorded. It
 * replaces the `transpile` / `migrate-script` run that `skills/migration-orchestrator/phases/transpile.md` had an
 * LLM do through `runner`. A pair without one goes to porting, and the event says so: "no mechanical path" is an
 * answer, "we did not look" is not.
 *
 * What holds:
 *   - Once. A transpiler rewrites the tree it runs in, so a second run over ported work would overwrite it: a
 *     recorded run, a plan with ported rows, or a checkout that is already the target's tree is a refusal.
 *   - In the target checkout, never in the source's: the source is the cut `source.snapshot` names, and drift is
 *     read against it. The checkout has to be the source kind's tree (the copy the target step made) and clean.
 *   - Its output is checked: a failed command, nothing changed, or a tree that is still not the target's is a
 *     failure with its reason. What it produced is one local commit, never pushed.
 *   - A killed run leaves its partial output in the checkout: the next run refuses it (dirty) and says how to go
 *     back to the commit it started from. Nothing here deletes files it cannot prove it wrote.
 *   - The command runs without the control plane's variables: `deco-migrate` creates the site when it sees them,
 *     and creating a site is the `workflows` step's, under the owner's approval.
 */
import { realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { emitEvent } from "../events.ts";
import { loadPlan } from "../migrate/plan.ts";
import { getSource } from "../migrate/sources/index.ts";
import { type Transpiler, getTarget } from "../migrate/targets/index.ts";
import { contractGate } from "./contract.ts";
import { readEvents, readJson } from "./data.ts";
import { git as localGit } from "./dispatch-git.ts";
import { gitChildEnv } from "./org-git.ts";
import { runProcess } from "./worker.ts";

// biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
type Json = Record<string, any>;

/** `deco-migrate` installs the scaffold's dependencies: minutes, not seconds. */
const COMMAND_TIMEOUT_MS = 30 * 60_000;
/** Read by `deco-migrate` to call `SITE_CREATE` (`phases/workflows.md`, "For deco-fresh"). */
const CONTROL_PLANE_VARS = ["DECO_CONTROL_PLANE_TOKEN", "DECO_ORG"];

type Git = (cwd: string, args: string[]) => Promise<{ ok: boolean; out: string; err: string }>;
type Run = (
  argv: string[],
  o: { cwd: string; env: NodeJS.ProcessEnv; signal: AbortSignal; timeoutMs?: number },
) => Promise<{ exit: number | null; out: string; err: string }>;

export type TranspileOutcome =
  | {
      status: "transpiled";
      pair: string;
      transpiler: string;
      commit: string;
      /** Paths by git's status letter: what the transpiler changed, as committed. */
      produced: { added: number; modified: number; deleted: number; renamed: number };
    }
  /** The pair has no transpiler: the run goes to porting. */
  | { status: "none"; pair: string; reason: string; next: "porting" }
  | { status: "failed"; reason: string; pair?: string };

export interface TranspileDeps {
  git?: Git;
  /** Runs one command of the transpiler. Tests hand one in: nothing is installed, nothing is fetched. */
  run?: Run;
  /** The command's environment; the control plane's variables are taken out of it whatever it is. */
  env?: NodeJS.ProcessEnv;
}

/** The pair's transpiler, or why it has none. */
export function transpilerFor(
  source: string | undefined,
  target: string | undefined,
): { transpiler: Transpiler } | { reason: string } {
  const t = target ? getTarget(target) : undefined;
  if (!source) return { reason: "no source kind is recorded (source.kind)" };
  if (!t) return { reason: `no registered target is recorded (${target ?? "none"})` };
  const transpiler =
    t.transpilers && Object.hasOwn(t.transpilers, source) ? t.transpilers[source] : undefined;
  return transpiler
    ? { transpiler }
    : {
        reason: `no mechanical transpiler exists from ${source} to ${t.id}: every component is ported`,
      };
}

const isDir = (p: string) => {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
};
const same = (a: string, b: string) => {
  try {
    return realpathSync(a) === realpathSync(b);
  } catch {
    return resolve(a) === resolve(b);
  }
};

/** Rows that carry ported code: a status a port wrote, never `pending` or a decision not to port. */
function portedWork(dir: string): string[] {
  let plan: ReturnType<typeof loadPlan>;
  try {
    plan = loadPlan(dir);
  } catch {
    return ["migration-plan.json (unreadable: nobody can say what it holds)"];
  }
  if (!plan) return [];
  return [
    ...(plan.components ?? [])
      .filter((c) => c.status === "partial" || c.status === "done" || c.status === "vanished")
      .map((c) => `component ${c.name} (${c.status})`),
    ...(plan.pages ?? [])
      .filter((p) => p.status === "code" || p.status === "done")
      .map((p) => `page ${p.path} (${p.status})`),
  ];
}

/** The last transpile step's end, for the run router's input. */
export function lastTranspile(
  events: Array<{ type: string; [k: string]: unknown }>,
): { status: TranspileOutcome["status"]; reason?: string } | null {
  const e = events.filter((x) => x.type === "transpile-end").at(-1);
  return e
    ? { status: e.status as TranspileOutcome["status"], reason: e.reason as string | undefined }
    : null;
}

export async function runTranspile(
  o: { dir: string; signal?: AbortSignal },
  deps: TranspileDeps = {},
): Promise<TranspileOutcome> {
  const dir = resolve(o.dir);
  const git = deps.git ?? ((cwd, args) => localGit(cwd, args, 120_000));
  const end = (out: TranspileOutcome): TranspileOutcome => {
    const { status, ...rest } = out;
    emitEvent(dir, "transpile-end", { status, ...rest });
    return out;
  };
  const gate = contractGate(dir);
  if (gate) return end({ status: "failed", reason: `the transpiler did not start: ${gate}` });
  const state = readJson<Json>(join(dir, "migration.json"));
  if (!state)
    return end({ status: "failed", reason: `cannot read ${join(dir, "migration.json")}` });
  const source: string | undefined = state.source?.kind;
  const targetId: string | undefined = state.target?.platform ?? state.target?.name;
  const pair = `${source ?? "unknown"} → ${targetId ?? "unknown"}`;
  const found = transpilerFor(source, targetId);
  if ("reason" in found) {
    // Not knowing the pair is not the same as knowing it has no transpiler.
    if (!source || !targetId || !getTarget(targetId))
      return end({ status: "failed", reason: found.reason, pair });
    return end({ status: "none", pair, reason: found.reason, next: "porting" });
  }
  const { transpiler } = found;
  const fail = (reason: string) => end({ status: "failed", reason, pair });

  // ---- where, and only once ------------------------------------------------------------------------
  const cwd: unknown = state.target?.dir;
  if (typeof cwd !== "string" || !isDir(cwd))
    return fail(`no target checkout to transpile in (target.dir: ${String(cwd ?? "none")})`);
  if (typeof state.source?.repo === "string" && same(cwd, state.source.repo))
    return fail(
      `target.dir is the source repository (${cwd}): the transpiler rewrites the tree it runs in`,
    );
  const events = readEvents(dir);
  const done = events.filter((e) => e.type === "transpile-end" && e.status === "transpiled").at(-1);
  if (done)
    return fail(
      `${transpiler.name} ran already (commit ${String(done.commit)}): a second run would overwrite what came after`,
    );
  // Before reading the tree: a killed run's output is what it would otherwise be judged by.
  const status = await git(cwd, ["status", "--porcelain"]);
  if (!status.ok) return fail(`git status failed in ${cwd}: ${status.err}`);
  if (status.out) {
    // Any earlier start: a transpiled one was refused above, so this one failed or was killed mid-run.
    const started = events.filter((e) => e.type === "transpile-start").at(-1);
    return fail(
      started
        ? `${cwd} may hold the output of an earlier run that did not finish (started at ${String(started.head)}); a person checks it, and \`git reset --hard ${String(started.head)} && git clean -fd\` there starts over`
        : `${cwd} has uncommitted changes: refusing to run ${transpiler.name} over them`,
    );
  }
  const ported = portedWork(dir);
  if (ported.length)
    return fail(
      `the target already has ported work, which a run would overwrite: ${ported.slice(0, 5).join(", ")}`,
    );
  const target = getTarget(targetId as string);
  if (target?.workflows?.detect(cwd))
    return fail(
      `${cwd} is already a ${target.id} tree: ${transpiler.name} has run on it, or it was never the source's copy`,
    );
  if (!getSource(source as string)?.detect(cwd))
    return fail(
      `${cwd} is not a ${source} tree: there is nothing here for ${transpiler.name} to transpile`,
    );
  const head = await git(cwd, ["rev-parse", "HEAD"]);
  if (!head.ok || !head.out) return fail(`${cwd} has no commit to start from: ${head.err}`);

  // ---- run -----------------------------------------------------------------------------------------
  let env: NodeJS.ProcessEnv;
  try {
    env = { ...(deps.env ?? gitChildEnv(process.env)) };
  } catch (e) {
    return fail((e as Error).message);
  }
  for (const k of CONTROL_PLANE_VARS) delete env[k];
  emitEvent(dir, "transpile-start", { pair, transpiler: transpiler.name, head: head.out });
  const run = deps.run ?? runProcess;
  for (const argv of transpiler.commands) {
    const r = await run(argv, {
      cwd,
      env,
      signal: o.signal ?? new AbortController().signal,
      timeoutMs: COMMAND_TIMEOUT_MS,
    });
    if (r.exit !== 0)
      return fail(
        `\`${argv.join(" ")}\` ${r.exit === null ? "did not finish" : `exited ${r.exit}`}; its partial output is left in ${cwd} for a person (from ${head.out}): ${(r.err || r.out).trim().slice(-1500)}`,
      );
  }

  // ---- what it produced ----------------------------------------------------------------------------
  if (target?.workflows && !target.workflows.detect(cwd))
    return fail(`${transpiler.name} ran and ${cwd} is still not a ${target.id} tree`);
  const add = await git(cwd, ["add", "-A"]);
  if (!add.ok) return fail(`git add failed: ${add.err}`);
  const staged = await git(cwd, ["diff", "--cached", "--name-status", "-z"]);
  if (!staged.ok) return fail(`git diff --cached failed: ${staged.err}`);
  const fields = staged.out.split("\0").filter(Boolean);
  const produced = { added: 0, modified: 0, deleted: 0, renamed: 0 };
  const paths: string[] = [];
  for (let i = 0; i < fields.length; i++) {
    const letter = (fields[i] as string)[0];
    // A rename or copy carries two paths after its letter, every other status one.
    const n = letter === "R" || letter === "C" ? 2 : 1;
    paths.push(...fields.slice(i + 1, i + 1 + n));
    i += n;
    if (letter === "A" || letter === "C") produced.added++;
    else if (letter === "D") produced.deleted++;
    else if (letter === "R") produced.renamed++;
    else produced.modified++;
  }
  if (!paths.length) return fail(`${transpiler.name} ran and changed nothing in ${cwd}`);
  const vendored = paths.find((p) => /(^|\/)node_modules\//.test(p));
  if (vendored) {
    await git(cwd, ["reset", "-q"]);
    return fail(
      `${transpiler.name}'s output would commit installed dependencies (${vendored}): the scaffold's .gitignore is missing`,
    );
  }
  const c = await git(cwd, [
    "commit",
    "-q",
    "-m",
    `chore: transpile ${source} to ${target?.id} with ${transpiler.name}\n\n${transpiler.commands.map((a) => a.join(" ")).join("\n")}`,
  ]);
  if (!c.ok) return fail(`git commit failed: ${c.err}`);
  const commit = (await git(cwd, ["rev-parse", "HEAD"])).out;
  return end({ status: "transpiled", pair, transpiler: transpiler.name, commit, produced });
}
