import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join } from "node:path";
import chalk from "chalk";
import ora from "ora";
import type { Browser, Page } from "playwright";
import { agenticNav } from "../checks/agentic-nav.ts";
import { cacheCoverage } from "../checks/cache-coverage.ts";
import type { CheckContext } from "../checks/index.ts";
import { addWithheld } from "../checks/lib/counts.ts";
import { pairCaptures, urlPageKey } from "../checks/lib/pairing.ts";
import { lighthouseOpportunities } from "../checks/lighthouse-opportunities.ts";
import { lighthouseScores } from "../checks/lighthouse-scores.ts";
import { webVitalsDesktop, webVitalsMobile } from "../checks/web-vitals.ts";
import { aggregateOpportunities } from "../diff/lighthouse.ts";
import { type RoutesScope, scopeOrExit, scopePathsOrExit } from "../scope/routes.ts";
import { resolveSitemapUrls } from "../diff/sitemap.ts";
import { launchBrowser } from "../engine/browser.ts";
import { capturePage, newVitalsContext } from "../engine/collect.ts";
import { type LhSample, measureLighthouse } from "../engine/lighthouse.ts";
import { MEMORY_MIN_READINGS, measureMemory } from "../engine/memory.ts";
import { measurePsi } from "../engine/psi.ts";
import { computeVerdict } from "../engine/verdict.ts";
import { renderHtmlReport } from "../report/render.ts";
import { createRunDir, newRunId, writeRunReportHtml, writeRunReportJson } from "../storage/fs.ts";
import type {
  CheckResult,
  FlowCapture,
  FlowName,
  Issue,
  LhOpportunity,
  PageCapture,
  ParityIgnore,
  ParityRc,
  Run,
  Side,
  Viewport,
  WebVitals,
} from "../types/schema.ts";
import { runWithConcurrency } from "../util/concurrency.ts";
import { isLocalhost } from "../util/localhost.ts";

export interface VitalsOptions {
  /** routes.json (or its directory); default ./.parity/routes.json when present. */
  routes?: string;
  prod: string;
  cand: string;
  urls?: string;
  limit?: number;
  viewports: string;
  concurrency?: number;
  /** Repeat each page's vitals navigation N times, compare against the median. Default 1. Issue #179. */
  runs?: number;
  /**
   * Measure vitals via Lighthouse (Slow 4G + 4× CPU throttle) so numbers match
   * PageSpeed instead of the optimistic warm Playwright collector. Default true.
   * `--no-lighthouse` flips it off for fast iteration. #264.
   */
  lighthouse?: boolean;
  /** Parallel Lighthouse processes. Low by default — Lighthouse *measures* CPU, so contention inflates results. */
  lighthouseConcurrency?: number;
  /**
   * Read PageSpeed Insights (public API, optional `PARITY_PSI_KEY`) instead of running anything
   * locally: the numbers the client sees. Both sides must be public URLs. #504.
   */
  psi?: boolean;
  /**
   * Also read browser memory per page (`engine/memory.ts`): JS heap after a forced GC, DOM nodes, listeners, and
   * their growth after leaving and coming back. At least `MEMORY_MIN_READINGS` readings, or `--runs` when higher.
   */
  memory?: boolean;
  output: string;
  open?: boolean;
}

interface CaptureTask {
  path: string;
  viewport: Viewport;
  side: Side;
  capture?: PageCapture;
  error?: string;
}

export async function vitalsCommand(opts: VitalsOptions): Promise<number> {
  const viewports = opts.viewports
    .split(",")
    .map((s) => s.trim())
    .filter((s): s is Viewport => s === "mobile" || s === "desktop");
  const concurrency = Math.max(1, Math.min(opts.concurrency ?? 4, 8));

  // PSI fetches the page from Google's servers: a localhost candidate is unreachable, and measuring
  // "something else" or nothing would read as a result. Refuse before any work.
  if (opts.psi) {
    const local = [opts.prod, opts.cand].filter(isLocalhost);
    if (local.length > 0) {
      console.error(
        chalk.red(
          `  --psi cannot measure ${local.join(", ")}: PageSpeed Insights reaches only public URLs, not localhost. Point --cand at a public preview, or drop --psi for local Lighthouse.`,
        ),
      );
      return 2;
    }
  }

  const runId = newRunId();
  const paths = createRunDir(opts.output, runId);
  const t0 = Date.now();

  console.log(chalk.bold(`\n  parity vitals ${runId}`));
  console.log(chalk.dim(`  prod: ${opts.prod}`));
  console.log(chalk.dim(`  cand: ${opts.cand}`));

  const discoverSpinner = ora("Descobrindo páginas…").start();
  const routesScope = scopeOrExit({ routes: opts.routes });
  const pagePaths = scopePathsOrExit(await discoverPagePaths(opts.prod, opts, routesScope), routesScope, "page(s)");
  if (pagePaths.length === 0) {
    discoverSpinner.fail("Nenhuma página descoberta");
    return 2;
  }
  discoverSpinner.succeed(
    `${pagePaths.length} página(s) · viewports: ${viewports.join(",")} · concorrência: ${concurrency}`,
  );

  const tasks: CaptureTask[] = [];
  for (const viewport of viewports) {
    for (const path of pagePaths) {
      for (const side of ["prod", "cand"] as Side[]) {
        tasks.push({ path, viewport, side });
      }
    }
  }

  let completed = 0;
  const total = tasks.length;
  const progress = ora(`0/${total} ${opts.psi ? "leituras PSI" : "captures"}`).start();

  let browser: Browser | null = null;
  try {
    if (!opts.psi) browser = await launchBrowser({ headless: true });

    await runWithConcurrency(opts.psi ? [] : tasks, concurrency, async (task) => {
      const url = new URL(task.path, task.side === "prod" ? opts.prod : opts.cand).toString();
      try {
        task.capture = await captureVitalsPage(
          browser!,
          task.viewport,
          task.side,
          url,
          paths.screenshotsDir,
          opts.runs,
        );
      } catch (err) {
        task.error = (err as Error).message;
      } finally {
        completed++;
        const elapsed = ((Date.now() - t0) / 1000).toFixed(0);
        const etaSec =
          completed > 0
            ? Math.round((((Date.now() - t0) / completed) * (total - completed)) / 1000)
            : 0;
        progress.text = `${completed}/${total} · ${elapsed}s · ETA ${etaSec}s · ${task.side === "prod" ? chalk.cyan("prod") : chalk.magenta("cand")} ${task.path} (${task.viewport})`;
      }
    });
    if (!opts.psi)
      progress.succeed(`${total} capture(s) em ${((Date.now() - t0) / 1000).toFixed(1)}s`);

    // Memory needs the Playwright browser, which is still open here (Lighthouse runs its own). Only pages that loaded:
    // one that did not has no capture, and that absence already says it was not measured.
    if (opts.memory && !opts.psi && browser) {
      const b = browser;
      const loaded = tasks.filter((t): t is CaptureTask & { capture: PageCapture } => !!t.capture);
      const mem = ora(`memória 0/${loaded.length}`).start();
      let n = 0;
      await runWithConcurrency(loaded, concurrency, async (task) => {
        const base = task.side === "prod" ? opts.prod : opts.cand;
        // Leave to another measured page: the router then renders a real route, not its 404.
        const away =
          pagePaths.find((p) => p !== task.path) ?? (task.path === "/" ? "/parity-away" : "/");
        task.capture.memory = await measureMemory(
          () =>
            newVitalsContext(b, {
              viewport: task.viewport,
              cohortCookieValue: "control",
              keepMotion: true,
            }),
          new URL(task.path, base).toString(),
          { away, readings: Math.max(opts.runs ?? 1, MEMORY_MIN_READINGS) },
        );
        mem.text = `memória ${++n}/${loaded.length}`;
      });
      const read = loaded.filter((t) => t.capture.memory?.settled).length;
      mem.succeed(`memória: ${read}/${loaded.length} página(s) com leituras suficientes`);
    }

    // PSI mode: no local browser at all. Low concurrency — the keyless quota is small and a 429
    // costs a backoff. A side that errors is recorded, never defaulted: see `withheld` below.
    if (opts.psi) {
      const tPsi = Date.now();
      let psiDone = 0;
      await runWithConcurrency(tasks, 2, async (task) => {
        const url = new URL(task.path, task.side === "prod" ? opts.prod : opts.cand).toString();
        const t1 = Date.now();
        try {
          const r = await measurePsi(url, task.viewport, opts.runs ?? 1);
          task.capture = {
            url,
            // PSI reports no HTTP status; a result with an LCP is a page that loaded.
            finalUrl: r.finalUrl ?? url,
            status: 200,
            viewport: task.viewport,
            side: task.side,
            durationMs: Date.now() - t1,
            vitals: r.vitals,
            lhScores: r.scores,
            console: [],
            network: [],
            screenshotPath: "",
          };
        } catch (err) {
          task.error = (err as Error).message;
        }
        psiDone++;
        progress.text = `${psiDone}/${total} · ${((Date.now() - tPsi) / 1000).toFixed(0)}s · ${task.side === "prod" ? chalk.cyan("prod") : chalk.magenta("cand")} ${task.path} (${task.viewport})${task.error ? chalk.red(" sem leitura") : ""}`;
      });
      const read = tasks.filter((t) => t.capture).length;
      progress.succeed(
        `PSI: ${read}/${total} leitura(s) em ${((Date.now() - tPsi) / 1000).toFixed(1)}s`,
      );
    }

    // Phase 2 — Lighthouse (Slow 4G + 4× CPU), default ON. Overrides the warm
    // Playwright vitals with throttled numbers that match PageSpeed, and
    // attaches the actionable audits (`lhOpportunities`) Lighthouse already
    // computes so they reach the report + perf-optimizer agent. #264.
    // Runs AFTER the Playwright context is gone (browser closed below is later,
    // but these tasks own their own contexts and already closed them) and at
    // LOW concurrency: Lighthouse *measures* CPU, so parallel runs contend and
    // inflate the numbers.
    if (opts.lighthouse !== false && !opts.psi) {
      const lhDir = join(paths.runDir, "lighthouse");
      const lhCap =
        opts.lighthouseConcurrency ??
        Math.max(1, Math.min(2, Math.floor(availableParallelism() / 2)));
      const done = tasks.filter((t): t is CaptureTask & { capture: PageCapture } => !!t.capture);
      const lhT0 = Date.now();
      let lhCompleted = 0;
      const lhProgress = ora(
        `Lighthouse 0/${done.length} (throttled Slow 4G + 4× CPU · ~40s/página · ${lhCap} paralelo)`,
      ).start();
      await runWithConcurrency(
        done.map((task, i) => ({ task, i })),
        lhCap,
        async ({ task, i }) => {
          const url = new URL(task.path, task.side === "prod" ? opts.prod : opts.cand).toString();
          const result = await measureLighthouse(url, {
            outDir: lhDir,
            id: `${task.side}-${task.viewport}-${i}`,
            formFactor: task.viewport === "desktop" ? "desktop" : "mobile",
          });
          if (!("error" in result)) {
            task.capture.vitals = lhToWebVitals(result);
            if (result.opportunities) task.capture.lhOpportunities = result.opportunities;
            if (result.scores) task.capture.lhScores = result.scores;
            if (result.agentA11y) task.capture.agentA11y = result.agentA11y;
          }
          lhCompleted++;
          const elapsed = ((Date.now() - lhT0) / 1000).toFixed(0);
          lhProgress.text = `Lighthouse ${lhCompleted}/${done.length} · ${elapsed}s · ${task.side === "prod" ? chalk.cyan("prod") : chalk.magenta("cand")} ${task.path} (${task.viewport})`;
        },
      );
      lhProgress.succeed(
        `Lighthouse ${done.length} página(s) em ${((Date.now() - lhT0) / 1000).toFixed(1)}s`,
      );
    }

    // A pair with an errored side is withheld whole (the survivor alone proves nothing) and reported
    // as inconclusive below, so a PSI outage reads "could not judge", never a clean page.
    // Keyed `path::viewport` like every other Issue.page, so accept rules and per-page roll-ups match.
    const keyOf = (t: CaptureTask) => urlPageKey(new URL(t.path, opts.prod).toString(), t.viewport);
    const withheld = new Map<string, Viewport>();
    if (opts.psi) {
      for (const t of tasks) if (!t.capture) withheld.set(keyOf(t), t.viewport);
      for (const t of tasks) if (t.capture && withheld.has(keyOf(t))) t.capture = undefined;
    }

    // Assemble canonical Run
    const allPageCaptures = tasks.map((t) => t.capture).filter((c): c is PageCapture => !!c);
    // Nothing measured: say so with a failing exit BEFORE any report exists. A written report with
    // zero pairs renders as a clean run, which is the answer a convergence loop is waiting for.
    if (allPageCaptures.length === 0) {
      console.error(
        chalk.red(
          `  no page was ${opts.psi ? "read from PageSpeed Insights" : "measured"}; nothing was compared.`,
        ),
      );
      for (const t of tasks)
        if (t.error)
          console.error(chalk.dim(`    ${t.side} ${t.path} (${t.viewport}): ${t.error}`));
      return 2;
    }
    const flowCaptures: FlowCapture[] = [];
    for (const viewport of viewports) {
      for (const side of ["prod", "cand"] as Side[]) {
        const pages = allPageCaptures.filter((p) => p.side === side && p.viewport === viewport);
        if (pages.length === 0) continue;
        flowCaptures.push({
          flow: "homepage" as FlowName,
          side,
          viewport,
          pages,
          totalDurationMs: pages.reduce((s, p) => s + p.durationMs, 0),
        });
      }
    }

    const rc: ParityRc = { cep: "01310-100", selectors: {}, skipSteps: [] };
    const ignore: ParityIgnore = {
      ignoreRequestPatterns: [],
      ignoreConsolePatterns: [],
      ignoreMetaKeys: [],
    };
    const checkCtx: CheckContext = {
      prodPages: allPageCaptures.filter((p) => p.side === "prod"),
      candPages: allPageCaptures.filter((p) => p.side === "cand"),
      prodFlows: flowCaptures.filter((f) => f.side === "prod"),
      candFlows: flowCaptures.filter((f) => f.side === "cand"),
      rc,
      ignore,
      outDir: paths.runDir,
      viewports,
    };

    // Run the checks that make sense for vitals-only crawl
    // One check per requested viewport: `--viewports desktop` must not be judged by a mobile-only
    // check that sees zero pairs and passes.
    const vitalsResults: CheckResult[] = viewports.map((vp) => {
      let r: CheckResult = vp === "mobile" ? webVitalsMobile(checkCtx) : webVitalsDesktop(checkCtx);
      if (opts.psi) {
        const issues: Issue[] = [...withheld]
          .filter(([, v]) => v === vp)
          .map(([key]) => ({
            id: `vitals-psi-error:${key}`,
            severity: "high",
            category: "performance",
            page: key,
            check: r.name,
            summary: `PageSpeed Insights could not be read for ${key}: not judged`,
            details: tasks
              .filter((t) => t.error && keyOf(t) === key)
              .map((t) => `${t.side}: ${t.error}`)
              .join("\n"),
            inconclusive: true,
          }));
        r = addWithheld({ ...r, issues: [...r.issues, ...issues] }, issues.length);
        if (r.status === "pass" && issues.length > 0) r.status = "warn";
        if (issues.length) r.summary += ` · ${issues.length} página(s) sem leitura do PSI`;
      }
      // Belt: a pass over zero judged pairs is "nothing compared", not a pass.
      if (r.compared === 0 && r.status === "pass") r.status = "skipped";
      return r;
    });
    const vitalsResult = vitalsResults[0]!;
    const cacheResult: CheckResult = opts.psi
      ? {
          name: "cache-coverage",
          status: "skipped",
          severity: "low",
          durationMs: 0,
          summary: "skipped (--psi)",
          issues: [],
        }
      : cacheCoverage(checkCtx);
    const scoresResult: CheckResult = lighthouseScores(checkCtx);
    const oppsResult: CheckResult = lighthouseOpportunities(checkCtx);
    const agenticResult: CheckResult = opts.psi
      ? {
          name: "agentic-nav",
          status: "skipped",
          severity: "low",
          durationMs: 0,
          summary: "skipped (--psi)",
          issues: [],
        }
      : await agenticNav(checkCtx);
    const checks = [...vitalsResults, cacheResult, scoresResult, oppsResult, agenticResult];

    const allIssues: Issue[] = checks.flatMap((c) => c.issues);
    const verdict = computeVerdict(checks, allIssues, {
      pagesAnalyzed: pairCaptures(checkCtx.prodPages, checkCtx.candPages).pairs.length,
    });
    const run: Run = {
      schemaVersion: "0.1",
      id: runId,
      timestamp: new Date().toISOString(),
      prodUrl: opts.prod,
      candUrl: opts.cand,
      flows: ["homepage" as FlowName],
      viewports,
      cep: rc.cep,
      durationMs: Date.now() - t0,
      verdict,
      topIssues: allIssues.slice(0, 10),
      issues: allIssues,
      checks,
      flowCaptures,
    };

    writeRunReportJson(paths.runDir, run);
    const html = renderHtmlReport(run, paths.runDir);
    writeRunReportHtml(paths.runDir, html);
    writeFileSync(
      join(paths.runDir, "vitals.json"),
      `${JSON.stringify(
        {
          schemaVersion: "0.1",
          prodUrl: opts.prod,
          candUrl: opts.cand,
          pagesAnalyzed: pagePaths.length,
          vitalsCheck: vitalsResult.data,
          vitalsChecks: vitalsResults.map((r) => ({
            name: r.name,
            status: r.status,
            data: r.data,
          })),
          cacheCheck: cacheResult.data,
          scores: checkCtx.candPages
            .filter((p) => p.lhScores)
            .map((p) => ({ path: new URL(p.url).pathname, ...p.lhScores })),
          opportunities: aggregateOpportunities(checkCtx.candPages),
        },
        null,
        2,
      )}\n`,
      "utf8",
    );

    printSummary(vitalsResults, cacheResult, scoresResult, oppsResult, agenticResult);
    console.log("");
    console.log(chalk.dim(`  → ${paths.reportHtml}`));
    console.log(chalk.dim(`  💡 use 'parity serve ${runId}' pra preview iframe`));
    console.log("");

    if (opts.open) {
      const { default: open } = await import("open");
      await open(paths.reportHtml).catch(() => undefined);
    }
    return 0;
  } catch (err) {
    progress.fail(`Erro: ${(err as Error).message}`);
    console.error(err);
    return 2;
  } finally {
    if (browser) await browser.close().catch(() => undefined);
  }
}

async function captureVitalsPage(
  browser: Browser,
  viewport: Viewport,
  side: Side,
  url: string,
  screenshotsDir: string,
  runs?: number,
): Promise<PageCapture> {
  // `keepMotion`: this context only measures vitals, never screenshots, and
  // the capture-wide animation freeze would hide every layout shift an
  // animated banner/drawer causes for real users and for Lighthouse (#190).
  const makeContext = () =>
    newVitalsContext(browser, { viewport, cohortCookieValue: "control", keepMotion: true });
  const ctx = await makeContext();
  let page: Page | undefined;
  try {
    page = await ctx.newPage();
    const safeName = url
      .replace(/^https?:\/\//, "")
      .replace(/[^a-z0-9_-]+/gi, "_")
      .slice(0, 80);
    return await capturePage(page, {
      url,
      side,
      viewport,
      screenshotPath: `${screenshotsDir}/${safeName}-${viewport}-${side}.png`,
      settleMs: 1200,
      timeoutMs: 20_000,
      scrollToLoad: false,
      skipScreenshot: true,
      fast: true,
      runs,
      newSampleContext: makeContext,
    });
  } finally {
    await page?.close().catch(() => undefined);
    await ctx.close().catch(() => undefined);
  }
}

/**
 * Lighthouse sample → `WebVitals`. INP is `null` (Lighthouse can't measure a
 * real interaction; TBT is its load-time proxy and is surfaced separately).
 */
function lhToWebVitals(s: LhSample): WebVitals {
  return { lcp: s.lcp, cls: s.cls, fcp: s.fcp, ttfb: s.ttfb, inp: null, tbt: s.tbt ?? null };
}

async function discoverPagePaths(prodUrl: string, opts: VitalsOptions, scope: RoutesScope | null): Promise<string[]> {
  if (opts.urls) return parseUrlList(opts.urls);
  const limit = opts.limit ?? 20;
  const all = await resolveSitemapUrls(prodUrl, undefined, { scope });
  if (all.length === 0) return ["/"];
  const seen = new Set<string>(["/"]);
  const out: string[] = ["/"];
  const buckets = new Map<string, string[]>();
  for (const u of all) {
    let pathOnly = "/";
    try {
      pathOnly = new URL(u).pathname || "/";
    } catch {
      continue;
    }
    if (seen.has(pathOnly)) continue;
    const seg = pathOnly.split("/").filter(Boolean)[0] ?? "_root";
    const arr = buckets.get(seg) ?? [];
    arr.push(pathOnly);
    buckets.set(seg, arr);
  }
  const keys = [...buckets.keys()];
  let idx = 0;
  while (out.length < limit && keys.some((k) => (buckets.get(k)?.length ?? 0) > 0)) {
    const k = keys[idx % keys.length]!;
    const next = buckets.get(k)!.shift();
    if (next && !seen.has(next)) {
      out.push(next);
      seen.add(next);
    }
    idx++;
  }
  return out.slice(0, limit);
}

function parseUrlList(input: string): string[] {
  if (input.startsWith("file:") || input.endsWith(".txt") || input.endsWith(".list")) {
    const path = input.replace(/^file:\/\//, "");
    if (existsSync(path)) {
      return readFileSync(path, "utf8")
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter((s) => s && !s.startsWith("#"))
        .map((s) => (s.startsWith("/") ? s : `/${s}`));
    }
  }
  return input
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
    .map((s) => (s.startsWith("/") || s.startsWith("http") ? s : `/${s}`));
}

function printSummary(
  vitals: CheckResult[],
  cache: CheckResult,
  scores: CheckResult,
  opportunities: CheckResult,
  agentic: CheckResult,
): void {
  console.log("");
  console.log(chalk.bold("  Summary:"));
  for (const v of vitals) console.log(`    ${v.summary}`);
  console.log(`    ${cache.summary}`);
  if (scores.status !== "skipped") console.log(`    ${scores.summary}`);
  if (opportunities.status !== "skipped") console.log(`    ${opportunities.summary}`);
  if (agentic.status !== "skipped") console.log(`    ${agentic.summary}`);
}
