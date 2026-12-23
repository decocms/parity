import type { Browser, BrowserContext, Page } from "playwright";
import type { PageCapture, Side, Viewport } from "../types/schema.ts";
import { type ContextOptions, newContext, scenarioFailure } from "./browser.ts";
import { capturePage, installVitalsCollector } from "./collect.ts";
import { type Scenario, decorateUrl } from "./scenarios.ts";

/**
 * The scenario pass of `parity run --scenario`: every requested scenario × page × viewport ×
 * side, each in its own context so one scenario's throttling or storage never leaks into the
 * next. Its captures carry `scenario` (so they pair only with the same scenario on the other
 * side) and are handed to the scenario checks ONLY — the 51 base checks never see them, so a
 * slow-3g capture cannot reach `web-vitals` and read as a regression of the default run.
 */

export interface ScenarioTask {
  scenario: Scenario;
  /** This side's own path. */
  path: string;
  /** Prod's path for both sides, so a pinned pair lands in one bucket. */
  pairKey: string;
  viewport: Viewport;
  side: Side;
}

/** Pages a scenario pass visits. Bounded: every page costs scenarios × viewports × 2 loads. */
export const SCENARIO_MAX_PAGES = 5;

export function planScenarioTasks(
  scenarios: readonly Scenario[],
  paths: readonly { prod: string; cand: string }[],
  viewports: readonly Viewport[],
  sides: readonly Side[],
): ScenarioTask[] {
  const out: ScenarioTask[] = [];
  for (const scenario of scenarios)
    for (const pair of paths.slice(0, SCENARIO_MAX_PAGES))
      for (const viewport of viewports)
        for (const side of sides)
          out.push({ scenario, path: side === "prod" ? pair.prod : pair.cand, pairKey: pair.prod, viewport, side });
  return out;
}

export interface ScenarioCaptureDeps {
  baseUrl: string;
  screenshotsDir: string;
  /** Per-side pins (`--prod-cookie` etc.), the same the default captures use. */
  contextExtras?: Partial<ContextOptions>;
  /** How long to watch for page errors after the network is cut. */
  offlineWatchMs?: number;
}

const OFFLINE_WATCH_MS = 4_000;

export async function captureScenarioTask(
  browser: Browser,
  task: ScenarioTask,
  deps: ScenarioCaptureDeps,
): Promise<PageCapture> {
  const { scenario } = task;
  const requestedUrl = decorateUrl(new URL(task.path, deps.baseUrl).toString(), scenario);
  const safe = task.path.replace(/[/?&=]+/g, "_") || "_root";
  const screenshotPath = `${deps.screenshotsDir}/scenario-${scenario.id}-${safe}-${task.viewport}-${task.side}.png`;
  const ctx = await newContext(browser, {
    viewport: task.viewport,
    cohortCookieValue: "control",
    deviceScaleFactor: 1,
    ...deps.contextExtras,
    scenario,
  });
  try {
    await installVitalsCollector(ctx);
    let firstVisit: string[] | undefined;
    if (scenario.storage === "returning") {
      // Visit one: let the site write what it writes (cart id, session, consent, CEP), then
      // close the page and come back in the SAME context — the return visit a fresh run never makes.
      const warm = await ctx.newPage();
      try {
        // `domcontentloaded`, then a bounded wait for `load`: a store's third-party tags can hold
        // `load` for minutes (oficina.com prod never fired it in 45 s), and what this visit needs is
        // the site's own scripts writing storage, not every pixel beacon.
        await warm.goto(requestedUrl, { waitUntil: "domcontentloaded", timeout: 60_000 });
        await warm.waitForLoadState("load", { timeout: 10_000 }).catch(() => undefined);
        await warm.waitForTimeout(2_000);
        firstVisit = await storageKeys(ctx, warm, requestedUrl);
      } finally {
        await warm.close().catch(() => undefined);
      }
    }
    const page = await ctx.newPage();
    try {
      const cap = await capturePage(page, {
        url: requestedUrl,
        side: task.side,
        viewport: task.viewport,
        screenshotPath,
        settleMs: 3_000,
        timeoutMs: scenario.network ? 120_000 : 60_000,
        pairKey: task.pairKey,
      });
      cap.scenario = scenario.id;
      const failure = scenarioFailure(ctx);
      if (failure) {
        cap.scenarioProbe = { error: `scenario not applied: ${failure}` };
        return cap;
      }
      cap.scenarioProbe = await probe(scenario, ctx, page, requestedUrl, cap, firstVisit, deps);
      return cap;
    } finally {
      await page.close().catch(() => undefined);
    }
  } finally {
    await ctx.close().catch(() => undefined);
  }
}

async function probe(
  scenario: Scenario,
  ctx: BrowserContext,
  page: Page,
  requestedUrl: string,
  cap: PageCapture,
  firstVisit: string[] | undefined,
  deps: ScenarioCaptureDeps,
): Promise<NonNullable<PageCapture["scenarioProbe"]>> {
  const out: NonNullable<PageCapture["scenarioProbe"]> = { requestedUrl };
  try {
    if (scenario.urlDecorations) {
      const final = safeUrl(cap.finalUrl || page.url());
      const keys = Object.keys(scenario.urlDecorations);
      out.keptParams = keys.filter((k) => final?.searchParams.has(k));
      out.droppedParams = keys.filter((k) => !final?.searchParams.has(k));
    }
    if (scenario.media?.reducedMotion) out.motion = await runningAnimations(page);
    if (firstVisit) out.storage = { firstVisit, returning: await storageKeys(ctx, page, requestedUrl) };
    if (scenario.network?.offlineAfterLoad) {
      const errors: string[] = [];
      page.on("pageerror", (e) => errors.push(e.message.slice(0, 200)));
      await ctx.setOffline(true);
      // A shopper's next tap with no network: the page's own polling, analytics and prefetches
      // fire into the void. What we record is what blew up uncaught while that happened.
      await page.mouse.wheel(0, 800).catch(() => undefined);
      await page.waitForTimeout(deps.offlineWatchMs ?? OFFLINE_WATCH_MS);
      out.offlineErrors = errors;
    }
  } catch (err) {
    out.error = (err as Error).message.slice(0, 200);
  }
  return out;
}

/** First-party cookie names + localStorage/sessionStorage keys, prefixed by where they live. */
async function storageKeys(ctx: BrowserContext, page: Page, url: string): Promise<string[]> {
  const cookies = await ctx.cookies(url);
  const web = await page
    .evaluate(() => [
      ...Object.keys(localStorage).map((k) => `local:${k}`),
      ...Object.keys(sessionStorage).map((k) => `session:${k}`),
    ])
    .catch(() => [] as string[]);
  return [...cookies.map((c) => `cookie:${c.name}`), ...web].sort();
}

/** Animations still running after the page settled, with a short label of what they move. */
async function runningAnimations(page: Page): Promise<{ running: number; infinite: number; samples: string[] }> {
  return page.evaluate(() => {
    const running = document.getAnimations().filter((a) => a.playState === "running");
    const label = (a: Animation): string => {
      const t = (a.effect as KeyframeEffect | null)?.target as Element | null | undefined;
      if (!t) return "(no target)";
      const cls = typeof t.className === "string" ? t.className.trim().split(/\s+/)[0] : "";
      return `${t.tagName.toLowerCase()}${t.id ? `#${t.id}` : cls ? `.${cls}` : ""}`;
    };
    const infinite = running.filter((a) => a.effect?.getTiming().iterations === Number.POSITIVE_INFINITY);
    return {
      running: running.length,
      infinite: infinite.length,
      samples: [...new Set(running.map(label))].slice(0, 8),
    };
  });
}

function safeUrl(u: string): URL | null {
  try {
    return new URL(u);
  } catch {
    return null;
  }
}
