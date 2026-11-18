import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import chalk from "chalk";
import * as cheerio from "cheerio";
import type { Browser } from "playwright";
import { resolveSitemapUrls } from "../diff/sitemap.ts";
import { launchBrowser } from "../engine/browser.ts";
import { loadGolden } from "../engine/golden.ts";
import { classifyPath } from "../engine/sitemap-discover.ts";
import {
  type MigrationPlan,
  type PlanComponent,
  type PlanPage,
  loadPlan,
  savePlan,
  setComponentVerified,
} from "../migrate/plan.ts";
import { getPackageVersion } from "../util/version.ts";
import {
  type CompareArgs,
  type HeatmapVerdict,
  type HeatmapViewportResult,
  aggregateVerdict,
  compareViewportSafely,
  parseViewports,
} from "./heatmap.ts";

/**
 * `parity plan audit` — measure each inventory component on both sides and record the verdict.
 *
 * Not a new diff: it points the heatmap engine at one element per component and writes the answer
 * through `setComponentVerified`, the same door `parity plan verify` uses. What this file adds is
 * only the choices a person would make by hand — which components, on which page, found how.
 *
 * Two rules from the heatmap carry over unchanged. A component that could not be located or read
 * on a side is `inconclusive`, never `differs` (the instrument failed, not the candidate) and never
 * `identical` (nothing was compared). And a render-strategy difference is not a defect: the heatmap
 * already downgrades what prod cannot reproduce on its own.
 */

export type AuditOrder = "never-verified" | "touched" | "rotation";
const ORDERS: AuditOrder[] = ["never-verified", "touched", "rotation"];

export interface AuditOptions {
  prod: string;
  cand: string;
  dir: string;
  limit?: number;
  only?: string[];
  order?: string;
  touched?: string[];
  viewports: string;
  parallel?: number;
  maxMinutes?: number;
  resume?: boolean;
  wait?: string;
  /** Upper bound on prod pages scanned (plan + golden + sitemap sample) to find where edge-less components render (default 40). */
  scanPages?: number;
  /** A `parity record` directory: its prod pages join the scan. */
  golden?: string;
  outDir?: string;
  json?: boolean;
}

export interface AuditTarget {
  component: PlanComponent;
  page: PlanPage;
  /** CSS selector on prod / cand. */
  prodSelector: string;
  candSelector: string;
}

export interface AuditRow {
  name: string;
  verdict: HeatmapVerdict;
  page: string;
  viewport: string;
  diffPct: number | null;
  reason?: string;
  evidence: string[];
  seconds: number;
}

/**
 * The deco runtime keys a section by its path in the site, rooted at `site/` (confirmed on prod:
 * `site/sections/Redesign/Header.tsx`). Only `sections/` files get a `data-manifest-key`; a plain
 * component, loader or util returns null and cannot be found by key. The path may be source
 * (`sections/X.tsx`) or target (`src/sections/X.tsx`): everything before `sections/` is dropped.
 */
export function deriveLiveType(file: string | null | undefined): string | null {
  const m = /(?:^|\/)(sections\/.+\.[jt]sx?)$/.exec((file ?? "").replace(/\\/g, "/"));
  return m ? `site/${m[1]}` : null;
}

/**
 * Give selector-less rows without a declared type the key their file implies, labelled as derived.
 * Never touches a row that already has a type or a selector (a captured selector is evidence, a
 * derived key is a guess), so decisions on the plan survive. Returns the rows it changed.
 */
export function applyDerivedLiveTypes(plan: MigrationPlan): string[] {
  const changed: string[] = [];
  for (const c of plan.components) {
    if (c.liveType || c.selector) continue;
    const k = deriveLiveType(c.file);
    if (!k) continue;
    c.liveType = k;
    c.liveTypeSource = "derived-from-file";
    changed.push(c.name);
  }
  return changed;
}

/**
 * For rows with no key of their own: the nearest section that (transitively) imports their file,
 * from `source-project.json` imports. `imports` maps repo-relative file -> files it imports.
 */
export function findParents(
  plan: MigrationPlan,
  imports: Record<string, string[]>,
): Map<string, string> {
  const importers = new Map<string, string[]>();
  for (const [f, deps] of Object.entries(imports))
    for (const d of deps) importers.set(d, [...(importers.get(d) ?? []), f]);
  const sectionByFile = new Map<string, PlanComponent>();
  for (const c of plan.components) if (c.file && c.liveType) sectionByFile.set(c.file, c);
  const out = new Map<string, string>();
  for (const c of plan.components) {
    if (c.liveType || c.selector || !c.file) continue;
    const seen = new Set([c.file]);
    let layer = [c.file];
    while (layer.length && !out.has(c.name)) {
      layer = layer.flatMap((f) => importers.get(f) ?? []).filter((f) => !seen.has(f));
      for (const f of layer) seen.add(f);
      const hit = layer.map((f) => sectionByFile.get(f)).find(Boolean);
      if (hit) out.set(c.name, hit.name);
    }
  }
  return out;
}

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, "");
const quote = (v: string) => `[data-manifest-key="${v.replace(/["\\]/g, "\\$&")}"]`;

/**
 * Where the same component answers on BOTH sides. The plan's own `selector` is an id the page
 * generated (`#3717689516-0`) and it changes per render, so a declared section type is located by
 * the stable `data-manifest-key` both stacks emit; the captured selector is the fallback for
 * heuristic rows, which will usually come back "not found on cand" rather than guess.
 */
export function locate(c: PlanComponent): { prod: string; cand: string } | null {
  const refSel = c.reference?.selector;
  if (c.liveType) {
    const sel = quote(c.liveType);
    return { prod: refSel || sel, cand: sel };
  }
  const sel = refSel || c.selector;
  return sel ? { prod: sel, cand: c.selector || sel } : null;
}

/**
 * A page where the component appears once (the heatmap refuses more than one match), without a
 * query string (a `?page=2` state is less stable than the bare route), and the shortest.
 */
export function pickPage(
  plan: MigrationPlan,
  c: PlanComponent,
  extra: readonly PlanPage[] = [],
): PlanPage | null {
  const k = norm(c.name);
  const rank = (p: PlanPage): [number, number, number] => [
    Number(Object.entries(p.instances ?? {}).some(([n, v]) => norm(n) === k && v > 1)),
    Number(p.path.includes("?")),
    p.path.length,
  ];
  const pages = [...plan.pages, ...extra]
    .filter((p) => p.status !== "skipped" && (p.components ?? []).some((n) => norm(n) === k))
    .sort((a, b) => {
      const [x, y] = [rank(a), rank(b)];
      return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
    });
  return pages[0] ?? null;
}

export function bucketOf(
  c: PlanComponent,
  touched: ReadonlySet<string>,
  touchedFiles: readonly string[],
): AuditOrder {
  if (!c.verified || c.verified.verdict === "inconclusive") return "never-verified";
  const hit =
    touched.has(norm(c.name)) ||
    (c.file ? touchedFiles.some((f) => f.endsWith(c.file as string)) : false);
  return hit ? "touched" : "rotation";
}

export interface Selection {
  targets: AuditTarget[];
  /** Plan rows the audit cannot place anywhere: no selector, or on no captured page. */
  unauditable: { name: string; why: string }[];
}

/**
 * Which components, in what order. Buckets come in `order` and each component lands in its first
 * matching bucket; within one, never-verified and touched go by name, rotation by oldest check.
 * `skip` is the resume set. Only auditable rows count against `limit` — a plan of 200 heuristic
 * rows with no selector must not eat the budget and leave the 24 measurable ones unmeasured.
 */
export function selectTargets(
  plan: MigrationPlan,
  o: {
    order: AuditOrder[];
    limit?: number;
    only?: string[];
    touched?: string[];
    skip?: ReadonlySet<string>;
    /** Pages found by the scan that are not plan pages (sitemap samples). Never written to the plan. */
    extraPages?: readonly PlanPage[];
  },
): Selection {
  const only = o.only?.length ? new Set(o.only.map(norm)) : null;
  const touchedNames = new Set((o.touched ?? []).map(norm));
  const touchedFiles = (o.touched ?? []).filter((t) => t.includes("/") || t.includes("."));
  const unauditable: Selection["unauditable"] = [];
  const pool: { t: AuditTarget; bucket: AuditOrder }[] = [];
  for (const c of plan.components) {
    if (only && !only.has(norm(c.name))) continue;
    if (o.skip?.has(norm(c.name))) continue;
    const loc = locate(c);
    if (!loc) {
      unauditable.push({
        name: c.name,
        why: c.file
          ? "not-locatable: plain component (not a section), no key or selector recorded"
          : "not-locatable: no file, selector or section type recorded",
      });
      continue;
    }
    const page = pickPage(plan, c, o.extraPages);
    if (!page) {
      unauditable.push({
        name: c.name,
        why:
          c.liveTypeSource === "derived-from-file"
            ? `not-found: derived key ${c.liveType} is on no scanned prod page`
            : "on no captured page",
      });
      continue;
    }
    pool.push({
      t: { component: c, page, prodSelector: loc.prod, candSelector: loc.cand },
      bucket: bucketOf(c, touchedNames, touchedFiles),
    });
  }
  const targets: AuditTarget[] = [];
  for (const b of o.order) {
    const rows = pool.filter((r) => r.bucket === b).map((r) => r.t);
    rows.sort((x, y) =>
      b === "rotation"
        ? (x.component.verified?.at ?? "").localeCompare(y.component.verified?.at ?? "")
        : x.component.name.localeCompare(y.component.name),
    );
    targets.push(...rows);
  }
  return { targets: o.limit ? targets.slice(0, o.limit) : targets, unauditable };
}

/** Fold one component's per-viewport results into the row that gets recorded. */
export function summarize(
  t: AuditTarget,
  results: readonly HeatmapViewportResult[],
  seconds: number,
): AuditRow {
  const agg = aggregateVerdict(results);
  // Belt over aggregateVerdict: "identical" is only allowed to stand when a pixel count exists on
  // every viewport. A null there means the engine returned without measuring.
  const measured = results.length > 0 && results.every((r) => r.pctDiff !== null);
  const verdict: HeatmapVerdict =
    agg.verdict === "identical" && !measured ? "inconclusive" : agg.verdict;
  const reason =
    agg.verdict === "identical" && !measured ? "no pixel count was produced" : agg.reason;
  const pcts = results.map((r) => r.pctDiff).filter((n): n is number => n !== null);
  const focus = results.filter((r) => r.verdict === verdict);
  return {
    name: t.component.name,
    verdict,
    page: t.page.path,
    viewport: (focus.length ? focus : results).map((r) => r.label).join(","),
    diffPct: pcts.length ? Math.max(...pcts) : null,
    ...(reason ? { reason } : {}),
    evidence: [
      ...new Set(
        (focus.length ? focus : results).flatMap((r) =>
          [r.heatmapPath, r.prod.screenshot, r.cand.screenshot].filter((x): x is string => !!x),
        ),
      ),
    ],
    seconds,
  };
}

const PLAN_VERDICT = { identical: "pass", differs: "fail", inconclusive: "inconclusive" } as const;

/** The same door `parity plan verify` goes through. */
export function recordRow(plan: MigrationPlan, row: AuditRow, at: string): boolean {
  return (
    setComponentVerified(
      plan,
      row.name,
      PLAN_VERDICT[row.verdict],
      at,
      row.reason ? `audit: ${row.reason}` : "audit",
      {
        page: row.page,
        viewport: row.viewport,
        parityVersion: getPackageVersion(),
        diffPct: row.diffPct,
        evidence: row.evidence,
      },
    ) !== null
  );
}

const FROM_PLAN = { pass: "identical", fail: "differs", inconclusive: "inconclusive" } as const;

/**
 * A plain component takes its parent section's reading — only when the parent was measured by
 * THIS run, and only as `inherited`, which no gate reads as a pass.
 */
export function recordInherited(
  plan: MigrationPlan,
  parents: ReadonlyMap<string, string>,
  startedAt: string,
  at: string,
): string[] {
  const done: string[] = [];
  for (const [child, parent] of parents) {
    const p = plan.components.find((c) => norm(c.name) === norm(parent));
    const v = p?.verified;
    if (!v?.page || v.at < startedAt || v.verdict === "inherited") continue;
    const c = plan.components.find((x) => norm(x.name) === norm(child));
    if (!c) continue;
    c.verified = {
      at,
      verdict: "inherited",
      against: v.against,
      note: `audit: inherited from section ${parent} (${FROM_PLAN[v.verdict]}); not measured on its own`,
      page: v.page,
      inheritedFrom: { component: parent, verdict: FROM_PLAN[v.verdict] },
    };
    done.push(child);
  }
  return done;
}

export type Comparer = (browser: Browser, args: CompareArgs) => Promise<HeatmapViewportResult>;

/** Run `fn` over `items`, at most `n` at a time, stopping to start new ones at `deadline`. */
async function pool<T>(
  items: readonly T[],
  n: number,
  deadline: number,
  fn: (x: T) => Promise<void>,
): Promise<number> {
  let next = 0;
  let started = 0;
  await Promise.all(
    Array.from({ length: Math.max(1, n) }, async () => {
      while (next < items.length && Date.now() < deadline) {
        started++;
        await fn(items[next++] as T);
      }
    }),
  );
  return started;
}

/** Round-robin across page kinds, so a 40-page budget is not 40 product pages. */
function spreadByKind(paths: string[]): string[] {
  const buckets = new Map<string, string[]>();
  for (const p of paths) {
    const k = classifyPath(p.split("?")[0] || "/");
    buckets.set(k, [...(buckets.get(k) ?? []), p]);
  }
  const lists = [...buckets.values()];
  const out: string[] = [];
  for (let i = 0; lists.some((l) => i < l.length); i++)
    for (const l of lists) if (i < l.length) out.push(l[i] as string);
  return out;
}

/**
 * Which prod pages to read, at most `max`: plan pages first (the capture already vouched for them),
 * then golden-recording pages, then a sitemap sample. Each tier is interleaved by page kind.
 * ponytail: a plan with more than `max` pages crowds out the other tiers; reserve a quota if that bites.
 */
export function selectScanPages(
  tiers: { plan: string[]; golden: string[]; sitemap: string[] },
  max: number,
): { paths: string[]; from: { plan: number; golden: number; sitemap: number } } {
  const seen = new Set<string>();
  const paths: string[] = [];
  const from = { plan: 0, golden: 0, sitemap: 0 };
  for (const t of ["plan", "golden", "sitemap"] as const) {
    for (const p of spreadByKind(tiers[t])) {
      if (paths.length >= max) break;
      if (seen.has(p)) continue;
      seen.add(p);
      paths.push(p);
      from[t]++;
    }
  }
  return { paths, from };
}

/** What one prod page held, so a later run does not fetch it again. */
export interface PageIndexEntry {
  at: string;
  keys: Record<string, number>;
  /** Selector -> match count, for the selectors that were asked of this page. */
  sel: Record<string, number>;
}
export type PageIndex = Record<string, PageIndexEntry>;
const INDEX_TTL_MS = 24 * 3600_000;

/**
 * Where components render, when the plan does not say. One fetch per prod page builds the index
 * for ALL components: a declared section type is found by its `data-manifest-key`, anything else by
 * its captured selector matching exactly once. Only edge-less components are looked up, and edges
 * are only ever ADDED to `page.components` — decisions on the plan are untouched, so the result
 * can be saved straight back. Reads server HTML only: a section a page fills in later is "not
 * found", which is an honest gap rather than a guess. `pages` is a count of plan pages or an
 * explicit path list; a path that is not a plan page comes back in `extraPages` instead of being
 * added to the plan (a sitemap sample is not a page to port). `index` is the cross-run cache.
 */
export async function discoverEdges(
  plan: MigrationPlan,
  fetchHtml: (path: string) => Promise<string | null>,
  pages: number | string[],
  index: PageIndex = {},
  now = Date.now(),
): Promise<{ located: string[]; notFound: string[]; scanned: number; fromCache: number; extraPages: PlanPage[] }> {
  const placed = new Set(plan.pages.flatMap((p) => (p.components ?? []).map(norm)));
  const missing = plan.components.filter((c) => !placed.has(norm(c.name)) && locate(c));
  const located = new Set<string>();
  const paths =
    typeof pages === "number"
      ? plan.pages.filter((p) => p.status !== "skipped").slice(0, pages).map((p) => p.path)
      : pages;
  const extraPages: PlanPage[] = [];
  let scanned = 0;
  let fromCache = 0;
  const selOf = (c: PlanComponent) => (c.liveType ? null : (c.selector ?? null));
  for (const path of paths) {
    let entry = index[path];
    const fresh =
      entry &&
      now - Date.parse(entry.at) < INDEX_TTL_MS &&
      missing.every((c) => {
        const s = selOf(c);
        return s === null || s in entry!.sel;
      });
    if (!fresh) {
      const html = await fetchHtml(path);
      if (!html) continue;
      const $ = cheerio.load(html);
      const keys: Record<string, number> = {};
      $("[data-manifest-key]").each((_, el) => {
        const k = $(el).attr("data-manifest-key") ?? "";
        keys[k] = (keys[k] ?? 0) + 1;
      });
      const sel: Record<string, number> = {};
      for (const c of missing) {
        const s = selOf(c);
        if (s === null) continue;
        try {
          sel[s] = $(s).length;
        } catch {
          sel[s] = 0;
        }
      }
      entry = { at: new Date(now).toISOString(), keys, sel };
      index[path] = entry;
    } else fromCache++;
    scanned++;
    const e = entry as PageIndexEntry;
    const page = plan.pages.find((p) => p.path === path);
    const target: PlanPage = page ?? { path, kind: classifyPath(path), components: [] };
    for (const c of missing) {
      const s = selOf(c);
      const n = c.liveType ? (e.keys[c.liveType] ?? 0) : s ? (e.sel[s] ?? 0) : 0;
      if (n === 0) continue;
      target.components = [...(target.components ?? []), c.name];
      if (n > 1) target.instances = { ...target.instances, [c.name]: n };
      located.add(c.name);
    }
    if (!page && target.components?.length) extraPages.push(target);
  }
  return {
    located: [...located],
    notFound: missing.filter((c) => !located.has(c.name)).map((c) => c.name),
    scanned,
    fromCache,
    extraPages,
  };
}

const RUN_FILE = "audit-run.json";

export async function planAuditCommand(
  opts: AuditOptions,
  deps: {
    sitemapPaths?: () => Promise<string[]>;
    compare?: Comparer;
    now?: () => Date;
    fetchHtml?: (path: string) => Promise<string | null>;
  } = {},
): Promise<number> {
  const plan = loadPlan(opts.dir);
  if (!plan) {
    console.error(chalk.red(`No migration-plan.json found in ${opts.dir}`));
    return 2;
  }
  const specs = parseViewports(opts.viewports);
  if (typeof specs === "string") {
    console.error(chalk.red(specs));
    return 2;
  }
  const order = (opts.order ? opts.order.split(",").map((s) => s.trim()) : ORDERS) as AuditOrder[];
  const badOrder = order.find((o) => !ORDERS.includes(o));
  if (badOrder) {
    console.error(chalk.red(`Unknown --order entry "${badOrder}". Use ${ORDERS.join(",")}.`));
    return 2;
  }
  const now = deps.now ?? (() => new Date());
  const outDir = opts.outDir ?? join(opts.dir, "audit");
  mkdirSync(outDir, { recursive: true });

  // Resume = skip what THIS run already recorded. The run's start time is the only state needed:
  // a component whose audited verdict is newer than it was done by this run.
  const runFile = join(outDir, RUN_FILE);
  let startedAt = now().toISOString();
  const skip = new Set<string>();
  if (opts.resume && existsSync(runFile)) {
    startedAt = (JSON.parse(readFileSync(runFile, "utf8")) as { startedAt: string }).startedAt;
    for (const c of plan.components) {
      if (c.verified?.page && c.verified.at >= startedAt) skip.add(norm(c.name));
    }
  } else {
    writeFileSync(runFile, JSON.stringify({ startedAt }), "utf8");
  }

  const fetchHtml =
    deps.fetchHtml ??
    (async (path: string) => {
      try {
        const r = await fetch(new URL(path, opts.prod), { signal: AbortSignal.timeout(20_000) });
        return r.ok ? await r.text() : null;
      } catch {
        return null;
      }
    });
  const derived = applyDerivedLiveTypes(plan);
  // Scan set: plan pages + golden pages + a sitemap sample. Each source failing is a smaller scan
  // (said in the summary), never a failed audit.
  const toPath = (u: string) => {
    try {
      const x = new URL(u, opts.prod);
      return x.pathname + x.search || "/";
    } catch {
      return null;
    }
  };
  const goldenLoaded = opts.golden ? loadGolden(opts.golden) : null;
  const goldenPaths =
    goldenLoaded && "rec" in goldenLoaded
      ? goldenLoaded.rec.ctx.prodPages.flatMap((p) => toPath(p.url) ?? [])
      : [];
  const sitemapPaths = await (deps.sitemapPaths
    ? deps.sitemapPaths()
    : resolveSitemapUrls(opts.prod).then((us) => us.flatMap((u) => toPath(u) ?? []))
  ).catch(() => [] as string[]);
  const scan = selectScanPages(
    {
      plan: plan.pages.filter((p) => p.status !== "skipped").map((p) => p.path),
      golden: goldenPaths,
      sitemap: sitemapPaths,
    },
    opts.scanPages ?? 40,
  );
  const indexFile = join(outDir, "page-index.json");
  let pageIndex: PageIndex = {};
  try {
    if (existsSync(indexFile)) pageIndex = JSON.parse(readFileSync(indexFile, "utf8")) as PageIndex;
  } catch {
    pageIndex = {};
  }
  const discovery = await discoverEdges(plan, fetchHtml, scan.paths, pageIndex, now().getTime());
  writeFileSync(indexFile, JSON.stringify(pageIndex), "utf8");
  if (discovery.located.length || derived.length) savePlan(opts.dir, plan);

  const projectFile = join(opts.dir, "source-project.json");
  const parents = existsSync(projectFile)
    ? findParents(
        plan,
        Object.fromEntries(
          Object.values(
            (JSON.parse(readFileSync(projectFile, "utf8")) as { components: Record<string, { file: string; imports: string[] }> })
              .components,
          ).map((d) => [d.file, d.imports]),
        ),
      )
    : new Map<string, string>();
  const { targets, unauditable: unplaced } = selectTargets(plan, {
    order,
    limit: opts.limit,
    only: opts.only,
    touched: opts.touched,
    skip,
    extraPages: discovery.extraPages,
  });
  const unauditable = unplaced.filter((u) => !parents.has(u.name));
  if (targets.length === 0) {
    // An empty selection is not a clean audit.
    console.error(
      chalk.red(
        `Nothing to audit — ${unauditable.length} component(s) cannot be located, ${skip.size} already done this run.`,
      ),
    );
    return 2;
  }

  const compare = deps.compare ?? compareViewportSafely;
  const rows: AuditRow[] = [];
  const browser = deps.compare ? null : await launchBrowser({ headless: true });
  const prodBase = (t: AuditTarget) => t.component.reference?.url || opts.prod;
  const deadline = opts.maxMinutes
    ? Date.now() + opts.maxMinutes * 60_000
    : Number.POSITIVE_INFINITY;
  try {
    const started = await pool(targets, opts.parallel ?? 2, deadline, async (t) => {
      const t0 = Date.now();
      const results: HeatmapViewportResult[] = [];
      for (const spec of specs) {
        const prefix = `audit-${norm(t.component.name).slice(0, 40)}`;
        results.push(
          await compare(browser as Browser, {
            spec,
            prodUrl: new URL(t.page.path, prodBase(t)).toString(),
            candUrl: new URL(t.page.path, opts.cand).toString(),
            selector: t.prodSelector,
            candSelector: t.candSelector,
            waitMs: Number.parseInt(opts.wait ?? "2000", 10),
            outDir,
            prefix,
          }),
        );
      }
      const row = summarize(t, results, (Date.now() - t0) / 1000);
      rows.push(row);
      recordRow(plan, row, now().toISOString());
      savePlan(opts.dir, plan);
    });
    if (started < targets.length) {
      console.error(
        chalk.yellow(`time budget reached — ${targets.length - started} component(s) not started`),
      );
    }
  } finally {
    await browser?.close().catch(() => undefined);
  }

  const counts = { identical: 0, differs: 0, inconclusive: 0 };
  for (const r of rows) counts[r.verdict]++;
  const inherited = recordInherited(plan, parents, startedAt, now().toISOString());
  if (inherited.length) savePlan(opts.dir, plan);
  const top = rows
    .filter((r) => r.verdict === "differs")
    .sort((a, b) => (b.diffPct ?? 0) - (a.diffPct ?? 0))
    .slice(0, 10);
  const summary = {
    ...counts,
    inherited: inherited.length,
    derivedKeys: derived.length,
    notLocatable: unauditable.filter((u) => u.why.startsWith("not-locatable")).length,
    located: discovery.located.length,
    notFoundOnAnyPage: discovery.notFound.length,
    scannedPages: discovery.scanned,
    scanFrom: scan.from,
    scanCached: discovery.fromCache,
    audited: rows.length,
    unauditable,
    rows,
    top,
  };

  if (opts.json) console.log(JSON.stringify(summary));
  else printSummary(summary);
  if (counts.differs > 0) return 1;
  return counts.identical > 0 ? 0 : 2;
}

function printSummary(s: {
  identical: number;
  differs: number;
  inconclusive: number;
  audited: number;
  unauditable: { name: string }[];
  inherited: number;
  derivedKeys: number;
  located: number;
  notFoundOnAnyPage: number;
  scannedPages: number;
  scanFrom: { plan: number; golden: number; sitemap: number };
  scanCached: number;
  rows: AuditRow[];
  top: AuditRow[];
}): void {
  console.log(
    `\n${chalk.bold("plan audit")} — ${s.audited} audited: ${chalk.green(`${s.identical} identical`)}, ${chalk.red(`${s.differs} differs`)}, ${chalk.yellow(`${s.inconclusive} inconclusive`)}${s.unauditable.length ? chalk.gray(` (${s.unauditable.length} not locatable)`) : ""}${s.inherited ? chalk.gray(` (${s.inherited} inherited from a parent section)`) : ""}`,
  );
  console.log(
    chalk.gray(
      `  edge scan: ${s.scannedPages} prod page(s) read of ${s.scanFrom.plan + s.scanFrom.golden + s.scanFrom.sitemap} chosen (${s.scanFrom.plan} plan, ${s.scanFrom.golden} golden, ${s.scanFrom.sitemap} sitemap; ${s.scanCached} from cache), ${s.located} component(s) located, ${s.notFoundOnAnyPage} still unlocated after the scan`,
    ),
  );
  for (const r of s.rows) {
    const mark = {
      identical: chalk.green("="),
      differs: chalk.red("≠"),
      inconclusive: chalk.yellow("?"),
    }[r.verdict];
    console.log(
      `  ${mark} ${r.name} ${chalk.gray(`${r.page} ${r.viewport} ${r.diffPct === null ? "" : `${r.diffPct.toFixed(2)}% `}${r.seconds.toFixed(1)}s`)}${r.reason ? chalk.gray(` — ${r.reason}`) : ""}`,
    );
  }
  if (s.top.length) {
    console.log(chalk.bold("\ntop differing"));
    for (const r of s.top) console.log(`  ${r.name}  ${r.diffPct?.toFixed(2) ?? "?"}%  ${r.page}`);
  }
}
