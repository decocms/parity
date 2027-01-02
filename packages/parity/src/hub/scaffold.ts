/**
 * What `deco-migrate`'s scaffold is known to miss, fixed on the migration branch before `build-green`: the
 * "Post-`deco-migrate` checklist" of `skills/migration-orchestrator/phases/porting.md`, which a person used to
 * follow from the by-hand todo of `migrate-script`. The step after the transpiler.
 *
 * What holds:
 *   - Every item ends as a `decision` event (`surface: "scaffold"`), `done` or `not-needed`, with its reason. An item
 *     nobody did fails the step, by name: a gap left in the scaffold is said, never dropped.
 *   - Code does what it can do and check: `public/_headers`, and whether a `Deco` theme block, the Google Fonts
 *     loader or an Actions that runs the scaffolded workflows is there at all. The rest is one `builder` dispatch
 *     (`skills/dispatch`, part `scaffold`), whose theme rename is checked on disk, and whose workflow edits are
 *     checked to have changed the files.
 *   - Once per migration: the router counts a done end on every later visit (`run-router.ts`), a done end here
 *     returns it again without running, and an end that put the fixes in a PR is done once that PR is merged.
 *   - The decisions are written once the fixes are on GitHub (pushed, or in the PR): a failed run said nothing,
 *     and the next one starts over from the branch.
 */
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { emitEvent } from "../events.ts";
import { skillPart } from "../llm/skill.ts";
import { parkQuestion } from "../questions.ts";
import { branchTarget, onMigrationBranch } from "./branch-tree.ts";
import { contractGate } from "./contract.ts";
import { readEvents, readJson } from "./data.ts";
import { readResult } from "./discovery.ts";
import {
  type DispatchDeps,
  type DispatchInput,
  type DispatchResult,
  dispatch,
} from "./dispatch.ts";
import { AGENT_LIMITS } from "./page-loop-steps.ts";
import { type Run, said } from "./target-repo.ts";

// biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
type Json = Record<string, any>;

export type ItemId =
  | "headers-immutable"
  | "theme-block"
  | "font-flattened"
  | "ci-opt-in"
  | "dev-server-restart";
export interface Item {
  id: ItemId;
  status: "done" | "not-needed";
  why: string;
}

export type ScaffoldOutcome =
  | { status: "done"; items: Item[]; commit?: string; dispatchId?: string }
  | { status: "waiting"; reason: string; questionId: string; items?: Item[]; dispatchId?: string }
  | { status: "failed"; reason: string; dispatchId?: string };

export interface ScaffoldOptions {
  dir: string;
  credential?: DispatchInput["credential"];
  tools?: DispatchInput["tools"];
  approvals?: DispatchInput["approvals"];
  signal?: AbortSignal;
}
export interface ScaffoldDeps extends DispatchDeps {
  env: NodeJS.ProcessEnv;
  run?: Run;
  dispatch?: (input: DispatchInput, deps: DispatchDeps) => Promise<DispatchResult>;
}

const HEADERS = "public/_headers";
const IMMUTABLE = "/assets/*\n  Cache-Control: public, max-age=31536000, immutable\n";
/**
 * A rule that sets the cache of `/assets/*`: that path or every path, with a `Cache-Control` under it. The path alone
 * is not enough: a `/*` with only security headers caches nothing. One that sets another value is left as it is,
 * since the host joins the values of every rule that matches.
 */
const COVERS_ASSETS =
  /^\/(?:assets\/)?\*[ \t]*\r?\n(?:[ \t]+.*\r?\n)*?[ \t]+cache-control[ \t]*:/im;
const BLOCKS = ".deco/blocks";
/** The scaffolded workflows that run on every PR (`phases/porting.md`, item 3). */
const COSTLY = ["perf", "playwright", "react-doctor"];

const Answer = z.object({
  items: z.array(
    z.object({
      id: z.enum(["theme-block", "font-flattened", "ci-opt-in"]),
      status: z.enum(["done", "not-needed", "not-done"]),
      why: z.string().trim().min(1),
    }),
  ),
});

export async function runScaffold(
  o: ScaffoldOptions,
  deps: ScaffoldDeps,
): Promise<ScaffoldOutcome> {
  const dir = resolve(o.dir);
  const end = (out: ScaffoldOutcome): ScaffoldOutcome => {
    emitEvent(dir, "scaffold-end", out);
    return out;
  };
  const gate = contractGate(dir);
  if (gate)
    return end({ status: "failed", reason: `the scaffold checklist did not start: ${gate}` });
  const events = readEvents(dir);
  const ends = events.filter((e) => e.type === "scaffold-end");
  const done = ends.filter((e) => e.status === "done").at(-1);
  if (done) return end({ status: "done", items: done.items as Item[] });
  // Its fixes went into a PR into the default branch, which a person has merged since (the router reruns it only
  // once that question is answered): what was decided then stands. The waits after the one that pushed carry none.
  const inPr =
    ends.at(-1)?.status === "waiting"
      ? ends.filter((e) => e.status === "waiting" && e.items).at(-1)
      : undefined;
  if (inPr) return end({ status: "done", items: inPr.items as Item[] });
  if (!events.some((e) => e.type === "transpile-end" && e.status === "transpiled"))
    return end({
      status: "failed",
      reason: "the transpiler has not run: its scaffold is what this checks",
    });
  const state = readJson<Json>(join(dir, "migration.json"));
  if (!state)
    return end({ status: "failed", reason: `cannot read ${join(dir, "migration.json")}` });
  const bt = branchTarget(state.target);
  if ("reason" in bt) return end({ status: "failed", reason: bt.reason });
  const signal = o.signal ?? new AbortController().signal;
  let dispatchId: string | undefined;

  const out = await onMigrationBranch<ScaffoldOutcome>(
    {
      dir,
      target: bt,
      env: deps.env,
      run: deps.run,
      signal,
      pr: {
        head: "parity/scaffold",
        phase: "migrate-script",
        what: "the scaffold's fixes",
        title: "chore: fix what the deco-migrate scaffold misses",
        body: "The post-deco-migrate checklist of phases/porting.md (parity, migrate-script).",
      },
    },
    async (tree): Promise<ScaffoldOutcome> => {
      const at = (p: string) => join(tree.path, p);
      const items: Item[] = [];
      const failed = (reason: string): ScaffoldOutcome => ({
        status: "failed",
        reason,
        ...(dispatchId ? { dispatchId } : {}),
      });

      // ---- 1. `/assets/*` immutable: Workers static assets answer before the worker's cache logic runs --------
      if (!existsSync(at(HEADERS))) {
        mkdirSync(at("public"), { recursive: true });
        writeFileSync(at(HEADERS), IMMUTABLE);
        items.push({
          id: "headers-immutable",
          status: "done",
          why: `${HEADERS} created with the /assets/* rule`,
        });
      } else if (COVERS_ASSETS.test(readFileSync(at(HEADERS), "utf8"))) {
        items.push({
          id: "headers-immutable",
          status: "not-needed",
          why: `a rule of ${HEADERS} sets Cache-Control for /assets/* already`,
        });
      } else {
        const text = readFileSync(at(HEADERS), "utf8");
        appendFileSync(at(HEADERS), `${text.endsWith("\n") || !text ? "" : "\n"}${IMMUTABLE}`);
        items.push({
          id: "headers-immutable",
          status: "done",
          why: `the /assets/* rule appended to ${HEADERS}`,
        });
      }

      // ---- what the builder has to look at, and what code can tell is not there ----------------------------
      const deco = existsSync(at(`${BLOCKS}/Deco.json`));
      const theme = existsSync(at(`${BLOCKS}/Theme.json`));
      const themeBefore = theme ? readFileSync(at(`${BLOCKS}/Theme.json`), "utf8") : null;
      const pending: Array<Exclude<ItemId, "headers-immutable" | "dev-server-restart">> = [];
      if (!deco)
        items.push({
          id: "theme-block",
          status: "not-needed",
          why: `no block named Deco in ${BLOCKS}`,
        });
      else if (theme) {
        // Never overwritten: the existing one is kept, and a person compares the two.
        items.push({
          id: "theme-block",
          status: "not-needed",
          why: `${BLOCKS}/Theme.json exists, so Deco.json was not renamed over it: kept the existing Theme.json`,
        });
      } else pending.push("theme-block");
      const blockFiles = existsSync(at(BLOCKS))
        ? readdirSync(at(BLOCKS)).filter((f) => f.endsWith(".json"))
        : [];
      if (
        blockFiles.some((f) => readFileSync(at(`${BLOCKS}/${f}`), "utf8").includes("googleFonts"))
      )
        pending.push("font-flattened");
      else
        items.push({
          id: "font-flattened",
          status: "not-needed",
          why: `no block of ${BLOCKS} uses the Google Fonts loader`,
        });
      const costly = COSTLY.map((n) => `.github/workflows/${n}.yml`).filter((f) =>
        existsSync(at(f)),
      );
      if (!costly.length)
        items.push({
          id: "ci-opt-in",
          status: "not-needed",
          why: `the scaffold has none of the ${COSTLY.join(", ")} workflows`,
        });
      else if (state.target?.actions === "disabled")
        items.push({
          id: "ci-opt-in",
          status: "not-needed",
          why: "Actions is off, so the workflows do not run: go-live makes them opt-in when it turns Actions on",
        });
      else pending.push("ci-opt-in");
      items.push({
        id: "dev-server-restart",
        status: "not-needed",
        why: "no dev server runs in this step: one started later reads the renamed block",
      });

      // ---- the rest: one builder ---------------------------------------------------------------------------
      if (pending.length) {
        const limits = AGENT_LIMITS.builder as { maxTurns: number; maxBudgetUsd: number };
        let res: DispatchResult;
        try {
          res = await (deps.dispatch ?? dispatch)(
            {
              dir,
              agent: "builder",
              prompt: skillPart("dispatch", "scaffold", {
                items: pending.join(", "),
                workflows: costly.join(", ") || "none",
                packageManager: state.conventions?.packageManager ?? "bun",
              }),
              cwd: tree.path,
              ...limits,
              task: { phase: "migrate-script" },
              credential: o.credential,
              tools: o.tools,
              approvals: o.approvals,
              signal,
            },
            { sdk: deps.sdk, agentsDir: deps.agentsDir, abortGraceMs: deps.abortGraceMs },
          );
        } catch (e) {
          return failed(`builder could not be dispatched: ${(e as Error).message}`);
        }
        dispatchId = res.dispatchId;
        if (res.status !== "done")
          return failed(`builder ${res.status}: ${res.reason ?? "no reason given"}`);
        const read = readResult("builder", res.text, Answer);
        if ("reason" in read) return failed(read.reason);
        const nobody: string[] = [];
        for (const id of pending) {
          const a = read.data.items.find((i) => i.id === id);
          if (!a || a.status === "not-done") {
            nobody.push(`${id}${a ? ` (${a.why})` : " (not answered)"}`);
            continue;
          }
          items.push({ id, status: a.status, why: a.why });
        }
        if (nobody.length)
          return failed(`the builder did not do ${nobody.join(", ")}: nothing was pushed`);
        // What can be read on disk is read, not taken from the answer.
        const renamed =
          !existsSync(at(`${BLOCKS}/Deco.json`)) && existsSync(at(`${BLOCKS}/Theme.json`));
        const themeItem = items.find((i) => i.id === "theme-block");
        if (themeItem?.status === "done" && !renamed)
          return failed(
            `the builder says the theme block was renamed, and ${BLOCKS} still has Deco.json and no Theme.json`,
          );
        if (
          themeBefore !== null &&
          readFileSync(at(`${BLOCKS}/Theme.json`), "utf8") !== themeBefore
        )
          return failed(
            `the builder changed the existing ${BLOCKS}/Theme.json, which is never overwritten`,
          );
        if (items.find((i) => i.id === "ci-opt-in")?.status === "done") {
          const same: string[] = [];
          for (const f of costly)
            if ((await tree.git("diff", "--quiet", "HEAD", "--", f)).exit === 0) same.push(f);
          if (same.length)
            return failed(
              `the builder says the workflows are opt-in, and ${same.join(", ")} did not change`,
            );
        }
      }

      // ---- one commit, published --------------------------------------------------------------------------
      const add = await tree.git("add", "-A");
      if (add.exit !== 0) return failed(`git add failed: ${said(add)}`);
      const staged = await tree.git("diff", "--cached", "--name-only", "-z");
      if (staged.exit !== 0) return failed(`git diff --cached failed: ${said(staged)}`);
      const paths = staged.out.split("\0").filter(Boolean);
      const vendored = paths.find((p) => /(^|\/)node_modules\//.test(p));
      if (vendored)
        return failed(
          `the fixes would commit installed dependencies (${vendored}): nothing was pushed`,
        );
      let commit: string | undefined;
      if (paths.length) {
        const c = await tree.git(
          ...["-c", "commit.gpgsign=false", "commit", "--no-verify", "-q", "-m"],
          `chore: fix what the deco-migrate scaffold misses\n\n${items
            .filter((i) => i.status === "done")
            .map((i) => `${i.id}: ${i.why}`)
            .join("\n")}`,
        );
        if (c.exit !== 0) return failed(`git commit failed: ${said(c)}`);
        commit = (await tree.git("rev-parse", "HEAD")).out.trim() || undefined;
      }
      // The builder's edits are an agent's code: never pushed straight to a default branch (`branch-tree.ts`).
      const pub = await tree.publish(dispatchId ? { by: "builder" } : {});
      if (pub.status === "failed") return failed(pub.reason);
      // Asked once the step went through, as the decisions are said: a try that failed asks nothing.
      if (deco && theme)
        parkQuestion(dir, {
          code: "scaffold-theme-conflict",
          kind: "judgement",
          phase: "migrate-script",
          question: `The scaffold has both ${BLOCKS}/Deco.json and Theme.json. The run kept Theme.json and left Deco.json as it is. Compare the two: should anything of Deco.json move into Theme.json?`,
          options: ["keep", "merge by hand"],
          applied: "kept the existing Theme.json",
          blocks: "migrate-script: theme-block-conflict",
        });
      for (const i of items)
        emitEvent(dir, "decision", {
          surface: "scaffold",
          decision: i.id,
          status: i.status,
          why: i.why,
        });
      if (pub.status === "waiting") return { ...pub, items, ...(dispatchId ? { dispatchId } : {}) };
      return {
        status: "done",
        items,
        ...(commit ? { commit } : {}),
        ...(dispatchId ? { dispatchId } : {}),
      };
    },
  );
  return end(out);
}
