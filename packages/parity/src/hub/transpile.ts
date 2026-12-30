/**
 * The transpiler in the hub (#966 f): where the source and target pair has a mechanical one (today `deco-fresh` →
 * `tanstack-deco`, `deco-migrate`), it runs once in the target checkout and what it produced is recorded. It
 * replaces the `transpile` / `migrate-script` run that `skills/migration-orchestrator/phases/transpile.md` had an
 * LLM do through `runner`. A pair without one goes to porting, and the event says so: "no mechanical path" is an
 * answer, "we did not look" is not.
 *
 * What holds:
 *   - Once. A transpiler rewrites the tree it runs in, so a second run over ported work would overwrite it: a
 *     recorded run, a plan with ported rows, or a migration branch that is already the target's tree is a refusal.
 *   - On the migration branch (`branch-tree.ts`), where every porter is cut from, never in the source's checkout:
 *     the source is the cut `source.snapshot` names, and drift is read against it.
 *   - Its output is checked: a failed command, nothing changed, or a tree that is still not the target's is a
 *     failure with its reason, and nothing is pushed. What it produced is one commit, pushed with the source's
 *     as a fast-forward, or a PR when the migration branch is the default one.
 *   - A killed run leaves a worktree to delete, never a half-transpiled checkout: the next run starts over.
 *   - The command runs without the control plane's variables: `deco-migrate` creates the site when it sees them,
 *     and creating a site is the `workflows` step's, under the owner's approval.
 */
import { realpathSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { emitEvent } from "../events.ts";
import { loadPlan } from "../migrate/plan.ts";
import { getSource } from "../migrate/sources/index.ts";
import { type Target, type Transpiler, getTarget } from "../migrate/targets/index.ts";
import { branchTarget, onMigrationBranch } from "./branch-tree.ts";
import { contractGate } from "./contract.ts";
import { readEvents, readJson } from "./data.ts";
import { said } from "./target-repo.ts";
import { runProcess } from "./worker.ts";

// biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
type Json = Record<string, any>;

/** `deco-migrate` installs the scaffold's dependencies: minutes, not seconds. */
const COMMAND_TIMEOUT_MS = 30 * 60_000;
/** Read by `deco-migrate` to call `SITE_CREATE` (`phases/workflows.md`, "For deco-fresh"). */
const CONTROL_PLANE_VARS = ["DECO_CONTROL_PLANE_TOKEN", "DECO_ORG"];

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
      produced: Produced;
    }
  /** Its output waits in a PR into the default branch for a person to merge it. */
  | {
      status: "waiting";
      reason: string;
      questionId: string;
      pair?: string;
      commit?: string;
      produced?: Produced;
    }
  /** The pair has no transpiler: the run goes to porting. */
  | { status: "none"; pair: string; reason: string; next: "porting" }
  | { status: "failed"; reason: string; pair?: string };

type Produced = { added: number; modified: number; deleted: number; renamed: number };

export interface TranspileDeps {
  /**
   * Every `git` and `gh` call, and each command of the transpiler. Tests hand one in: nothing is installed,
   * nothing is fetched.
   */
  run?: Run;
  /**
   * The organization's credential, from the caller: git's environment, and the commands' with the control plane's
   * variables taken out of it whatever it is.
   */
  env: NodeJS.ProcessEnv;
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
  deps: TranspileDeps,
): Promise<TranspileOutcome> {
  const dir = resolve(o.dir);
  const signal = o.signal ?? new AbortController().signal;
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
  const target = getTarget(targetId as string) as Target;
  const fail = (reason: string) => end({ status: "failed", reason, pair });

  // ---- where, and only once ------------------------------------------------------------------------
  const bt = branchTarget(state.target);
  if ("reason" in bt) return fail(bt.reason);
  if (typeof state.source?.repo === "string" && same(bt.dir, state.source.repo))
    return fail(
      `target.dir is the source repository (${bt.dir}): its origin is the source's, and the transpiler's output would be pushed there`,
    );
  const events = readEvents(dir);
  const ends = events.filter((e) => e.type === "transpile-end");
  const done = ends.filter((e) => e.status === "transpiled").at(-1);
  if (done)
    return fail(
      `${transpiler.name} ran already (commit ${String(done.commit)}): a second run would overwrite what came after`,
    );
  const ported = portedWork(dir);
  if (ported.length)
    return fail(
      `the target already has ported work, which a run would overwrite: ${ported.slice(0, 5).join(", ")}`,
    );
  // An earlier run that put its output in a PR into the default branch, which a person has since merged.
  // The waits after the one that pushed (the merge question still open) carry no count: the pushing one does.
  const inPr =
    ends.at(-1)?.status === "waiting"
      ? ends.filter((e) => e.status === "waiting" && e.produced).at(-1)
      : undefined;

  const out = await onMigrationBranch<TranspileOutcome>(
    {
      dir,
      target: bt,
      env: deps.env,
      run: deps.run,
      signal,
      pr: {
        head: "parity/transpile",
        phase: "transpile",
        what: `the ${transpiler.name} output`,
        title: `chore: transpile ${source} to ${target.id} with ${transpiler.name}`,
        body: `The source at the migration's cut, then ${transpiler.name}'s output (parity, transpile).`,
      },
    },
    async (tree): Promise<TranspileOutcome> => {
      if (target.workflows?.detect(tree.path)) {
        if (inPr)
          return {
            status: "transpiled",
            pair,
            transpiler: transpiler.name,
            commit: tree.base,
            produced: inPr.produced as Produced,
          };
        return {
          status: "failed",
          pair,
          reason: `${bt.branch} is already a ${target.id} tree: ${transpiler.name} has run on it, or it never held the source`,
        };
      }
      if (!getSource(source as string)?.detect(tree.path))
        return {
          status: "failed",
          pair,
          reason: `${bt.branch} is not a ${source} tree: there is nothing here for ${transpiler.name} to transpile`,
        };
      const head = (await tree.git("rev-parse", "HEAD")).out.trim();

      // ---- run -------------------------------------------------------------------------------------
      const env: NodeJS.ProcessEnv = { ...deps.env };
      for (const k of CONTROL_PLANE_VARS) delete env[k];
      emitEvent(dir, "transpile-start", { pair, transpiler: transpiler.name, head });
      const run = deps.run ?? runProcess;
      for (const argv of transpiler.commands) {
        const r = await run(argv, { cwd: tree.path, env, signal, timeoutMs: COMMAND_TIMEOUT_MS });
        if (r.exit !== 0)
          return {
            status: "failed",
            pair,
            reason: `\`${argv.join(" ")}\` ${r.exit === null ? "did not finish" : `exited ${r.exit}`}; nothing was pushed: ${(r.err || r.out).trim().slice(-1500)}`,
          };
      }

      // ---- what it produced ------------------------------------------------------------------------
      const failed = (reason: string): TranspileOutcome => ({ status: "failed", pair, reason });
      if (target.workflows && !target.workflows.detect(tree.path))
        return failed(`${transpiler.name} ran and ${bt.branch} is still not a ${target.id} tree`);
      const add = await tree.git("add", "-A");
      if (add.exit !== 0) return failed(`git add failed: ${said(add)}`);
      const staged = await tree.git("diff", "--cached", "--name-status", "-z");
      if (staged.exit !== 0) return failed(`git diff --cached failed: ${said(staged)}`);
      const fields = staged.out.split("\0").filter(Boolean);
      const produced: Produced = { added: 0, modified: 0, deleted: 0, renamed: 0 };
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
      if (!paths.length) return failed(`${transpiler.name} ran and changed nothing`);
      const vendored = paths.find((p) => /(^|\/)node_modules\//.test(p));
      if (vendored)
        return failed(
          `${transpiler.name}'s output would commit installed dependencies (${vendored}): the scaffold's .gitignore is missing`,
        );
      const c = await tree.git(
        ...["-c", "commit.gpgsign=false", "commit", "--no-verify", "-q", "-m"],
        `chore: transpile ${source} to ${target.id} with ${transpiler.name}\n\n${transpiler.commands.map((a) => a.join(" ")).join("\n")}`,
      );
      if (c.exit !== 0) return failed(`git commit failed: ${said(c)}`);
      const commit = (await tree.git("rev-parse", "HEAD")).out.trim();
      const pub = await tree.publish();
      // In a PR: what the merged rerun reports, since it cannot count it again.
      if (pub.status === "waiting") return { ...pub, pair, commit, produced };
      if (pub.status === "failed") return { ...pub, pair };
      return { status: "transpiled", pair, transpiler: transpiler.name, commit, produced };
    },
  );
  return end(out);
}
