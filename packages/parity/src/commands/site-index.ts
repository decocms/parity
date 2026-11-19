import { mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import chalk from "chalk";
import { resolveSitemapUrls } from "../diff/sitemap.ts";
import { type ParsedRobots, fetchRobots, parseRobots } from "../diff/robots.ts";
import { launchBrowser } from "../engine/browser.ts";
import { classifyPath } from "../engine/sitemap-discover.ts";
import { emitEvent } from "../events.ts";
import { loadPlan, savePlan } from "../migrate/plan.ts";
import {
  type IndexedPage,
  MAX_ATTEMPTS,
  type SiteIndex,
  isRunning,
  loadSiteIndex,
  mergeIndexIntoPlan,
  pending,
  progressOf,
  refresh,
  remerge,
  saveSiteIndex,
  selectorsOf,
  siteIndexSummary,
} from "../migrate/site-index.ts";
import { collectTouchedRoutes, readDom, renderPage, selectScanPages } from "./plan-audit.ts";

/**
 * `parity site index` — a background crawl that maps components to pages while the migration runs.
 *
 * Discovery captures only the core pages so the run starts at once; this fills in the rest of the
 * site without holding anything up. It is deliberately slow and polite: a low page rate, one or two
 * pages at a time, robots.txt honoured, and it never logs in (it only ever GETs public pages, with
 * no cookies of ours). State lives in `<dir>/site-index.json`, so stopping it loses nothing.
 *
 * A page the render could not read is recorded as unreadable and retried on a later run; it is never
 * folded into "no sections here", because that is what an absent component looks like.
 */

const CRAWLER_UA =
  "Mozilla/5.0 (compatible; parity-cli/0.1; +https://github.com/decocms/parity)";

export interface SiteIndexOptions {
  dir: string;
  /** Optional on a resume: the site-index.json knows it. */
  prod?: string;
  maxPages?: number;
  /** On a resume: drop the stored `--max-pages` bound and crawl the whole scan list. */
  full?: boolean;
  /** Pages started per minute, across all workers. Default 6. */
  rate?: number;
  /** Pages in flight, 1 or 2. */
  parallel?: number;
  /** Flush the index, merge the plan and emit `index-progress` every N pages. */
  every?: number;
}

export interface SiteIndexDeps {
  sitemapPaths?: () => Promise<string[]>;
  robots?: () => Promise<ParsedRobots | null>;
  fetchHtml?: (path: string) => Promise<string | null>;
  renderHtml?: (path: string) => Promise<string | null>;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Checked before each page starts; the signal handlers set the real one. */
  shouldStop?: () => boolean;
}

/** Longest matching rule wins, Allow on a tie; `*` and a trailing `$` as in the robots draft. */
export function robotsAllows(robots: ParsedRobots | null, path: string): boolean {
  if (!robots) return true;
  const group =
    robots.userAgents["parity-cli"] ?? robots.userAgents.parity ?? robots.userAgents["*"];
  if (!group) return true;
  const len = (rule: string) => {
    if (!rule) return -1; // an empty Disallow allows everything
    // `$` is left unescaped on purpose: a trailing one is the end anchor.
    const re = new RegExp(`^${rule.replace(/[.+?^{}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*")}`);
    return re.test(path) ? rule.length : -1;
  };
  const dis = Math.max(-1, ...group.disallow.map(len));
  const alw = Math.max(-1, ...group.allow.map(len));
  return dis < 0 || alw >= dis;
}

/** One page, read twice: the server HTML and the rendered DOM. null = unreadable. */
async function readPage(
  path: string,
  selectors: readonly string[],
  fetchHtml: (p: string) => Promise<string | null>,
  renderHtml: (p: string) => Promise<string | null>,
  at: string,
): Promise<IndexedPage | null> {
  const [html, rhtml] = await Promise.all([
    fetchHtml(path).catch(() => null),
    renderHtml(path).catch(() => null),
  ]);
  // The rendered read is the one that says a page is readable: without it the deferred sections the
  // server never sends would read as missing.
  if (!rhtml) return null;
  const s = readDom(html ?? "", selectors);
  const r = readDom(rhtml, selectors);
  const flat = (d: { keys: Record<string, number>; sel: Record<string, number> }) => ({
    ...d.keys,
    ...Object.fromEntries(Object.entries(d.sel).map(([k, n]) => [`sel:${k}`, n])),
  });
  const server = flat(s);
  const rendered = flat(r);
  const sections = Object.keys({ ...server, ...rendered })
    .map((key) => ({
      key,
      n: Math.max(server[key] ?? 0, rendered[key] ?? 0),
      where: (server[key] ? "server" : "rendered") as "server" | "rendered",
    }))
    .filter((x) => x.n > 0);
  return { kind: classifyPath(path), scannedAt: at, sections };
}

/**
 * One crawl per site, however the URL is spelled: host case, a default port, a query or fragment
 * and trailing slashes are not a different site. null = not a URL.
 */
export const sameSite = (u: string): string | null => {
  try {
    const x = new URL(u.trim());
    return `${x.origin}${x.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
};

const LOCK = "site-index.lock";
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === "EPERM";
  }
};
const readLockPid = (dir: string): number | null => {
  try {
    return (JSON.parse(readFileSync(join(dir, LOCK), "utf8")) as { pid?: number }).pid ?? null;
  } catch {
    return null;
  }
};

/**
 * Take the per-migration lock with O_EXCL before any network I/O: the pid in site-index.json is
 * written only after robots, sitemap and the browser launch, and two near-simultaneous starts both
 * passed `isRunning` in that gap. A lock held by a dead pid (or ours) is stale and taken over.
 */
function claimLock(dir: string): boolean {
  const body = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() });
  for (let i = 0; i < 2; i++) {
    try {
      writeFileSync(join(dir, LOCK), body, { flag: "wx" });
      return true;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      const pid = readLockPid(dir);
      if (pid && pid !== process.pid && alive(pid)) return false;
      try {
        unlinkSync(join(dir, LOCK));
      } catch {}
    }
  }
  return false;
}

const toPath = (u: string, base: string) => {
  try {
    const x = new URL(u, base);
    return x.pathname + x.search || "/";
  } catch {
    return null;
  }
};

export async function siteIndexCommand(
  opts: SiteIndexOptions,
  deps: SiteIndexDeps = {},
): Promise<number> {
  mkdirSync(opts.dir, { recursive: true });
  if (!claimLock(opts.dir)) {
    console.error(
      chalk.red(
        `A site index crawl is already running (pid ${readLockPid(opts.dir) ?? "?"}). One per migration.`,
      ),
    );
    return 3;
  }
  try {
    return await crawl(opts, deps);
  } finally {
    // Only our own lock: a failed claim never reaches here.
    try {
      unlinkSync(join(opts.dir, LOCK));
    } catch {}
  }
}

async function crawl(opts: SiteIndexOptions, deps: SiteIndexDeps): Promise<number> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const every = Math.max(1, opts.every ?? 10);
  const parallel = Math.min(2, Math.max(1, opts.parallel ?? 1));
  const rate = Math.max(0.5, opts.rate ?? 6);
  mkdirSync(opts.dir, { recursive: true });

  let index = loadSiteIndex(opts.dir);
  // The restart command may omit --prod (the state knows it), and "https://x.com" is the crawl that
  // "https://x.com/" started: a string compare reset a 1000-page crawl to zero over a slash.
  const given = opts.prod ?? index?.prod;
  if (!given) {
    console.error(chalk.red("--prod <url> is required (no site-index.json to read it from)."));
    return 2;
  }
  const prod = sameSite(given);
  if (!prod) {
    console.error(chalk.red(`--prod ${given} is not a URL.`));
    return 2;
  }
  // A different site is refused, not restarted: starting over would wipe the pages already read.
  if (index && sameSite(index.prod) !== prod) {
    console.error(
      chalk.red(
        `site-index.json belongs to ${index.prod}, not ${prod}. Delete it to start a new crawl; refusing to overwrite its pages.`,
      ),
    );
    return 2;
  }
  if (index?.run && index.run.pid !== process.pid && isRunning(index)) {
    console.error(
      chalk.red(`A site index crawl is already running (pid ${index.run.pid}). One per migration.`),
    );
    return 3;
  }

  let robots: ParsedRobots | null = null;
  try {
    robots = await (deps.robots
      ? deps.robots()
      : fetchRobots(prod).then((t) => (t ? parseRobots(t) : null)));
  } catch {
    robots = null;
  }

  const scanList = async () => {
    const sitemap = await (deps.sitemapPaths
      ? deps.sitemapPaths()
      : resolveSitemapUrls(prod).then((us) => us.flatMap((u) => toPath(u, prod) ?? []))
    ).catch(() => [] as string[]);
    const touched = collectTouchedRoutes(opts.dir);
    // Routes the run touched first (campaign landings live there and in no sitemap), then the
    // sitemap interleaved by page kind so a crawl stopped early still has seen every kind.
    return selectScanPages(
      { events: touched.events, sweeps: touched.sweeps, cards: touched.cards, sitemap },
      Number.POSITIVE_INFINITY,
    ).paths;
  };
  if (index) {
    // A resume: the sitemap moves a little between runs. Append what is new, never touch `pages`
    // or `unreadable`; the queue only grows, so a failed sitemap read cannot shrink the crawl.
    // The `--max-pages` cut is kept: a resume without the flag must not turn a bounded crawl into
    // a full one. `--full` lifts it, an explicit `--max-pages` replaces it.
    if (opts.full) index.maxPages = undefined;
    else if (opts.maxPages) index.maxPages = opts.maxPages;
    const cap = index.maxPages ?? Number.POSITIVE_INFINITY;
    const all = await scanList();
    const have = new Set(index.queue);
    const gone = new Set(index.disallowed);
    for (const p of all) {
      if (have.has(p) || gone.has(p)) continue;
      if (!robotsAllows(robots, p)) index.disallowed.push(p);
      else if (index.queue.length < cap) index.queue.push(p);
    }
    index.sitemapTotal = Math.max(index.sitemapTotal, all.length);
  } else {
    const all = await scanList();
    if (all.length === 0) {
      // Nothing to crawl is not a finished crawl.
      console.error(chalk.red("Nothing to index: no sitemap and no routes the run touched."));
      return 2;
    }
    const allowed = all.filter((p) => robotsAllows(robots, p));
    index = {
      version: 1,
      prod,
      maxPages: opts.maxPages,
      startedAt: new Date(now()).toISOString(),
      queue: allowed.slice(0, opts.maxPages ?? allowed.length),
      // The whole list, robots-blocked pages included: a cut or a block means the crawl is bounded.
      sitemapTotal: all.length,
      disallowed: all.filter((p) => !allowed.includes(p)),
      pages: {},
      unreadable: {},
      complete: false,
      components: {},
      legacyCandidates: [],
    };
  }

  const gap = Math.max(60_000 / rate, (robots?.userAgents["*"]?.crawlDelay ?? 0) * 1000);
  const browser = deps.renderHtml ? null : await launchBrowser({ headless: true });
  const fetchHtml =
    deps.fetchHtml ??
    (async (path: string) => {
      try {
        const r = await fetch(new URL(path, prod), {
          signal: AbortSignal.timeout(20_000),
          headers: { "User-Agent": CRAWLER_UA },
        });
        return r.ok ? await r.text() : null;
      } catch {
        return null;
      }
    });
  const renderHtml =
    deps.renderHtml ??
    ((path: string) =>
      renderPage(browser as NonNullable<typeof browser>, new URL(path, prod).toString()));

  let stop = false;
  const onSignal = () => {
    stop = true;
  };
  process.on("SIGTERM", onSignal);
  process.on("SIGINT", onSignal);
  const stopped = () => stop || (deps.shouldStop?.() ?? false);

  const idx = index;
  idx.run = {
    pid: process.pid,
    startedAt: new Date(now()).toISOString(),
    heartbeat: new Date(now()).toISOString(),
    flushGapMs: every * gap,
  };
  // Claim the file now: until the first flush (every N pages, minutes at 6/min) a live crawler was
  // invisible to --status, so a resume started a second one over it.
  saveSiteIndex(opts.dir, idx);
  const flush = (final = false) => {
    // Reload the plan: decisions are made in it while we crawl, and only edges and `reach` are ours.
    const plan = loadPlan(opts.dir);
    refresh(idx, plan);
    if (plan && mergeIndexIntoPlan(plan, idx)) savePlan(opts.dir, plan);
    idx.run = final
      ? undefined
      : { ...(idx.run as NonNullable<SiteIndex["run"]>), heartbeat: new Date(now()).toISOString() };
    saveSiteIndex(opts.dir, idx);
    emitEvent(opts.dir, "index-progress", { ...progressOf(idx), complete: idx.complete });
  };

  let sels = selectorsOf(loadPlan(opts.dir) ?? ({ components: [] } as never));
  const todo = pending(idx);
  emitEvent(opts.dir, "index-start", {
    total: idx.queue.length,
    pending: todo.length,
    rate,
    parallel,
  });
  let sinceFlush = 0;
  let next = 0; // earliest start of the next page, shared by the workers: the rate is global
  const take = () => todo.shift();
  const worker = async () => {
    for (let path = take(); path && !stopped(); path = take()) {
      const at = Math.max(now(), next);
      next = at + gap;
      if (at > now()) await sleep(at - now());
      if (stopped()) break;
      const page = await readPage(path, sels, fetchHtml, renderHtml, new Date(now()).toISOString());
      if (page) {
        idx.pages[path] = page;
        delete idx.unreadable[path];
      } else {
        idx.unreadable[path] = {
          at: new Date(now()).toISOString(),
          attempts: (idx.unreadable[path]?.attempts ?? 0) + 1,
        };
      }
      if (++sinceFlush >= every) {
        sinceFlush = 0;
        flush();
        sels = selectorsOf(loadPlan(opts.dir) ?? ({ components: [] } as never));
      }
    }
  };
  try {
    await Promise.all(Array.from({ length: parallel }, worker));
  } finally {
    flush(true);
    process.off("SIGTERM", onSignal);
    process.off("SIGINT", onSignal);
    await browser?.close().catch(() => undefined);
  }
  if (idx.complete)
    emitEvent(opts.dir, "index-complete", {
      ...progressOf(idx),
      legacyCandidates: idx.legacyCandidates.length,
    });
  const p = progressOf(idx);
  const stuck = Object.entries(idx.unreadable).filter(([u]) => !(u in idx.pages)).length;
  console.log(
    `site index: ${p.scanned}/${p.total} pages, ${p.located} of ${p.planned} components seen, ${p.unseen} not seen yet${
      stuck ? `, ${stuck} unreadable (retried ${MAX_ATTEMPTS}x max, not counted as absent)` : ""
    }${idx.complete ? " — complete" : stopped() ? " — stopped, resumable" : " — incomplete"}`,
  );
  return 0;
}

const pagesByKind = (plan: { pages: { kind: string }[] }) => {
  const m: Record<string, number> = {};
  for (const p of plan.pages) m[p.kind] = (m[p.kind] ?? 0) + 1;
  return JSON.stringify(m);
};

/** `--remerge`: fold the index on disk into the plan again, no crawl. Refuses while a crawler runs. */
export function siteIndexRemerge(dir: string): number {
  const idx = loadSiteIndex(dir);
  const plan = loadPlan(dir);
  if (!idx || !plan) {
    console.error(chalk.red("Nothing to remerge: need both site-index.json and migration-plan.json."));
    return 2;
  }
  if (isRunning(idx)) {
    console.error(chalk.red(`A crawl is running (pid ${idx.run?.pid}); it merges on its own.`));
    return 3;
  }
  const before = progressOf(idx);
  remerge(idx, plan);
  savePlan(dir, plan);
  saveSiteIndex(dir, idx);
  const after = progressOf(idx);
  console.log(
    `site index remerged: located ${before.located} -> ${after.located} of ${after.planned}, unseen ${before.unseen} -> ${after.unseen}, ${after.unlocatable} unlocatable (no key to look for), pages by kind ${pagesByKind(plan)}, ${after.unlocatedTemplates} templates with no located component`,
  );
  return 0;
}

/** `--status`: one JSON line the orchestrator reads on resume. `running` is true only for a live pid. */
export function siteIndexStatus(dir: string): number {
  const s = siteIndexSummary(dir);
  console.log(JSON.stringify(s ?? { running: false, started: false }));
  return 0;
}

export interface StopDeps {
  alive?: (pid: number) => boolean;
  kill?: (pid: number, sig: NodeJS.Signals) => void;
  sleep?: (ms: number) => Promise<void>;
  graceMs?: number;
}

/**
 * `--stop`: SIGTERM the recorded crawler; it flushes and exits on its own. That signal only sets a
 * flag checked between pages, so a crawler hung inside a read never sees it: after a grace period
 * a pid still alive gets SIGKILL (the index on disk is the last flush; a resume loses at most
 * `--every` pages).
 */
export async function siteIndexStop(dir: string, deps: StopDeps = {}): Promise<number> {
  const isAlive = deps.alive ?? alive;
  const kill = deps.kill ?? ((pid, sig) => process.kill(pid, sig));
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const grace = deps.graceMs ?? 20_000;
  const idx = loadSiteIndex(dir);
  const pid = idx?.run?.pid ?? readLockPid(dir);
  if (!pid || !isAlive(pid)) {
    console.log("no site index crawl is running");
    return 0;
  }
  kill(pid, "SIGTERM");
  for (let waited = 0; waited < grace && isAlive(pid); waited += 500) await sleep(500);
  if (isAlive(pid)) {
    kill(pid, "SIGKILL");
    console.log(`site index crawl (pid ${pid}) ignored SIGTERM for ${grace / 1000}s: killed`);
    return 0;
  }
  console.log(`stopped site index crawl (pid ${pid})`);
  return 0;
}
