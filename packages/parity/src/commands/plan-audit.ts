import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { filterInScope, scopeOrExit } from "../scope/routes.ts";
import chalk from "chalk";
import * as cheerio from "cheerio";
import type { Browser } from "playwright";
import { type ApproveResult, approve } from "../design/approve.ts";
import { topFrameOf } from "../design/fig/scene.ts";
import type { LocalDesign } from "../design/local.ts";
import { openCached } from "../design/open.ts";
import { flattenPng } from "../design/png.ts";
import { type CandidateCapture, captureCandidate, designViewport } from "./design.ts";
export { designViewport };
import { resolveSitemapUrls } from "../diff/sitemap.ts";
import { captureKey } from "../checks/lib/pairing.ts";
import { launchBrowser, newContext } from "../engine/browser.ts";
import { rulesMismatch } from "../engine/capture-options.ts";
import { scrollFullPage } from "../engine/collect.ts";
import { goldenPage, usableProbe } from "../engine/golden-read.ts";
import { goldenSection } from "../engine/golden-section.ts";
import { loadGolden } from "../engine/golden.ts";
import { classifyPath } from "../engine/sitemap-discover.ts";
import { withWriteLock } from "../hub/dir-lock.ts";
import { withdrawVerification } from "../learned/lessons.ts";
import { normPath } from "../migrate/coverage.ts";
import {
  type MigrationPlan,
  type PlanComponent,
  type PlanPage,
  loadPlan,
  savePlan,
  setComponentVerified,
} from "../migrate/plan.ts";
import { readProdVaries, variesMap } from "../migrate/prod-varies.ts";
import { deriveLiveType } from "../migrate/site-index.ts";
import { getPackageVersion } from "../util/version.ts";
import {
  type CompareArgs,
  type HeatmapVerdict,
  type HeatmapViewportResult,
  aggregateVerdict,
  artifactPaths,
  compareViewportSafely,
  frameOffset,
  parseViewports,
  setAsideProdVaries,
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

/** `--only a,b`: split on commas, except an escaped one (`\,`), which a component name may hold. */
export const splitNames = (v: string): string[] => v.split(/(?<!\\),/).map((s) => s.replace(/\\,/g, ","));

export type AuditOrder = "never-verified" | "touched" | "rotation";
const ORDERS: AuditOrder[] = ["never-verified", "touched", "rotation"];

export interface AuditOptions {
  /** Absent only when every component to audit has a design node (a new site has no prod). */
  prod?: string;
  cand: string;
  dir: string;
  limit?: number;
  only?: string[];
  /** Measure on this plan page only, and read no other page of prod to find where components render. */
  page?: string;
  order?: string;
  touched?: string[];
  viewports: string;
  parallel?: number;
  maxMinutes?: number;
  resume?: boolean;
  wait?: string;
  /** Upper bound on prod pages scanned (plan, golden, routes the run touched, sitemap sample) to find where edge-less components render (default 40). */
  scanPages?: number;
  /** Read each page's rendered DOM (autoscroll) as well as its server HTML; `--no-render` turns it off (default on). */
  render?: boolean;
  /** Time budget for the scan, minutes (default 20). Pages not started by then are reported, not guessed. */
  scanMinutes?: number;
  /** A `parity record` directory: prod's side of a component is cut from it where it can be, and its pages join the scan. */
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

export { deriveLiveType };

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
 * The cand's root for a section type. A non-Deco target (Next, FastStore) emits no
 * `data-manifest-key`; the porter marks section roots `data-section="<Namespace/Name>"` instead
 * (agents/porter.md), and an audit asking only for the first found nothing on a real Next target:
 * 27 of 29 rows `inconclusive`, every round. Either marker, each excluded when nested in the other,
 * so a Deco cand carrying both still matches exactly one element (the heatmap refuses more).
 */
export function candSectionSelector(liveType: string): string {
  const key = quote(liveType);
  const name = liveType.replace(/^(?:[^/]+\/)?sections\//, "").replace(/\.[jt]sx?$/, "");
  const sec = `[data-section="${name.replace(/["\\]/g, "\\$&")}"]`;
  return `${key}:not(${sec} *), ${sec}:not(${key} *)`;
}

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
    return { prod: refSel || sel, cand: candSectionSelector(c.liveType) };
  }
  const sel = refSel || c.selector;
  return sel ? { prod: sel, cand: c.selector || sel } : null;
}

/**
 * A page where the component appears once (the heatmap refuses more than one match), without a
 * query string (a `?page=2` state is less stable than the bare route), and the shortest. `at`: that page or none; a
 * global (header, footer) is on it without being listed, because a capture never lists one.
 */
export function pickPage(
  plan: MigrationPlan,
  c: PlanComponent,
  extra: readonly PlanPage[] = [],
  at?: string,
): PlanPage | null {
  const k = norm(c.name);
  const rank = (p: PlanPage): [number, number, number] => [
    Number(Object.entries(p.instances ?? {}).some(([n, v]) => norm(n) === k && v > 1)),
    Number(p.path.includes("?")),
    p.path.length,
  ];
  const pages = [...plan.pages, ...extra]
    .filter((p) => at === undefined || normPath(p.path) === normPath(at))
    .filter(
      (p) =>
        p.status !== "skipped" &&
        ((at !== undefined && c.scope === "global") || (p.components ?? []).some((n) => norm(n) === k)),
    )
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
    page?: string;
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
    const page = pickPage(plan, c, o.extraPages, o.page);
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

/**
 * The same door `parity plan verify` goes through. With `dir`, a `differs` also withdraws the
 * component's lesson evidence, like a failed `plan verify` does.
 */
export function recordRow(plan: MigrationPlan, row: AuditRow, at: string, dir?: string): boolean {
  const c = setComponentVerified(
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
  );
  if (c && dir && row.verdict === "differs") withdrawVerification(dir, c.name, at);
  return c !== null;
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

/** One component's candidate element against its design node. Injected like `Comparer`. */
export type DesignCompare = (a: {
  file: string;
  nodeId: string;
  candUrl: string;
  selector: string;
  outDir: string;
  prefix: string;
  waitMs: number;
  /** The run's one browser, launched on first use (absent in tests that inject the compare). */
  browser?: () => Promise<Browser>;
}) => Promise<ApproveResult & { evidence?: string[] }>;

const SCALE = 2;
const none = (reason: string): ApproveResult => ({
  verdict: "inconclusive",
  reason,
  compared: 0,
  width: 0,
  height: 0,
  diff: 0,
  edge: 0,
  real: 0,
  edgeText: 0,
  realText: 0,
  pct: 0,
});


/**
 * Render the node at 2x, open the candidate page at the node's screen viewport, crop its element
 * and approve. `capture` is injectable so the viewport choice is testable without a browser.
 */
export const designCompareWith =
  (capture: CandidateCapture): DesignCompare =>
  async (a) => {
    // The cached provider: a .fig decodes to hundreds of MB, once per run, not once per component.
    const provider = await openCached(a.file);
    const design = await provider.render(a.nodeId, { scale: SCALE });
    // A picture with holes (an image not in the file, text with no glyphs) cannot convict the
    // candidate: name what is missing and judge nothing.
    if (design.missing?.length) return none(`design render incomplete: ${design.missing.join("; ")}`);
    const frame =
      provider.kind === "local" ? topFrameOf((provider as LocalDesign).scene, a.nodeId)?.size : undefined;
    const vp = designViewport(frame ? { width: frame.x } : null);
    const candPath = join(a.outDir, `${a.prefix}-cand.png`);
    const meta: { background?: [number, number, number] } = {};
    const err = await capture({
      url: a.candUrl,
      width: vp.width,
      height: vp.height,
      scale: SCALE,
      selector: a.selector,
      waitMs: a.waitMs,
      outPath: candPath,
      browser: a.browser ? await a.browser() : undefined,
      meta,
    });
    // No candidate picture is nothing compared, never a pass.
    if (err || !existsSync(candPath)) return none(`candidate capture failed: ${err ?? "no screenshot written"}`);
    const designPath = join(a.outDir, `${a.prefix}-design.png`);
    // Composed over what shows behind the candidate's element: a node with no fill of its own is
    // transparent in the render and the page's colour in the screenshot.
    const designPng = flattenPng(design.png, meta.background ?? [255, 255, 255]);
    writeFileSync(designPath, designPng);
    const r = approve(designPng, readFileSync(candPath));
    const evidence = [designPath, candPath];
    if (r.heatmap) {
      const hp = join(a.outDir, `${a.prefix}-approve.png`);
      writeFileSync(hp, r.heatmap);
      evidence.push(hp);
    }
    const { heatmap: _h, ...rest } = r;
    return { ...rest, evidence };
  };

export const compareDesignNode: DesignCompare = designCompareWith(captureCandidate);

/**
 * Components whose reference carries a `designNode`: judged against the rendered node, not prod.
 * A reference that is only a design LINK (`reference.design`) is not here — a link has nothing
 * to render, and loading it as a page would diff the candidate against Figma's app shell.
 * Whatever approve cannot judge (size mismatch, no capture, missing file) stays `inconclusive`.
 */
export async function auditDesignNodes(
  plan: MigrationPlan,
  o: {
    cand: string;
    outDir: string;
    waitMs: number;
    only?: string[];
    page?: string;
    skip?: ReadonlySet<string>;
    limit?: number;
    /** The plan's dir: a relative `designNode.file` is relative to it (plan set-reference writes it so). */
    dir?: string;
    browser?: () => Promise<Browser>;
    /** `--max-minutes`: rows not started by then are deferred, like rows cut by `limit`. */
    deadline?: number;
  },
  compare: DesignCompare,
): Promise<{ rows: AuditRow[]; deferred: string[] }> {
  const only = o.only?.length ? new Set(o.only.map(norm)) : null;
  const rows: AuditRow[] = [];
  const designed = plan.components.filter(
    (c) => c.reference?.designNode && (!only || only.has(norm(c.name))) && !o.skip?.has(norm(c.name)),
  );
  const picked = o.limit ? designed.slice(0, o.limit) : designed;
  // `deferred`: in scope and not done, cut by `limit` or the time budget — work left for
  // `--resume`, not a pass.
  const deferred = designed.slice(picked.length).map((c) => c.name);
  for (const [i, c] of picked.entries()) {
    if (o.deadline !== undefined && Date.now() >= o.deadline) {
      deferred.unshift(...picked.slice(i).map((x) => x.name));
      break;
    }
    const dn = c.reference?.designNode as { file: string; nodeId: string };
    const t0 = Date.now();
    const page = pickPage(plan, c, [], o.page)?.path ?? null;
    const selector = locate(c)?.cand ?? null;
    let r: ApproveResult & { evidence?: string[] };
    if (!page || !selector)
      r = none(!page ? "on no captured page" : "no selector or section type for the candidate element");
    else
      r = await compare({
        file: resolve(o.dir ?? ".", dn.file),
        nodeId: dn.nodeId,
        candUrl: new URL(page, o.cand).toString(),
        selector,
        outDir: o.outDir,
        prefix: `design-${norm(c.name).slice(0, 40)}`,
        waitMs: o.waitMs,
        browser: o.browser,
      }).catch((e: Error) => none(e.message));
    // Belt over approve: a pass needs pixels behind it.
    const verdict: HeatmapVerdict = r.verdict === "identical" && r.compared === 0 ? "inconclusive" : r.verdict;
    rows.push({
      name: c.name,
      verdict,
      page: page ?? "",
      viewport: "design",
      diffPct: verdict === "inconclusive" ? null : r.pct,
      ...(verdict === "differs"
        ? { reason: `${r.real} real error px of ${r.compared} compared` }
        : r.reason || r.compared === 0
          ? { reason: r.reason ?? "no pixels were compared" }
          : {}),
      evidence: r.evidence ?? [],
      seconds: (Date.now() - t0) / 1000,
    });
  }
  return { rows, deferred };
}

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

const PLAN_QUOTA = 0.4;
const TIERS = ["plan", "golden", "events", "sweeps", "cards", "sitemap"] as const;
export type ScanTier = (typeof TIERS)[number];

/**
 * Which prod pages to read, at most `max`, in tier order: plan pages first (the capture already
 * vouched for them), then golden-recording pages, then routes the run itself touched (events,
 * sweep/CMS routes, card pages — campaign landings live here and nowhere in a sitemap sample), then
 * a sitemap sample. Each tier is interleaved by page kind; `from` counts only the tiers given.
 * The plan tier takes at most {@link PLAN_QUOTA} of `max` when other tiers have pages, so a plan
 * grown by the site index cannot crowd out golden, touched and sitemap pages.
 * ponytail: quota left unused by a small plan goes to later tiers; an unfilled later tier does not
 * give it back to the plan.
 */
export function selectScanPages(
  tiers: Partial<Record<ScanTier, string[]>>,
  max: number,
): { paths: string[]; from: Partial<Record<ScanTier, number>> } {
  const seen = new Set<string>();
  const paths: string[] = [];
  const from: Partial<Record<ScanTier, number>> = {};
  for (const t of TIERS) {
    if (!tiers[t]) continue;
    from[t] = 0;
    const others = TIERS.some((o) => o !== "plan" && tiers[o]?.length);
    const cap = t === "plan" && others ? Math.ceil(max * PLAN_QUOTA) : max;
    for (const p of spreadByKind(tiers[t] as string[])) {
      if (paths.length >= max || (from[t] ?? 0) >= cap) break;
      if (seen.has(p)) continue;
      seen.add(p);
      paths.push(p);
      from[t] = (from[t] ?? 0) + 1;
    }
  }
  return { paths, from };
}

const NOT_A_ROUTE_ROOT = new Set([
  "_v", ".well-known", "users", "home", "tmp", "usr", "var", "etc", "opt", "src", "node_modules", "packages", "live",
  "deco", "api", "_serverfn", "_build", "assets", "static", "dev", "bin", "sections", "components",
  "loaders", "apps", "arquivos", "files", "worktrees",
]);
const FILE_EXT = /\.(tsx?|jsx?|mjs|cjs|json|jsonl|md|css|png|jpe?g|gif|avif|ico|webp|svg|ya?ml|lock|sh|html?|txt|log|csv|xml|pdf|map|woff2?|ttf|otf|eot)$/i;

/**
 * Storefront routes named in free text (a round summary, an event's `page`, a card). Deliberately
 * conservative: a token only counts when it starts a word (so `and/or`, `src/a/b` and URLs do not
 * match) and is not a file path, a wildcard, or under a filesystem/framework root. A wrong
 * guess costs one unreadable page in the scan budget, but a thousand of them would eat it.
 */
export function routesFromText(text: string): string[] {
  const out: string[] = [];
  const re = /(?<![\w/.:)\]\-])\/[\w\-.~%/]*(?:\?[\w\-.~%=&]+)?/g;
  for (const m of text.matchAll(re)) {
    const next = text[(m.index ?? 0) + m[0].length];
    if (next === "*" || next === "{" || next === "<" || next === "[") continue;
    const r = m[0].replace(/[.\-]+$/, "").replace(/\/+$/, "");
    if (r.length < 2 || r.length > 120) continue;
    const segs = r.split("?")[0]?.split("/").filter(Boolean) ?? [];
    if (!segs.length || segs.length > 6) continue;
    if (NOT_A_ROUTE_ROOT.has((segs[0] as string).toLowerCase()) || segs[0]?.startsWith(".")) continue;
    if (segs.every((x) => /^\d+$/.test(x)) || FILE_EXT.test(r.split("?")[0] as string)) continue;
    out.push(r);
  }
  return out;
}

const uniq = (xs: string[]) => [...new Set(xs)];
const readText = (f: string): string => {
  try {
    return readFileSync(f, "utf8");
  } catch {
    return "";
  }
};

/**
 * Routes the run already touched, by where the run recorded them. Nothing here is a contract: each
 * source is free text or loosely shaped JSON, so a missing file or an unparseable line is a
 * smaller list, not an error. Events newest-first (a later round's route is likelier still live).
 */
export function collectTouchedRoutes(dir: string): { events: string[]; sweeps: string[]; cards: string[] } {
  const events: string[] = [];
  for (const line of readText(join(dir, "events.jsonl")).split("\n").reverse()) {
    try {
      const e = JSON.parse(line) as { page?: unknown; data?: { page?: unknown } };
      const pg = e.page ?? e.data?.page;
      if (typeof pg === "string") events.push(...routesFromText(pg));
    } catch {
      /* a torn line */
    }
  }
  const sweeps: string[] = [];
  const files = (d: string, ext: string) => {
    try {
      return readdirSync(join(dir, d)).filter((f) => f.endsWith(ext)).sort().map((f) => join(dir, d, f));
    } catch {
      return [];
    }
  };
  for (const f of [...files("rounds", ".md"), ...files("qa", ".json"), ...files("qa", ".md"), join(dir, "cms-sweep-plan.json")]) {
    // JSON quotes are not word characters, so `"path": "/x"` matches like prose does.
    sweeps.push(...routesFromText(readText(f)));
  }
  let cards: string[] = [];
  try {
    const m = JSON.parse(readText(join(dir, "migration.json"))) as { queue?: unknown; currentPage?: unknown };
    cards = routesFromText(JSON.stringify([m.queue ?? [], m.currentPage ?? ""]));
  } catch {
    /* no state file */
  }
  return { events: uniq(events), sweeps: uniq(sweeps), cards: uniq(cards) };
}

/** What one prod page held, so a later run does not fetch it again. */
export interface PageIndexEntry {
  at: string;
  /** Section keys (`data-manifest-key`, `data-section`) in the server HTML. */
  keys: Record<string, number>;
  /** Selector -> match count, for the selectors that were asked of this page. */
  sel: Record<string, number>;
  /** The same two, read from the rendered DOM after the scroll. Absent = never rendered (or it failed). */
  rkeys?: Record<string, number>;
  rsel?: Record<string, number>;
}
export type PageIndex = Record<string, PageIndexEntry>;
const INDEX_TTL_MS = 24 * 3600_000;

export function readDom(html: string, selectors: readonly string[]) {
  const $ = cheerio.load(html);
  const keys: Record<string, number> = {};
  $("[data-manifest-key],[data-section]").each((_, el) => {
    for (const a of ["data-manifest-key", "data-section"]) {
      const k = $(el).attr(a);
      if (k) keys[k] = (keys[k] ?? 0) + 1;
    }
  });
  const sel: Record<string, number> = {};
  for (const s of selectors) {
    try {
      sel[s] = $(s).length;
    } catch {
      sel[s] = 0;
    }
  }
  return { keys, sel };
}

export interface DiscoverOptions {
  /** The rendered DOM after the scroll; null = the page could not be rendered. Absent = server HTML only. */
  renderHtml?: (path: string) => Promise<string | null>;
  parallel?: number;
  /** Epoch ms after which no further page is started. */
  deadline?: number;
}

/**
 * Where components render, when the plan does not say. One read per prod page builds the index for
 * ALL components: a declared section type is found by its `data-manifest-key`, anything else by
 * its captured selector matching exactly once. Only edge-less components are looked up, and edges
 * are only ever ADDED to `page.components` — decisions on the plan are untouched, so the result
 * can be saved straight back.
 *
 * Each page is read twice when `renderHtml` is given: the server HTML (cheap) and the rendered DOM
 * after the autoscroll. Deco defers sections the server never sends, so a server-only scan reports
 * a component in use as "not seen"; a hit only the rendered read produced is `locatedRenderedOnly`.
 * A page whose render fails is `unreadable`: it is never indexed as having no sections (that would
 * read as "this component is not here"), and a retry is not served from the cache. `pages` is a
 * count of plan pages or an explicit path list; a path that is not a plan page comes back in
 * `extraPages` instead of being added to the plan (a sitemap sample is not a page to port).
 * `index` is the cross-run cache.
 */
export async function discoverEdges(
  plan: MigrationPlan,
  fetchHtml: (path: string) => Promise<string | null>,
  pages: number | string[],
  index: PageIndex = {},
  now = Date.now(),
  opt: DiscoverOptions = {},
): Promise<{
  located: string[];
  locatedServer: string[];
  locatedRenderedOnly: string[];
  notFound: string[];
  scanned: number;
  fromCache: number;
  unreadable: string[];
  notStarted: number;
  extraPages: PlanPage[];
}> {
  const placed = new Set(plan.pages.flatMap((p) => (p.components ?? []).map(norm)));
  const missing = plan.components.filter((c) => !placed.has(norm(c.name)) && locate(c));
  const server = new Set<string>();
  const rendered = new Set<string>();
  const paths =
    typeof pages === "number"
      ? plan.pages.filter((p) => p.status !== "skipped").slice(0, pages).map((p) => p.path)
      : pages;
  const extraPages: PlanPage[] = [];
  const selOf = (c: PlanComponent) => (c.liveType ? null : (c.selector ?? null));
  const sels = [...new Set(missing.map(selOf).filter((s): s is string => s !== null))];
  const unreadable = new Set<string>();
  const cached = new Set<string>();
  const done = new Set<string>();
  const started = new Set<string>();

  // Read in parallel, aggregate in path order: the plan and the result must not depend on which
  // page answered first.
  await pool(paths, opt.parallel ?? 2, opt.deadline ?? Number.POSITIVE_INFINITY, async (path) => {
    started.add(path);
    const entry = index[path];
    const fresh =
      entry &&
      now - Date.parse(entry.at) < INDEX_TTL_MS &&
      (!opt.renderHtml || entry.rkeys) &&
      sels.every((s) => s in entry.sel);
    if (fresh) {
      cached.add(path);
      done.add(path);
      return;
    }
    const html = await fetchHtml(path);
    const rhtml = opt.renderHtml ? await opt.renderHtml(path).catch(() => null) : undefined;
    if (rhtml === null) unreadable.add(path);
    if (!html && !rhtml) return;
    // ponytail: a server fetch that failed beside a render that worked leaves `keys` empty, so
    // everything on the page reads as rendered-only; split the label if that ever misleads.
    const s = readDom(html ?? "", sels);
    const r = rhtml ? readDom(rhtml, sels) : null;
    index[path] = {
      at: new Date(now).toISOString(),
      keys: s.keys,
      sel: s.sel,
      ...(r ? { rkeys: r.keys, rsel: r.sel } : {}),
    };
    done.add(path);
  });

  let scanned = 0;
  for (const path of paths) {
    const e = index[path];
    if (!done.has(path) || !e) continue;
    scanned++;
    const page = plan.pages.find((p) => p.path === path);
    const target: PlanPage = page ?? { path, kind: classifyPath(path), components: [] };
    for (const c of missing) {
      const s = selOf(c);
      const inServer = c.liveType ? (e.keys[c.liveType] ?? 0) : s ? (e.sel[s] ?? 0) : 0;
      const inRendered = c.liveType ? (e.rkeys?.[c.liveType] ?? 0) : s ? (e.rsel?.[s] ?? 0) : 0;
      const n = Math.max(inServer, inRendered);
      if (n === 0) continue;
      target.components = [...(target.components ?? []), c.name];
      if (n > 1) target.instances = { ...target.instances, [c.name]: n };
      (inServer ? server : rendered).add(c.name);
    }
    if (!page && target.components?.length) extraPages.push(target);
  }
  const locatedRenderedOnly = [...rendered].filter((n) => !server.has(n));
  const located = new Set([...server, ...rendered]);
  return {
    located: [...located],
    locatedServer: [...server],
    locatedRenderedOnly,
    notFound: missing.filter((c) => !located.has(c.name)).map((c) => c.name),
    scanned,
    fromCache: cached.size,
    unreadable: [...unreadable],
    notStarted: paths.length - started.size,
    extraPages,
  };
}

/** Folder prefix a component is grouped under in the summary: `Redesign` for `sections/Redesign/Header.tsx`. */
export function folderOf(c: PlanComponent): string {
  const f = (c.liveType ?? c.file ?? "").replace(/\\/g, "/");
  const after = f.includes("sections/") ? f.slice(f.indexOf("sections/") + 9) : f.replace(/^(site|src)\//, "");
  const segs = after.split("/");
  return segs.length > 1 ? (segs[0] as string) : "(root)";
}

const groupByFolder = (plan: MigrationPlan, names: readonly string[]): Record<string, string[]> => {
  const byName = new Map(plan.components.map((c) => [c.name, c]));
  const out: Record<string, string[]> = {};
  for (const n of names) {
    const c = byName.get(n);
    const k = c ? folderOf(c) : "(root)";
    out[k] = [...(out[k] ?? []), n];
  }
  return out;
};

/**
 * The page as a visitor sees it once the lazy sections have landed: the capture's own autoscroll
 * (bounded by its growth cap), then the DOM. Desktop only. null on anything that is not a page that
 * answered — a 4xx/5xx or a navigation error must reach the caller as "unreadable", never as a
 * page with no sections.
 */
export async function renderPage(browser: Browser, url: string): Promise<string | null> {
  const ctx = await newContext(browser, { viewport: "desktop" });
  const page = await ctx.newPage();
  try {
    const res = await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 }).catch(() => null);
    if (!res || res.status() >= 400) return null;
    await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
    await scrollFullPage(page, 20_000).catch(() => undefined);
    await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
    return (await page.content().catch(() => "")) || null;
  } finally {
    await ctx.close().catch(() => undefined);
  }
}

const RUN_FILE = "audit-run.json";

/** The edges `discoverEdges` added to `from`, added to the plan as it is on disk now. */
function copyEdges(from: MigrationPlan, to: MigrationPlan, located: readonly string[]): void {
  for (const page of from.pages) {
    const now = to.pages.find((p) => p.path === page.path);
    for (const n of located) {
      if (!now || !page.components?.includes(n) || now.components?.includes(n)) continue;
      now.components = [...(now.components ?? []), n];
      const many = page.instances?.[n];
      if (many) now.instances = { ...now.instances, [n]: many };
    }
  }
}

export async function planAuditCommand(
  opts: AuditOptions,
  deps: {
    sitemapPaths?: () => Promise<string[]>;
    compare?: Comparer;
    designCompare?: DesignCompare;
    /** Replaces the Playwright launch (tests: a launch that fails). */
    launchBrowser?: () => Promise<Browser>;
    now?: () => Date;
    fetchHtml?: (path: string) => Promise<string | null>;
    /** The rendered DOM of a prod page after the scroll; null = could not render. */
    renderHtml?: (path: string) => Promise<string | null>;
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
  // Each change goes on the plan as it is on disk, under the hub's lock: this runs for minutes beside page loops that
  // renew their lease in it and people who decide in it, and writing back the copy it read would undo them.
  const write = (change: (now: MigrationPlan) => void) =>
    withWriteLock(opts.dir, () => {
      const current = loadPlan(opts.dir) ?? plan;
      change(current);
      savePlan(opts.dir, current);
    });
  const now = deps.now ?? (() => new Date());
  const outDir = opts.outDir ?? join(opts.dir, "audit");
  mkdirSync(outDir, { recursive: true });

  // Resume = skip what THIS run already recorded. The run's start time is the only state needed:
  // a component whose audited verdict is newer than it was done by this run. A design row that could
  // not be placed is recorded with `page: ""`; it is done too, or `--limit 1` would retry it forever
  // and never reach the rows after it.
  const runFile = join(outDir, RUN_FILE);
  let startedAt = now().toISOString();
  const skip = new Set<string>();
  if (opts.resume && existsSync(runFile)) {
    startedAt = (JSON.parse(readFileSync(runFile, "utf8")) as { startedAt: string }).startedAt;
    for (const c of plan.components) {
      const v = c.verified;
      if (v && v.at >= startedAt && (v.page || v.against === "design")) skip.add(norm(c.name));
    }
  } else {
    writeFileSync(runFile, JSON.stringify({ startedAt }), "utf8");
  }
  const resumedDone = skip.size;

  // One time budget for the whole run: the design rows spend from it first, the prod pass gets the rest.
  const deadline = opts.maxMinutes ? Date.now() + opts.maxMinutes * 60_000 : Number.POSITIVE_INFINITY;

  // One browser for the whole run (design captures, render scan, comparisons), launched on first
  // use: a design-only run with an injected compare never starts one.
  let browserP: Promise<Browser> | null = null;
  const getBrowser = () => {
    browserP ??= (deps.launchBrowser ?? (() => launchBrowser({ headless: true })))();
    return browserP;
  };
  // A launch that rejected has no browser to close: each design row already recorded that failure
  // as inconclusive, and the run must still print them and exit 2, not throw here.
  const closeBrowser = () => browserP?.then((b) => b.close()).catch(() => undefined);

  // Design-node components are judged against the design, never against prod: the prod pass below
  // skips them, and a plan whose only work is design nodes needs no prod at all.
  const { rows: designRows, deferred: designDeferred } = await auditDesignNodes(
    plan,
    {
      cand: opts.cand,
      outDir,
      waitMs: Number.parseInt(opts.wait ?? "2000", 10),
      only: opts.only,
      page: opts.page,
      skip,
      limit: opts.limit,
      dir: opts.dir,
      browser: deps.designCompare ? undefined : getBrowser,
      deadline,
    },
    deps.designCompare ?? compareDesignNode,
  );
  if (designRows.length)
    write((p) => {
      for (const row of designRows) recordRow(p, row, now().toISOString(), opts.dir);
    });
  // Every design-node row leaves the prod pass, audited or not: one cut by --limit has `url: ""` and
  // would otherwise be judged against prod, which is not its reference. Deferred = left for --resume.
  for (const c of plan.components) if (c.reference?.designNode) skip.add(norm(c.name));
  if (!opts.prod) {
    await closeBrowser();
    if (designRows.length === 0 && designDeferred.length === 0) {
      console.error(chalk.red("--prod is required unless components in the plan have a design node (plan set-reference --design-node)."));
      return 2;
    }
    // Without prod the rows with no design node have nothing to be compared against. They are named,
    // and their presence keeps the exit off 0: a read that skipped them is partial, not a pass.
    // `skipped`/`vanished` rows are decided not to ship: nothing is owed on them.
    const inScope = (c: PlanComponent) => !opts.only?.length || opts.only.map(norm).includes(norm(c.name));
    const notMeasured = plan.components
      .filter((c) => inScope(c) && !skip.has(norm(c.name)) && c.status !== "skipped" && c.status !== "vanished")
      .map((c) => c.name);
    return reportDesignOnly(designRows, { notMeasured, deferred: designDeferred }, opts.json);
  }
  const prodUrl = opts.prod;

  const fetchHtml =
    deps.fetchHtml ??
    (async (path: string) => {
      try {
        const r = await fetch(new URL(path, prodUrl), { signal: AbortSignal.timeout(20_000) });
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
      const x = new URL(u, prodUrl);
      return x.pathname + x.search || "/";
    } catch {
      return null;
    }
  };
  const goldenLoaded = opts.golden ? loadGolden(opts.golden) : null;
  const goldenPages = goldenLoaded && "rec" in goldenLoaded ? goldenLoaded.rec.ctx.prodPages : [];
  const goldenPaths = goldenPages.flatMap((p) => toPath(p.url) ?? []);
  // A recording's html is the DOM after the capture's own autoscroll, so a golden page needs no
  // second render — only when it actually carries section markers (a recording may omit html).
  const goldenDom = new Map<string, string>();
  for (const p of goldenPages) {
    const path = toPath(p.url);
    if (path && p.html && /data-manifest-key|data-section/.test(p.html))
      goldenDom.set(path, `${goldenDom.get(path) ?? ""}${p.html}`);
  }
  const sitemapPaths = opts.page ? [] : await (deps.sitemapPaths
    ? deps.sitemapPaths()
    : resolveSitemapUrls(prodUrl, undefined, { scope: scopeOrExit({ dir: opts.dir }) }).then((us) => us.flatMap((u) => toPath(u) ?? []))
  ).catch(() => [] as string[]);
  const touchedRoutes = collectTouchedRoutes(opts.dir);
  const scan = selectScanPages(
    {
      plan: plan.pages.filter((p) => p.status !== "skipped").map((p) => p.path),
      golden: goldenPaths,
      events: touchedRoutes.events,
      sweeps: touchedRoutes.sweeps,
      cards: touchedRoutes.cards,
      sitemap: sitemapPaths,
    },
    opts.page ? 0 : (opts.scanPages ?? 40),
  );
  const indexFile = join(outDir, "page-index.json");
  let pageIndex: PageIndex = {};
  try {
    if (existsSync(indexFile)) pageIndex = JSON.parse(readFileSync(indexFile, "utf8")) as PageIndex;
  } catch {
    pageIndex = {};
  }
  const compare = deps.compare ?? compareViewportSafely;
  // One browser for the render scan and the comparisons. An injected comparer (tests) has no
  // browser, and then only an injected renderer can render.
  const browser = deps.compare ? null : await getBrowser();
  const render =
    opts.render === false
      ? undefined
      : (deps.renderHtml ??
        (browser ? (path: string) => renderPage(browser, new URL(path, prodUrl).toString()) : undefined));
  // The scan reads prod pages: plan rows and sitemap samples outside routes.json are not read.
  const routesScope = scopeOrExit({ dir: opts.dir });
  const scanPaths = filterInScope(scan.paths, routesScope, (p) => p).kept;
  const discovery = await discoverEdges(plan, fetchHtml, scanPaths, pageIndex, now().getTime(), {
    renderHtml: render && (async (path) => goldenDom.get(path) ?? (await render(path))),
    parallel: 2,
    deadline: Date.now() + (opts.scanMinutes ?? 20) * 60_000,
  });
  writeFileSync(indexFile, JSON.stringify(pageIndex), "utf8");
  if (discovery.located.length || derived.length)
    write((p) => {
      applyDerivedLiveTypes(p);
      copyEdges(plan, p, discovery.located);
    });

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
    page: opts.page,
    touched: opts.touched,
    skip,
    extraPages: discovery.extraPages,
  });
  const unauditable = unplaced.filter((u) => !parents.has(u.name));
  if (targets.length === 0 && designRows.length === 0) {
    await closeBrowser();
    // An empty selection is not a clean audit.
    console.error(
      chalk.red(
        `Nothing to audit — ${unauditable.length} component(s) cannot be located, ${resumedDone} already done this run.`,
      ),
    );
    return 2;
  }

  const rows: AuditRow[] = [...designRows];
  const prodBase = (t: AuditTarget) => t.component.reference?.url || prodUrl;
  // As `heatmap --golden`: prod cut from the recording where it can be, read live where it cannot. Not for a component
  // held to another site, nor from a recording made under capture options this command does not have.
  const golden =
    goldenLoaded && "rec" in goldenLoaded && !rulesMismatch(goldenLoaded.rec.meta.captureOptions, undefined)
      ? goldenLoaded.rec
      : null;
  const varies = golden ? variesMap(readProdVaries(opts.golden)) : null;
  let prodLive = 0;
  // With one page, a candidate that does not answer it answers no other component of it: the rest stays as it was,
  // instead of every row turning into "could not be measured".
  let candDown: string | null = null;
  try {
    const started = await pool(targets, opts.parallel ?? 2, deadline, async (t) => {
      if (candDown) return;
      const t0 = Date.now();
      const results: HeatmapViewportResult[] = [];
      for (const spec of specs) {
        const prefix = `audit-${norm(t.component.name).slice(0, 40)}`;
        const g =
          golden && !t.component.reference?.url && !spec.size
            ? goldenPage(golden, t.page.path, spec.viewport)
            : undefined;
        const probe = usableProbe(g);
        const cut =
          g && probe ? goldenSection(g, probe, t.prodSelector, artifactPaths(outDir, prefix, spec.label)) : null;
        const prodGolden = cut && !("why" in cut) ? { ...cut.capture, placement: cut.placement } : undefined;
        if (!prodGolden) prodLive++;
        const r = await compare(browser as Browser, {
          spec,
          ...(prodGolden ? { prodGolden } : {}),
          prodUrl: new URL(t.page.path, prodBase(t)).toString(),
          candUrl: new URL(t.page.path, opts.cand).toString(),
          selector: t.prodSelector,
          candSelector: t.candSelector,
          waitMs: Number.parseInt(opts.wait ?? "2000", 10),
          outDir,
          prefix,
        });
        if (opts.page && r.cand.failed) {
          candDown = r.cand.failed;
          return;
        }
        results.push(
          g && prodGolden ? setAsideProdVaries(r, varies?.get(captureKey(g.cap)), frameOffset(prodGolden)) : r,
        );
      }
      const row = summarize(t, results, (Date.now() - t0) / 1000);
      rows.push(row);
      write((p) => recordRow(p, row, now().toISOString(), opts.dir));
    });
    if (candDown) console.error(chalk.yellow(`stopped: the candidate's ${opts.page} failed (${candDown})`));
    if (started < targets.length) {
      console.error(
        chalk.yellow(`time budget reached — ${targets.length - started} component(s) not started`),
      );
    }
  } finally {
    await closeBrowser();
  }

  const counts = { identical: 0, differs: 0, inconclusive: 0 };
  for (const r of rows) counts[r.verdict]++;
  let inherited: string[] = [];
  if (parents.size)
    write((p) => {
      inherited = recordInherited(p, parents, startedAt, now().toISOString());
    });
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
    locatedServer: discovery.locatedServer.length,
    locatedRenderedOnly: discovery.locatedRenderedOnly.length,
    notFoundOnAnyPage: discovery.notFound.length,
    locatedByFolder: {
      server: groupByFolder(plan, discovery.locatedServer),
      renderedOnly: groupByFolder(plan, discovery.locatedRenderedOnly),
    },
    notSeenByFolder: groupByFolder(plan, discovery.notFound),
    unreadablePages: discovery.unreadable,
    scanNotStarted: discovery.notStarted,
    scannedPages: discovery.scanned,
    scanFrom: scan.from,
    scanCached: discovery.fromCache,
    audited: rows.length,
    /** Component-viewports whose prod side was loaded from the site, not cut from `--golden`. */
    prodLive,
    ...(candDown ? { candDown } : {}),
    designDeferred,
    unauditable,
    rows,
    top,
  };

  if (opts.json) console.log(JSON.stringify(summary));
  else printSummary(summary);
  if (counts.differs > 0) return 1;
  // Design rows cut by --limit are owed a reading: the run is partial until --resume reaches them.
  return counts.identical > 0 && designDeferred.length === 0 ? 0 : 2;
}

/**
 * The summary for a run with no prod: only design nodes could be judged, so there is no edge scan to
 * report. `notMeasured` (rows with no design node) and `deferred` (cut by --limit) are printed, and
 * either keeps the exit at 2 when nothing differs: a pass would claim rows nobody compared.
 */
function reportDesignOnly(
  rows: readonly AuditRow[],
  left: { notMeasured: string[]; deferred: string[] },
  json?: boolean,
): number {
  const counts = { identical: 0, differs: 0, inconclusive: 0 };
  for (const r of rows) counts[r.verdict]++;
  if (json)
    console.log(
      JSON.stringify({ ...counts, audited: rows.length, notMeasured: left.notMeasured, designDeferred: left.deferred, rows }),
    );
  else {
    console.log(
      `\n${chalk.bold("plan audit (design)")} — ${rows.length} audited: ${chalk.green(`${counts.identical} identical`)}, ${chalk.red(`${counts.differs} differs`)}, ${chalk.yellow(`${counts.inconclusive} inconclusive`)}`,
    );
    for (const r of rows)
      console.log(`  ${r.verdict === "identical" ? "=" : r.verdict === "differs" ? "≠" : "?"} ${r.name} ${chalk.gray(`${r.page} ${r.diffPct === null ? "" : `${r.diffPct.toFixed(3)}% `}${r.reason ? `— ${r.reason}` : ""}`)}`);
    if (left.deferred.length)
      console.log(chalk.yellow(`  ${left.deferred.length} design node(s) deferred by --limit (run again with --resume): ${left.deferred.join(", ")}`));
    if (left.notMeasured.length)
      console.log(
        chalk.yellow(
          `  ${left.notMeasured.length} component(s) not measured — no design node and no --prod to compare against: ${left.notMeasured.join(", ")}`,
        ),
      );
  }
  if (counts.differs > 0) return 1;
  return counts.identical > 0 && left.notMeasured.length === 0 && left.deferred.length === 0 ? 0 : 2;
}

function printSummary(s: {
  identical: number;
  differs: number;
  inconclusive: number;
  audited: number;
  designDeferred: string[];
  unauditable: { name: string }[];
  inherited: number;
  derivedKeys: number;
  located: number;
  notFoundOnAnyPage: number;
  scannedPages: number;
  scanFrom: Partial<Record<ScanTier, number>>;
  scanCached: number;
  locatedServer: number;
  locatedRenderedOnly: number;
  locatedByFolder: { server: Record<string, string[]>; renderedOnly: Record<string, string[]> };
  notSeenByFolder: Record<string, string[]>;
  unreadablePages: string[];
  scanNotStarted: number;
  rows: AuditRow[];
  top: AuditRow[];
}): void {
  console.log(
    `\n${chalk.bold("plan audit")} — ${s.audited} audited: ${chalk.green(`${s.identical} identical`)}, ${chalk.red(`${s.differs} differs`)}, ${chalk.yellow(`${s.inconclusive} inconclusive`)}${s.unauditable.length ? chalk.gray(` (${s.unauditable.length} not locatable)`) : ""}${s.inherited ? chalk.gray(` (${s.inherited} inherited from a parent section)`) : ""}`,
  );
  if (s.designDeferred.length)
    console.log(
      chalk.yellow(`  ${s.designDeferred.length} design node(s) deferred by --limit (run again with --resume): ${s.designDeferred.join(", ")}`),
    );
  const chosen = Object.values(s.scanFrom).reduce((a, b) => a + (b ?? 0), 0);
  const bySource = Object.entries(s.scanFrom)
    .map(([k, v]) => `${v} ${k}`)
    .join(", ");
  console.log(
    chalk.gray(
      `  edge scan: ${s.scannedPages} prod page(s) read of ${chosen} chosen (${bySource}; ${s.scanCached} from cache), ${s.unreadablePages.length} unreadable${s.scanNotStarted ? `, ${s.scanNotStarted} not started (time budget)` : ""}`,
    ),
  );
  console.log(
    chalk.gray(
      `  located ${s.located}: ${s.locatedServer} in the server HTML, ${s.locatedRenderedOnly} only after render; ${s.notFoundOnAnyPage} not seen on any readable page`,
    ),
  );
  const folders = new Set([
    ...Object.keys(s.locatedByFolder.server),
    ...Object.keys(s.locatedByFolder.renderedOnly),
    ...Object.keys(s.notSeenByFolder),
  ]);
  for (const f of [...folders].sort())
    console.log(
      chalk.gray(
        `    ${f}: ${s.locatedByFolder.server[f]?.length ?? 0} server, ${s.locatedByFolder.renderedOnly[f]?.length ?? 0} rendered-only, ${s.notSeenByFolder[f]?.length ?? 0} not seen`,
      ),
    );
  if (s.unreadablePages.length)
    console.log(chalk.yellow(`  unreadable (render failed, not counted as absent): ${s.unreadablePages.join(" ")}`));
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
