/**
 * How links navigate on a live site (#999 a): for each route, a real click on a link to it, and whether the
 * document was loaded again (`reload`) or the page changed in place (`spa`). Measured, so a migration can keep
 * what the source does instead of deciding it again.
 *
 * What holds:
 *   - A `reload` is only believed twice, the second time after a longer wait: a link clicked before the page
 *     hydrated reloads on a site that is client-side everywhere.
 *   - A click that proved nothing is `mode: null` with why, never a default.
 *   - A route with no reading takes its kind's (`fillByKind`) only when every measured route of that kind agrees.
 */
import type { Browser, Page } from "playwright";
import { normPath } from "../migrate/coverage.ts";
import type { PlanPage } from "../migrate/plan.ts";
import { templateOf } from "../migrate/routes.ts";
import type { Viewport } from "../types/schema.ts";
import { newContext } from "./browser.ts";
import { withCap } from "./flows/shared.ts";
import { classifyNavigationType, markDocument, markerSurvived } from "./flows/spa-navigation.ts";
import { type NoiseProfile, noise } from "./noise.ts";

export type NavMode = "spa" | "reload";
type Route = Pick<PlanPage, "path" | "kind" | "template" | "samples">;
export interface NavReading {
  path: string;
  kind: string;
  mode: NavMode | null;
  reason: string;
  /** None of the pages opened links to it: there was nothing to click, which is not a click that proved nothing. */
  unlinked?: true;
}

/** Pages opened to look for links, and clicks: production is not crawled for this. */
const MAX_ORIGINS = 12;
const MAX_CLICKS = 60;
/** Pages a route is clicked from before its click counts as proving nothing. */
const MAX_TRIES = 2;
/** Clicks made at once, a tab each: a click is nearly all waiting for two pages to load. */
const TABS = 3;

/**
 * Tabs for this noise profile. The limiter gates `page.goto` only, and the load a click starts is not gated: each tab
 * can have a document in flight on production, so more tabs than `maxInFlight` is more than `--noise quiet` promises.
 */
export const tabsFor = (p: Pick<NoiseProfile, "maxInFlight"> = noise().profile) =>
  Math.max(1, Math.min(TABS, p.maxInFlight));

/** Whether a link to `path` is a link to this route: the page itself, or one its template stands for. */
export const leadsTo = (path: string, r: Route) =>
  [r.path, ...(r.samples ?? [])].some((p) => normPath(p) === normPath(path)) ||
  (!!r.template && templateOf(normPath(path)) === r.template);

/** A route nobody could measure takes the mode of its kind, when one is known. Pure. */
export function fillByKind(readings: NavReading[]): NavReading[] {
  return readings.map((r) => {
    // "other" is what a page is when nobody knew its kind: two of them have nothing in common.
    if (r.mode || r.kind === "other") return r;
    const same = readings.filter((x) => x.kind === r.kind && x.mode);
    const [first] = same;
    if (!first || same.some((x) => x.mode !== first.mode)) return r;
    const reason = `${r.reason}; the same as ${first.path}, a measured ${r.kind} page`;
    return { ...r, mode: first.mode, reason };
  });
}

/** Same-origin links of the page that navigate this tab, visible ones first. */
async function linkPaths(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    [...document.querySelectorAll<HTMLAnchorElement>("a[href]")]
      .filter(
        (a) =>
          a.origin === location.origin &&
          a.pathname !== location.pathname &&
          !a.hasAttribute("download") &&
          (!a.target || a.target === "_self"),
      )
      .sort((a, b) => Number(b.offsetParent !== null) - Number(a.offsetParent !== null))
      .map((a) => a.pathname),
  );
}

async function open(page: Page, url: string, settleMs: number): Promise<void> {
  const r = await page.goto(url, { waitUntil: "load", timeout: 45_000 });
  if (r && r.status() >= 400) throw new Error(`HTTP ${r.status()}`);
  await withCap(page.waitForLoadState("networkidle"), 5_000, undefined);
  await page.waitForTimeout(settleMs);
}

/** One click, from a page just loaded. `null` = it proved nothing. */
async function clickTo(
  page: Page,
  from: string,
  path: string,
  settleMs: number,
): Promise<NavMode | null> {
  await open(page, from, settleMs);
  const before = new URL(page.url()).pathname;
  const link = (
    await page.evaluateHandle((to) => {
      const all = [...document.querySelectorAll<HTMLAnchorElement>("a[href]")].filter(
        (a) =>
          a.origin === location.origin &&
          a.pathname === to &&
          !a.hasAttribute("download") &&
          (!a.target || a.target === "_self"),
      );
      return all.find((a) => a.offsetParent !== null) ?? all[0] ?? null;
    }, path)
  ).asElement();
  if (!link) return null;
  await markDocument(page);
  const moved = () => new URL(page.url()).pathname !== before;
  await link.click({ timeout: 3_000 }).catch(async () => {
    // In a closed menu, or under a consent bar: the link's own click event says the same.
    if (!moved()) await link.evaluate((a) => (a as HTMLElement).click()).catch(() => undefined);
  });
  await page
    .waitForURL((u) => u.pathname !== before, { timeout: 10_000, waitUntil: "commit" })
    .catch(() => undefined);
  await withCap(page.waitForLoadState("domcontentloaded"), 10_000, undefined);
  const survived = await markerSurvived(page);
  if (survived === null) return null;
  const type = classifyNavigationType({ urlChanged: moved(), markerSurvived: survived });
  return type === "spa" ? "spa" : type === "full-reload" ? "reload" : null;
}

/** Each route's mode on the site at `url`. Throws when none of its pages could be opened. */
export async function measureNavigation(
  browser: Browser,
  url: string,
  routes: Route[],
  viewport: Viewport = "desktop",
): Promise<NavReading[]> {
  const got = new Map<string, Pick<NavReading, "mode" | "reason">>();
  const context = await newContext(browser, { viewport });
  const tabs = await Promise.all(Array.from({ length: tabsFor() }, () => context.newPage()));
  // A crashed tab fails every click in milliseconds: left working, it would spend the queue's tries and the click
  // budget on routes it never clicked. It stops; the others take the rest. A call already made on it may never settle,
  // so every use of a tab is raced against its crash (`on`), or one crash would hold the measurement for ever.
  const crashed = new Set<Page>();
  const crash = new Map(
    tabs.map((t) => {
      const p = new Promise<never>((_, reject) =>
        t.on("crash", () => {
          crashed.add(t);
          reject(new Error("the browser tab crashed"));
        }),
      );
      p.catch(() => undefined);
      return [t, p] as const;
    }),
  );
  const on = <T>(t: Page, work: Promise<T>) => Promise.race([work, crash.get(t) as Promise<never>]);
  const alive = () => tabs.filter((t) => !crashed.has(t));
  let opened = 0;
  let clicks = 0;
  const tries = new Map<string, number>();
  const linked = new Set<string>();
  let last = "";
  const at = (path: string) => new URL(path, url).href;
  try {
    const origins = [...new Set(["/", ...routes.map((r) => normPath(r.path))])];
    for (const origin of origins.slice(0, MAX_ORIGINS)) {
      const left = routes.filter(
        (r) => !got.get(r.path)?.mode && (tries.get(r.path) ?? 0) < MAX_TRIES,
      );
      if (!left.length) break;
      const page = alive()[0];
      if (!page) break;
      let links: string[];
      try {
        await on(page, open(page, at(origin), 500));
        links = await on(page, linkPaths(page));
        opened++;
      } catch (e) {
        last = `${origin}: ${(e as Error).message.split("\n")[0]}`;
        continue;
      }
      const queue = [...left];
      const work = async (page: Page) => {
        for (let r = queue.shift(); r; r = crashed.has(page) ? undefined : queue.shift())
          await measureOne(page, r);
      };
      const measureOne = async (page: Page, r: Route) => {
        const to = links.find((p) => leadsTo(p, r));
        if (to) linked.add(r.path);
        if (!to || clicks >= MAX_CLICKS) return;
        clicks++;
        tries.set(r.path, (tries.get(r.path) ?? 0) + 1);
        const how = `clicking ${to} on ${origin}`;
        try {
          let mode = await on(page, clickTo(page, at(origin), to, 500));
          if (mode === "reload") mode = await on(page, clickTo(page, at(origin), to, 3_000));
          got.set(r.path, {
            mode,
            reason:
              mode === "spa"
                ? `${how} changed the page in place`
                : mode === "reload"
                  ? `${how} loaded the document again, twice`
                  : `${how} proved nothing`,
          });
        } catch (e) {
          got.set(r.path, {
            mode: null,
            reason: `${how} failed: ${(e as Error).message.split("\n")[0]}`,
          });
        }
      };
      await Promise.all(alive().map(work));
    }
  } finally {
    await withCap(context.close(), 10_000, undefined);
  }
  if (!opened) throw new Error(`no page of ${url} could be opened (${last})`);
  const unread = (r: Route): Pick<NavReading, "mode" | "reason" | "unlinked"> => {
    if (!alive().length)
      return {
        mode: null,
        reason: `not clicked: every browser tab crashed, after ${opened} page(s) opened`,
      };
    if (linked.has(r.path))
      return { mode: null, reason: `not clicked: the ${MAX_CLICKS} clicks were spent` };
    return { mode: null, reason: `no link to it on the ${opened} page(s) opened`, unlinked: true };
  };
  return routes.map((r) => ({
    ...{ path: r.path, kind: r.kind },
    ...(got.get(r.path) ?? unread(r)),
  }));
}
