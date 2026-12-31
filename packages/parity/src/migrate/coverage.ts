import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { emitEvent } from "../events.ts";
import { readEvents } from "../halts.ts";
import { discoverRuns } from "../storage/fs.ts";
import { type MigrationPlan, loadPlan } from "./plan.ts";
import { type SiteIndex, loadSiteIndex } from "./site-index.ts";

/**
 * The coverage ledger (#770): what share of the migration surface a run ever compared. The score
 * says how close cand is on what was compared; this says what was not, so a 98 over three pages
 * stops reading the same as a 98 over the whole site.
 *
 * Derived on every read from files already on disk (plan, site index, every run report
 * `discoverRuns` finds under `<output>/runs` and `.parity/runs`),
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

/**
 * What a `partial` row is missing, from the run that came closest: `side` = the only side that run
 * captured (the other never answered or was never asked); `viewports` = viewports that run measured
 * without both sides. An `unseen` row has no gap: it was never compared at all.
 */
export interface CoverageGap {
  side?: "prod" | "cand";
  viewports?: string[];
}

/** An owner (or delegated) decision that an uncovered page does not block go-live (#810). */
export interface CoverageWaiver {
  why: string;
  delegated: boolean;
  date?: string;
  by?: string;
}

export interface CoverageRow {
  path: string;
  state: CoverageState;
  /** The run that gave the best state; absent when unseen. */
  run?: string;
  gap?: CoverageGap;
  /** Set only on a row that is NOT covered: a waiver never turns a page into a covered one. */
  waived?: CoverageWaiver;
}

export interface Coverage {
  /**
   * True when there is nothing to measure against (no plan pages, no site-index routes) or nothing
   * measured (no run report of this store's prod was read). Either way it must read as "nothing
   * compared", never as 100% and never as a list of pages "never compared" by runs nobody found.
   */
  inconclusive: boolean;
  /** Run reports read (this store's prod host only). The sum of `sources`. */
  runs: number;
  /**
   * Where those reports came from, one entry per `runs/` directory searched, including the ones
   * that held none: a count without its place reads the same whether the walk found everything
   * or looked in the wrong directory.
   */
  sources: { root: string; reports: number }[];
  /**
   * The plan's pages: the work units. A template page counts as compared through any of its samples.
   * `waived` rows are counted there and NOT in `partial` / `unseen`, so the four add up to `total`:
   * a waived page is neither covered nor blocking, and must not be counted as either.
   */
  pages: CoverageCounts & { waived: number; rows: CoverageRow[] };
  /** Every path the site-index crawl queued, literally. Null = no site index. */
  routes: (CoverageCounts & { unseenPaths: string[] }) | null;
  /** Plan components, through the pages they sit on. Null = no plan. */
  components: CoverageCounts | null;
}

/** The subset of a report.json this reads, raw: an older CLI's report must not throw here. */
type RawPage = { url?: string; status?: number; viewport?: string };
export interface CoverageRun {
  id: string;
  /** The `runs/` directory the report was found under. */
  root?: string;
  prodUrl?: string;
  /** Single-site reports (`sweep`, `e2e`): the one site measured, instead of prodUrl/candUrl. */
  url?: string;
  viewports?: string[];
  flowCaptures?: { side?: string; viewport?: string; pages?: RawPage[] }[];
  /** Single-site reports: every page captured, the crawl's included (they are not in flowCaptures). */
  pages?: RawPage[];
  /** A `--golden` run: the recording it read prod from (`measuredThisProd`). */
  golden?: { dir?: string };
  /**
   * The measurement run's page-by-page pairing — where a `--pages` run records each plan page it
   * compared, per viewport. Plan pages measured this way never appear in `flowCaptures` (those are
   * the homepage/plp/pdp flows), so ignoring this field reported pages measured on both sides in
   * every round as "never compared".
   */
  pagePairs?: {
    viewport?: string;
    requested?: { prod?: string; cand?: string };
    measured?: { prod?: string | null; cand?: string | null };
    match?: boolean;
  }[];
}

/**
 * A sweep / e2e report measured ONE site: it files every capture under `cand` by convention and has
 * `url` where a paired run has `prodUrl`. Read literally it would pair with nothing and be dropped
 * by the host filter; read as "cand" it would pass as the candidate's half. It is that site's half,
 * so it becomes a run against `url` whose captures are all `prod`: the host filter keeps it only
 * when `url` IS this store's prod, and with one side it can reach `partial`, never `covered`.
 */
function asPaired(r: CoverageRun): CoverageRun {
  if (r.prodUrl || !r.url) return r;
  const caps = [...(r.flowCaptures ?? []), ...(r.pages ?? []).map((p) => ({ viewport: p.viewport, pages: [p] }))];
  return { ...r, prodUrl: r.url, flowCaptures: caps.map((f) => ({ ...f, side: "prod" })) };
}

const RANK: Record<CoverageState, number> = { unseen: 0, partial: 1, covered: 2 };

/** `/a/`, `a` and `https://host/a` are one route; the query stays, it can select a different page. */
export function normPath(p: string): string {
  try {
    const u = new URL(p, "http://x");
    return (u.pathname.replace(/\/+$/, "") || "/") + u.search;
  } catch {
    return p;
  }
}

export const hostOf = (u: string | undefined) => {
  try {
    return u ? new URL(u).hostname : null;
  } catch {
    return null;
  }
};

const real = (p: string) => {
  try {
    return realpathSync(p);
  } catch {
    return resolve(p);
  }
};

/**
 * Which runs measured this store's production: the one rule of page scores, coverage and the site score, so a page
 * the run loop scored is never "unseen" in coverage nor missing from the score of record. A run against prod's host,
 * or against no known one (nothing to tell a reference run from a real one). Or a `--golden` run whose recording is
 * the one this migration installed as its reference (`state.golden`, `installGolden`): `report.prodUrl` is the
 * recording's `meta.prodUrl`, and that host can differ from the plan's. Its directory and the host that pointer
 * recorded; any other recording is judged by the plan's host like every run, so a run against another site never
 * counts.
 */
export function measuredThisProd(dir: string, prodHost: string | null): (r: { prodUrl?: unknown; golden?: { dir?: unknown } }) => boolean {
  let g: { path?: unknown; prodUrl?: unknown } | undefined;
  try {
    g = JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"))?.golden;
  } catch {
    /* no state: no recording of its own */
  }
  const host = typeof g?.prodUrl === "string" ? hostOf(g.prodUrl) : null;
  const at = host && typeof g?.path === "string" ? real(resolve(dir, g.path)) : null;
  return (r) => {
    const runHost = typeof r.prodUrl === "string" ? hostOf(r.prodUrl) : null;
    if (!prodHost || runHost === prodHost) return true;
    return !!at && typeof r.golden?.dir === "string" && real(r.golden.dir) === at && runHost === host;
  };
}

type Hit = { state: CoverageState; run: string; gap?: CoverageGap };

/** Path -> best state any single run reached for it, which run, and (partial) what it lacked. */
export function compared(runs: CoverageRun[]): Map<string, Hit> {
  const best = new Map<string, Hit>();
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
    for (const pair of run.pagePairs ?? []) {
      const req = pair.requested?.prod;
      if (!req || !pair.viewport) continue;
      const path = normPath(req);
      const byVp = seen.get(path) ?? new Map<string, Set<string>>();
      seen.set(path, byVp);
      const sides = byVp.get(pair.viewport) ?? new Set<string>();
      byVp.set(pair.viewport, sides);
      if (pair.measured?.prod) sides.add("prod");
      // `match: false` = the candidate answered with a different page (a redirect, a 404 route): the
      // pair was not a comparison of this page, so the cand half does not count.
      if (pair.measured?.cand && pair.match !== false) sides.add("cand");
    }
    for (const [path, byVp] of seen) {
      const viewports = new Set([...(run.viewports ?? []), ...byVp.keys()]);
      const short = [...viewports].filter((v) => {
        const s = byVp.get(v);
        return !(s?.has("prod") && s.has("cand"));
      });
      const state: CoverageState = short.length ? "partial" : "covered";
      if (RANK[state] <= RANK[best.get(path)?.state ?? "unseen"]) continue;
      if (state === "covered") {
        best.set(path, { state, run: run.id });
        continue;
      }
      const sides = new Set([...byVp.values()].flatMap((s) => [...s]));
      const only = sides.size === 1 ? ([...sides][0] as "prod" | "cand") : undefined;
      best.set(path, { state, run: run.id, gap: only ? { side: only } : { viewports: short } });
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

/** What coverage reads of a plan: standalone QA builds one from the intake's pages. */
export type CoveragePlan = Pick<MigrationPlan, "url" | "pages" | "components">;

export function coverageOf(
  plan: CoveragePlan | null,
  index: SiteIndex | null,
  runs: CoverageRun[],
  waivers: Map<string, CoverageWaiver> = new Map(),
  /** `measuredThisProd`; without it, prod's host alone. */
  onProd?: (r: CoverageRun) => boolean,
): Coverage {
  // runs/ is shared with other stores and single-site commands: only this store's prod counts.
  const prodHost = hostOf(plan?.url) ?? hostOf(index?.prod);
  const paired = runs.map(asPaired);
  const mine = paired.filter(onProd ?? ((r) => !prodHost || hostOf(r.prodUrl) === prodHost));
  const best = compared(mine);
  const lookup = (p: string) => best.get(normPath(p));

  const rows: CoverageRow[] = (plan?.pages ?? []).map((pg) => {
    let hit: Hit | undefined;
    for (const p of [pg.path, ...(pg.samples ?? [])]) {
      const h = lookup(p);
      if (h && RANK[h.state] > RANK[hit?.state ?? "unseen"]) hit = h;
    }
    const row: CoverageRow = hit ? { path: pg.path, state: hit.state, run: hit.run } : { path: pg.path, state: "unseen" };
    if (hit?.gap) row.gap = hit.gap;
    const w = waivers.get(normPath(pg.path));
    if (w && row.state !== "covered") row.waived = w;
    return row;
  });
  const open = rows.filter((r) => !r.waived);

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

  const sources = new Map<string, number>();
  for (const r of mine) if (r.root) sources.set(r.root, (sources.get(r.root) ?? 0) + 1);
  return {
    inconclusive: (rows.length === 0 && (routes?.total ?? 0) === 0) || mine.length === 0,
    runs: mine.length,
    sources: [...sources].map(([root, reports]) => ({ root, reports })),
    pages: { ...count(open.map((r) => r.state)), total: rows.length, waived: rows.length - open.length, rows },
    routes,
    components,
  };
}

/** Read the inputs from `.parity/` and its output dir. Every report.json is parsed on each call. */
// ponytail: re-reads every run report per call; snapshot to .parity/coverage.json if the hub poll gets slow.
export function loadCoverage(
  dir: string,
  output = join(dir, "parity-output"),
  plan?: CoveragePlan,
  /** Standalone QA: only this QA's runs (its prod AND its candidate), not just any run of the prod host. */
  keep?: (r: CoverageRun) => boolean,
): Coverage {
  const runs: CoverageRun[] = [];
  // No verdict is no reason to skip: a run killed before its verdict still captured what it captured.
  for (const { id, reportPath, root } of discoverRuns(dir, output)) {
    try {
      const r = { ...(JSON.parse(readFileSync(reportPath, "utf8")) as CoverageRun), id, root };
      if (!keep || keep(r)) runs.push(r);
    } catch {
      /* a run still being written, or a torn report: not a capture */
    }
  }
  const p = plan ?? loadPlan(dir);
  const index = loadSiteIndex(dir);
  const onProd = measuredThisProd(dir, hostOf(p?.url) ?? hostOf(index?.prod));
  const c = coverageOf(p, index, runs, coverageWaivers(dir), onProd);
  // Every root searched, in search order, the empty ones included (see `Coverage.sources`).
  const found = new Map(c.sources.map((s) => [s.root, s.reports]));
  c.sources = [join(output, "runs"), join(dir, "runs")].map((root) => ({ root, reports: found.get(root) ?? 0 }));
  return c;
}

const shown = (p: string) => {
  const r = relative(process.cwd(), p);
  return r && !r.startsWith("..") ? r : p;
};

/** `51 under .parity/runs, 2 under parity-output/runs` — the places a coverage count came from. */
export const sourcesText = (c: Pick<Coverage, "sources">, under = "under", all = false) =>
  c.sources
    .filter((s) => all || s.reports)
    .map((s) => `${s.reports} ${under} ${shown(s.root)}`)
    .join(", ");

// biome-ignore lint/suspicious/noExplicitAny: migration.json has no schema type, only the SKILL.md jsonc
type State = Record<string, any>;
function readState(dir: string): State | null {
  try {
    return JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"));
  } catch {
    return null;
  }
}

/**
 * Waivers from BOTH `state.decisions` and the `decision` events. The event is the durable copy: the
 * orchestrator rewrites migration.json whole once per dispatch cycle from what it holds in context,
 * so a waiver the cockpit wrote a minute earlier can vanish from the state file, and a waiver that
 * silently disappears turns back into a blocker nobody can explain. Later entries win.
 */
export function coverageWaivers(dir: string): Map<string, CoverageWaiver> {
  const out = new Map<string, CoverageWaiver>();
  const state = readState(dir);
  const decisions: State[] = Array.isArray(state?.decisions) ? state.decisions : [];
  for (const d of [...decisions, ...readEvents(dir).filter((e) => e.type === "decision")]) {
    if (d?.surface !== "coverage" || d.decision !== "waive" || typeof d.page !== "string" || typeof d.why !== "string")
      continue;
    out.set(normPath(d.page), {
      why: d.why,
      delegated: d.delegated === true,
      date: typeof d.date === "string" ? d.date : undefined,
      by: typeof d.by === "string" ? d.by : undefined,
    });
  }
  return out;
}

/**
 * `parity coverage waive` and the cockpit's waive action: one plan page stops blocking go-live,
 * with a written reason, recorded exactly like a delegated `as-is` (AGENTS.md): a `decision` event
 * plus a `state.decisions` entry. `delegated` = an agent is waiving, which it may only do when the
 * owner granted `autonomy.decisions: "delegated"` in the run contract. Refused here, not left to the
 * prompt: an agent waiving its own uncovered pages is the "high score over a thin sample" this gate
 * exists to stop.
 */
export function waiveCoverage(
  dir: string,
  page: string,
  opts: { why: string; delegated: boolean; by: string; now?: Date },
): CoverageWaiver & { page: string } {
  const why = opts.why.trim();
  if (!why) throw new Error("a reason is required to waive a page (--reason)");
  const row = loadPlan(dir)?.pages.find((p) => normPath(p.path) === normPath(page));
  if (!row) throw new Error(`no plan page "${page}"`);
  const state = readState(dir);
  if (opts.delegated && state?.autonomy?.decisions !== "delegated")
    throw new Error(
      'refused: an agent may waive coverage only when the run contract delegated decisions (autonomy.decisions: "delegated"); park it for the owner instead',
    );
  const date = (opts.now ?? new Date()).toISOString().slice(0, 10);
  const entry = {
    date,
    surface: "coverage",
    decision: "waive",
    page: row.path,
    why,
    delegated: opts.delegated,
    reversible: true,
    by: opts.by,
  };
  emitEvent(dir, "decision", entry);
  if (state) {
    state.decisions = [...(Array.isArray(state.decisions) ? state.decisions : []), entry];
    writeFileSync(join(dir, "migration.json"), `${JSON.stringify(state, null, 2)}\n`);
  }
  return { page: row.path, why, delegated: opts.delegated, date, by: opts.by };
}
