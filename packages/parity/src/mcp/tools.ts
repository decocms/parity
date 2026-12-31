import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { emitStatusChange } from "../events.ts";
import {
  type MigrationPlan,
  loadPlan,
  pagePlan,
  planBoard,
  planProgress,
  provenanceCounts,
  recordTouch,
  savePlan,
  setComponentProvenance,
  setComponentStatus,
  setPageStatus,
  totalTouches,
} from "../migrate/plan.ts";
import { timeReport } from "../commands/time.ts";
import { costReport } from "../commands/cost.ts";
import { COST_BY } from "../timeline/cost.ts";
import { listRuns, loadRun } from "../storage/fs.ts";
import { designTools } from "./design-tools.ts";
import { type ToolDef, fail, json, ok } from "./rpc.ts";

/**
 * The tool surface: thin wrappers over what the CLI already computes.
 *
 * Nothing here derives a new fact. Every tool loads the plan or a saved run and
 * calls a function `parity plan …` already calls, because the point of the
 * server is to make the migration READABLE by something other than a terminal —
 * not to grow a second brain that can disagree with the first one.
 *
 * That is also the answer to the "who builds the migration UI" question: with
 * this, a board is a rendering job in whatever host consumes MCP. parity does
 * not ship a kanban, and nothing outside parity reimplements a lane rule.
 */

export interface ToolContext {
  /** Directory holding `migration-plan.json` and `migration.json`. */
  planDir: string;
  /** Directory holding `runs/` — where `parity run` writes. */
  output: string;
  /** `output` came from the default, not from `--output`: standalone QA readiness picks its own dir. */
  outputIsDefault?: boolean;
  /** Candidate base URL, so worksheets and boards can build runnable commands. */
  candUrl?: string;
  /** Production base URL — the cockpit's HUB_CONTEXT tool reports it. */
  prodUrl?: string;
  /** Read the DESIGN_* tools from the hosted figma-file instead of `<planDir>/design/source.fig`. */
  designRemote?: boolean;
  /** The hub's machine prices (its settings); absent = `PARITY_MACHINE_PRICES`. */
  machinePrices?: () => string | undefined;
}

const STR = { type: "string" } as const;
const NONE = { type: "object", properties: {}, additionalProperties: false } as const;

function withPlan<T>(ctx: ToolContext, fn: (plan: MigrationPlan) => T): T | { missing: string } {
  const plan = loadPlan(ctx.planDir);
  if (!plan) {
    return {
      missing: `no migration-plan.json in ${ctx.planDir}. Run \`parity migrate --url <prod>\` first — without a plan there is no inventory, and a survey without one silently reports zero missing components.`,
    };
  }
  return fn(plan);
}

const planOrFail = (ctx: ToolContext, fn: (plan: MigrationPlan) => unknown) => {
  const out = withPlan(ctx, fn);
  if (out && typeof out === "object" && "missing" in out) return fail(String(out.missing));
  return json(out);
};

/** Mutating tools reload, mutate, save — never hold the plan across calls. */
function mutate(
  ctx: ToolContext,
  fn: (plan: MigrationPlan) => string | null,
): ReturnType<typeof ok> | ReturnType<typeof fail> {
  const plan = loadPlan(ctx.planDir);
  if (!plan) return fail(`no migration-plan.json in ${ctx.planDir}`);
  const message = fn(plan);
  if (message === null) return fail("no matching row in the plan");
  savePlan(ctx.planDir, plan);
  return ok(message);
}

const str = (args: Record<string, unknown>, key: string): string | null =>
  typeof args[key] === "string" && args[key] ? (args[key] as string) : null;

export function createTools(ctx: ToolContext): ToolDef[] {
  return [
    ...designTools(ctx),
    {
      name: "MIGRATION_STATE",
      description:
        "The orchestrator's own state: phase, stage, round, current page, score and trend, budget. Read this first — it says what the run is doing and what it is allowed to care about.",
      inputSchema: NONE,
      handler: () => {
        const p = join(ctx.planDir, "migration.json");
        if (!existsSync(p)) {
          return fail(`no migration.json in ${ctx.planDir} — no migration has been started here`);
        }
        try {
          return json(JSON.parse(readFileSync(p, "utf8")));
        } catch (err) {
          return fail(`migration.json is not valid JSON: ${(err as Error).message}`);
        }
      },
    },
    {
      name: "TIME",
      description:
        "How long the migration took and why it stopped: wall, active and stopped time (by reason; `unknown` is a stop nobody recorded, never counted as work), per phase and round, work time by agent x outcome, tokens by agent and account label. `noData: true` means nothing was measured. Optional `round` scopes it to one round.",
      inputSchema: { type: "object", properties: { round: { type: "number" } }, additionalProperties: false },
      handler: (args) => json(timeReport(ctx.planDir, { round: typeof args.round === "number" ? args.round : undefined })),
    },
    {
      name: "COST",
      description:
        "What the migration cost: model (usage ledger) plus machine (worker task seconds x a price per kind of worker). `measuredUsd` = reported by the provider, `estimatedUsd` = tokens x the price table; machine seconds are measured, their price is the operator's figure. `totalUsd: null` = some part is unknown (`knownUsd` is then a floor); machine `price: \"not set\"` = time shown, no price; `\"not recorded\"` = the log has no worker task (an old log). Optional `by`: page | card | phase | role | worker | step.",
      inputSchema: {
        type: "object",
        properties: { by: { type: "string", enum: [...COST_BY] } },
        additionalProperties: false,
      },
      handler: (args) => {
        const r = costReport(ctx.planDir, {
          by: typeof args.by === "string" ? args.by : undefined,
          machinePrices: ctx.machinePrices?.(),
        });
        return "error" in r ? fail(r.error) : json(r);
      },
    },
    {
      name: "PLAN_STATUS",
      description:
        "The inventory: components settled vs remaining, pages awaiting content, plus the two run-level numbers — reuse (library vs written here) and human touches. `as-is` and `upgrade` are reported apart from settled, because 'we tolerated a difference' and 'we did it better' are the two lines a stakeholder asks about and both look identical to a visual diff.",
      inputSchema: NONE,
      handler: () =>
        planOrFail(ctx, (plan) => ({
          url: plan.url,
          target: plan.target.name,
          ...planProgress(plan),
          provenance: provenanceCounts(plan),
          touches: totalTouches(plan),
        })),
    },
    {
      name: "PLAN_BOARD",
      description:
        "Every sampled page in a lane (triage/backlog/building/review/done) with what blocks it, plus `shell` (globals, which block every page) and `no page` (components no sampled page uses). Lanes are DERIVED from the page's components, so a page cannot read as done while something it needs is missing.",
      inputSchema: {
        type: "object",
        properties: { candUrl: STR },
        additionalProperties: false,
      },
      handler: (args) =>
        planOrFail(ctx, (plan) => planBoard(plan, str(args, "candUrl") ?? ctx.candUrl)),
    },
    {
      name: "PAGE_WORKSHEET",
      description:
        "One page's components grouped by what to do about them (build | validate | upgrade | as-is | settled), each with a runnable command. `ready: true` means nothing is left to build or validate. Note that GLOBAL components (header, footer, nav) are not page members in the capture, so they never appear here — settle them first or a global fix reopens closed pages.",
      inputSchema: {
        type: "object",
        properties: { path: STR, candUrl: STR },
        required: ["path"],
        additionalProperties: false,
      },
      handler: (args) => {
        const path = str(args, "path");
        if (!path) return fail("path is required");
        const out = withPlan(ctx, (plan) =>
          pagePlan(plan, path, str(args, "candUrl") ?? ctx.candUrl, ctx.planDir),
        );
        if (out && typeof out === "object" && "missing" in out) return fail(String(out.missing));
        if (out === null) return fail(`the plan has no page at ${path}`);
        return json(out);
      },
    },
    {
      name: "RUN_LIST",
      description: "Saved parity runs, newest first: id, timestamp, report path.",
      inputSchema: {
        type: "object",
        properties: { limit: { type: "number" } },
        additionalProperties: false,
      },
      handler: (args) => {
        const limit = typeof args.limit === "number" ? args.limit : 20;
        return json(listRuns(ctx.output).slice(0, limit));
      },
    },
    {
      name: "RUN_REPORT",
      description:
        "One run's verdict, top issues and per-check results — the score with its receipts. Pass no id for the most recent run.",
      inputSchema: {
        type: "object",
        properties: { runId: STR },
        additionalProperties: false,
      },
      handler: (args) => {
        const id = str(args, "runId") ?? listRuns(ctx.output)[0]?.id;
        if (!id) return fail(`no runs found under ${ctx.output}`);
        // The hub serves this to people: an id with a path in it would read another migration's report.
        if (/[\\/]/.test(id)) return fail(`Run not found: ${id}`);
        try {
          const run = loadRun(ctx.output, id);
          return json({
            id: run.id,
            timestamp: run.timestamp,
            prodUrl: run.prodUrl,
            candUrl: run.candUrl,
            verdict: run.verdict,
            previousRun: run.previousRun ?? null,
            topIssues: run.topIssues,
            checks: run.checks.map((c) => ({
              name: c.name,
              status: c.status,
              severity: c.severity,
              summary: c.summary,
              issues: c.issues.length,
            })),
          });
        } catch (err) {
          return fail((err as Error).message);
        }
      },
    },
    {
      name: "SET_STATUS",
      description:
        "Flip a component's porting status: pending | partial | done | as-is | upgrade | skipped | vanished. `as-is` and `upgrade` mean 'stop opening work for this' and are the USER's call — an agent setting them itself is how a real gap disappears from view. `vanished` = was live at capture, gone from prod now — built and shipped disabled; requires `note` (\"<capture date>: <why>\").",
      inputSchema: {
        type: "object",
        properties: { name: STR, status: STR, note: STR },
        required: ["name", "status"],
        additionalProperties: false,
      },
      writes: true,
      handler: (args) => {
        const name = str(args, "name");
        const status = str(args, "status");
        if (!name || !status) return fail("name and status are required");
        const allowed = ["pending", "partial", "done", "as-is", "upgrade", "skipped", "vanished"];
        if (!allowed.includes(status)) {
          return fail(`invalid status "${status}". Use one of: ${allowed.join(", ")}`);
        }
        const note = str(args, "note") ?? undefined;
        try {
          return mutate(ctx, (plan) => {
            const before = new Map(plan.components.map((x) => [x, x.status]));
            const c = setComponentStatus(
              plan,
              name,
              status as Parameters<typeof setComponentStatus>[2],
              { note },
            );
            if (c)
              emitStatusChange(
                ctx.planDir,
                { kind: "component", name: c.name, from: before.get(c) ?? null, to: status },
                "mcp",
              );
            return c ? `${c.name} → ${status}` : null;
          });
        } catch (err) {
          return fail((err as Error).message);
        }
      },
    },
    {
      name: "SET_PAGE_STATUS",
      description:
        "Flip a page's readiness: pending (no route yet) | code (route + sections exist but the CMS has nothing published, so it renders empty — the most common real state) | done (code AND content) | skipped.",
      inputSchema: {
        type: "object",
        properties: { path: STR, status: STR },
        required: ["path", "status"],
        additionalProperties: false,
      },
      writes: true,
      handler: (args) => {
        const path = str(args, "path");
        const status = str(args, "status");
        if (!path || !status) return fail("path and status are required");
        const allowed = ["pending", "code", "done", "skipped"];
        if (!allowed.includes(status)) {
          return fail(`invalid status "${status}". Use one of: ${allowed.join(", ")}`);
        }
        return mutate(ctx, (plan) => {
          const before = new Map(plan.pages.map((x) => [x, x.status]));
          const p = setPageStatus(plan, path, status as Parameters<typeof setPageStatus>[2]);
          if (p)
            emitStatusChange(
              ctx.planDir,
              { kind: "page", name: p.path, from: before.get(p) ?? null, to: status },
              "mcp",
            );
          return p ? `${p.path} → ${status}` : null;
        });
      },
    },
    {
      name: "SET_PROVENANCE",
      description:
        "Record where a shipped component came from: `library` (reused from the shared target template) or `built` (written for this migration). Rollouts are priced on store N costing less than store N-1, and reuse is the only mechanism that delivers that.",
      inputSchema: {
        type: "object",
        properties: { name: STR, provenance: STR },
        required: ["name", "provenance"],
        additionalProperties: false,
      },
      writes: true,
      handler: (args) => {
        const name = str(args, "name");
        const provenance = str(args, "provenance");
        if (!name || (provenance !== "library" && provenance !== "built")) {
          return fail("name is required and provenance must be `library` or `built`");
        }
        return mutate(ctx, (plan) => {
          const c = setComponentProvenance(plan, name, provenance);
          return c ? `${c.name} → ${provenance}` : null;
        });
      },
    },
    {
      name: "TOUCH",
      description:
        "Count one occasion where a PERSON pointed at a defect the tooling did not surface. This is the metric that says whether the loop is converging — one real page took fourteen. Do not call it for the tool's own findings; padding it destroys the signal it carries.",
      inputSchema: {
        type: "object",
        properties: { page: STR },
        required: ["page"],
        additionalProperties: false,
      },
      writes: true,
      handler: (args) => {
        const page = str(args, "page");
        if (!page) return fail("page is required");
        return mutate(ctx, (plan) => {
          const n = recordTouch(plan, page);
          return `${page} → ${n} human touch(es); ${totalTouches(plan)} in this migration`;
        });
      },
    },
  ];
}
