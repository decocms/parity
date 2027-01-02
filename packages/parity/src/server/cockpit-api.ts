import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  type MigrationPlan,
  disposition,
  loadPlan,
  pagePlan,
  planBoard,
  planProgress,
  provenanceCounts,
  totalTouches,
} from "../migrate/plan.ts";
import { queueOf } from "../hub/queue-overlay.ts";
import { isMeasured, planRows } from "../migrate/progress.ts";
import { discoverRuns, loadRunDir } from "../storage/fs.ts";

/**
 * The cockpit's read API, with no HTTP attached.
 *
 * Everything here is a projection of artifacts already on disk — the plan, the
 * saved runs, the bench results. Nothing is computed that a CLI command does not
 * already compute, and the lane rules in particular stay in `plan.ts` where they
 * are DERIVED from each page's components. A UI that reimplemented them would be
 * a second definition of "done", and the two would disagree on the first round.
 *
 * Split from the server so every route is unit-testable without binding a port.
 */

export interface CockpitContext {
  /** Directory holding `migration-plan.json` and `migration.json`. */
  planDir: string;
  /** Directory holding `runs/`. */
  output: string;
  /** Directory holding `bench-*.json` written by `parity bench`. */
  benchDir: string;
  /** Candidate base URL, for the side-by-side panes and runnable commands. */
  candUrl?: string;
  /** Production base URL, for the side-by-side panes. */
  prodUrl?: string;
}

export interface ApiResponse {
  status: number;
  body: unknown;
}

const notFound = (what: string): ApiResponse => ({ status: 404, body: { error: what } });

function readJson(path: string): unknown | null {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
}

function withPlan(ctx: CockpitContext): MigrationPlan | null {
  return loadPlan(ctx.planDir);
}

/** Bench results on disk, newest first, summarised for the list view. */
export function listBenchResults(benchDir: string): Array<{
  file: string;
  component: string;
  viewport: string;
  clean: boolean;
  deltas: number;
  motionFindings: number;
}> {
  if (!existsSync(benchDir)) return [];
  let files: string[];
  try {
    files = readdirSync(benchDir).filter((f) => f.startsWith("bench-") && f.endsWith(".json"));
  } catch {
    return [];
  }
  const out = [];
  for (const file of files) {
    const raw = readJson(join(benchDir, file)) as
      | {
          component?: string;
          viewport?: string;
          clean?: boolean;
          geometry?: { deltas?: unknown[] };
          motion?: { findings?: unknown[] } | null;
        }
      | null;
    if (!raw?.component) continue;
    out.push({
      file,
      component: raw.component,
      viewport: raw.viewport ?? "?",
      clean: Boolean(raw.clean),
      deltas: raw.geometry?.deltas?.length ?? 0,
      motionFindings: raw.motion?.findings?.length ?? 0,
    });
  }
  // Dirty first: a clean component is not what anyone opened the cockpit for.
  return out.sort(
    (a, b) => Number(a.clean) - Number(b.clean) || b.deltas - a.deltas || a.component.localeCompare(b.component),
  );
}

/**
 * Resolve one API path. Returns null when the path is not an API route, so the
 * caller can fall through to static/proxy handling.
 */
export function cockpitApi(
  path: string,
  params: URLSearchParams,
  ctx: CockpitContext,
): ApiResponse | null {
  switch (path) {
    case "/api/context":
      return {
        status: 200,
        body: {
          planDir: ctx.planDir,
          output: ctx.output,
          benchDir: ctx.benchDir,
          prodUrl: ctx.prodUrl ?? null,
          candUrl: ctx.candUrl ?? null,
          // Told to the UI rather than inferred by it: an empty board and an
          // absent plan look identical from the client, and the second one has
          // a different thing to say.
          hasPlan: existsSync(join(ctx.planDir, "migration-plan.json")),
        },
      };

    case "/api/state": {
      const state = readJson(join(ctx.planDir, "migration.json")) as { queue?: unknown } | null;
      return state
        ? { status: 200, body: Array.isArray(state.queue) ? { ...state, queue: queueOf(ctx.planDir, state) } : state }
        : notFound("no migration.json — no migration has been started here");
    }

    case "/api/plan": {
      const plan = withPlan(ctx);
      if (!plan) return notFound("no migration-plan.json — run `parity migrate --url <prod>` first");
      return {
        status: 200,
        body: {
          url: plan.url,
          target: plan.target.name,
          source: plan.source,
          ...planProgress(plan),
          provenance: provenanceCounts(plan),
          touches: totalTouches(plan),
        },
      };
    }

    case "/api/board": {
      const plan = withPlan(ctx);
      if (!plan) return notFound("no migration-plan.json");
      return { status: 200, body: planBoard(plan, params.get("candUrl") ?? ctx.candUrl) };
    }

    case "/api/page": {
      const plan = withPlan(ctx);
      if (!plan) return notFound("no migration-plan.json");
      const pagePath = params.get("path");
      if (!pagePath) return { status: 400, body: { error: "missing ?path=" } };
      const sheet = pagePlan(plan, pagePath, params.get("candUrl") ?? ctx.candUrl, ctx.planDir);
      return sheet ? { status: 200, body: sheet } : notFound(`the plan has no page at ${pagePath}`);
    }

    // The whole library, for the overview's coverage and the board's cards.
    case "/api/components": {
      const plan = withPlan(ctx);
      const inUse = new Map((plan ? planRows(plan) : []).map((r) => [r.name, r.inUse]));
      return {
        status: 200,
        body: (plan?.components ?? []).map((c) => ({
          name: c.name,
          scope: c.scope === "global" ? "global" : "page",
          origin: c.origin ?? null,
          status: c.status ?? null,
          disposition: disposition(c),
          // What a click on the page is resolved against: the section type the page declares
          // (`data-section`), the captured selector, and where the component appears.
          liveType: c.liveType ?? null,
          verdict: c.verified?.verdict ?? null,
          verifiedAt: c.verified?.at ?? null,
          // What the verdict is worth: read on the component, or said of a pull request; and why, in its own words.
          measured: isMeasured(c.verified),
          diffPct: c.verified?.diffPct ?? null,
          verdictNote: c.verified?.note ?? null,
          inUse: inUse.get(c.name) ?? false,
          // Pages the whole-site crawl saw it on; null = the crawler has not reported.
          reach: c.reach ?? null,
          selector: c.reference?.selector ?? c.selector ?? null,
          pages: (plan?.pages ?? []).filter((p) => p.components?.includes(c.name)).map((p) => p.path),
        })),
      };
    }

    case "/api/runs":
      // Same discovery as readiness and coverage: a `run:<id>` link they emit must resolve here.
      return { status: 200, body: discoverRuns(ctx.planDir, ctx.output).slice(0, 30) };

    case "/api/run": {
      const runs = discoverRuns(ctx.planDir, ctx.output);
      const id = params.get("id") ?? runs[0]?.id;
      const hit = runs.find((r) => r.id === id);
      if (!id || !hit) return notFound(id ? `run not found: ${id}` : "no runs found");
      try {
        const run = loadRunDir(dirname(hit.reportPath), id);
        return {
          status: 200,
          body: {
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
          },
        };
      } catch (err) {
        return notFound((err as Error).message);
      }
    }

    case "/api/bench":
      return { status: 200, body: listBenchResults(ctx.benchDir) };

    case "/api/bench/result": {
      const file = params.get("file");
      if (!file) return { status: 400, body: { error: "missing ?file=" } };
      // Path traversal guard: the query decides WHICH bench result, never which
      // directory. `../../etc/passwd` in a query string on a localhost server is
      // still a file read, and the server is pointed at a client's repo.
      if (file.includes("/") || file.includes("\\") || !/^bench-[\w.-]+\.json$/.test(file)) {
        return { status: 400, body: { error: "bad file name" } };
      }
      const raw = readJson(join(ctx.benchDir, file));
      return raw ? { status: 200, body: raw } : notFound(`no bench result ${file}`);
    }

    default:
      return null;
  }
}
