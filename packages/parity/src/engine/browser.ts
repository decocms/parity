import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve as resolvePath } from "node:path";
import type { Browser, BrowserContext, BrowserContextOptions, Page } from "playwright";
import { chromium, devices } from "playwright";
import type { Viewport } from "../types/schema.ts";
import { BrowserPathError, type CaptureOptionSet } from "./capture-options.ts";
import { CAROUSEL_STABILIZER_INIT_SCRIPT } from "./carousel-stabilizer.ts";
import { keepConsentOn, presetConsentOn } from "./cookie-banner.ts";
import { sinkBrowser } from "./datalayer.ts";
import { gateNavigations } from "./noise.ts";
import { type Scenario, scenarioCdpCommands } from "./scenarios.ts";
import { guardWrites } from "./write-guard.ts";

/**
 * Disable CSS animations + transitions to eliminate flake from in-flight motion
 * during screenshots and DOM snapshots.
 */
const DISABLE_ANIMATIONS_CSS = `
  *, *::before, *::after {
    animation-duration: 0s !important;
    animation-delay: 0s !important;
    transition-duration: 0s !important;
    transition-delay: 0s !important;
    scroll-behavior: auto !important;
  }
`;

/**
 * Init-script source that appends `css` as a `<style>` as soon as the document
 * has a root element. An init script runs before it does — `document.head` and
 * `document.documentElement` are both null — so appending straight away throws,
 * and for a long time the animation freeze above never landed at all (#467).
 */
function injectStyleScript(css: string): string {
  return `
    (function () {
      var apply = function () {
        var style = document.createElement('style');
        style.textContent = ${JSON.stringify(css)};
        document.documentElement.appendChild(style);
      };
      if (document.documentElement) return apply();
      new MutationObserver(function (_, o) {
        if (document.documentElement) { o.disconnect(); apply(); }
      }).observe(document, { childList: true });
    })();
  `;
}

/**
 * Per-viewport User-Agent strings. Exposed for callers that issue raw
 * `fetch()` requests (preflight, sitemap warmup, html prefetch) so that
 * those calls match the UA the browser will send for the same viewport.
 *
 * Why this matters: workers and CDNs frequently key their edge cache by
 * device-class derived from UA (e.g. acme-tanstack does
 * `detectDevice(ua)` inside `buildSegment`). If a pre-flight fetch with a
 * desktop UA hits the worker before the mobile browser run, the desktop
 * cache segment gets populated, the mobile segment may remain cold, and
 * the mobile run reads a desktop variant.
 *
 * Use `userAgentFor(viewport)` from any non-Playwright call site.
 */
const USER_AGENT_BY_VIEWPORT: Record<Viewport, string> = {
  mobile:
    "Mozilla/5.0 (Linux; Android 14; Pixel 7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Mobile Safari/537.36",
  tablet:
    "Mozilla/5.0 (iPad; CPU OS 16_6 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/16.6 Mobile/15E148 Safari/604.1",
  desktop:
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36",
};

export function userAgentFor(viewport: Viewport): string {
  return USER_AGENT_BY_VIEWPORT[viewport];
}

/**
 * Mobile preset is built on top of `devices["Pixel 7"]` but we also pin
 * `userAgent`, `isMobile`, and `hasTouch` explicitly. Pinning shields
 * parity from silent regressions when Playwright bumps its device
 * catalog (or drops `Pixel 7` entirely on older versions) and guarantees
 * device-segmented edge caches see a real mobile UA.
 */
// Exported for the guard that keeps the cockpit's device frames on these same
// sizes: a reviewer reporting at one width and QA verifying at another is a
// pass at the wrong breakpoint.
export const VIEWPORT_PRESETS: Record<Viewport, BrowserContextOptions> = {
  mobile: {
    ...devices["Pixel 7"],
    userAgent: USER_AGENT_BY_VIEWPORT.mobile,
    isMobile: true,
    hasTouch: true,
  },
  tablet: {
    ...devices["iPad Mini"],
    userAgent: USER_AGENT_BY_VIEWPORT.tablet,
    isMobile: true,
    hasTouch: true,
  },
  desktop: {
    viewport: { width: 1440, height: 900 },
    deviceScaleFactor: 1,
    userAgent: USER_AGENT_BY_VIEWPORT.desktop,
    isMobile: false,
    hasTouch: false,
  },
};

export interface LaunchOptions {
  headless?: boolean;
  slowMo?: number;
  /**
   * Keep classic scrollbars in headless mode. Playwright passes
   * `--hide-scrollbars` to every headless Chromium, so `clientWidth` equals
   * `innerWidth` regardless of the page's CSS — and `parity overlay`, which
   * measures exactly that gap, would read every scroll lock as stable.
   */
  showScrollbars?: boolean;
  /** See `CaptureOptionSet`: applied to the whole browser. */
  capture?: CaptureOptionSet;
}

/**
 * The only place a browser is made, so the only place the analytics sink is installed: every
 * context and page of the returned browser answers collectors 204 instead of sending them (see
 * `sinkBrowser`). `tests/engine/sink-choke-point.test.ts` fails on any other launch in `src/`.
 */
export async function launchBrowser(opts: LaunchOptions = {}): Promise<Browser> {
  return finishBrowser(await launchRawBrowser(opts), CLOSE_DEADLINE_MS, opts.capture?.blockTags);
}

/** What `launchBrowser` wraps a raw browser in. Exported so the wrapping is tested without a launch. */
export async function finishBrowser(
  raw: Browser,
  closeMs = CLOSE_DEADLINE_MS,
  blockTags = false,
): Promise<Browser> {
  const how = CONNECTED.has(raw) ? "connected via PARITY_BROWSER_WS" : "launched";
  return boundClose(await sinkBrowser(gateNavigations(raw), blockTags), closeMs, how);
}

/** Browsers obtained from the shared server rather than launched here: the close warning says which. */
const CONNECTED = new WeakSet<Browser>();

/**
 * How long `browser.close()` may take. Seen on real runs: `parity run` wrote its report and never
 * returned, the process idle with no browser child and one Playwright socket open; after the report
 * the only await on that path is `await browser.close()`. The mechanism is a HYPOTHESIS, not
 * reproduced on demand (killing Chromium with SIGKILL or SIGTERM and closing returns at once): either
 * a launched Chromium that exited on its own while Playwright waits on its temp-dir cleanup, or, with
 * `PARITY_BROWSER_WS`, a connection whose `Disconnected` never comes. The warning names which kind of
 * browser it was, so the next occurrence confirms or rules out one of them. On give-up a CLI command
 * then exits, and Playwright's exit handler kills the process group; a temp profile dir whose async
 * cleanup was cut short can be left in the OS tmp. Generous: a healthy close takes well under a second.
 */
export const CLOSE_DEADLINE_MS = 15_000;

/**
 * `browser.close()` that returns within `ms`. A close that fails still rejects (callers decide); one
 * that never settles is given up on, said out loud, and the browser is left to die with the process.
 * The timer is cleared when the close settles, so a healthy close holds nothing open.
 */
export function boundClose(browser: Browser, ms = CLOSE_DEADLINE_MS, how = "launched"): Browser {
  const raw = browser.close.bind(browser);
  browser.close = (async (o?: Parameters<Browser["close"]>[0]) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<"late">((done) => {
      timer = setTimeout(() => done("late"), ms);
    });
    try {
      const r = await Promise.race([raw(o).then(() => "closed" as const), late]);
      if (r === "late")
        console.warn(`  ⚠  browser.close() did not return in ${ms >= 1000 ? `${Math.round(ms / 1000)}s` : `${ms}ms`} (browser ${how}): moving on without it`);
    } finally {
      clearTimeout(timer);
    }
  }) as Browser["close"];
  return browser;
}

/**
 * Flags shared by `launchBrowser` and `parity browser serve`: a shared browser must behave exactly
 * like one a command would have launched itself, or the same page renders differently depending on
 * whether a server happened to be up.
 */
export const CHROMIUM_ARGS = [
  "--disable-blink-features=AutomationControlled",
  // Prevents macOS sandbox_init stalls that headless-shell triggers
  // when no GUI session is present. Safe for CLI testing tools.
  "--no-sandbox",
  // Belt-and-suspenders: removes the inner setuid sandbox that
  // --no-sandbox doesn't cover and that can also deadlock on macOS.
  "--disable-setuid-sandbox",
  // Avoids GPU-init hangs in headless mode on macOS and Linux CI.
  "--disable-gpu",
  // Disables the zygote launcher process. The zygote inherits open
  // file descriptors from the parent and on macOS headless it can
  // deadlock waiting for a socket that never connects (issue #163).
  "--no-zygote",
];

/**
 * Connect to the shared browser `parity browser serve` started, or `null` to launch our own.
 * Never throws: a dead or stale endpoint must cost one log line, not the command — the shared
 * browser is an optimisation, and one crash would otherwise take every agent's run down with it.
 * Options a running server cannot honour (`slowMo`, classic scrollbars, headed) opt out up front.
 */
async function connectSharedBrowser(opts: LaunchOptions): Promise<Browser | null> {
  const ws = process.env.PARITY_BROWSER_WS?.trim();
  if (!ws) return null;
  if (opts.showScrollbars || opts.slowMo || opts.headless === false) return null;
  // The write guard pauses every request of the browser it is on, other commands' included; and a
  // shared browser is not the one `--browser-path` names.
  if (opts.capture?.blockWrites || opts.capture?.browserPath) return null;
  try {
    const b = await chromium.connect(ws, { timeout: 10_000 });
    CONNECTED.add(b);
    return b;
  } catch (err) {
    console.warn(
      `  ⚠  PARITY_BROWSER_WS unreachable (${(err as Error).message.split("\n")[0]}) — launching a private browser.`,
    );
    return null;
  }
}

async function launchRawBrowser(opts: LaunchOptions): Promise<Browser> {
  const raw = await openRawBrowser(opts);
  // Before the first context exists, so no request of either side leaves unguarded.
  try {
    if (opts.capture?.blockWrites) await guardWrites(raw);
    if (opts.capture?.consent)
      presetConsentOn(raw, opts.capture.consent, opts.capture.sites);
  } catch (err) {
    await raw.close().catch(() => undefined);
    throw err;
  }
  if (opts.capture?.keepConsent) keepConsentOn(raw);
  return raw;
}

async function openRawBrowser(opts: LaunchOptions): Promise<Browser> {
  const browserPath = opts.capture?.browserPath;
  if (browserPath && !existsSync(browserPath))
    throw new BrowserPathError(browserPath, "no such file");
  const shared = await connectSharedBrowser(opts);
  if (shared) return shared;
  const doLaunch = () =>
    // JS-level race as a 35 s backstop: Playwright's own pipe-level timeout
    // (30 s) sometimes doesn't fire on macOS when the Chromium subprocess
    // stalls inside the zygote/sandbox init before writing anything to the
    // pipe, leaving the Node event loop blocked with no pending microtasks.
    // The extra 5 s gap lets Playwright's timeout win first in normal cases.
    Promise.race([
      chromium.launch({
        headless: opts.headless ?? true,
        slowMo: opts.slowMo ?? 0,
        // 30 s hard ceiling on the launch handshake at the subprocess/pipe
        // level — fires even when libuv is blocked (unlike JS timers).
        timeout: 30_000,
        ignoreDefaultArgs: opts.showScrollbars ? ["--hide-scrollbars"] : undefined,
        args: CHROMIUM_ARGS,
        ...(browserPath ? { executablePath: browserPath } : {}),
      }),
      new Promise<never>((_, reject) =>
        setTimeout(() => reject(new Error("Chromium launch timeout (35 s)")), 35_000),
      ),
    ]);
  try {
    return await doLaunch();
  } catch (err) {
    const msg = (err as Error).message ?? "";
    // The caller named this browser: nothing else is tried, and nothing is downloaded in its place.
    if (browserPath) throw new BrowserPathError(browserPath, msg);
    // Playwright TimeoutError or JS-level race timeout.
    // Common on macOS with headless-shell against localhost (issue #163).
    if (
      msg.includes("Timeout") ||
      msg.includes("timed out") ||
      msg.includes("Chromium launch timeout")
    ) {
      throw new Error(
        [
          "Chromium timed out while launching (30 s).",
          "On macOS, try reinstalling the browser binaries:",
          "  npx playwright install chromium chromium-headless-shell",
          "Or set PARITY_SKIP_PLAYWRIGHT_INSTALL=1 and install manually.",
        ].join("\n"),
      );
    }
    if (!msg.includes("Executable doesn't exist")) throw err;
    // First-run after `npm install -g @decocms/parity`: the postinstall
    // hook didn't run (npm `ignore-scripts=true`, or npm 11+ default for
    // global installs). Auto-install the binary on demand — the user
    // explicitly asked us to run, so blocking on a 140 MB download is
    // better than failing with an error message and making them re-run.
    if (process.env.PARITY_SKIP_PLAYWRIGHT_INSTALL === "1") {
      throw missingBrowserError(err);
    }
    console.log("");
    console.log(
      "  ⚠  Playwright's Chromium binary is not installed yet — downloading now (~140 MB, one-time)…",
    );
    console.log("     Set PARITY_SKIP_PLAYWRIGHT_INSTALL=1 to disable this auto-install.");
    console.log("");
    const installRc = installChromiumSync();
    if (installRc !== 0) throw missingBrowserError(err);
    console.log("  ✓ Chromium ready. Continuing the run.");
    console.log("");
    // Retry the launch once. If it still fails the binary install
    // didn't actually land where Playwright expects — surface the
    // friendly error so the user can rerun the install manually.
    try {
      return await doLaunch();
    } catch (retryErr) {
      throw missingBrowserError(retryErr);
    }
  }
}

function installChromiumSync(): number {
  // Playwright 1.49+ launches `chromium-headless-shell` for `headless: true`
  // by default — that's a *separate* download from `chromium`. Installing
  // only `chromium` leaves headless launches failing with
  // "Executable doesn't exist at .../chrome-headless-shell". Install both.
  //
  // We prefer the locally-bundled playwright CLI over `npx --yes playwright`:
  // `npx` may fetch a *different* playwright version into its cache, and the
  // binary downloaded there may not match the version parity actually runs
  // against, so the post-install retry still fails.
  const localCli = resolveLocalPlaywrightCli();
  const cmd = localCli
    ? {
        command: process.execPath,
        args: [localCli, "install", "chromium", "chromium-headless-shell"],
      }
    : {
        command: "npx",
        args: ["--yes", "playwright", "install", "chromium", "chromium-headless-shell"],
      };
  const result = spawnSync(cmd.command, cmd.args, {
    stdio: "inherit",
    env: process.env,
  });
  return result.status ?? 1;
}

function resolveLocalPlaywrightCli(): string | null {
  try {
    const req = createRequire(import.meta.url);
    // `playwright/cli.js` is not in package `exports`, so we resolve via
    // package.json and join the `bin` path manually.
    const pkgJsonPath = req.resolve("playwright/package.json");
    const pkg = req("playwright/package.json") as { bin?: string | Record<string, string> };
    const binEntry = typeof pkg.bin === "string" ? pkg.bin : pkg.bin?.playwright;
    if (!binEntry) return null;
    return resolvePath(dirname(pkgJsonPath), binEntry);
  } catch {
    return null;
  }
}

function missingBrowserError(cause: unknown): Error {
  const original = cause instanceof Error ? cause.message : String(cause);
  return new Error(
    [
      "Playwright's Chromium binary is not installed.",
      "Run: npx playwright install chromium chromium-headless-shell",
      "Or unset PARITY_SKIP_PLAYWRIGHT_INSTALL and rerun `parity` to auto-install.",
      "",
      `Original error: ${original}`,
    ].join("\n"),
  );
}

export interface ContextOptions {
  viewport: Viewport;
  /**
   * Hide scrollbars, including the space `scrollbar-gutter: stable` reserves.
   * A candidate that deliberately keeps the gutter (so overlays do not shift the
   * layout) is 15px narrower than prod, and a pixel/box comparison of
   * differently sized boxes can only say "inconclusive". Off by default: the
   * overlay-layout-shift check reads `clientWidth` and must see the real gutter.
   */
  hideScrollbars?: boolean;
  /**
   * Skip the animation/transition freeze. For callers whose subject IS motion
   * (`states`, `bench`, the migrate theme + interaction scrape): they read
   * computed `transition-duration` / `animation-duration`, and under the freeze
   * every element reads `0s` on both sides — a motion diff that compared
   * nothing and reports identical.
   */
  keepMotion?: boolean;
  /**
   * Playwright `storageState` file (cookies + localStorage) for a logged-in
   * session. Pages behind a login (my account, checkout) redirect to /login for
   * an anonymous context, so without it the comparison measures the login page
   * on both sides and calls it parity.
   */
  storageState?: string;
  /**
   * Extra cookies set before the first navigation — `--prod-cookie`, which
   * pins prod to one A/B bucket so the comparison stops depending on which
   * variant a fresh context happened to draw (#487).
   */
  cookies?: Array<{ name: string; value: string; domain: string; path: string }>;
  /**
   * Extra request headers for every request this context makes — `--prod-header`
   * / `--cand-header`, the header twin of `cookies` (a CDN bucket override, a
   * "serve the legacy build" flag). Playwright sends them to third parties too:
   * it has no per-origin variant, and `context.route()` would scope them at the
   * price of disabling the HTTP cache, which every vitals number depends on.
   */
  headers?: Record<string, string>;
  /**
   * Exact pixel size, overriding the preset's. The preset still supplies the
   * UA / isMobile / hasTouch, because those are what a site branches on to pick
   * a layout — a 1024x768 context carrying a Pixel 7 UA gets served the mobile
   * page at tablet width, which is not a breakpoint anyone ships. Used by
   * `parity heatmap` to sweep intermediate widths without widening the
   * `Viewport` enum, which the whole `report.json` schema is keyed on.
   */
  viewportSize?: { width: number; height: number };
  harPath?: string;
  tracesDir?: string;
  /**
   * Record a .webm per page into this directory (Playwright `recordVideo`). `parity sweep` uses
   * it so a drawer that opens with a jump, a carousel that stutters or a modal that never
   * animates in is REVIEWABLE — a screenshot cannot show motion. Pair with `keepMotion`, or the
   * video shows the frozen page. Files get Playwright's random names until the context closes;
   * the caller renames them (`page.video().path()`).
   */
  recordVideo?: { dir: string };
  /** Force cohort/A-B cookies to a stable bucket */
  cohortCookieValue?: string;
  /**
   * Force a cold-visit fetch, approximating what Lighthouse simulates by
   * default (cache disabled, no warm connection). Two layers, belt and
   * suspenders:
   *  1. `Cache-Control: no-cache` + `Pragma: no-cache` request headers,
   *     which only force revalidation — a `304` still lets the browser
   *     serve its own cached body.
   *  2. A CDP `Network.setCacheDisabled(true)` call (see `disableHttpCache`
   *     below) wired onto every page created in this context, which skips
   *     the disk/memory cache entirely.
   *
   * Wired up by `--bypass-cache`.
   *
   * IMPORTANT: without this flag, parity's default captures are a
   * warm-connection / cache-enabled scenario ("repeat visit"), not
   * Lighthouse/CrUX's cold first-visit simulation — the two are not
   * directly comparable 1:1 for TTFB/FCP/LCP. Pass `noCache: true` to
   * approximate the cold-visit numbers those tools report. See issue #186.
   */
  noCache?: boolean;
  /**
   * Disable ONLY the browser's own disk/memory HTTP cache (CDP
   * `Network.setCacheDisabled`), WITHOUT sending `Cache-Control: no-cache`.
   * Every asset is refetched over the network, but the CDN/edge (e.g.
   * Cloudflare) still serves its warm cache — exactly the "returning visitor
   * hits a warm edge, cold local cache" scenario a production user sees. This
   * is the benchmark's cache model. Distinct from `noCache`, which also sends
   * the revalidation header and thus bypasses the edge too.
   */
  diskCacheDisabled?: boolean;
  /**
   * Override the preset device-scale-factor. The mobile preset renders at retina
   * DSF (~2.6), which makes full-page screenshots enormous. Set to 1 for report
   * captures — same layout/viewport, ~7× smaller images.
   */
  deviceScaleFactor?: number;
  /**
   * Environment scenario (`engine/scenarios.ts`): user agent, reduced motion, and the per-page CDP
   * network/CPU/media emulation. Unset = today's context, unchanged.
   */
  scenario?: Scenario;
}

/**
 * Force a genuinely cold fetch via CDP — the DevTools "Disable cache"
 * checkbox, not just a revalidation header. CDP sessions are per-page (not
 * per-context), so this must run once per `Page`, before its first
 * navigation. Chromium-only (parity only ever launches `chromium`, see
 * `launchBrowser` above — no Firefox/WebKit code paths exist in this repo),
 * so no engine-detection guard is needed; the try/catch is just defensive
 * in case a CDP session can't be opened, so a hiccup here degrades to the
 * header-based no-cache above instead of failing the whole capture.
 */
async function disableHttpCache(page: Page): Promise<void> {
  try {
    const cdp = await page.context().newCDPSession(page);
    await cdp.send("Network.enable");
    await cdp.send("Network.setCacheDisabled", { cacheDisabled: true });
  } catch {
    // Best-effort — the Cache-Control/Pragma request headers still apply.
  }
}

/** The preset's viewport, for the video frame size (Playwright scales the page to fit). */
function sizeOf(preset: BrowserContextOptions): { width: number; height: number } | undefined {
  return preset.viewport
    ? { width: preset.viewport.width, height: preset.viewport.height }
    : undefined;
}

// Playwright has no getter for a context's extraHTTPHeaders, and the vitals
// warm-up builds its throwaway context from the measured one — without this it
// would warm a different variant than the one it is warming for.
const headersByContext = new WeakMap<BrowserContext, Record<string, string>>();

/** The `ContextOptions.headers` a context was created with (never the no-cache pair). */
export function contextPinHeaders(ctx: BrowserContext): Record<string, string> | undefined {
  return headersByContext.get(ctx);
}

const scenarioFailures = new WeakMap<BrowserContext, string>();

/** Why the context's scenario emulation could not be applied, if it could not. */
export function scenarioFailure(ctx: BrowserContext): string | undefined {
  return scenarioFailures.get(ctx);
}

export async function newContext(browser: Browser, opts: ContextOptions): Promise<BrowserContext> {
  const baseContext = VIEWPORT_PRESETS[opts.viewport];
  const ctx = await browser.newContext({
    ...baseContext,
    ...(opts.viewportSize ? { viewport: opts.viewportSize, screen: opts.viewportSize } : {}),
    ...(opts.deviceScaleFactor != null ? { deviceScaleFactor: opts.deviceScaleFactor } : {}),
    ...(opts.storageState ? { storageState: opts.storageState } : {}),
    // `full` (not `minimal`) so the downloaded HAR carries the complete
    // request waterfall + per-entry `timings` a HAR viewer/DevTools needs to
    // "validate the time of each thing"; `content: "omit"` drops response
    // bodies so the artifact stays shareable (timings/sizes/headers kept).
    recordHar: opts.harPath ? { path: opts.harPath, mode: "full", content: "omit" } : undefined,
    recordVideo: opts.recordVideo
      ? { dir: opts.recordVideo.dir, size: opts.viewportSize ?? sizeOf(baseContext) }
      : undefined,
    ...(opts.scenario?.userAgent ? { userAgent: opts.scenario.userAgent } : {}),
    ...(opts.scenario?.media?.reducedMotion ? { reducedMotion: "reduce" as const } : {}),
    bypassCSP: true,
    ignoreHTTPSErrors: true,
    extraHTTPHeaders:
      opts.noCache || opts.headers
        ? {
            ...opts.headers,
            ...(opts.noCache ? { "Cache-Control": "no-cache", Pragma: "no-cache" } : {}),
          }
        : undefined,
  });
  if (opts.headers && Object.keys(opts.headers).length > 0) headersByContext.set(ctx, opts.headers);

  if (opts.noCache || opts.diskCacheDisabled) {
    // Every call site across the codebase creates pages via `ctx.newPage()`
    // (there's no other choke point), so wrap it here rather than threading
    // a duplicate noCache flag through every capture call site — this way
    // the CDP cache-disable is guaranteed to run, and to finish, before the
    // caller can reach `page.goto()`. (`diskCacheDisabled` reuses the same CDP
    // path but skips the no-cache request header so the edge cache still serves.)
    const rawNewPage = ctx.newPage.bind(ctx);
    ctx.newPage = (async () => {
      const page = await rawNewPage();
      await disableHttpCache(page);
      return page;
    }) as BrowserContext["newPage"];
  }

  const cdp = opts.scenario ? scenarioCdpCommands(opts.scenario) : [];
  if (cdp.length) {
    // Same choke point as the cache wrapper above (it composes: each wraps the previous). Unlike
    // the cache, a scenario that silently failed to apply would report a slow-3g run measured at
    // full speed, so a failure is recorded on the context and the capture marks itself unread.
    const prevNewPage = ctx.newPage.bind(ctx);
    ctx.newPage = (async () => {
      const page = await prevNewPage();
      try {
        const session = await page.context().newCDPSession(page);
        for (const c of cdp) await session.send(c.method as never, c.params as never);
      } catch (err) {
        scenarioFailures.set(ctx, (err as Error).message);
      }
      return page;
    }) as BrowserContext["newPage"];
  }

  // Disable animations on every page in this context — unless the caller is
  // the one measuring them (see `keepMotion`), or the scenario is about motion.
  if (!opts.keepMotion && !opts.scenario?.keepMotion)
    await ctx.addInitScript({ content: injectStyleScript(DISABLE_ANIMATIONS_CSS) });

  if (opts.hideScrollbars) {
    await ctx.addInitScript({
      content: injectStyleScript(
        "html, body, * { scrollbar-width: none !important; } ::-webkit-scrollbar { display: none !important; }",
      ),
    });
  }

  // Install the carousel-stabilizer hook (issue #22). Runs before any user
  // JS so `window.__parityStabilizeCarousels()` is callable from
  // `stabilizeCarousels(page)` right before any screenshot.
  await ctx.addInitScript({ content: CAROUSEL_STABILIZER_INIT_SCRIPT });

  if (opts.cookies?.length) await ctx.addCookies(opts.cookies);

  // Stable cohort cookie if requested
  if (opts.cohortCookieValue) {
    await ctx.addCookies([
      {
        name: "_abtest",
        value: opts.cohortCookieValue,
        url: "https://localhost",
      },
    ]);
  }

  if (opts.tracesDir) {
    await ctx.tracing.start({ screenshots: true, snapshots: true, sources: false });
  }

  return ctx;
}

export async function stopTracing(ctx: BrowserContext, path: string): Promise<void> {
  await ctx.tracing.stop({ path });
}
