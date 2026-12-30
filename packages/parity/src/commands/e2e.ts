import { spawn } from "node:child_process";
import { interruptedFlows } from "../qa/runs.ts";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { allowsEverything, inScope, scopeOrExit } from "../scope/routes.ts";
import { capabilitiesDir, capabilitiesOffOrExit, excludedLines, offMessage, offOwner, profileRefusals, turnedOn } from "../scope/capabilities.ts";
import chalk from "chalk";
import ora from "ora";
import { renameSync } from "node:fs";
import type { Browser, Video } from "playwright";
import { aggregateAudit, runAuditForPage } from "../audit/index.ts";
import { ALL_CHECKS, type CheckContext, excludedByCapability } from "../checks/index.ts";
import { launchBrowser, newContext } from "../engine/browser.ts";
import { installVitalsCollector } from "../engine/collect.ts";
import { type CrawlOptions, type CrawlSummary, crawlSite } from "../engine/crawl.ts";
import { FLOW_DEADLINE_MS, runFlow } from "../engine/flows.ts";
import { fetchHomeHtml, runSelectorDiscoveryPass } from "../engine/selector-discovery-pass.ts";
import { loadParityIgnore, loadParityRc } from "../ignore/parser.ts";
import { type Platform, detectPlatform, siteProfileWithEvidence } from "../learned/platform.ts";
import { type SiteKind, describeSiteKind, isAnswer, resolveSiteKind } from "../qa/site-kind.ts";
import { STORE_PROBES } from "../engine/flows/adversarial.ts";
import { type SkippedFlow, offFlowSkip, splitFlowsByProfile } from "../board/store-findings.ts";
import { promoteStepsFromFlow } from "../learned/promote.ts";
import { loadLearned, saveLearned } from "../learned/repo.ts";
import { isLlmAvailable } from "../llm/client.ts";
import { renderAuditHtmlReport } from "../report/audit-render.ts";
import { createRunDir, newRunId, writeRunReportJson } from "../storage/fs.ts";
import type {
  CheckResult,
  FlowCapture,
  FlowName,
  Issue,
  PageCapture,
  Viewport,
} from "../types/schema.ts";

export interface E2eCommandOptions {
  /** routes.json (or its directory); default ./.parity/routes.json when present. */
  routes?: string;
  url: string;
  /** `--profile commerce|content`: the owner's answer on this command line (`resolveSiteKind`). */
  profile?: string;
  /** A kind the caller already resolved (`sweep`): used as is, nothing is re-read or re-detected. */
  siteKind?: SiteKind;
  /** The `.parity` dir holding `qa.json` / `migration.json`. Default `./.parity` (`parity qa run` passes its QA dir). */
  dir?: string;
  flows: string;
  /** `flows` was worked out by a caller, not typed: same meaning as `RunOptions.derived`. */
  derived?: boolean;
  viewports: string;
  cep: string;
  /** Add-to-cart confirmation deadline in ms (overrides rc.addToCartConfirmMs). Issue #143. */
  addToCartTimeout?: number;
  /** Watchdog ceiling override, in minutes. Default: derived from the selected flows. Issue #412. */
  timeout?: number;
  searchTerms?: string;
  loginEmail?: string;
  loginPassword?: string;
  output: string;
  open?: boolean;
  json?: boolean;
  failOn: string;
  /** When false, skip LLM-based selector discovery (default: on if API key set). */
  autoSelectors?: boolean;
  /** Force discovery to re-run even if a cached entry exists. */
  refreshSelectors?: boolean;
  /** When false, don't write to learned-selectors.json (read-only mode). */
  learn?: boolean;
  /**
   * `parity sweep` rides on this command: same flows loop, same checks, same report — plus a
   * whole-site crawl, the sweep flows, and `mode: "sweep"` in report.json so the trend and the
   * board know which runs to compare. Kept here instead of a copy of the watchdog/discovery
   * machinery so the two commands cannot drift.
   */
  sweep?: {
    crawl: Omit<CrawlOptions, "baseUrl">;
    /** `--allow-order`: let the checkout flow submit the Pix order. */
    allowOrder?: boolean;
  };
  /** Called once the report is written; the sweep command reads the run back from here. */
  onComplete?: (info: {
    runId: string;
    runDir: string;
    reportJson: string;
    reportHtml: string;
  }) => void;
}

const SEVERITY_RANK: Record<Issue["severity"], number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

export const DEFAULT_E2E_FLOWS: FlowName[] = [
  "homepage",
  "plp",
  "pdp",
  "purchase-journey",
  "search",
  "cart-interactions",
  "spa-navigation",
];

/**
 * What report.json says when the watchdog cut the run: its own field, `interrupted`. Not `partial`:
 * for `parity run` that drops the whole report from every reader (`full` in readiness), and an
 * e2e/sweep cut between flows still holds real results for the flows that finished (a checkout
 * that failed before the cut must keep failing, not hand the item to yesterday's run).
 * `qa/runs.ts` and `sweep.ts` read it as unfinished. Pure, exported for the test.
 */
export function watchdogFields(timedOut: boolean, timeoutMs: number): { interrupted?: string } {
  return timedOut ? { interrupted: `watchdog: cap de ${Math.round(timeoutMs / 1000)}s atingido` } : {};
}

/** Grace period given to a graceful shutdown before the watchdog's SIGKILL fallback fires. */
const WATCHDOG_GRACE_MS = 15_000;
/** Slack added on top of the flows' own deadlines for selector discovery + report writing. */
const WATCHDOG_SLACK_MS = 90_000;

/**
 * Watchdog ceiling for a run, derived from the flows actually selected
 * instead of a fixed constant. Flows run sequentially per viewport (see the
 * loop in `e2eCommand`), so the budget is the sum of `FLOW_DEADLINE_MS`
 * (engine/flows/index.ts) for the selected flows, once per viewport, plus a
 * fixed slack. The pre-#412 hardcoded 3-minute cap was smaller than a single
 * flow's own deadline (plp/pdp alone budget 240s each) — `e2e` with its
 * default 7 flows was unrunnable by construction, since the watchdog always
 * won the race before any flow finished. `--timeout <min>` overrides this.
 */
export function computeWatchdogMs(flows: FlowName[], viewportCount: number): number {
  const flowBudgetMs = flows.reduce((sum, f) => sum + (FLOW_DEADLINE_MS[f] ?? 0), 0);
  return flowBudgetMs * Math.max(1, viewportCount) + WATCHDOG_SLACK_MS;
}

/**
 * The message printed when the watchdog fires. Naming it explicitly (and
 * the cap that was hit) is the point: before #412 the watchdog fired a bare
 * `kill -9`, indistinguishable from an OOM kill, which sent issue #412's
 * triage down a memory-leak rabbit hole for three debugging sessions.
 */
export function formatWatchdogMessage(timeoutMs: number, graceMs: number): string {
  return `⏱ watchdog: cap de ${Math.round(timeoutMs / 1000)}s atingido — encerrando graciosamente (fechando o browser e escrevendo o relatório parcial com o que foi capturado até aqui). Se o encerramento gracioso travar, SIGKILL em ${Math.round(graceMs / 1000)}s.`;
}

/**
 * `parity e2e` — single-site functional end-to-end. Runs the full set of
 * functional flows (homepage, plp, pdp, purchase-journey, search,
 * cart-interactions, optionally login) against ONE URL, then runs ALL
 * checks in single-site / absolute mode (no prod×cand comparison).
 *
 * Designed for the "is this site functioning right?" workflow that the
 * audit command (vitals/console/network/images/seo only) can't cover.
 *
 * Internally reuses the audit machinery (capture pipeline, browser launch,
 * report renderer) plus the flow runner from the run command.
 */
export async function e2eCommand(opts: E2eCommandOptions): Promise<number> {
  const viewports = parseViewports(opts.viewports);
  if (viewports.length === 0) {
    console.error(chalk.red(`--viewports inválido: ${opts.viewports} (use mobile,desktop,tablet)`));
    return 2;
  }
  let baseUrl: URL;
  try {
    baseUrl = new URL(opts.url);
  } catch {
    console.error(chalk.red(`--url inválido: ${opts.url}`));
    return 2;
  }
  const routesScope = scopeOrExit({ routes: opts.routes });
  let flows = parseFlows(opts.flows);
  // One dir for the registry and the site kind: the registry's defaults come from the same record.
  const parityDir = opts.dir ?? capabilitiesDir(opts.routes);
  const capabilitiesOff = capabilitiesOffOrExit(parityDir);
  const refusedProfile = profileRefusals(capabilitiesOff, opts.profile);
  if (refusedProfile.length > 0) {
    for (const m of refusedProfile) console.error(chalk.red(`  ✖ ${m}`));
    return 2;
  }
  const offFlows = flows.flatMap((flow) => {
    const owner = offOwner(capabilitiesOff, "flows", flow);
    return owner ? [{ flow, owner }] : [];
  });
  if (offFlows.length > 0) {
    // Same rule as `run` (`offRequests`): naming what a decision turned off is an error, a default is
    // dropped out loud, and a request with nothing left is not a run.
    const refused = offFlows.filter(
      (x) => !opts.derived && opts.flows?.trim() && (x.owner.source === "file" || offFlows.length === flows.length),
    );
    for (const x of refused) console.error(chalk.red(`  ✖ ${offMessage(`flow ${x.flow}`, x.owner)}`));
    if (refused.length > 0) return 2;
    flows = flows.filter((f) => !offFlows.some((x) => x.flow === f));
    if (!opts.json)
      for (const x of offFlows)
        console.log(chalk.yellow(`  flow ${x.flow} excluded: ${x.owner.capability} is off (${x.owner.reason})`));
  }
  if (routesScope) {
    // Flows click through nav/category/PDP links, which a URL filter cannot bound; only the home
    // flow can be pinned, and only when the home is in scope.
    const kept = allowsEverything(routesScope)
      ? flows
      : inScope("/", routesScope)
        ? flows.filter((f) => f === "homepage")
        : [];
    if (kept.length !== flows.length) {
      console.log(chalk.dim(`  routes scope: flows ${kept.join(",") || "none"} (dropped ${flows.filter((f) => f !== "homepage").join(",")}: they discover pages by clicking and cannot be bounded to the allow-list)`));
    }
    flows = kept;
    if (flows.length === 0 && !opts.sweep) {
      console.error(chalk.red("routes scope left no flow to run and no sweep: nothing to do (this is not a pass)"));
      return 2;
    }
  }
  if (flows.length === 0 && !routesScope) {
    console.error(chalk.red(`--flows inválido: ${opts.flows}`));
    return 2;
  }

  const rc = loadParityRc();
  rc.cep = opts.cep || rc.cep;
  const primaryViewport = viewports[0] ?? "mobile";
  // Read before the kind: detection needs it, and platform detection below reuses it.
  const homeHtml = await fetchHomeHtml(opts.url, primaryViewport);
  // Store versus content (`resolveSiteKind`). `e2e` used to have no answer at all: rc.profile was
  // whatever .parityrc.json said, so a portal ran its purchase journey and the adversarial flow's
  // cart and checkout probes, and every one of them was a store card on its board.
  const resolved = await resolveSiteKind({
    decided: opts.siteKind,
    flag: opts.profile,
    dir: parityDir,
    rcProfile: rc.profile,
    detect: async () => {
      if (!homeHtml) return null;
      const { profile: kind, evidence } = siteProfileWithEvidence({ url: opts.url, html: homeHtml });
      return { kind, evidence };
    },
  });
  if (!resolved.ok) {
    console.error(chalk.red(resolved.error));
    return 2;
  }
  const site = resolved.site;
  // Every check and flow reads the kind from rc (plp-pagination, the adversarial store probes), so
  // it is set only when the kind may cut something: an answer, or the kind a sweep decided (the
  // sweep trims on detection by its own rule and lists it). A detection in a bare `e2e` is printed
  // and recorded as a suggestion and cuts nothing: `parity e2e --url` used to run the purchase
  // journey of any store, and a headless store misread as content must keep it.
  const kindCuts = Boolean(opts.siteKind) || isAnswer(site);
  if (kindCuts) rc.profile = site.kind;
  const trimmed = e2eFlowsForKind(flows, { explicit: opts.flows, sweep: Boolean(opts.sweep), turnedOn: turnedOn(parityDir).flows }, site);
  flows = trimmed.flows;
  const flowsSkipped = trimmed.skipped;
  // --add-to-cart-timeout overrides .parityrc.json addToCartConfirmMs (#143).
  if (typeof opts.addToCartTimeout === "number" && Number.isFinite(opts.addToCartTimeout)) {
    rc.addToCartConfirmMs = opts.addToCartTimeout;
  }
  if (opts.searchTerms) {
    rc.search = {
      ...(rc.search ?? {}),
      terms: opts.searchTerms
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean),
    };
  }
  if (opts.loginEmail) process.env.PARITY_LOGIN_EMAIL = opts.loginEmail;
  if (opts.loginPassword) process.env.PARITY_LOGIN_PASSWORD = opts.loginPassword;
  if (flows.includes("login")) {
    rc.login = { ...rc.login, enabled: true };
  }
  const ignore = loadParityIgnore();
  const learned = loadLearned();
  const learnedBefore = JSON.stringify(learned);
  const host = hostOf(opts.url);

  const failOn = (opts.failOn || "critical,high")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean) as Issue["severity"][];

  const runId = newRunId();
  const paths = createRunDir(opts.output, runId);
  const startedAt = Date.now();

  if (!opts.json) {
    console.log(chalk.bold(`\n  parity ${opts.sweep ? "sweep" : "e2e"} ${runId}`));
    console.log(chalk.dim(`  url:       ${opts.url}`));
    console.log(chalk.dim(`  site kind: ${describeSiteKind(site)}${kindCuts || site.kind !== "content" ? "" : " — a suggestion: only an answer (--profile, qa.json, migration.json, .parityrc.json) cuts flows"}`));
    console.log(chalk.dim(`  flows:     ${flows.join(", ")}`));
    for (const f of flowsSkipped) console.log(chalk.yellow(`  pulado: ${f.flow} — ${f.reason}`));
    console.log(chalk.dim(`  viewports: ${viewports.join(", ")}`));
    console.log(chalk.dim(`  cep:       ${rc.cep}\n`));
  }

  // Detect platform + run LLM selector discovery, exactly like `parity run`.
  // Without this, single-site runs only ever see DEFAULT_SELECTORS + hand-
  // written .parityrc.json (learned entries are keyed by platform, so an
  // undefined platform means they never apply). This is the core of #141:
  // give `e2e` the same selector automation the comparison mode has.
  let platform: Platform = "custom";
  if (homeHtml) {
    platform = detectPlatform({ url: opts.url, html: homeHtml });
    if (!opts.json) {
      console.log(chalk.dim(`  Detected platform: ${platform === "custom" ? "unknown" : platform}`));
    }
  }
  const wantsAutoSelectors = opts.autoSelectors !== false && isLlmAvailable();
  // Capture the browser returned by discovery so we can reuse it for the main
  // flow run instead of launching a second Chromium — two launches in quick
  // succession OOM machines with ~1.4 GB free RAM (issue #167).
  let discoveryBrowser: Browser | null = null;
  if (wantsAutoSelectors) {
    discoveryBrowser = await runSelectorDiscoveryPass({
      url: opts.url,
      viewport: primaryViewport,
      rc,
      learned,
      platform,
      host,
      refreshSelectors: opts.refreshSelectors === true,
      homeHtml,
      quiet: opts.json === true,
    });
  }

  // Hard ceiling so a wedged browser (e.g. crashed mid-capture with the
  // Playwright/Bun event loop blocked on native I/O) can't hang a CI pipeline
  // indefinitely. A pure setTimeout is unreliable here because page.screenshot()
  // against a dead Chromium can block libuv, preventing timer callbacks from
  // running. Instead we fork a tiny watchdog subprocess with its own event
  // loop. It first asks this process to shut down gracefully (SIGUSR2 — see
  // `onWatchdogFired` below); only if that doesn't land within
  // WATCHDOG_GRACE_MS does it fall back to SIGKILL, bypassing any JS freeze.
  // Cap: derived from the flows actually selected (issue #412 — a hardcoded
  // 3-minute cap was smaller than a single flow's own deadline, so `e2e`
  // with its defaults could never finish before being killed).
  // A sweep adds the crawl on top of the flows: budget ~8s per page it may visit.
  const crawlBudgetMs = opts.sweep ? (opts.sweep.crawl.maxPages ?? 150) * 8_000 : 0;
  const E2E_TIMEOUT_MS =
    typeof opts.timeout === "number" && Number.isFinite(opts.timeout) && opts.timeout > 0
      ? opts.timeout * 60_000
      : computeWatchdogMs(flows, viewports.length) + crawlBudgetMs;
  const watchdogScript = `
    const PID = ${process.pid};
    setTimeout(() => {
      console.error(${JSON.stringify(formatWatchdogMessage(E2E_TIMEOUT_MS, WATCHDOG_GRACE_MS))});
      try { process.kill(PID, "SIGUSR2"); } catch (_) {}
      setTimeout(() => {
        console.error("[watchdog] encerramento gracioso não respondeu a tempo — SIGKILL");
        try { process.kill(PID, 9); } catch (_) {}
      }, ${WATCHDOG_GRACE_MS});
    }, ${E2E_TIMEOUT_MS});
  `;
  const watchdog = spawn(process.execPath, ["-e", watchdogScript], {
    stdio: ["ignore", "inherit", "inherit"],
    detached: false,
  });
  watchdog.unref();
  let watchdogTimedOut = false;
  const onWatchdogFired = (): void => {
    watchdogTimedOut = true;
    if (spinner) spinner.stop();
    console.error(chalk.red(`\n  ${formatWatchdogMessage(E2E_TIMEOUT_MS, WATCHDOG_GRACE_MS)}`));
  };
  process.once("SIGUSR2", onWatchdogFired);
  const onSignal = (): void => {
    watchdog.kill();
    process.exit(1);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  const spinner = opts.json
    ? null
    : discoveryBrowser
      ? ora("Iniciando fluxos…").start()
      : ora("Lançando browser…").start();
  let browser: Browser | null = discoveryBrowser;
  const allFlows: FlowCapture[] = [];
  const allPages: PageCapture[] = [];
  let crawl: CrawlSummary | undefined;
  const storageStatePath = opts.sweep ? join(paths.runDir, "storage-state.json") : undefined;

  try {
    if (!browser) {
      browser = await launchBrowser({ headless: true });
    }
    for (const viewport of viewports) {
      if (watchdogTimedOut) break;
      // Sweep: record every page as .webm and keep the site's motion. A sweep's reader wants to
      // SEE the drawer open; the freeze that makes `run`'s pixel diff stable would show a page
      // where nothing ever moves. Costs determinism on overlay timing — accepted for this mode.
      const videosDir = opts.sweep ? join(paths.runDir, "videos") : undefined;
      const ctx = await newContext(browser, {
        viewport,
        ...(videosDir ? { recordVideo: { dir: videosDir }, keepMotion: true } : {}),
      });
      await installVitalsCollector(ctx);
      // Which pages each flow opened, so their videos can be renamed after the context closes.
      const flowVideos: { flow: FlowName; cap: FlowCapture | null; videos: Video[] }[] = [];
      let currentFlow: (typeof flowVideos)[number] | null = null;
      if (videosDir) {
        ctx.on("page", (p) => {
          const v = p.video();
          if (v && currentFlow) currentFlow.videos.push(v);
        });
      }
      for (const flow of flows) {
        if (watchdogTimedOut) break;
        if (spinner) spinner.text = `[${viewport}] flow "${flow}"…`;
        currentFlow = { flow, cap: null, videos: [] };
        flowVideos.push(currentFlow);
        try {
          const cap = await runFlow(flow, {
            baseUrl: opts.url,
            side: "cand", // single-site convention: everything goes through cand slot
            viewport,
            rc,
            ctx,
            outDir: paths.screenshotsDir,
            runId,
            learned,
            platform,
            recoveryBudget: 2,
            storageStatePath,
            allowOrder: opts.sweep?.allowOrder,
          });
          allFlows.push(cap);
          currentFlow.cap = cap;
          for (const p of cap.pages) allPages.push(p);
          // Learn from this real single-site run: successful steps promote
          // their selectors (verified), failures deprecate them. This is how
          // cart-only keys (cartItemRow, minicartCount, …) — which static
          // discovery can't confirm — get learned across repeated runs.
          if (opts.learn !== false) {
            promoteStepsFromFlow(learned, platform, host, cap);
          }
        } catch (err) {
          if (spinner) spinner.warn(`flow ${flow} (${viewport}) erro: ${(err as Error).message}`);
        }
      }
      await ctx.close().catch(() => undefined);
      // Videos are finalized on context close; only now do they have a stable path to rename.
      if (videosDir) await collectFlowVideos(flowVideos, videosDir, viewport);
    }
    // Sweep: walk the site AFTER the flows, in its own context, so a wedged crawl page can never
    // cost a flow and the flows' logged-in session is not what the crawl sees.
    if (opts.sweep && !watchdogTimedOut) {
      if (spinner) spinner.text = "crawl: descobrindo páginas…";
      const ctx = await newContext(browser, { viewport: primaryViewport });
      try {
        const result = await crawlSite(
          ctx,
          {
            ...opts.sweep.crawl,
            scope: routesScope,
            baseUrl: opts.url,
            side: "cand",
            viewport: primaryViewport,
            screenshotsDir: paths.screenshotsDir,
          },
          (p, status, n) => {
            if (spinner) spinner.text = `crawl ${n}: ${p.kind} ${p.path} → ${status}`;
          },
        );
        crawl = result.summary;
        for (const p of result.captures) allPages.push(p);
      } finally {
        await ctx.close().catch(() => undefined);
      }
    }
    if (spinner)
      spinner.succeed(
        `${allFlows.length} flow capture(s), ${allPages.length} página(s)${crawl ? ` (crawl: ${crawl.visited.length})` : ""}`,
      );
  } finally {
    watchdog.kill();
    process.off("SIGINT", onSignal);
    process.off("SIGTERM", onSignal);
    process.off("SIGUSR2", onWatchdogFired);
    await browser?.close().catch(() => undefined);
  }

  if (watchdogTimedOut && !opts.json) {
    console.log(
      chalk.yellow(
        "\n  ⚠ relatório parcial — o watchdog encerrou o run antes de todos os fluxos/viewports terminarem.",
      ),
    );
  }

  // Persist learned-selectors if this run changed anything (mirrors run.ts).
  if (opts.learn !== false && JSON.stringify(learned) !== learnedBefore) {
    saveLearned(learned);
  }

  if (allPages.length === 0) {
    console.error(chalk.red("\n  ✖ nenhuma captura completada"));
    return 2;
  }

  // ─── Run absolute audit checks per page (vitals/console/network/images/seo) ───
  const auditSpinner = opts.json
    ? null
    : ora("Audit checks (vitals/console/network/images/seo)…").start();
  const auditResults = allPages.map((p) => runAuditForPage(p, { vitals: !capabilitiesOff.perf }));
  const audit = aggregateAudit(auditResults);
  if (auditSpinner) auditSpinner.succeed(`${audit.totals.issues} audit issue(s)`);

  // ─── Run new flow-aware checks in single-site mode ───
  const checkSpinner = opts.json
    ? null
    : ora("Flow checks (search/cart/PDP/404/CLS/footer/login)…").start();
  const checkCtx: CheckContext = {
    prodPages: [],
    candPages: allPages,
    prodFlows: [],
    candFlows: allFlows,
    rc,
    ignore,
    outDir: paths.screenshotsDir,
    viewports,
    capabilitiesOff,
  };
  const flowCheckResults: CheckResult[] = [];
  for (const check of ALL_CHECKS) {
    try {
      const r = excludedByCapability(check, checkCtx) ?? (await check(checkCtx));
      flowCheckResults.push(r);
    } catch (err) {
      flowCheckResults.push({
        name: check.name || "anonymous-check",
        status: "fail",
        severity: "medium",
        durationMs: 0,
        summary: `check threw: ${(err as Error).message}`,
        issues: [],
      });
    }
  }
  const flowIssues = flowCheckResults.flatMap((r) => r.issues);
  if (checkSpinner)
    checkSpinner.succeed(`${flowCheckResults.length} check(s), ${flowIssues.length} flow issue(s)`);

  const excluded = excludedLines(flowCheckResults);

  // ─── Aggregate + write report ───
  const durationMs = Date.now() - startedAt;
  const allIssues = [...audit.allIssues, ...flowIssues].sort(
    (a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity],
  );
  const enriched = {
    ...audit,
    allIssues,
    totals: {
      ...audit.totals,
      issues: allIssues.length,
      critical: allIssues.filter((i) => i.severity === "critical").length,
      high: allIssues.filter((i) => i.severity === "high").length,
      medium: allIssues.filter((i) => i.severity === "medium").length,
      low: allIssues.filter((i) => i.severity === "low").length,
    },
  };

  const html = renderAuditHtmlReport({
    result: enriched,
    url: opts.url,
    generatedAt: new Date().toISOString(),
    durationMs,
    excluded,
  });
  writeFileSync(paths.reportHtml, html, "utf8");
  writeRunReportJson(paths.runDir, {
    runId,
    mode: opts.sweep ? "sweep" : "e2e",
    url: opts.url,
    ...watchdogFields(watchdogTimedOut, E2E_TIMEOUT_MS),
    flows,
    // Additive: which kind the run was measured under and who decided it; the filing reads it back.
    siteKind: site,
    ...(offFlows.length + flowsSkipped.length ? { flowsSkipped: [...offFlows.map((x) => offFlowSkip(x.flow, x.owner)), ...flowsSkipped] } : {}),
    viewports,
    cep: rc.cep,
    timestamp: new Date(startedAt).toISOString(),
    durationMs,
    ...enriched,
    flowCaptures: allFlows,
    flowChecks: flowCheckResults,
    ...(crawl
      ? {
          crawl: {
            visited: crawl.visited.length,
            discovered: Object.values(crawl.discoveredByKind).reduce((a, b) => a + b, 0),
            skippedByCap: crawl.skippedByCap,
            visitedByKind: crawl.visitedByKind,
            discoveredByKind: crawl.discoveredByKind,
            pages: crawl.visited,
            durationMs: crawl.durationMs,
          },
        }
      : {}),
  });
  opts.onComplete?.({
    runId,
    runDir: paths.runDir,
    reportJson: paths.reportJson,
    reportHtml: paths.reportHtml,
  });

  if (opts.json) {
    console.log(
      JSON.stringify({
        runId,
        url: opts.url,
        flows,
        viewports,
        durationMs,
        totals: enriched.totals,
        reportHtml: paths.reportHtml,
        reportJson: paths.reportJson,
      }),
    );
  } else {
    printSummary(enriched, paths.reportHtml);
    for (const line of excluded) console.log(chalk.dim(`  excluded: ${line}`));
  }

  const worstSev =
    enriched.totals.critical > 0
      ? "critical"
      : enriched.totals.high > 0
        ? "high"
        : enriched.totals.medium > 0
          ? "medium"
          : enriched.totals.low > 0
            ? "low"
            : null;
  if (opts.open) await openReport(paths.reportHtml);
  if (worstSev && failOn.includes(worstSev as Issue["severity"])) return 1;
  // Cut short, or a flow sealed by its own timeout, with nothing failing is not clean: exit 2
  // ("could not judge"), by the rule readiness reads (`interruptedFlows`).
  if (interruptedFlows({ ...watchdogFields(watchdogTimedOut, E2E_TIMEOUT_MS), flowCaptures: allFlows }).length) return 2;
  return 0;
}

/**
 * Rename each flow's recordings to `<flow>-<viewport>-<n>.webm` and list them on the capture.
 * Best-effort per file: a video Playwright failed to finalize costs one path, not the run.
 */
async function collectFlowVideos(
  flowVideos: { flow: FlowName; cap: FlowCapture | null; videos: Video[] }[],
  videosDir: string,
  viewport: Viewport,
): Promise<void> {
  for (const entry of flowVideos) {
    const paths: string[] = [];
    for (const [i, v] of entry.videos.entries()) {
      try {
        const from = await v.path();
        const to = join(videosDir, `${entry.flow}-${viewport}-${i + 1}.webm`);
        renameSync(from, to);
        paths.push(to);
      } catch {
        /* unfinished recording — skip */
      }
    }
    if (entry.cap && paths.length) entry.cap.videoPaths = paths;
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

function parseViewports(raw: string): Viewport[] {
  const list = (raw || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return list.filter((v): v is Viewport => v === "mobile" || v === "desktop" || v === "tablet");
}

/**
 * The flows `e2e` runs for a site kind, and what it leaves out (report.json `flowsSkipped`). Only an
 * ANSWERED content kind cuts: a detection is a suggestion here (see the caller). On an answer the
 * default list loses the store flows; an explicit `--flows` is the operator's call and runs as
 * given, but the adversarial flow still drops its store probes (rc.profile is content), so those
 * are listed rather than silently missing. A sweep plans its own list (`planSweepFlows`) and passes
 * it in. Pure, exported for the test.
 */
export function e2eFlowsForKind(
  flows: FlowName[],
  o: { explicit?: string; sweep: boolean; turnedOn?: ReadonlySet<string> },
  site: SiteKind,
): { flows: FlowName[]; skipped: SkippedFlow[] } {
  if (o.sweep || site.kind !== "content" || !isAnswer(site)) return { flows, skipped: [] };
  const evidence = `${site.source}: ${site.evidence}`;
  if (o.explicit?.trim()) {
    if (!flows.includes("adversarial")) return { flows, skipped: [] };
    const reason = `site profile is content (${evidence}); no store to exercise`;
    return { flows, skipped: [...STORE_PROBES].map((p) => ({ flow: `adversarial/${p}`, reason })) };
  }
  const split = splitFlowsByProfile(flows, site.kind, evidence, o.turnedOn);
  return { flows: split.run as FlowName[], skipped: split.skipped };
}

function parseFlows(raw: string | undefined): FlowName[] {
  if (!raw || raw.trim().length === 0) return DEFAULT_E2E_FLOWS;
  const list = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean) as FlowName[];
  const valid: FlowName[] = [
    "homepage",
    "plp",
    "pdp",
    "purchase-journey",
    "search",
    "cart-interactions",
    "login",
    "spa-navigation",
    "account-area",
    "adversarial",
    "checkout",
  ];
  return list.filter((f) => valid.includes(f));
}

function printSummary(result: ReturnType<typeof aggregateAudit>, reportPath: string): void {
  const { totals } = result;
  const verdict =
    totals.critical > 0
      ? chalk.red.bold("✖ FAIL")
      : totals.high > 0
        ? chalk.red("✖ FAIL")
        : totals.issues > 0
          ? chalk.yellow("⚠ WARN")
          : chalk.green.bold("✓ PASS");
  console.log(`\n  ${verdict}`);
  console.log(`  ${totals.pages} página(s) · ${totals.issues} issue(s)`);
  console.log(
    `  ${chalk.red(`${totals.critical} critical`)} · ${chalk.red(`${totals.high} high`)} · ${chalk.yellow(`${totals.medium} medium`)} · ${chalk.dim(`${totals.low} low`)}`,
  );
  const top = result.allIssues.slice(0, 5);
  if (top.length > 0) {
    console.log("\n  Top issues:");
    for (const issue of top) {
      const sevTag =
        issue.severity === "critical"
          ? chalk.red.bold("[critical]")
          : issue.severity === "high"
            ? chalk.red("[high]    ")
            : issue.severity === "medium"
              ? chalk.yellow("[medium]  ")
              : chalk.dim("[low]     ");
      console.log(`    ${sevTag} ${issue.summary.slice(0, 200)}`);
    }
  }
  console.log(`\n  → ${reportPath}`);
}

async function openReport(path: string): Promise<void> {
  try {
    const { default: open } = await import("open");
    await open(path);
  } catch {
    // open package missing; non-fatal.
  }
}
