import { unreadablePage } from "../diff/page-inventory.ts";
/**
 * The crawl behind `parity inventory` (#1066): what routes production has and what a sample of them
 * renders. Deterministic and model-free: plain HTTP GETs of the server HTML, no browser.
 *
 * Where routes come from, each one keeping where it was found:
 *   - `sitemap`: every child of every sitemap index (robots.txt's, `/sitemap.xml`);
 *   - `platform`: what a platform adapter declares (`engine/platforms`, `routes`);
 *   - `nav` / `crawl`: the header and footer links / the body links of the home and of every page read.
 * Pages are read in two waves: the home, then a sample per page kind plus every route only a link
 * names (its status is the point: a broken or redirected link), then the same again over what the
 * first wave's pages link to. One level from each template, never a full crawl: hundreds of product
 * pages render one template, and reading them all costs the store's capacity for nothing.
 *
 * Bounds: a total time, requests at once, a delay between one worker's requests (robots.txt's
 * crawl-delay when longer), a page cap. A bound that stops it makes the inventory `partial`, with the
 * number of requests it left; never a complete inventory with fewer routes.
 *
 * When most of the pages that answered have a structure this reading does not recognise, it fails: the
 * few templates left would be planned on as if they were the store.
 */
import { parseRobots } from "../diff/robots.ts";
import { parseSitemap } from "../diff/sitemap.ts";
import { politeFetch } from "../engine/noise.ts";
import { STRUCTURE_ADAPTERS } from "../engine/platforms/index.ts";
import { classifyPath } from "../engine/sitemap-discover.ts";
import { type RoutesScope, inScope } from "../scope/routes.ts";
import { stepProgress } from "../step-progress.ts";
import {
  type CrawlRecord,
  type Inventory,
  type InventoryBounds,
  type RouteSource,
  blockedPage,
  buildInventory,
  readStructure,
  thirdPartyHosts,
  unrecognised,
} from "./inventory.ts";
import { classifyLiveStack } from "./sources/classify.ts";
import { extractSameOriginLinks, isDisallowedByRobots } from "./routes.ts";

export const DEFAULT_BOUNDS: InventoryBounds = {
  maxMs: 10 * 60_000,
  concurrency: 2,
  delayMs: 500,
  sample: 5,
  maxOther: 40,
  maxPages: 200,
};
/** More at once than this is no longer polite to a store whose capacity is not ours. */
const MAX_CONCURRENCY = 4;
const PAGE_TIMEOUT_MS = 20_000;
const MAX_SITEMAPS = 500;
const MAX_SITEMAP_URLS = 50_000;
const MAX_CRAWL_DELAY_MS = 10_000;
const PLATFORM_OWN = "the platform's own page (checkout, login, account)";
const PLATFORM_PAGE = /^\/(?:checkout|orderplaced)(?:\/|$)/i;
const UA = "Mozilla/5.0 (compatible; parity-cli/0.1; +https://github.com/decocms/parity)";

export interface CrawlOptions {
  prod: string;
  bounds?: Partial<InventoryBounds>;
  /** The route scope (`routes.json`): routes outside it are counted, never read. */
  scope?: RoutesScope | null;
  signal?: AbortSignal;
}

export interface CrawlDeps {
  fetch?: (url: string, init: RequestInit) => Promise<Response>;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

export type CrawlResult =
  | { ok: true; inventory: Inventory }
  /** Nothing usable: a bad URL, or no route could be read. `inventory` is what was seen, when anything was. */
  | { ok: false; error: string; inventory?: Inventory };

export async function crawlInventory(o: CrawlOptions, deps: CrawlDeps = {}): Promise<CrawlResult> {
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const doFetch = deps.fetch ?? ((u: string, init: RequestInit) => politeFetch(u, init));
  const given = Object.fromEntries(
    Object.entries(o.bounds ?? {}).filter(([, v]) => typeof v === "number" && Number.isFinite(v)),
  );
  const b: InventoryBounds = { ...DEFAULT_BOUNDS, ...given };
  b.concurrency = Math.min(MAX_CONCURRENCY, Math.max(1, Math.floor(b.concurrency)));
  let base: URL;
  try {
    base = new URL(o.prod);
    if (!/^https?:$/.test(base.protocol)) throw new Error("not http");
  } catch {
    return { ok: false, error: `"${o.prod}" is not an http(s) URL` };
  }
  const origin = base.origin;
  const startedAt = new Date(now()).toISOString();
  const deadline = now() + b.maxMs;
  const stopReason = () =>
    o.signal?.aborted
      ? "stopped before the end"
      : now() >= deadline
        ? `the time bound (${Math.round(b.maxMs / 1000)}s)`
        : null;

  const bare = (h: string) => h.replace(/^www\./i, "").toLowerCase();
  const toPath = (u: string, from = origin): string | null => {
    try {
      const x = new URL(u, from);
      if (!/^https?:$/.test(x.protocol) || bare(x.hostname) !== bare(base.hostname)) return null;
      return x.pathname.replace(/\/+$/, "") || "/";
    } catch {
      return null;
    }
  };

  const get = async (
    url: string,
  ): Promise<{ status: number; location?: string; body?: string; error?: string }> => {
    const ctl = new AbortController();
    const t = setTimeout(() => ctl.abort(), PAGE_TIMEOUT_MS);
    const abort = () => ctl.abort();
    o.signal?.addEventListener("abort", abort);
    try {
      // Manual: a redirect is a finding of its own (where it goes, with which status), not a page.
      const res = await doFetch(url, {
        redirect: "manual",
        signal: ctl.signal,
        headers: { "user-agent": UA },
      });
      const location = res.headers.get("location") ?? undefined;
      const body = res.status >= 300 && res.status < 400 ? undefined : await res.text();
      return { status: res.status, location, body };
    } catch (e) {
      return { status: 0, error: (e as Error).message };
    } finally {
      clearTimeout(t);
      o.signal?.removeEventListener("abort", abort);
    }
  };

  const routes: CrawlRecord["routes"] = new Map();
  const outOfScope = new Set<string>();
  const add = (path: string, src: RouteSource, from?: string) => {
    if (o.scope && !inScope(path, o.scope)) {
      outOfScope.add(path);
      return;
    }
    let r = routes.get(path);
    if (!r) {
      r = { kind: classifyPath(path), found: [], linkedFrom: [] };
      routes.set(path, r);
    }
    if (!r.found.includes(src)) r.found.push(src);
    if (from && from !== path && !r.linkedFrom.includes(from) && r.linkedFrom.length < 20)
      r.linkedFrom.push(from);
  };

  // ---- robots, sitemaps, the platform's routes ------------------------------------------------------
  const robotsRes = await get(`${origin}/robots.txt`);
  const robots = robotsRes.status === 200 && robotsRes.body ? parseRobots(robotsRes.body) : null;
  const crawlDelay = (robots?.userAgents["*"]?.crawlDelay ?? 0) * 1000;
  const delay = Math.max(b.delayMs, Math.min(crawlDelay, MAX_CRAWL_DELAY_MS));

  const sitemaps: Inventory["sitemaps"] = { found: 0, read: 0, failed: [], urls: 0 };
  const declared = new Set<string>(robots?.sitemaps ?? []);
  const queue = [...declared, `${origin}/sitemap.xml`];
  const seenMaps = new Set<string>();
  const answered = new Set<string>();
  const walk = async () => {
    while (queue.length && seenMaps.size < MAX_SITEMAPS && !stopReason()) {
      const u = queue.shift() as string;
      if (seenMaps.has(u)) continue;
      seenMaps.add(u);
      stepProgress({ what: "sitemap", label: toPath(u) ?? u });
      const r = await get(u);
      if (r.status !== 200 || !r.body?.trim().startsWith("<")) {
        // A guessed `/sitemap.xml` that is not there is not a failure; a declared one is.
        if (declared.has(u)) sitemaps.failed.push(u);
        continue;
      }
      sitemaps.read++;
      answered.add(u);
      const parsed = parseSitemap(r.body, MAX_SITEMAP_URLS);
      if (parsed.isIndex)
        for (const c of parsed.childSitemaps) {
          declared.add(c);
          queue.push(c);
        }
      for (const loc of parsed.urls) {
        const path = toPath(loc);
        if (!path) continue;
        add(path, "sitemap");
        sitemaps.urls++;
      }
      if (queue.length) await sleep(delay);
    }
  };
  await walk();
  if (!sitemaps.read && !stopReason()) {
    queue.push(`${origin}/sitemap_index.xml`);
    await walk();
  }
  sitemaps.found = new Set([...declared, ...answered]).size;

  for (const a of STRUCTURE_ADAPTERS) {
    if (!a.routes || stopReason()) continue;
    const r = await get(`${origin}${a.routes.path}`);
    if (r.status !== 200 || !r.body) continue;
    try {
      for (const u of a.routes.parse(JSON.parse(r.body), origin)) {
        const path = toPath(u);
        if (path) add(path, "platform");
      }
    } catch {
      /* an HTML 200 for an unknown route: this platform does not declare routes here */
    }
  }

  // ---- reading pages --------------------------------------------------------------------------------
  const reads: CrawlRecord["reads"] = new Map();
  let unknown = 0;
  let stack = "unknown";
  let homeId: string | undefined;
  const readOne = async (path: string) => {
    // The commerce platform serves these on every storefront: nothing of them is ported.
    if (routes.get(path)?.kind === "auth" || PLATFORM_PAGE.test(path)) {
      reads.set(path, {
        notRead: `${PLATFORM_OWN}: not requested`,
      });
      return;
    }
    if (isDisallowedByRobots(path, robots)) {
      reads.set(path, { notRead: "robots.txt disallows it: not requested" });
      return;
    }
    const url = `${origin}${path}`;
    const r = await get(url);
    if (r.status === 0) {
      reads.set(path, { status: 0, notRead: `no answer: ${r.error ?? "unknown"}` });
      return;
    }
    if (r.status >= 300 && r.status < 400) {
      const to = r.location ? toPath(r.location, url) : null;
      reads.set(path, { status: r.status, redirect: to ?? r.location ?? "(no Location header)" });
      if (to && to !== path) add(to, "crawl", path);
      return;
    }
    const html = r.body ?? "";
    const blocked = blockedPage(r.status, html);
    if (blocked) {
      reads.set(path, { status: r.status, notRead: blocked });
      return;
    }
    if (r.status >= 400) {
      reads.set(path, { status: r.status, error: `HTTP ${r.status}` });
      return;
    }
    // What a visitor sees. A platform's page carries up to 12 MB of JSON, and each DOM parse of it is
    // most of a second in which no other request moves.
    const visible = html.replace(/<(script|template)\b[\s\S]*?<\/\1>/gi, "");
    const soft = unreadablePage(r.status, visible);
    if (soft) {
      reads.set(path, { status: r.status, error: soft });
      return;
    }
    const structure = readStructure(html);
    const page = structure.page;
    // An address the store does not know, answered with its home: neither a home nor a template. By the
    // page's id and not its kind, since a theme may declare a second home (`#outlet`) on its own route.
    if (path !== "/" && page && page.id === homeId) {
      reads.set(path, { status: r.status, sameAs: "/" });
      return;
    }
    const route = routes.get(path);
    if (path === "/") homeId = page?.id;
    else if (page && route) {
      // `/` alone is the home. A listing at a search URL stays a search: the platform's id is one for both.
      const said = page.kind === "home" ? "other" : page.kind;
      if (!(said === "plp" && route.kind === "search")) route.kind = said;
      route.kindFrom = "page";
      if (said === "auth") {
        reads.set(path, { status: r.status, notRead: PLATFORM_OWN });
        return;
      }
    }
    const why = unrecognised(structure);
    if (why) {
      unknown++;
      if (stack === "unknown") stack = classifyLiveStack(html).frontend;
    }
    // The hosts are read from the same HTML here, where the store's host is known: no second request.
    const hosts = why ? [] : thirdPartyHosts(html, base.hostname);
    reads.set(path, {
      status: r.status,
      ...(why
        ? { notRead: why }
        : { structure: hosts.length ? { ...structure, hosts } : structure }),
    });
    for (const l of extractSameOriginLinks(visible, url)) {
      // A header or footer link is the store's navigation, on whichever page; a link in the body was crawled.
      add(l.path, l.zone === "content" ? "crawl" : "nav", path);
    }
  };

  /** Reads `paths` within the bounds; how many it left. */
  const readAll = async (paths: string[]): Promise<number> => {
    const q = [...paths];
    const total = reads.size + paths.length;
    const worker = async () => {
      while (q.length && !stopReason()) {
        const path = q.shift() as string;
        // Of what is known by now: the home alone says nothing of how many pages come after it.
        const count = paths.length > 1 ? { done: total - q.length, total } : {};
        stepProgress({ what: "page", label: path, ...count });
        await readOne(path);
        if (q.length) await sleep(delay);
      }
    };
    await Promise.all(Array.from({ length: Math.min(b.concurrency, q.length) }, worker));
    return q.length;
  };

  /**
   * What the next wave reads: per kind up to its sample, the routes the navigation names first, and
   * every route only a link names. `all` is the list before the page cap.
   */
  const hasSitemap = () => sitemaps.urls > 0;
  const select = (): { take: string[]; all: number } => {
    const taken = new Map<string, number>();
    // By the URL's kind, the only one an unread route has: a landing page read under a listing's URL
    // spends the listings' sample, not the one of landing pages still to read.
    for (const p of reads.keys()) {
      const k = classifyPath(p);
      taken.set(k, (taken.get(k) ?? 0) + 1);
    }
    const want = (kind: string) => (kind === "home" ? 1 : kind === "other" ? b.maxOther : b.sample);
    const unread = [...routes].filter(([p]) => !reads.has(p));
    const nav = unread.filter(([, r]) => r.found.includes("nav"));
    const rest = unread.filter(([, r]) => !r.found.includes("nav"));
    const all: string[] = [];
    for (const [p, r] of [...nav, ...rest]) {
      const n = taken.get(r.kind) ?? 0;
      const linkOnly =
        hasSitemap() && !r.found.includes("sitemap") && !r.found.includes("platform");
      if (n < want(r.kind) || linkOnly) {
        all.push(p);
        taken.set(r.kind, n + 1);
      }
    }
    return { take: all.slice(0, Math.max(0, b.maxPages - reads.size)), all: all.length };
  };

  let partial: CrawlRecord["partial"];
  const stop = (left: number) => {
    const why = stopReason();
    if (left > 0 && why) partial = { reason: why, left };
  };
  if (!o.scope || inScope("/", o.scope)) {
    add("/", "nav");
    stop(await readAll(["/"]));
  }
  for (let wave = 0; wave < 2 && !partial; wave++) {
    const s = select();
    stop((await readAll(s.take)) + (s.all - s.take.length));
    if (!partial && s.all > s.take.length)
      partial = { reason: `the page bound (${b.maxPages})`, left: s.all - s.take.length };
  }
  if (!partial && stopReason()) partial = { reason: stopReason() as string, left: select().all };

  const inventory = buildInventory({
    prod: origin,
    startedAt,
    finishedAt: new Date(now()).toISOString(),
    bounds: { ...b, delayMs: delay },
    ...(partial ? { partial } : {}),
    sitemaps,
    outOfScope: outOfScope.size,
    routes,
    reads,
  });
  if (!inventory.templates.length)
    return {
      ok: false,
      error: `no route could be read (${reads.size} requested, ${routes.size} known): ${
        [...reads.values()]
          .map((r) => r.notRead ?? r.error ?? (r.redirect ? `redirect → ${r.redirect}` : ""))
          .filter(Boolean)
          .slice(0, 3)
          .join("; ") || "nothing answered"
      }`,
      inventory,
    };
  const read = [...reads.values()].filter((r) => r.structure).length;
  if (unknown > read)
    return {
      ok: false,
      error: `the structure of ${unknown} of the ${unknown + read} pages that answered was not recognised${stack === "unknown" ? "" : ` (${stack} markup)`}: ${read} pages are not the store`,
      inventory,
    };
  return { ok: true, inventory };
}
