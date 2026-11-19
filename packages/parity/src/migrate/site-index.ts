import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { classifyPath } from "../engine/sitemap-discover.ts";
import { DEFAULT_MILESTONE } from "./milestones.ts";
import type { MigrationPlan, PlanComponent } from "./plan.ts";
import { segmentOf } from "./progress.ts";

/**
 * The site index: what a background crawl of prod found on each page, kept on disk so it survives
 * a stop/restart. Pure data and arithmetic here; the crawler (`commands/site-index.ts`) does the I/O.
 *
 * Two rules the numbers hang on:
 * - A page that could not be read is in `unreadable`, never in `pages`. A page with no sections and
 *   a page we failed to read look the same in a map of keys, and the first reads as "the component
 *   is not here".
 * - "Never seen" is only a claim once the crawl covered the whole sitemap. Until then
 *   {@link legacyCandidates} is empty, not short.
 */

const SITE_INDEX_FILE = "site-index.json";

/** `where: "rendered"` = only in the DOM after the scroll; the server HTML never carried it. */
interface IndexedSection {
  key: string;
  n: number;
  where: "server" | "rendered";
}

export interface IndexedPage {
  kind: string;
  scannedAt: string;
  sections: IndexedSection[];
}

export interface SiteIndex {
  version: 1;
  prod: string;
  startedAt: string;
  /** The scan list, in crawl order. Fixed at the first run so a restart continues the same crawl. */
  queue: string[];
  /** Sitemap URLs the list was cut from: more than `queue` means `--max-pages` bounded it. */
  sitemapTotal: number;
  /** Paths robots.txt disallows for the crawler: never fetched, never counted as absent. */
  disallowed: string[];
  pages: Record<string, IndexedPage>;
  unreadable: Record<string, { at: string; attempts: number }>;
  /** Every queued page was read. The only state in which "never seen" is a finding. */
  complete: boolean;
  /** Per component: where it was seen. `pages` is capped, `reach` is the true count. */
  components: Record<string, { reach: number; pages: string[]; keyless?: true }>;
  /** Set only when `complete`: components nothing on the site renders. The owner's call, never made here. */
  legacyCandidates: string[];
  /** Crawled templates with no plan component located on them: not added to the plan (nothing to port from), counted here. */
  unlocatedTemplates?: number;
  /** The `--max-pages` cut, kept so a resume without the flag stays bounded instead of becoming a full crawl. */
  maxPages?: number;
  /**
   * The live process, so a second one is not started and a resume knows whether to restart.
   * `flushGapMs` is how long a healthy crawler goes between heartbeats (`--every` pages at the
   * crawl rate): the heartbeat only moves on a flush, so "stuck" has to scale with it.
   */
  run?: { pid: number; startedAt: string; heartbeat: string; flushGapMs?: number };
}

const MAX_PAGES_LISTED = 50;
/** A page that fails this many reads stops being retried: it is reported, and it blocks `complete`. */
export const MAX_ATTEMPTS = 3;

/** Minutes without a heartbeat after which a live crawler is reported stuck. */
const STUCK_MIN = 15;

export function loadSiteIndex(dir: string): SiteIndex | null {
  const p = join(dir, SITE_INDEX_FILE);
  if (!existsSync(p)) return null;
  try {
    return JSON.parse(readFileSync(p, "utf8")) as SiteIndex;
  } catch {
    // A torn write is the crawler's own bug, and the crawl is cheaper to resume than to guess at.
    return null;
  }
}

/** Write-then-rename: a reader (hub, orchestrator) never sees half a file. */
export function saveSiteIndex(dir: string, index: SiteIndex): void {
  const p = join(dir, SITE_INDEX_FILE);
  writeFileSync(`${p}.tmp`, JSON.stringify(index), "utf8");
  renameSync(`${p}.tmp`, p);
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
 * Every key a component can be looked up by on a page. After a framework upgrade the plan names
 * components by the new block map (`redesign-footer`) while prod pages still declare the old
 * section key, so a row answers to its declared type, its recorded aliases, and the key its file
 * implies. The selector is tried too, never only as a fallback: a derived key that prod does not
 * declare (the file moved in the upgrade) would otherwise hide a component that is on every page.
 */
function keysOf(c: Pick<PlanComponent, "liveType" | "aliases" | "file" | "selector">): string[] {
  const keys = [c.liveType, ...(c.aliases ?? []), deriveLiveType(c.file), c.selector ? `sel:${c.selector}` : null];
  return [...new Set(keys.filter(Boolean) as string[])];
}

/** Selectors to count on each page: every component's, since {@link keysOf} looks them all up. */
export const selectorsOf = (plan: MigrationPlan): string[] => [
  ...new Set(plan.components.flatMap((c) => (c.selector ? [c.selector] : []))),
];

function pageDone(index: SiteIndex, path: string): boolean {
  return path in index.pages || (index.unreadable[path]?.attempts ?? 0) >= MAX_ATTEMPTS;
}

/** Pages still to read, in crawl order. A failed page is retried until {@link MAX_ATTEMPTS}. */
export const pending = (index: SiteIndex): string[] =>
  index.queue.filter((p) => !pageDone(index, p));

/** Recompute everything derived from `pages`: reach per component, `complete`, the legacy list. */
export function refresh(index: SiteIndex, plan: MigrationPlan | null): SiteIndex {
  const scanned = Object.keys(index.pages);
  const seen = new Map<string, string[]>();
  for (const path of scanned)
    for (const s of index.pages[path]?.sections ?? [])
      seen.set(s.key, [...(seen.get(s.key) ?? []), path]);
  index.components = {};
  for (const c of plan?.components ?? []) {
    const keys = keysOf(c);
    // A row with nothing to look for still gets an entry: leaving it out is what made 24 of 216
    // read as "all components, none unseen".
    if (!keys.length) {
      index.components[c.name] = { reach: 0, pages: [], keyless: true };
      continue;
    }
    const at = [...new Set(keys.flatMap((k) => seen.get(k) ?? []))];
    index.components[c.name] = { reach: at.length, pages: at.slice(0, MAX_PAGES_LISTED) };
  }
  // Complete = the sitemap was cut whole (not bounded by --max-pages), nothing left to read, and no
  // page is stuck unreadable. A crawl with a hole in it cannot say a component is absent.
  index.complete =
    index.queue.length > 0 &&
    index.queue.length >= index.sitemapTotal &&
    index.queue.every((p) => p in index.pages);
  index.legacyCandidates = index.complete && plan ? legacyCandidates(plan, index) : [];
  return index;
}

/**
 * Components the whole-site crawl never found: locatable (a section type or selector to look for),
 * unseen on every page, and nobody ruled on them. Candidates for the owner's `vanished`/`skipped`
 * call; the crawler never makes it. Empty until the crawl is complete.
 */
function legacyCandidates(plan: MigrationPlan, index: SiteIndex): string[] {
  if (!index.complete) return [];
  return plan.components
    .filter((c) => {
      const row = index.components[c.name];
      if (!row || row.keyless || row.reach > 0) return false;
      const s = segmentOf({ status: c.status, verdict: c.verified?.verdict ?? null });
      return (s === "notStarted" || s === "unmeasured") && !c.verified?.page;
    })
    .map((c) => c.name);
}

/**
 * Fold the crawl into the plan, additively: a component is added to a plan page's list when the
 * crawl saw it there, and its measured `reach` is written. Statuses, decisions and edges already
 * there are untouched. It also ADDS pages: one `from: "site-index"` row per crawled template that
 * has a plan component on it and none of the plan's own pages (see `discoverPages`). Returns
 * whether anything changed.
 */
export function mergeIndexIntoPlan(plan: MigrationPlan, index: SiteIndex): boolean {
  const byKey = new Map<string, PlanComponent[]>();
  for (const c of plan.components)
    for (const k of keysOf(c)) byKey.set(k, [...(byKey.get(k) ?? []), c]);
  let changed = discoverPages(plan, index, byKey);
  for (const c of plan.components) {
    const row = index.components[c.name];
    if (row && c.reach !== row.reach) {
      c.reach = row.reach;
      changed = true;
    }
  }
  for (const page of plan.pages) {
    const ip = index.pages[page.path];
    if (!ip) continue;
    for (const s of ip.sections) {
      for (const c of byKey.get(s.key) ?? []) {
        if (page.components?.includes(c.name)) continue;
        page.components = [...(page.components ?? []), c.name];
        if (s.n > 1) page.instances = { ...page.instances, [c.name]: s.n };
        changed = true;
      }
    }
  }
  return changed;
}

const SAMPLES = 3;
/** A section on fewer than this share of a kind's pages is content that varies per instance, not layout. */
const REQUIRED_SHARE = 0.6;

/**
 * Add the crawled pages the plan lacks, one plan page per TEMPLATE. A template is the page kind plus
 * the set of REQUIRED section keys (the page's own, not plan names): those on at least {@link REQUIRED_SHARE} of that kind's pages
 * (header, footer, product grid, filters...). Banners, SEO text and shelves come and go per
 * category, so they must not split a template: keyed on the exact section list, a live store had 57
 * "templates" for category pages. The exact lists survive as `variants` on the template, so nothing
 * is hidden. A page missing a required section (a listing with no filters) keys differently and
 * stays its own template. The representative is the shortest path; the rest are
 * `templateInstances` and a few `samples`.
 *
 * Merge, never overwrite: pages the plan had keep their status and decisions. Rows this function
 * added (`from: "site-index"`) are refreshed on a rerun, and a stale one (its template no longer
 * exists) is dropped while still `pending`, as is one a plan page has since joined; a row someone
 * moved on is kept. A row keyed by an older rule is re-keyed by its path or samples, not orphaned.
 * A template with no plan component on it is not added; `unlocatedTemplates` counts them.
 * ponytail: frequency is judged per kind over the pages crawled so far, so a bounded crawl can shift
 * the set.
 */
function discoverPages(plan: MigrationPlan, index: SiteIndex, byKey: Map<string, PlanComponent[]>) {
  const entries = Object.entries(index.pages).map(([path, ip]) => ({
    path,
    kind: ip.kind || classifyPath(path),
    // The template is judged on the page's own section KEYS, so a change to the plan (renames, new
    // rows) never re-keys a template; the plan's component names only label what is located on it.
    keys: [...new Set(ip.sections.map((s) => s.key))],
    names: [...new Set(ip.sections.flatMap((s) => (byKey.get(s.key) ?? []).map((c) => c.name)))],
  }));
  const perKind = new Map<string, { total: number; count: Map<string, number> }>();
  for (const e of entries) {
    const k = perKind.get(e.kind) ?? { total: 0, count: new Map() };
    k.total++;
    for (const n of e.keys) k.count.set(n, (k.count.get(n) ?? 0) + 1);
    perKind.set(e.kind, k);
  }
  const groups = new Map<string, TemplateGroup>();
  for (const e of entries) {
    const k = perKind.get(e.kind) as { total: number; count: Map<string, number> };
    const required = e.keys.filter((n) => (k.count.get(n) ?? 0) / k.total >= REQUIRED_SHARE);
    const id = templateId(`${e.kind}|${[...required].sort().join(",")}`);
    const g: TemplateGroup = groups.get(id) ?? { kind: e.kind, paths: [], variants: new Map(), located: false };
    g.paths.push(e.path);
    g.located ||= e.names.length > 0;
    const vk = e.names.join(",");
    const v = g.variants.get(vk) ?? { sections: e.names, paths: [] };
    v.paths.push(e.path);
    g.variants.set(vk, v);
    groups.set(id, g);
  }
  // A template with no plan component on it is an empty plan page: nothing to port or compare.
  let unlocated = 0;
  for (const [id, g] of groups)
    if (!g.located) {
      groups.delete(id);
      unlocated++;
    }
  let changed = index.unlocatedTemplates !== unlocated;
  index.unlocatedTemplates = unlocated;
  const shortest = (a: string, b: string) => a.length - b.length || a.localeCompare(b);
  const rank = (kind: string) => {
    const i = DEFAULT_MILESTONE.pages.indexOf(kind);
    return i < 0 ? DEFAULT_MILESTONE.pages.length : i;
  };
  const planned = new Set(plan.pages.filter((p) => p.from !== "site-index").map((p) => p.path));
  // A row written under an older id rule is the same template when its path (or a sample) is still
  // in a group: re-key it rather than orphan it, so its status and board card survive.
  const claimed = new Set(plan.pages.flatMap((p) => (p.from === "site-index" && p.template && groups.has(p.template) ? [p.template] : [])));
  for (const p of plan.pages) {
    if (p.from !== "site-index" || (p.template && groups.has(p.template))) continue;
    const hit = [...groups].find(([id, g]) => !claimed.has(id) && g.paths.some((x) => x === p.path || p.samples?.includes(x)));
    if (!hit) continue;
    p.template = hit[0];
    claimed.add(hit[0]);
    changed = true;
  }
  const before = plan.pages.length;
  // Pending rows go when their template is gone, or when a page the plan has itself joined it (it
  // was a template on its own when the row was added): the plan page now stands for the group.
  plan.pages = plan.pages.filter((p) => {
    if (!(p.from === "site-index" && p.status === "pending")) return true;
    const g = p.template ? groups.get(p.template) : undefined;
    return Boolean(g) && !g?.paths.some((x) => planned.has(x));
  });
  if (plan.pages.length !== before) changed = true;
  const added = new Map(plan.pages.filter((p) => p.from === "site-index").map((p) => [p.template, p]));
  const fresh = [...groups.entries()]
    .map(([template, g]) => ({ template, ...g, paths: g.paths.sort(shortest) }))
    .filter((g) => added.has(g.template) || !g.paths.some((p) => planned.has(p)))
    .sort((a, b) => rank(a.kind) - rank(b.kind) || b.paths.length - a.paths.length);
  for (const g of fresh) {
    const rep = g.paths[0] as string;
    const samples = g.paths.slice(1, 1 + SAMPLES);
    const variants = [...g.variants.values()]
      .map((v) => ({ sections: v.sections, instances: v.paths.length, sample: v.paths.sort(shortest)[0] as string }))
      .sort((a, b) => b.instances - a.instances || shortest(a.sample, b.sample));
    const had = added.get(g.template);
    if (had) {
      if (
        had.templateInstances !== g.paths.length ||
        had.samples?.join() !== samples.join() ||
        JSON.stringify(had.variants) !== JSON.stringify(variants)
      ) {
        had.templateInstances = g.paths.length;
        had.samples = samples;
        had.variants = variants;
        changed = true;
      }
      continue;
    }
    plan.pages.push({
      path: rep,
      kind: g.kind,
      status: "pending",
      template: g.template,
      from: "site-index",
      templateInstances: g.paths.length,
      samples,
      variants,
    });
    changed = true;
  }
  return changed;
}

interface TemplateGroup {
  kind: string;
  paths: string[];
  variants: Map<string, { sections: string[]; paths: string[] }>;
  /** At least one plan component was found on one of its pages. */
  located: boolean;
}

const templateId = (key: string) =>
  `${key.split("|")[0]}#${createHash("sha1").update(key).digest("hex").slice(0, 8)}`;

export interface IndexProgress {
  scanned: number;
  total: number;
  /** Components seen on at least one page. */
  located: number;
  /** Components with something to look for, not (yet) seen on any page: not "absent" until the crawl is complete. */
  unseen: number;
  /** Every plan component: `located + unseen + unlocatable`. */
  planned: number;
  /** No section key or selector to look for: never findable, so neither seen nor unseen, and never a legacy claim. */
  unlocatable: number;
  /** Crawled templates with no plan component on them, not added to the plan. */
  unlocatedTemplates: number;
}

export function progressOf(index: SiteIndex): IndexProgress {
  const rows = Object.values(index.components);
  return {
    scanned: Object.keys(index.pages).length,
    total: index.queue.length,
    located: rows.filter((r) => r.reach > 0).length,
    unseen: rows.filter((r) => r.reach === 0 && !r.keyless).length,
    planned: rows.length,
    unlocatable: rows.filter((r) => r.keyless).length,
    unlocatedTemplates: index.unlocatedTemplates ?? 0,
  };
}

/** Is the recorded crawler process alive? A stale pid file is not a running crawl. */
export function isRunning(
  index: SiteIndex | null,
  alive: (pid: number) => boolean = pidAlive,
): boolean {
  return Boolean(index?.run && alive(index.run.pid));
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * What the hub shows: progress, whether the crawler is alive, a time estimate from the pages read
 * per minute since the start, and the legacy candidates once the crawl is complete.
 */
export function siteIndexSummary(dir: string, now = Date.now()) {
  const index = loadSiteIndex(dir);
  if (!index) return null;
  const p = progressOf(index);
  const running = isRunning(index);
  const mins = (now - Date.parse(index.startedAt)) / 60_000;
  const left = p.total - p.scanned;
  // ponytail: rate over the whole span since startedAt, so a long pause reads as a slow crawl;
  // a per-run window if the ETA misleads after restarts.
  const etaMin =
    running && p.scanned > 0 && mins > 0 && left > 0 ? Math.ceil(left / (p.scanned / mins)) : null;
  // A live pid that has not flushed in a long while is hung (a render that never returns), not slow.
  // The heartbeat moves only on a flush, every `--every` pages, so the limit is 3 flush gaps when
  // that is longer than the fixed floor. A missing or unparseable heartbeat falls back to startedAt;
  // with neither, nothing can be said: `unknown`, never a healthy `false`.
  let stalledMin: number | null = 0;
  let stuck: boolean | null = false;
  if (running && index.run) {
    const at = [index.run.heartbeat, index.run.startedAt].map((t) => Date.parse(t)).find((t) => !Number.isNaN(t));
    if (at === undefined) {
      stalledMin = null;
      stuck = null;
    } else {
      stalledMin = (now - at) / 60_000;
      stuck = stalledMin > Math.max(STUCK_MIN, (3 * (index.run.flushGapMs ?? 0)) / 60_000);
    }
  }
  return {
    ...p,
    running,
    stuck,
    unknown: stuck === null,
    stalledMin: stalledMin === null ? null : Math.round(stalledMin),
    complete: index.complete,
    bounded: index.sitemapTotal > index.queue.length,
    unreadable: Object.keys(index.unreadable).filter((u) => !(u in index.pages)).length,
    disallowed: index.disallowed.length,
    etaMin,
    legacyCandidates: index.legacyCandidates,
    singlePage: Object.entries(index.components)
      .filter(([, r]) => r.reach === 1)
      .map(([n]) => n),
  };
}

/**
 * Re-apply an index already on disk to the plan, without crawling: the plan's components may have
 * changed (or been matched by a better rule) since the pages were read. Same write the crawler
 * does on each flush.
 */
export function remerge(index: SiteIndex, plan: MigrationPlan): void {
  refresh(index, plan);
  mergeIndexIntoPlan(plan, index);
}
