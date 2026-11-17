#!/usr/bin/env bun
/**
 * The cockpit READ API — a thin, local projection of a migration's artifacts on
 * disk (`migration-plan.json`, `migration.json`, `bench-*.json`) into the JSON
 * the panel reads. It reuses parity's own `plan.ts` derivations (planBoard /
 * pagePlan), so the board here can never disagree with what the CLI computes.
 *
 * This is the same surface the shipped `parity cockpit` command exposes (PR
 * #370); it lives here as a standalone server so the panel can reflect a REAL
 * migration live on this branch, without building the full CLI.
 *
 *   PARITY_DIR=<repo>/.parity PROD_URL=... CAND_URL=... PORT=7799 bun server/read-api.ts
 */
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { loadPlan, pagePlan, planBoard } from "../../parity/src/migrate/plan.ts";

const DIR = resolve(process.env.PARITY_DIR ?? ".parity");
const OUTPUT = resolve(process.env.PARITY_OUTPUT ?? "./parity-output");
const BENCH = resolve(process.env.PARITY_BENCH ?? join(OUTPUT, "bench"));
const CAND_URL = process.env.CAND_URL || undefined;
const PORT = Number(process.env.PORT ?? 7799);

/** migration.json — phase/stage/round/target + the prod URL. */
function loadMigration(): Record<string, unknown> | null {
  const f = join(DIR, "migration.json");
  if (!existsSync(f)) return null;
  try {
    return JSON.parse(readFileSync(f, "utf8"));
  } catch {
    return null;
  }
}

function prodUrl(): string | undefined {
  const m = loadMigration();
  const src = (m?.source as { prodUrl?: string } | undefined)?.prodUrl;
  const plan = loadPlan(DIR);
  return src ?? plan?.url ?? undefined;
}

/** Disposition of a plan component — mirrors plan.ts so the library view agrees
 *  with the board on what "done" means. settled = verified, skipped or vanished. */
function dispositionOf(c: {
  status?: string;
  verified?: boolean;
  reference?: unknown;
}): "build" | "validate" | "upgrade" | "as-is" | "settled" {
  if (c.status === "pending" || c.status === "partial") return "build";
  if (c.status === "skipped" || c.status === "vanished") return "settled";
  if (c.status === "as-is") return "as-is";
  if (c.verified) return "settled";
  if (c.status === "upgrade") return c.reference ? "validate" : "upgrade";
  return "validate";
}

/** bench-*.json in the bench dir → one list item each (empty when none ran). */
function benchList(): { file: string; component: string; viewport: string; clean: boolean }[] {
  if (!existsSync(BENCH)) return [];
  const out: { file: string; component: string; viewport: string; clean: boolean }[] = [];
  for (const file of readdirSync(BENCH)) {
    if (!/^bench-.*\.json$/.test(file)) continue;
    try {
      const j = JSON.parse(readFileSync(join(BENCH, file), "utf8"));
      const deltas = j.geometry?.deltas?.length ?? 0;
      out.push({
        file,
        component: j.component ?? file.replace(/^bench-|\.json$/g, ""),
        viewport: j.viewport ?? "desktop",
        clean: deltas === 0,
      });
    } catch {
      /* skip unreadable */
    }
  }
  return out;
}

function json(res: ServerResponse, status: number, body: unknown) {
  res.statusCode = status;
  res.setHeader("content-type", "application/json; charset=utf-8");
  res.setHeader("access-control-allow-origin", "*");
  res.setHeader("cache-control", "no-store");
  res.end(JSON.stringify(body));
}

const server = createServer((req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url ?? "/", "http://placeholder");
  const path = url.pathname;

  if (req.method === "OPTIONS") {
    res.statusCode = 204;
    res.setHeader("access-control-allow-origin", "*");
    return res.end();
  }

  // The prod/cand URLs + whether a plan exists yet (drives the panel's compare
  // panes and its "starting vs ready" state).
  if (path === "/api/context") {
    const plan = loadPlan(DIR);
    const prod = prodUrl();
    return json(res, 200, { prodUrl: prod ?? null, candUrl: CAND_URL ?? null, hasPlan: Boolean(plan) });
  }

  // The migration's live phase/stage/round/target, straight from migration.json.
  if (path === "/api/state") {
    const m = loadMigration();
    if (!m) return json(res, 200, null);
    return json(res, 200, {
      phase: m.phase,
      stage: m.stage,
      round: m.round,
      target: { name: (m.target as { name?: string } | undefined)?.name },
    });
  }

  // The kanban: pages in lanes, plus the shell + unassigned strips.
  if (path === "/api/board") {
    const plan = loadPlan(DIR);
    if (!plan) return json(res, 200, { url: "", columns: {}, shell: [], unassigned: [] });
    const board = planBoard(plan, CAND_URL);
    return json(res, 200, board);
  }

  // One page's worksheet: its components with disposition/status/selector.
  if (path === "/api/page") {
    const p = url.searchParams.get("path");
    const plan = loadPlan(DIR);
    if (!p || !plan) return json(res, 404, { error: "no plan / path" });
    const page = pagePlan(plan, p, CAND_URL);
    if (!page) return json(res, 404, { error: "no such page" });
    // Map to what the panel expects: scope narrowed, only the fields it reads.
    const tasks =
      page.tasks?.map((t) => ({
        name: t.name,
        disposition: t.disposition,
        status: t.status,
        scope: t.scope === "global" ? "global" : "page",
        selector: t.selector,
      })) ?? null;
    return json(res, 200, { path: page.path, kind: page.kind, tasks });
  }

  // The whole component library: every component in the plan with its scope +
  // disposition — for the Overview's "component library" coverage.
  if (path === "/api/components") {
    const plan = loadPlan(DIR);
    if (!plan) return json(res, 200, []);
    const comps = (plan.components ?? []).map(
      (c: { name: string; scope?: string; status?: string; origin?: string; verified?: boolean; reference?: unknown }) => ({
        name: c.name,
        scope: c.scope === "global" ? "global" : "page",
        origin: c.origin ?? null,
        status: c.status ?? null,
        disposition: dispositionOf(c),
      }),
    );
    return json(res, 200, comps);
  }

  // The bench list + a single bench result (empty until `parity bench` runs).
  if (path === "/api/bench") return json(res, 200, benchList());
  if (path === "/api/bench/result") {
    const file = url.searchParams.get("file") ?? "";
    if (!/^bench-[\w.-]+\.json$/.test(file)) return json(res, 400, { error: "bad file" });
    const f = join(BENCH, file);
    if (!existsSync(f)) return json(res, 404, { error: "not found" });
    try {
      return json(res, 200, JSON.parse(readFileSync(f, "utf8")));
    } catch {
      return json(res, 500, { error: "unreadable" });
    }
  }

  json(res, 404, { error: `no route ${path}` });
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`  cockpit read-api → http://127.0.0.1:${PORT}`);
  console.log(`  plan   ${join(DIR, "migration-plan.json")}`);
  console.log(`  prod   ${prodUrl() ?? "(none)"}`);
  console.log(`  cand   ${CAND_URL ?? "(none)"}`);
});
