import { readFileSync } from "node:fs";
import { join } from "node:path";
import { listRuns } from "../storage/fs.ts";
import { type MigrationPlan, loadPlan } from "./plan.ts";
import { type SiteIndex, loadSiteIndex } from "./site-index.ts";

/**
 * The coverage ledger (#770): what share of the migration surface a run ever compared. The score
 * says how close cand is on what was compared; this says what was not, so a 98 over three pages
 * stops reading the same as a 98 over the whole site.
 *
 * Derived on every read from files already on disk (plan, site index, `runs/*\/report.json`),
 * never stored: a stored ledger goes stale the moment a run lands, and a stale "covered" is the
 * exact lie this exists to prevent.
 *
 * - `covered`: one run captured the path on BOTH sides on EVERY viewport that run measured.
 * - `partial`: some run captured it, but only one side or only some viewports.
 * - `unseen`: no run captured it on either side.
 *
 * Sides are paired within a run, never across runs: prod from Monday and cand from Friday are two
 * halves of nothing.
 */

type CoverageState = "covered" | "partial" | "unseen";

export interface CoverageCounts {
  total: number;
  covered: number;
  partial: number;
  unseen: number;
}

interface CoverageRow {
  path: string;
  state: CoverageState;
  /** The run that gave the best state; absent when unseen. */
  run?: string;
}

export interface Coverage {
  /**
   * True when there is nothing to measure against (no plan pages, no site-index routes). The
   * counts are then all 0, which must read as "nothing compared", never as 100%.
   */
  inconclusive: boolean;
  /** Run reports read. */
  runs: number;
  /** The plan's pages: the work units. A template page counts as compared through any of its samples. */
  pages: CoverageCounts & { rows: CoverageRow[] };
  /** Every path the site-index crawl queued, literally. Null = no site index. */
  routes: (CoverageCounts & { unseenPaths: string[] }) | null;
  /** Plan components, through the pages they sit on. Null = no plan. */
  components: CoverageCounts | null;
}

/** The subset of a report.json this reads, raw: an older CLI's report must not throw here. */
export interface CoverageRun {
  id: string;
  prodUrl?: string;
  viewports?: string[];
  flowCaptures?: { side?: string; viewport?: string; pages?: { url?: string; status?: number }[] }[];
}

const RANK: Record<CoverageState, number> = { unseen: 0, partial: 1, covered: 2 };

/** `/a/`, `a` and `https://host/a` are one route; the query stays, it can select a different page. */
function normPath(p: string): string {
  try {
    const u = new URL(p, "http://x");
    return (u.pathname.replace(/\/+$/, "") || "/") + u.search;
  } catch {
    return p;
  }
}

const hostOf = (u: string | undefined) => {
  try {
    return u ? new URL(u).hostname : null;
  } catch {
    return null;
  }
};

/** Path -> best state any single run reached for it, and which run. */
function compared(runs: CoverageRun[]): Map<string, { state: CoverageState; run: string }> {
  const best = new Map<string, { state: CoverageState; run: string }>();
  for (const run of runs) {
    // path -> viewport -> sides. status 0 is a page that never answered: not a capture.
    const seen = new Map<string, Map<string, Set<string>>>();
    for (const f of run.flowCaptures ?? []) {
      if (!f.side || !f.viewport) continue;
      for (const pg of f.pages ?? []) {
        if (!pg.url || !(pg.status && pg.status > 0)) continue;
        const path = normPath(pg.url);
        const byVp = seen.get(path) ?? new Map<string, Set<string>>();
        seen.set(path, byVp);
        const sides = byVp.get(f.viewport) ?? new Set<string>();
        byVp.set(f.viewport, sides);
        sides.add(f.side);
      }
    }
    for (const [path, byVp] of seen) {
      const viewports = new Set([...(run.viewports ?? []), ...byVp.keys()]);
      const full = [...viewports].every((v) => {
        const s = byVp.get(v);
        return s?.has("prod") && s.has("cand");
      });
      const state: CoverageState = full ? "covered" : "partial";
      if (RANK[state] > RANK[best.get(path)?.state ?? "unseen"]) best.set(path, { state, run: run.id });
    }
  }
  return best;
}

const count = (states: CoverageState[]): CoverageCounts => ({
  total: states.length,
  covered: states.filter((s) => s === "covered").length,
  partial: states.filter((s) => s === "partial").length,
  unseen: states.filter((s) => s === "unseen").length,
});

export function coverageOf(plan: MigrationPlan | null, index: SiteIndex | null, runs: CoverageRun[]): Coverage {
  // runs/ is shared with other stores and single-site commands: only this store's prod counts.
  const prodHost = hostOf(plan?.url) ?? hostOf(index?.prod);
  const mine = prodHost ? runs.filter((r) => hostOf(r.prodUrl) === prodHost) : runs;
  const best = compared(mine);
  const lookup = (p: string) => best.get(normPath(p));

  const rows: CoverageRow[] = (plan?.pages ?? []).map((pg) => {
    let hit: { state: CoverageState; run: string } | undefined;
    for (const p of [pg.path, ...(pg.samples ?? [])]) {
      const h = lookup(p);
      if (h && RANK[h.state] > RANK[hit?.state ?? "unseen"]) hit = h;
    }
    return hit ? { path: pg.path, state: hit.state, run: hit.run } : { path: pg.path, state: "unseen" };
  });

  let routes: Coverage["routes"] = null;
  if (index) {
    const states = index.queue.map((p) => lookup(p)?.state ?? "unseen");
    routes = { ...count(states), unseenPaths: index.queue.filter((_, i) => states[i] === "unseen") };
  }

  let components: CoverageCounts | null = null;
  if (plan) {
    const byComponent = new Map<string, CoverageState>(plan.components.map((c) => [c.name, "unseen"]));
    plan.pages.forEach((pg, i) => {
      const s = rows[i]?.state ?? "unseen";
      for (const name of pg.components ?? []) {
        const cur = byComponent.get(name);
        if (cur !== undefined && RANK[s] > RANK[cur]) byComponent.set(name, s);
      }
    });
    components = count([...byComponent.values()]);
  }

  return {
    inconclusive: rows.length === 0 && (routes?.total ?? 0) === 0,
    runs: mine.length,
    pages: { ...count(rows.map((r) => r.state)), rows },
    routes,
    components,
  };
}

/** Read the inputs from `.parity/` and its output dir. Every report.json is parsed on each call. */
// ponytail: re-reads every run report per call; snapshot to .parity/coverage.json if the hub poll gets slow.
export function loadCoverage(dir: string, output = join(dir, "parity-output")): Coverage {
  const runs: CoverageRun[] = [];
  for (const { id, reportPath } of listRuns(output)) {
    try {
      runs.push({ ...(JSON.parse(readFileSync(reportPath, "utf8")) as CoverageRun), id });
    } catch {
      /* a run still being written, or a torn report: not a capture */
    }
  }
  return coverageOf(loadPlan(dir), loadSiteIndex(dir), runs);
}
