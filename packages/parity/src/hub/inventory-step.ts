/**
 * The inventory in the hub (#1066): the run's first step once the contract is confirmed, run beside the
 * setup phases (the run loop starts it and does not wait), and waited for before triage and porting.
 *
 * What holds:
 *   - Production's URL is the launch's (`intake.json` `site.prodUrl`), else what discovery or the plan
 *     recorded. A migration from a design with no production has nothing to inventory: `skipped`, said.
 *   - `complete` and `partial` go through; a partial one says which bound stopped it and how many requests
 *     it left, in its end and in `inventory.json`. `failed` (nothing read, no URL) is the router's to
 *     retry, then to stop before triage with the reason: an empty inventory is never "nothing to migrate".
 *   - It writes `inventory.json` only when it read something: a failed try leaves the last good one.
 */
import { join, resolve } from "node:path";
import { loadMilestones } from "../commands/milestones.ts";
import { emitEvent } from "../events.ts";
import {
  type AppsView,
  appLeaveOutRules,
  appsView,
  notCoveredBy,
  settleUndecidedApps,
} from "../migrate/app-decisions.ts";
import { type CrawlDeps, type CrawlResult, crawlInventory } from "../migrate/inventory-crawl.ts";
import {
  type Inventory,
  type InventoryProgress,
  inventoryProgress,
  loadInventory,
  saveInventory,
} from "../migrate/inventory.ts";
import { type PageReading, belowTarget, groupsSaid } from "../migrate/milestones.ts";
import { pageScoresOfRecord } from "../migrate/page-score.ts";
import { loadPlan } from "../migrate/plan.ts";
import { resolveRoutesScope } from "../scope/routes.ts";
import { prodUrlsOf } from "./candidate-url.ts";
import { contractGate } from "./contract.ts";
import { defaultOutput, readJson } from "./data.ts";
import { targetOf } from "./router-input.ts";

export type InventoryOutcome =
  | {
      status: "complete" | "partial";
      routes: number;
      templates: number;
      sections: number;
      attention: number;
      /** Partial only: the bound that stopped it, and the requests it left. */
      left?: number;
      reason: string;
      /** The undecided apps: the question asked (or already open), or what the delegation decided. */
      apps?: { asked?: string; open?: string; decided?: string[]; error?: string };
    }
  | { status: "skipped" | "failed"; reason: string };

export interface InventoryStepDeps {
  crawl?: (o: Parameters<typeof crawlInventory>[0], d?: CrawlDeps) => Promise<CrawlResult>;
}

/** Production's address for the inventory, or why there is none. */
export function inventoryProd(dir: string): { url: string } | { none: "design" | "missing" } {
  // biome-ignore lint/suspicious/noExplicitAny: intake.json and migration.json are read loosely here
  const intake = readJson<Record<string, any>>(join(dir, "intake.json"));
  // biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
  const state = readJson<Record<string, any>>(join(dir, "migration.json"));
  const url = [intake?.site?.prodUrl, ...prodUrlsOf(dir, state)].find(
    (u): u is string => typeof u === "string" && URL.canParse(u),
  );
  if (url) return { url };
  return {
    none: intake?.source?.design || state?.source?.confirmed === "design" ? "design" : "missing",
  };
}

export async function runInventory(
  o: { dir: string; signal?: AbortSignal },
  deps: InventoryStepDeps = {},
): Promise<InventoryOutcome> {
  const dir = resolve(o.dir);
  const end = (out: InventoryOutcome): InventoryOutcome => {
    emitEvent(dir, "inventory-end", out);
    return out;
  };
  const gate = contractGate(dir);
  if (gate) return end({ status: "failed", reason: `the inventory did not start: ${gate}` });
  const prod = inventoryProd(dir);
  if ("none" in prod)
    return end(
      prod.none === "design"
        ? {
            status: "skipped",
            reason: "the source is a design with no production site: no route to inventory",
          }
        : {
            status: "failed",
            reason:
              "no production URL is recorded (intake.json site.prodUrl, source.prodUrl, the plan)",
          },
    );
  const routes = resolveRoutesScope(dir);
  if (routes.state === "invalid")
    return end({
      status: "failed",
      reason: `routes.json cannot be read (${routes.reason}): the owner fixes it`,
    });
  emitEvent(dir, "inventory-start", { prod: prod.url });
  let r: CrawlResult;
  try {
    r = await (deps.crawl ?? crawlInventory)({
      prod: prod.url,
      scope: routes.state === "valid" ? routes.scope : null,
      signal: o.signal,
    });
  } catch (e) {
    return end({ status: "failed", reason: (e as Error).message });
  }
  if (!r.ok) return end({ status: "failed", reason: r.error });
  saveInventory(dir, r.inventory);
  // The apps nothing could classify: one question for the store, or decided under a delegation (#1067).
  // A question that cannot be parked does not undo the inventory: the apps stay undecided, and said.
  let apps: ReturnType<typeof settleUndecidedApps> | { error: string };
  try {
    apps = settleUndecidedApps(dir, appsView(dir, r.inventory));
  } catch (e) {
    apps = { error: (e as Error).message };
  }
  const out = outcomeOf(r.inventory);
  return end(Object.keys(apps).length && "routes" in out ? { ...out, apps } : out);
}

export function outcomeOf(inv: Inventory): InventoryOutcome {
  const counts = {
    routes: inv.routesTotal,
    templates: inv.templates.length,
    sections: inv.sections.length,
    attention: inv.attention.length,
  };
  const said = `${counts.routes} routes, ${counts.templates} templates, ${counts.sections} sections, ${counts.attention} to look at`;
  return inv.partial
    ? {
        status: "partial",
        ...counts,
        left: inv.partial.left,
        reason: `partial: ${inv.partial.reason} stopped it with ${inv.partial.left} requests left; ${said}`,
      }
    : { status: "complete", ...counts, reason: said };
}

/** The inventory and its progress, for `parity inventory --progress` and the hub's `/api/inventory`. */
export function inventoryView(
  dir: string,
  output = defaultOutput(dir),
): { inventory: Inventory | null; progress: InventoryProgress; apps: AppsView } {
  const inv = loadInventory(dir);
  let plan: ReturnType<typeof loadPlan> = null;
  try {
    plan = loadPlan(dir);
  } catch {
    /* a plan that does not parse measures nothing: said as "no plan" below */
  }
  const paths = plan?.pages.map((p) => p.path) ?? [];
  const apps = appsView(dir, inv);
  const read =
    inv && paths.length
      ? pageScoresOfRecord(dir, output, paths, undefined, appLeaveOutRules(apps))
      : new Map<string, PageReading>();
  const { milestones } = read.size ? loadMilestones(dir, output) : { milestones: [] };
  const state = readJson<Record<string, unknown>>(join(dir, "migration.json")) ?? {};
  const scores = new Map(
    [...read].map(([path, r]) => {
      const visual = targetOf(milestones, state, path);
      return [
        path,
        {
          ...{ score: r.score, runId: r.runId ?? "" },
          ...(r.score === null ? {} : { said: groupsSaid(r.groups, visual) }),
          ...(visual === null ? {} : { atTarget: !belowTarget(r, visual).length }),
        },
      ] as const;
    }),
  );
  return {
    inventory: inv,
    progress: inventoryProgress(inv, plan, scores, notCoveredBy(apps)),
    apps,
  };
}
