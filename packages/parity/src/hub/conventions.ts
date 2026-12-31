/**
 * The target's conventions in the hub (#966 d): `scout` with `find-conventions` on the migration branch, its
 * answer read with zod, and `conventions.rules` / `conventions.gates` recorded. Every `porter` and `fixer` is
 * briefed with them verbatim (SKILL.md, "Conventions (target repo)"), so they are the target's, never parity's.
 *
 * What holds:
 *   - It runs once the target has code: the second step of `template-bootstrap`, after the template copy or the
 *     adoption of a branch that already had code. A pair with a transpiler (`deco-fresh` →
 *     `tanstack-deco`) has none until `migrate-script`, where it runs again after it.
 *   - An empty answer is a failure with its reason: no file read, no rule, or no gate. A brief with no gates
 *     lets a port that breaks the target's build through.
 *   - Scout reads a worktree of the migration branch as origin has it, removed at the end: the checkout may be
 *     on another branch, and scout writes nothing.
 *   - What is recorded is kept: a key is written only where nothing is.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { z } from "zod";
import { emitEvent } from "../events.ts";
import { skillPart } from "../llm/skill.ts";
import { writeStateAtomic } from "../migrate/state-file.ts";
import { transpilerFor } from "../migrate/targets/index.ts";
import { contractGate } from "./contract.ts";
import { readEvents, readJson } from "./data.ts";
import { withWriteLock } from "./dir-lock.ts";
import { readResult } from "./discovery.ts";
import {
  type DispatchDeps,
  type DispatchInput,
  type DispatchResult,
  dispatch,
} from "./dispatch.ts";
import { type Run, type Tools, said, tools } from "./target-repo.ts";
import { runProcess } from "./worker.ts";

// biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
type Json = Record<string, any>;

/** A handful of files read: smaller than discovery. */
const SCOUT_LIMITS = { maxTurns: 25, maxBudgetUsd: 1 };

const Answer = z.object({
  files: z.array(z.string().min(1)).min(1, "scout read no file"),
  rules: z.array(z.string().trim().min(1)).min(1, "no rule"),
  gates: z.array(z.string().trim().min(1)).min(1, "no gate"),
  packageManager: z.enum(["bun", "pnpm", "yarn", "npm"]).nullable().optional(),
});

export type ConventionsOutcome =
  | { status: "recorded"; recorded: string[]; kept: string[]; dispatchId?: string }
  | { status: "skipped"; reason: string }
  | { status: "failed"; reason: string; dispatchId?: string };

export interface ConventionsOptions {
  dir: string;
  credential?: DispatchInput["credential"];
  tools?: DispatchInput["tools"];
  approvals?: DispatchInput["approvals"];
  signal?: AbortSignal;
}

export interface ConventionsDeps extends DispatchDeps {
  /** The environment of the worktree's `git`: the organization's credential, from the caller. */
  env: NodeJS.ProcessEnv;
  run?: Run;
  dispatch?: (input: DispatchInput, deps: DispatchDeps) => Promise<DispatchResult>;
}

/** `branch` as origin has it now, checked out at `tree`, for an agent that only reads. The caller removes it. */
export async function worktreeOf(git: Tools["git"], branch: string, tree: string) {
  const fetched = await git("fetch", "-q", "origin");
  return fetched.exit === 0
    ? git("worktree", "add", "-q", "--detach", tree, `refs/remotes/origin/${branch}`)
    : fetched;
}

export async function runConventions(
  o: ConventionsOptions,
  deps: ConventionsDeps,
): Promise<ConventionsOutcome> {
  const dir = resolve(o.dir);
  const signal = o.signal ?? new AbortController().signal;
  const end = (out: ConventionsOutcome): ConventionsOutcome => {
    emitEvent(dir, "conventions-end", out);
    return out;
  };
  const gate = contractGate(dir);
  if (gate) return end({ status: "failed", reason: `conventions did not start: ${gate}` });
  const state = readJson<Json>(join(dir, "migration.json"));
  if (!state)
    return end({ status: "failed", reason: `cannot read ${join(dir, "migration.json")}` });
  if (state.conventions?.rules?.length && state.conventions?.gates?.length)
    return end({ status: "recorded", recorded: [], kept: ["rules", "gates"] });
  // With a transpiler for the pair, the branch has no code yet in `template-bootstrap`; in `migrate-script`, after
  // it ran, it has. A pair with none never reaches that phase, so a skip here would be the last word.
  if (
    "transpiler" in
      transpilerFor(state.source?.kind, state.target?.platform ?? state.target?.name) &&
    !readEvents(dir).some((e) => e.type === "transpile-end" && e.status === "transpiled")
  )
    return end({
      status: "skipped",
      reason: `the source is ${state.source.kind}: the target has no code until migrate-script`,
    });
  const t: Json = state.target ?? {};
  if (!t.repo || !t.dir || !t.branch)
    return end({
      status: "failed",
      reason:
        "target.repo, target.dir and target.branch are not all recorded: repo-setup records them",
    });
  const run = deps.run ?? ((argv, x) => runProcess(argv, x));
  const { git } = tools(t.dir, { env: deps.env, run }, signal, { untrusted: true });
  const work = mkdtempSync(join(tmpdir(), "parity-conventions-"));
  const tree = join(work, "tree");
  try {
    const added = await worktreeOf(git, t.branch, tree);
    if (added.exit !== 0)
      return end({
        status: "failed",
        reason: `no worktree of ${t.branch} for scout to read: ${said(added)}`,
      });
    emitEvent(dir, "conventions-start", { agent: "scout" });
    const prompt = [
      "task: find-conventions",
      "",
      skillPart("dispatch", "conventions", {
        repo: t.repo,
        branch: t.branch,
        target: t.platform ?? state.platform ?? "unknown",
      }),
    ].join("\n");
    let res: DispatchResult;
    try {
      res = await (deps.dispatch ?? dispatch)(
        {
          dir,
          agent: "scout",
          prompt,
          cwd: tree,
          ...SCOUT_LIMITS,
          task: { phase: "template-bootstrap" },
          credential: o.credential,
          tools: o.tools,
          approvals: o.approvals,
          signal,
        },
        { sdk: deps.sdk, agentsDir: deps.agentsDir, abortGraceMs: deps.abortGraceMs },
      );
    } catch (e) {
      return end({
        status: "failed",
        reason: `scout could not be dispatched: ${(e as Error).message}`,
      });
    }
    const dispatchId = res.dispatchId;
    if (res.status !== "done")
      return end({
        status: "failed",
        reason: `scout ${res.status}: ${res.reason ?? "no reason given"}`,
        dispatchId,
      });
    const read = readResult("scout", res.text, Answer);
    if ("reason" in read) return end({ status: "failed", reason: read.reason, dispatchId });
    const a = read.data;
    const recorded: string[] = [];
    const kept: string[] = [];
    const wrote = withWriteLock(dir, () => {
      const s = readJson<Json>(join(dir, "migration.json"));
      if (!s) return false;
      const c: Json = { ...s.conventions };
      const put = (k: string, v: unknown) => {
        if (v === undefined || v === null) return;
        const has = Array.isArray(c[k]) ? c[k].length > 0 : c[k] !== undefined && c[k] !== "";
        if (has) kept.push(k);
        else {
          c[k] = v;
          recorded.push(k);
        }
      };
      put("rules", a.rules);
      put("gates", a.gates);
      put("packageManager", a.packageManager);
      s.conventions = c;
      writeStateAtomic(dir, s);
      return true;
    });
    if (!wrote)
      return end({
        status: "failed",
        reason: `cannot read ${join(dir, "migration.json")}`,
        dispatchId,
      });
    if (recorded.length) emitEvent(dir, "state-set", { key: "conventions", by: "conventions" });
    return end({ status: "recorded", recorded, kept, dispatchId });
  } finally {
    await git("worktree", "remove", "--force", tree);
    rmSync(work, { recursive: true, force: true });
  }
}
