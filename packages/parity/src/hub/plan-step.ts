/**
 * The plan in the hub (#966 c): `parity capture` of the routes in scope, then a merge into the canonical
 * `migration-plan.json`, as one step the run calls. It replaces steps 1-3 of `reconcile` in
 * `skills/migration-orchestrator/phases/reconcile.md` that an LLM ran through `runner`.
 *
 * What holds:
 *   - Only after a confirmed contract (`contractGate`), and only once the source gate is settled: a capture
 *     with no `--source` while the owner said there is a repository costs the run every class string of it
 *     (`reconcile.md`, step 2). `source.confirmed` null is discovery's to settle, not a reason to guess.
 *   - Killed at any point, it is run again: `capture` resumes its cached phases from the stable out dir, and
 *     the merge reads both plans again under the write lock.
 *   - A plan is merged, never overwritten (`mergePlanDecisions`): decisions, `claim` and `closed` survive a
 *     capture, and rows the capture no longer sees keep what was decided on them.
 *   - While the contract keeps the source's navigation, production is measured for it once the plan is written,
 *     and a measurement that fails is said in the end (`navigation`), never a failed plan.
 *   - The inventory is there first (the run router waits for it), and the capture is asked for one page of each of
 *     its templates in scope: a template in no plan is one nobody migrates. One left with no page is said in the end
 *     (`uncovered`), never passed over.
 *   - A capture with no page in scope is a failure with its reason, and writes nothing: an empty plan would
 *     read as "nothing left to migrate" to every reader after it.
 */
import { join, resolve } from "node:path";
import { emitEvent } from "../events.ts";
import { normPath } from "../migrate/coverage.ts";
import { inventoryProgress, loadInventory } from "../migrate/inventory.ts";
import { loadPlan, mergePlanDecisions, savePlan } from "../migrate/plan.ts";
import { type RoutesScope, filterInScope, inScope, resolveRoutesScope } from "../scope/routes.ts";
import { contractGate, runSettings } from "./contract.ts";
import { dirExists, readJson } from "./data.ts";
import { withWriteLock } from "./dir-lock.ts";
import { type RecordedNavigation, recordNavigation } from "./nav-source.ts";
import { type PageLoopDeps, parityProcess } from "./page-loop.ts";

// biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
type Json = Record<string, any>;

export type PlanOutcome =
  | {
      status: "planned";
      /** Pages of the merged plan in the route scope, and all of them. */
      pages: { inScope: number; total: number };
      /** Rows whose decision came from the plan already on record. */
      carried: number;
      keptUncaptured: string[];
      /** Templates of the inventory in scope that no page of the plan stands for, with the example asked for. */
      uncovered?: Array<{ template: string; page: string }>;
      /** Absent = the contract does not keep the source's navigation. */
      navigation?: RecordedNavigation;
    }
  | { status: "failed"; reason: string };

export interface PlanOptions {
  /** The migration's `.parity/`. */
  dir: string;
  signal?: AbortSignal;
}

export interface PlanDeps {
  /** `parity <args>` as its own process; the real one runs this CLI from the target's root. */
  parity?: PageLoopDeps["parity"];
}

/** The last plan step's end, for the run router's input: what is on record, never a guess. */
export function lastPlan(
  events: Array<{ type: string; [k: string]: unknown }>,
): { status: PlanOutcome["status"]; reason?: string } | null {
  const e = events.filter((x) => x.type === "plan-end").at(-1);
  return e
    ? { status: e.status as PlanOutcome["status"], reason: e.reason as string | undefined }
    : null;
}

/**
 * A page took 1 to 1.5 minutes on a real store with 42 templates: the 30 minutes every other command gets cut that
 * capture at two thirds. The time follows the pages asked for.
 */
const PLAN_MIN_MS = 30 * 60_000;
const PLAN_PAGE_MS = 4 * 60_000;

/** Where the capture writes, stable per host so a second run resumes (`state-layout.md`, `migrate/`). */
export const captureOut = (dir: string) => join(dir, "migrate");

/** The inventory's templates in scope, each with the page that stands for it. */
function templatesInScope(dir: string, scope: RoutesScope | null) {
  return (loadInventory(dir)?.templates ?? []).flatMap((t) => {
    const pages = [...t.examples, ...t.members].filter(
      (p) => !scope || inScope(normPath(p), scope),
    );
    // `--pages` is comma-separated: a path with a comma cannot be asked for, so another of the template's is.
    const page = pages.find((p) => !p.includes(",")) ?? pages[0];
    return page ? [{ id: t.id, kind: t.kind, page }] : [];
  });
}

/**
 * The pages the capture is told to take, or none without an inventory (it picks its own then). What it would have
 * picked stays: home and the automatic listing and product page, unless the inventory read that kind; or the literal
 * routes of the scope.
 */
function pagesToCapture(dir: string, scope: RoutesScope | null): string[] {
  const templates = templatesInScope(dir, scope);
  if (!templates.length) return [];
  const has = (kind: string) => templates.some((t) => t.kind === kind);
  const own = scope
    ? scope.allow.filter((a) => !a.includes("*"))
    : ["/", ...(has("plp") ? [] : ["category-auto"]), ...(has("pdp") ? [] : ["pdp-auto"])];
  const pages = [...own, ...templates.map((t) => t.page)].filter((p) => !p.includes(","));
  return [...new Map(pages.map((p) => [normPath(p), p])).values()];
}

/** The `capture` arguments for this migration's source, or why there are none. */
export function captureArgs(dir: string, state: Json): { args: string[] } | { reason: string } {
  const src: Json = state.source ?? {};
  const url = src.prodUrl;
  if (typeof url !== "string" || !URL.canParse(url))
    return { reason: "source.prodUrl is not recorded: discovery records it" };
  const args = ["capture", "--url", url, "--out", captureOut(dir), "--download-component-assets"];
  const platform = state.target?.platform ?? state.platform;
  // The target's playbook and starter theme are written next to the capture (`targets/index.ts`).
  if (typeof platform === "string" && platform) args.push("--target", platform);
  const routes = resolveRoutesScope(dir);
  if (routes.state === "invalid")
    return { reason: `routes.json cannot be read (${routes.reason}): the owner fixes it` };
  if (routes.state === "valid") args.push("--routes", routes.file);
  const pages = pagesToCapture(dir, routes.state === "valid" ? routes.scope : null);
  if (pages.length) args.push("--pages", pages.join(","));
  switch (src.confirmed) {
    case "repo":
      if (typeof src.repo !== "string" || !dirExists(src.repo))
        return {
          reason: `the source is a repository, and ${src.repo ?? "none"} is not a directory`,
        };
      // `--source-kind` stops a found repo from being re-sniffed back to live-only on a detection miss.
      args.push("--source", src.repo);
      if (typeof src.kind === "string" && src.kind && src.kind !== "unknown")
        args.push("--source-kind", src.kind);
      return { args };
    case "live-only":
      // The owner said there is no code: the hunt on disk would only find someone else's checkout.
      return { args: [...args, "--source-kind", "live-only", "--no-source-hunt"] };
    case "design":
      return {
        reason: "the source is a Figma file: its plan comes from `parity design`, not a capture",
      };
    default:
      return { reason: "the source gate is not settled (source.confirmed): discovery settles it" };
  }
}

export async function runPlan(o: PlanOptions, deps: PlanDeps = {}): Promise<PlanOutcome> {
  const dir = resolve(o.dir);
  const end = (out: PlanOutcome): PlanOutcome => {
    emitEvent(dir, "plan-end", out);
    return out;
  };
  const gate = contractGate(dir);
  if (gate) return end({ status: "failed", reason: `the plan did not start: ${gate}` });
  const state = readJson<Json>(join(dir, "migration.json"));
  if (!state)
    return end({ status: "failed", reason: `cannot read ${join(dir, "migration.json")}` });
  const built = captureArgs(dir, state);
  if ("reason" in built) return end({ status: "failed", reason: built.reason });

  emitEvent(dir, "plan-start", { args: built.args });
  const parity = deps.parity ?? parityProcess(dir);
  const signal = o.signal ?? new AbortController().signal;
  const pages = built.args[built.args.indexOf("--pages") + 1]?.split(",").length ?? 0;
  const ran = await parity(built.args, signal, {
    timeoutMs: Math.max(PLAN_MIN_MS, pages * PLAN_PAGE_MS),
  });
  if (ran.exit !== 0)
    return end({
      status: "failed",
      reason: `parity capture ${ran.exit === null ? "did not run to an end" : `exited ${ran.exit}`}: ${tail(ran.err || ran.out)}`,
    });
  const runDir = join(captureOut(dir), new URL(state.source.prodUrl).host);

  let out: PlanOutcome | null = null;
  withWriteLock(dir, () => {
    let fresh: ReturnType<typeof loadPlan>;
    try {
      fresh = loadPlan(runDir);
    } catch (e) {
      out = { status: "failed", reason: `the captured plan is not JSON: ${(e as Error).message}` };
      return;
    }
    if (!fresh) {
      out = {
        status: "failed",
        reason: `parity capture wrote no migration-plan.json in ${runDir}`,
      };
      return;
    }
    const routes = resolveRoutesScope(dir);
    const scope = routes.state === "valid" ? routes.scope : null;
    const captured = filterInScope(fresh.pages ?? [], scope, (p) => p.path).kept;
    if (!captured.length) {
      out = {
        status: "failed",
        reason: `the capture holds no page in scope (${fresh.pages?.length ?? 0} captured${scope ? `, allow: ${scope.allow.join(", ")}` : ""})`,
      };
      return;
    }
    // Read again under the lock: the run loop writes `closed` and `claim` on the same file.
    const merged = mergePlanDecisions(fresh, loadPlan(dir));
    savePlan(dir, merged.plan);
    const open = new Set(inventoryProgress(loadInventory(dir), merged.plan).uncovered);
    const uncovered = templatesInScope(dir, scope)
      .filter((t) => open.has(t.id))
      .map((t) => ({ template: t.id, page: t.page }));
    out = {
      status: "planned",
      pages: {
        inScope: filterInScope(merged.plan.pages, scope, (p) => p.path).kept.length,
        total: merged.plan.pages.length,
      },
      carried: merged.carried.length,
      keptUncaptured: merged.keptUncaptured,
      ...(uncovered.length ? { uncovered } : {}),
    };
  });
  const merged = out as PlanOutcome | null;
  if (!merged) return end({ status: "failed", reason: "the merge did not run" });
  // Here and not in `nav-strategy`, which runs after porting: the first porters need it too.
  if (merged.status === "planned" && runSettings(state).navigation === "as-source")
    merged.navigation = await recordNavigation(
      { dir, prodUrl: state.source.prodUrl, signal },
      { parity },
    );
  return end(merged);
}

const tail = (s: string) => s.trim().split("\n").slice(-3).join(" / ").slice(-400) || "no output";
