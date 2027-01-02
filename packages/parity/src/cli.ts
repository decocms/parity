import {
  DESCRIPTION as CATALOG_DESCRIPTION,
  registerCommands as registerCatalogCommands,
} from "@decocms/catalog";
import { DESCRIPTION, registerCommands } from "@decocms/vtex-cms";
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import chalk from "chalk";
import { Command, InvalidArgumentError, Option } from "commander";
import { abDetectCommand } from "./commands/ab-detect.ts";
import { acceptAdd, acceptList, acceptRemove } from "./commands/accept.ts";
import { auditCommand } from "./commands/audit.ts";
import { baselineList, baselineSet, baselineUnset } from "./commands/baseline.ts";
import { agentsCommand } from "./commands/agents.ts";
import { benchCommand } from "./commands/bench.ts";
import { benchmarkCommand } from "./commands/benchmark.ts";
import { budgetCommand } from "./commands/budget.ts";
import { cacheGapCommand } from "./commands/cache-gap.ts";
import { cacheCommand } from "./commands/cache.ts";
import { browserServeCommand } from "./commands/browser.ts";
import { capacityCommand } from "./commands/capacity.ts";
import { WAIT_S, previewDown, previewList, previewUp } from "./commands/preview.ts";
import { checkCommand } from "./commands/check.ts";
import { cockpitCommand } from "./commands/cockpit.ts";
import { hubCommand } from "./commands/hub.ts";
import { migrateNewCommand } from "./commands/migrate-new.ts";
import {
  intakeDetectCommand,
  intakeGapsCommand,
  intakeSchemaCommand,
  intakeTargetsCommand,
  intakeValidateCommand,
} from "./commands/intake.ts";
import { compareCommand } from "./commands/compare.ts";
import { consentDetectCommand } from "./commands/consent-detect.ts";
import { consoleCommand } from "./commands/console.ts";
import { contentFreshnessCommand } from "./commands/content-freshness.ts";
import { cssModulesCommand } from "./commands/css-modules.ts";
import { cssTraceCommand } from "./commands/css-trace.ts";
import {
  designAssetsCommand,
  designDiffCommand,
  designPlanCommand,
  designChangesCommand,
  designImportCommand,
  designInspectCommand,
  designPagesCommand,
  designRenderCommand,
  designSearchCommand,
  designTokensCommand,
} from "./commands/design.ts";
import { driftCommand } from "./commands/drift.ts";
import { milestonesCommand } from "./commands/milestones.ts";
import { decoFieldCommand } from "./commands/deco-field.ts";
import { portPageCommand } from "./commands/deco-port-page.ts";
import { depsCommand } from "./commands/deps.ts";
import { readinessCommand } from "./commands/readiness.ts";
import { doctorCommand } from "./commands/doctor.ts";
import { goldenMeasureCommand, goldenReplaceCommand } from "./commands/golden.ts";
import { stateGetCommand, stateSetCommand } from "./commands/state.ts";
import { coverageCommand, waiveCommand } from "./commands/coverage.ts";
import { pluginDoctorCommand } from "./commands/doctor-plugin.ts";
import { capabilitiesSetCommand, capabilitiesShowCommand, capabilitiesToggleCommand } from "./commands/capabilities.ts";
import { routesAddCommand, routesRemoveCommand, routesSetCommand, routesShowCommand } from "./commands/routes.ts";
import { scenariosCommand } from "./commands/scenarios.ts";
import { qaChecklistAddCommand, qaChecklistInitCommand, qaChecklistListCommand, qaChecklistRecordCommand } from "./commands/qa-checklist.ts";
import { e2eCommand } from "./commands/e2e.ts";
import { evalReportCommand, evalRunCommand, evalScoreCommand } from "./commands/eval.ts";
import { eventCommand } from "./commands/event.ts";
import { execCommand } from "./commands/exec.ts";
import { knowledgeGapCommand, knowledgeGapsCommand } from "./commands/knowledge.ts";
import {
  questionAddCommand,
  questionAnswerCommand,
  questionListCommand,
} from "./commands/question.ts";
import { feedbackFileCommand, feedbackListCommand, feedbackRecordCommand } from "./commands/feedback.ts";
import { loopStagnationCommand, loopStateCommand } from "./commands/loop.ts";
import { watchCommand } from "./commands/watch.ts";
import {
  workersDownCommand,
  workersStatusCommand,
  workersUpCommand,
} from "./commands/workers.ts";
import { cardLogCommand, cardLsCommand } from "./commands/card.ts";
import { routeCheckCommand } from "./commands/route.ts";
import { routeBatchCommand } from "./commands/route-batch.ts";
import { queueShowCommand, queueSyncCommand } from "./commands/queue.ts";
import { chatSayCommand } from "./commands/chat.ts";
import { taskAddCommand, taskLsCommand } from "./commands/task.ts";
import { explainCommand } from "./commands/explain.ts";
import { summaryCommand } from "./commands/summary.ts";
import { extractCommand } from "./commands/extract.ts";
import { fixCommand } from "./commands/fix.ts";
import { gateCommand } from "./commands/gate.ts";
import { DEFAULT_VIEWPORTS, heatmapCommand } from "./commands/heatmap.ts";
import { planAuditCommand, splitNames } from "./commands/plan-audit.ts";
import { siteIndexCommand, siteIndexRemerge, siteIndexStatus, siteIndexStop } from "./commands/site-index.ts";
import { htmlCommand } from "./commands/html.ts";
import { iosCommand } from "./commands/ios.ts";
import { journeyCommand } from "./commands/journey.ts";
import { learnedStats, learnedValidate } from "./commands/learned.ts";
import {
  lessonAcceptCommand,
  lessonAddCommand,
  lessonCandidatesCommand,
  lessonDraftKnowledgeCommand,
  lessonListCommand,
  lessonPromoteCommand,
  lessonRepeatsCommand,
  lessonRetireCommand,
  lessonStatsCommand,
  lessonWithdrawCommand,
} from "./commands/lesson.ts";
import { listCommand, listModulesCommand } from "./commands/list.ts";
import { MAX_DURATION_SEC, MAX_RPS, loadtestCommand } from "./commands/loadtest.ts";
import { locateCommand } from "./commands/locate.ts";
import { mcpCommand } from "./commands/mcp.ts";
import { migrateCommand } from "./commands/migrate.ts";
import { overlayCommand } from "./commands/overlay.ts";
import { pairCommand, sectionArgsFromTask } from "./commands/pair.ts";
import { navModesCommand } from "./commands/nav-modes.ts";
import {
  planBoardCommand,
  planClaimCommand,
  planLeaseCommand,
  planMergeCommand,
  planNotesCommand,
  planPageCommand,
  planReconcileCommand,
  planRedoCommand,
  planAddComponentCommand,
  planAddPageCommand,
  planSetPageStatusCommand,
  planSetProvenanceCommand,
  planSetReferenceCommand,
  planSetStatusCommand,
  planStatusCommand,
  planTouchCommand,
  planVerifyCommand,
} from "./commands/plan.ts";
import { prCommand } from "./commands/pr.ts";
import { inventoryCommand } from "./commands/inventory.ts";
import { probeCommand } from "./commands/probe.ts";
import { promptCommand } from "./commands/prompt.ts";
import { qaCardsSyncCommand, qaFileCommand } from "./commands/qa.ts";
import { qaAttestCommand, qaInitCommand, qaProfilesCommand, qaShowCommand } from "./qa/init.ts";
import { defaultQaRunners, qaRunCommand } from "./qa/run.ts";
import { qaMilestoneCommand } from "./qa/milestone.ts";
import { QA_PROFILE_IDS } from "./qa/profiles.ts";
import { replayCommand } from "./commands/replay.ts";
import { reportCommand } from "./commands/report.ts";
import { buyCommand } from "./commands/buy.ts";
import { rerenderCommand } from "./commands/rerender.ts";
import { runCommand } from "./commands/run.ts";
import { sectionCommand } from "./commands/section.ts";
import { serveCommand } from "./commands/serve.ts";
import { statesCommand } from "./commands/states.ts";
import {
  openStatesCompareCommand,
  openStatesRecordCommand,
  openStatesShowCommand,
} from "./commands/open-states.ts";
import { stressCommand } from "./commands/stress.ts";
import {
  studioCommentCommand,
  studioMoveCommand,
  studioShowCommand,
  studioTakeCommand,
  studioTasksCommand,
} from "./commands/studio.ts";
import {
  DEFAULT_SWEEP_CRON,
  DEFAULT_SWEEP_IMAGE,
  sweepCommand,
  sweepFileCommand,
  sweepScheduleCommand,
} from "./commands/sweep.ts";
import { timeCommand } from "./commands/time.ts";
import { costCommand } from "./commands/cost.ts";
import { timelineCommand } from "./commands/timeline.ts";
import { toolsCommand } from "./commands/tools.ts";
import { setRegistry } from "./timeline/registry.ts";
import { usageCommand } from "./commands/usage.ts";
import { varianceCommand } from "./commands/variance.ts";
import { vitalsCommand } from "./commands/vitals.ts";
import { captureOptionsOf, parseConsent } from "./engine/capture-options.ts";
import { isNoiseProfileName, NOISE_PROFILE_NAMES, setNoiseProfile } from "./engine/noise.ts";
import { stepCollector } from "./engine/probe-steps.ts";
import { loadParityRc } from "./ignore/parser.ts";
import { regressionIssues, runRegressionSpecs } from "./engine/regression-specs.ts";
import { getPackageVersion } from "./util/version.ts";
import { enforcePluginHandshake } from "./plugin-handshake.ts";

const program = new Command();
// `parity tools` and the hub read the command list off this tree, never off a written copy of it.
setRegistry(program);

/**
 * Printed by every deprecated command name before it delegates to the same
 * handler as its replacement. The old name keeps working — no removals — but
 * every run says so, once, on stderr. Issue #415.
 */
function deprecatedNotice(oldCmd: string, newCmd: string): void {
  console.error(`⚠ \`parity ${oldCmd}\` is deprecated — use \`parity ${newCmd}\` instead.`);
}

program
  .name("parity")
  .description("E2E parity validator + migration capture for site migrations")
  .version(getPackageVersion())
  // Without this the root's `--version` shadows every subcommand's: `parity cms schema push
  // --version 1.2.0` printed parity's version and exited 0, publishing nothing.
  .enablePositionalOptions()
  .addOption(
    new Option(
      "--noise <profile>",
      "How politely to pace requests to a live store; local hosts are never paced (#769). Precedence: this flag, PARITY_NOISE, .parityrc.json `noise`, then balanced.",
    ).choices(NOISE_PROFILE_NAMES),
  )
  // Before every command's action: the limiter is process-wide, so one choice covers the plain
  // fetches and the browser navigations of whatever command runs.
  .hook("preAction", () => {
    const env = process.env.PARITY_NOISE;
    if (env !== undefined && !isNoiseProfileName(env))
      console.error(`⚠ PARITY_NOISE=${env} is not a noise profile; ignored.`);
    const chosen = [program.opts().noise, env, loadParityRc().noise].find(isNoiseProfileName);
    setNoiseProfile(chosen ?? "balanced");
  });

program
  .command("run")
  .description(
    [
      "Compare two URLs and produce a parity report.",
      "",
      "Flag convention (Issue #71):",
      "  --X        → enable / opt-in (default OFF unless preset overrides)",
      "  --no-X     → disable / opt-out (default ON unless preset overrides)",
      "",
      "Default behavior (no preset):",
      "  flows=purchase-journey, viewports=mobile,desktop, vitals-pages=10,",
      "  visual-pages=5, auto-selectors=ON (if LLM), learn=ON, visual-diff=ON,",
      "  warmup=OFF, vitals warm=ON, bypass-cache=OFF, fail-on=critical (exit 1 if hit).",
    ].join("\n"),
  )
  .option(
    "--prod <url>",
    "Production URL (source of truth). Omit for a single site — the run will point you to `parity e2e` (issue #141).",
  )
  .requiredOption("--cand <url>", "Candidate URL (migrated site)")
  .option(
    "--preset <name>",
    "Bundle of defaults: smoke (fast, ~30s, no LLM) | full (deep audit) | ci (CI-tuned)",
  )
  .option(
    "--flows <list>",
    "Comma-separated flows: homepage,plp,pdp,purchase-journey, or `none` to capture no flow (a fix loop that names its pages with --pages; the checks that read a flow report skipped, never pass, and the report carries a flows-skipped caveat). Run once WITHOUT `none` before sign-off.",
    "purchase-journey",
  )
  .option("--viewports <list>", "Comma-separated viewports: mobile,desktop", "mobile,desktop")
  .option("--cep <cep>", "CEP for shipping calculation", "01310-100")
  .option(
    "--scenario <ids>",
    "Environment scenarios to compare prod × cand under, comma-separated (slow-3g, low-power, inapp-instagram, returning… see `parity scenarios`). Each runs its own pass over up to 5 pages and feeds the `scenarios` module only; the default run is unchanged. Unknown or device-only ids exit 2. Default: .parityrc.json `scenarios`",
  )
  .option(
    "--prod-cookie <name=value>",
    "Cookie set on every prod browser context and plain request; repeatable. Pins prod to one A/B variant (e.g. the bucket cookie of an old-vs-new build split) so the run does not compare whichever build each fresh context drew. Values are redacted in logs and report.json.",
    collectCookie,
    [],
  )
  .option(
    "--cand-cookie <name=value>",
    "Same as --prod-cookie, for the candidate side",
    collectCookie,
    [],
  )
  .option(
    "--prod-header <Name: value>",
    "Request header sent on every prod request (all origins — no credentials); repeatable. The header twin of --prod-cookie. Values are redacted in logs and report.json.",
    collectHeader,
    [],
  )
  .option(
    "--cand-header <Name: value>",
    "Same as --prod-header, for the candidate side",
    collectHeader,
    [],
  )
  .option(
    "--add-to-cart-timeout <ms>",
    "How long (ms) the add-to-cart step polls for a success signal before failing. Default 3000. Raise/lower to match your site's success-toast lifetime (issue #143).",
    (v) => Number(v),
  )
  .option("--runs <n>", "Repeat each measurement N times (median)", "1")
  .option("--baseline <name>", "Compare against a saved baseline")
  .option("--output <dir>", "Output directory", "./parity-output")
  .option(
    "--fail-on <severities>",
    "Comma-separated severities that cause exit 1 (default: critical)",
    "critical",
  )
  .option(
    "--html",
    "Also write report.html (off by default: render it later with `parity report <runId>`)",
    false,
  )
  .option("--open", "Write report.html and open it after the run completes (implies --html)", false)
  .option("--no-auto-selectors", "Disable LLM-based selector discovery (uses defaults instead)")
  .option("--refresh-selectors", "Bypass selector cache and re-run discovery", false)
  .option("--no-learn", "Don't write to learned-selectors.json (read-only mode)")
  .option(
    "--vitals-pages <n>",
    "Extra pages from sitemap to crawl for Vitals coverage, beyond what --flows/--pages already cover (default 10). These are auto-sampled and can add significant unrelated noise to findings — pass 0 to scope the run to only the pages you explicitly requested.",
    (v) => Number(v),
    10,
  )
  .option(
    "--max-viewport-concurrency <n>",
    "How many viewports run concurrently during collect (default 2: mobile+desktop together). Set to 1 if you hit OOM with many viewports.",
    (v) => Number(v),
    2,
  )
  .option(
    "--visual-pages <n>",
    "Pages to compare visually with the heatmap engine — pixel diff + box-tree diff, no LLM (home + sampled PLPs/PDPs from sitemap, default 5)",
    (v) => Number(v),
    5,
  )
  .option(
    "--pages <list>",
    'Comma-separated paths to compare visually (overrides sitemap discovery). E.g. "/,/account,/p/some-product". Use "prod->cand" for a page that lives at DIFFERENT paths on each side (partial migration), e.g. "/cooktop-60/p->/ar-condicionado-12k/p". Use this when you want deterministic coverage instead of sampled. Scopes the visual-diff + vitals-extra-pages passes ONLY — the flows crawl (--flows, default purchase-journey) discovers its own target pages independently and ignores this flag. To scope which page(s) a flow visits, use --flows to pick a lighter flow and/or set the matching *UrlHint (e.g. plpUrlHint) in .parityrc.json. Issue #178.',
  )
  .option(
    "--pages-file <path>",
    'Read paths to compare visually from a text file (one entry per line). Lines starting with # are ignored. Accepts the same "prod->cand" pair syntax as --pages. Overrides --pages when both are present. Same visual-diff/vitals-only scope as --pages — see that flag\'s help. Issue #178.',
  )
  .option(
    "--plan-dir <dir>",
    "Dir holding migration-plan.json (default: ./.parity when it exists). Findings that name a component the plan decided as-is / upgrade / skipped / vanished are counted as accepted: still shown, tagged with the plan's note, out of the defect headline. Never accepts a critical finding or a component with no decision. Issue #541.",
  )
  .option(
    "--routes <path>",
    "routes.json (or its directory) — the fixed route allow-list. Default: <plan-dir|.parity>/routes.json when it exists; absent = unscoped. With it the run samples, crawls and judges ONLY allowed paths (a --pages pair is in scope by its prod path). Invalid or empty file = exit 2. See docs/scope.md.",
  )
  .option("--no-visual-diff", "Skip the visual diff capture pass entirely")
  // No-ops since the visual module became deterministic (heatmap engine): there
  // is no LLM verdict left to cache. Kept so existing scripts still parse.
  .option("--no-cache", "Deprecated, no effect (the visual verdict cache is gone).")
  .option("--clear-cache", "Deprecated, no effect (the visual verdict cache is gone).", false)
  .option(
    "--bypass-cache",
    "Bypass CDN/edge caches AND the browser's own HTTP cache (CDP cache-disable), forcing a cold-visit fetch. Use right after a deploy to avoid false failures from stale CF edge content, or to approximate Lighthouse/CrUX-comparable TTFB/FCP/LCP numbers — without this flag, parity's vitals are a warm-connection/cache-enabled ('repeat visit') measurement, not a cold first-visit one, so they aren't directly comparable 1:1 to Lighthouse.",
    false,
  )
  .option(
    "--warmup",
    "Before measurement, hit each target URL once (per viewport) with a cache-buster so the Worker serves a fresh response. Recommended after deploys.",
    false,
  )
  .option(
    "--no-warm",
    "Don't warm each side's URL before measuring vitals. By default every vitals-measured page is loaded once on BOTH sides first, in a throwaway page (same device + cookies), so a cold edge/loader cache on whichever side hit the route first isn't reported as a Web Vitals or CLS regression. Ignored under --bypass-cache, which measures cold on purpose. Distinct from --warmup (a cache-busted homepage hit after a deploy).",
  )
  .option(
    "--no-prime-cand",
    "Don't request each candidate URL once (sequentially, in a real page) before the capture passes. Applies only when --cand is a local dev server (localhost), which compiles each route on its first request and times out when several first requests overlap; ignored for any other candidate. Separate from --no-warm: priming is cand-only, measures nothing, and still runs under --bypass-cache.",
  )
  .option(
    "--accept-prod-quirks",
    "Demote prod-side cart-empty journey failures (the session loses the cart between pages) from failed to skipped. The cart-reveal-mode-divergence check still emits critical if prod/cand markup intents differ, so this flag never masks a real regression. See issue #12.",
    false,
  )
  .option(
    "--cand-is-production",
    "Cand is the final production domain, not a staging host. Disables staging detection (cand on another host with noindex everywhere), so noindex/nofollow on cand is critical and third-party origins missing on cand are high again.",
    false,
  )
  .option(
    "--different-product [paths]",
    "The two sides show different products: on every page, or on these comma-separated paths. Texts, prices, images and variant options are then not differences; sections, their order and parts (gallery, title, price, installments, buy button), layout and behaviour still are, and a missing price or gallery still fails. Without it, a product page whose JSON-LD names another product on each side is read the same way.",
  )
  .option(
    "--record <dir>",
    "Save the exact input the checks ran on (captures with full page HTML, resolved config, visual probes, screenshots, and the fetches the checks made) into <dir>, which must be new or empty. Contains full HTML and screenshots of both sites: do not commit it.",
  )
  .option(
    "--golden <dir>",
    "Use the PROD half of a `--record` recording as the reference and capture only cand (--prod becomes optional). Pages come from the recording, prod-origin fetches by the checks are served from it, and a prod request it never saw is reported as stale (exit 2). Never written to. See docs/cli.md.",
  )
  .option(
    "--llm-timeout <seconds>",
    "Deprecated, no effect: topIssues is ranked deterministically now, there is no LLM aggregation call to time out.",
  )
  .option(
    "--timings",
    "After the run, print where the capture time went: per capture (navigation, load, settle, probes, scroll with its skeleton wait, screenshot, HTML), summed per stage, the slowest checks, and the concurrency reached. The data is always in report.json (pages[].timings, timings.phases); this only prints it.",
    false,
  )
  .option(
    "--keep-runs <n>",
    "After the run, delete all but the n newest runs of this prod/cand host pair under --output (other host pairs, runs without a readable report.json and baseline-referenced runs are never touched). 0 keeps everything. Default: 10.",
    (v) => Number(v),
    10,
  )
  .option(
    "--timeout <minutes>",
    "Hard wall-clock cap for the whole run (minutes). On expiry, parity writes a partial report and exits 130. Default: 30. Issue #56.",
    (v) => Number(v),
    30,
  )
  .option(
    "--flow <name>",
    "Alias for --flows when running a single flow (e.g. --flow cart). Issue #53.",
  )
  .option(
    "--json <path|->",
    "Emit JSON-Lines (one line per check) to the given file path, or '-' for stdout. Schema versioned via leading metadata line. Issue #53.",
  )
  .option(
    "--pt",
    "Tell the LLM to respond in Brazilian Portuguese. Only affects LLM-generated content (issues, explain, prompts) — the static HTML report stays in English. Issue #67.",
  )
  .option(
    "--llm <provider>",
    "Force LLM provider: anthropic | openrouter | claude-code | none. Default: auto-detect (anthropic key → openrouter key → local claude CLI → none). Issue #66.",
  )
  .option(
    "--llm-model <overrides>",
    "Per-feature model override, e.g. visual-diff=claude-opus-5,explain=claude-opus-5. Features: selector-discovery, step-recovery, search-terms, plp-matching, pdp-matching, section-understanding, visual-diff, explain, component-detection. Issue #66.",
  )
  .option(
    "--llm-tier-default <tier>",
    "Override the default tier (haiku | sonnet | opus) for every feature that doesn't have a per-feature override. Issue #66.",
  )
  .option(
    "--llm-model-default <model>",
    "Force every LLM call to use this exact model ID, ignoring per-feature defaults. Issue #66.",
  )
  .option(
    "--llm-premium",
    "Bump the reasoning-heavy features (explain/visual-diff) to opus. Defaults are sonnet-first for cost/latency (opus blew the 60s timeout on most runs); opt into opus for hard fixes. Issue #256.",
  )
  .option(
    "--no-interactive",
    "Disable the interactive selector prompt that auto-fires in a TTY without an LLM provider. Use in scripts and CI where stdin is technically a TTY but you don't want to pause. Issue #72.",
  )
  .option(
    "--only <modules>",
    "Scope the run to these modules and/or single checks (comma-separated). Module names: e2e, seo, visual, vitals, cache, console, html, network. Single-check granularity via `check:<name>`, e.g. `--only e2e,check:cache-coverage`. Run `parity list modules` for the full check/flow mapping. Default: all modules. M3 module selection.",
  )
  .option(
    "--skip <modules>",
    "Subtract these modules and/or single checks (comma-separated, same syntax as --only) from whatever base set was chosen (all modules, or --only's set if both are given). M3 module selection.",
  )
  .option(
    "--why <text>",
    "Free-text reason for this run's scope, stored in report.json as `selectionReason`. Purely informational. M3 module selection.",
  )
  .option(
    "--profile <type>",
    "Site kind: commerce | content. Scopes modules/flows/CEP. `content` (blog/custom site with no storefront) drops the e2e purchase journey, scopes flows to the homepage, and skips CEP. When omitted: qa.json `site`, then .parity/migration.json `siteProfile`, then .parityrc.json `profile`, then detection on the prod home. The source that decided is printed and written to report.json `siteKind`. Issues #254/#255.",
  )
  .addOption(captureOption("block-writes"))
  .addOption(captureOption("keep-consent"))
  .addOption(captureOption("browser-path"))
  .addOption(captureOption("block-tags"))
  .addOption(captureOption("consent"))
  .action(async (opts, cmd: Command) => {
    // `--flows purchase-journey` equals the default: only commander knows whether it was typed.
    opts.flowsGiven = opts.flow !== undefined || cmd.getOptionValueSource("flows") === "cli";
    // --flow is just sugar for --flows with a single value
    if (opts.flow) {
      opts.flows = opts.flow;
    }
    const code = await runCommand(opts);
    process.exit(code);
  });

program
  .command("audit")
  .description(
    "Single-site absolute audit. Runs console + vitals + network + images + SEO checks on ONE URL (no prod×cand comparison) and outputs a focused HTML report. Use for pre-launch or post-deploy 'what's broken right now' verification.",
  )
  .requiredOption("--url <url>", "Base URL (e.g. https://acme-tanstack.deco-cx.workers.dev)")
  .option("--viewport <viewport>", "mobile | desktop | tablet", "mobile")
  .option(
    "--pages <list>",
    'Comma-separated paths to audit, e.g. "/,/account" (default: /). A bare number is rejected — that\'s the count flag on `cache`/`cache-gap` (--limit), not a path. Issue #413.',
    "/",
  )
  .option("--output <dir>", "Output directory", "./parity-output")
  .option("--open", "Open the HTML report after the run completes", false)
  .option("--json", "Emit one-line JSON instead of pretty text", false)
  .option(
    "--fail-on <severities>",
    "Comma-separated severities that cause exit 1 (default: critical,high)",
    "critical,high",
  )
  .option(
    "--runs <n>",
    "Repeat the Web Vitals navigation N times per page and audit against the median (reduces run-to-run jitter false positives). Default 1 (no repeat). Issue #179.",
    (v) => Number(v),
    1,
  )
  .option("--pt", "Tell the LLM to respond in Brazilian Portuguese. Issue #67.")
  .action(async (opts) => {
    if (opts.pt) {
      const { setLlmLanguage } = await import("./llm/client.ts");
      setLlmLanguage("pt");
    }
    process.exit(await auditCommand(opts));
  });

program
  .command("e2e")
  .option(
    "--routes <path>",
    "routes.json (or its directory) — the fixed route allow-list. Default ./.parity/routes.json when it exists; absent = unscoped, invalid = exit 2. Out-of-scope pages are never discovered, crawled or measured. See docs/scope.md.",
  )
  .description(
    "Single-site functional end-to-end. Runs all functional flows (homepage, plp, pdp, purchase-journey, search, cart-interactions, optionally login) against ONE URL, then runs all checks in single-site mode. Use for 'does this site actually work?' verification — broader than `audit` (which only does vitals/console/network/images/seo).",
  )
  .requiredOption("--url <url>", "Base URL of the site to test")
  .option(
    "--flows <list>",
    "Comma-separated flows. Default: homepage,plp,pdp,purchase-journey,search,cart-interactions (login is opt-in)",
    "",
  )
  .option("--viewports <list>", "Comma-separated viewports", "mobile,desktop")
  .option("--cep <cep>", "CEP for shipping calculation", "01310-100")
  .option(
    "--profile <kind>",
    "Site kind: commerce | content. When omitted: qa.json `site`, then .parity/migration.json `siteProfile`, then .parityrc.json `profile`, then detection on the home. An ANSWERED `content` (any of those but detection) trims the default flows to what a site without a store can exercise (each cut flow is listed in report.json `flowsSkipped`); a detected `content` is printed as a suggestion and cuts nothing; an explicit --flows runs as given. Recorded in report.json `siteKind` with the source that decided.",
  )
  .option(
    "--add-to-cart-timeout <ms>",
    "How long (ms) the add-to-cart step polls for a success signal before failing. Default 3000. Raise/lower to match your site's success-toast lifetime (issue #143).",
    (v) => Number(v),
  )
  .option(
    "--timeout <min>",
    "Watchdog ceiling in minutes before the run force-stops (graceful shutdown, then SIGKILL only if that hangs). Default: derived from the selected flows' own deadlines + slack, once per viewport (issue #412).",
    (v) => Number(v),
  )
  .option(
    "--search-terms <list>",
    "Comma-separated search terms to use (override LLM auto-discovery)",
  )
  .option("--login-email <email>", "Login email (also PARITY_LOGIN_EMAIL env var)")
  .option("--login-password <pwd>", "Login password (also PARITY_LOGIN_PASSWORD env var)")
  .option("--output <dir>", "Output directory", "./parity-output")
  .option("--open", "Open the HTML report after the run completes", false)
  .option("--json", "Emit one-line JSON instead of pretty text", false)
  .option("--no-auto-selectors", "Disable LLM-based selector discovery (uses defaults instead)")
  .option("--refresh-selectors", "Bypass selector cache and re-run discovery", false)
  .option("--no-learn", "Don't write to learned-selectors.json (read-only mode)")
  .option(
    "--fail-on <severities>",
    "Comma-separated severities that cause exit 1 (default: critical,high)",
    "critical,high",
  )
  .option("--pt", "Tell the LLM to respond in Brazilian Portuguese. Issue #67.")
  .action(async (opts) => {
    if (opts.pt) {
      const { setLlmLanguage } = await import("./llm/client.ts");
      setLlmLanguage("pt");
    }
    process.exit(await e2eCommand(opts));
  });

const sweep = program
  .command("sweep")
  .option(
    "--routes <path>",
    "routes.json (or its directory) — the fixed route allow-list. Default ./.parity/routes.json when it exists; absent = unscoped, invalid = exit 2. Out-of-scope pages are never discovered, crawled or measured. See docs/scope.md.",
  )
  .description(
    "Monthly QA sweep of ONE site: crawl the whole store (bounded), run every functional flow plus the sweep flows (logged-in account area, adversarial probes, checkout up to Pix), run all checks, compare with the previous sweep of the host, and optionally file findings as cards on the deco Studio task board (--board studio --yes). Login/checkout need PARITY_LOGIN_EMAIL/PASSWORD and `.parityrc.json` (login.enabled, checkout.enabled). Writes to the board are dry runs unless --yes.",
  )
  // Not `requiredOption`: commander enforces a parent's mandatory options on `sweep file` and
  // `sweep schedule` too, and neither has a site to sweep. Checked in the action instead.
  .option("--url <url>", "Base URL of the site to sweep")
  .option("--viewports <list>", "Comma-separated viewports", "desktop,mobile")
  .option("--cep <cep>", "CEP for shipping calculation (default: .parityrc.json cep)")
  .option("--max-pages <n>", "Crawl cap on pages visited (default 150, or sweep.maxPages)", (v) =>
    Number(v),
  )
  .option("--max-depth <n>", "Crawl link depth from the home (default 3)", (v) => Number(v))
  .option("--flows <list>", "Explicit flow list (default: every flow the config enables)")
  .option(
    "--profile <kind>",
    "Site kind: commerce | content. When omitted: qa.json `site`, then .parity/migration.json `siteProfile`, then .parityrc.json `profile`, then detection on the home. `content` skips the store flows and probes (listed in report.json `flowsSkipped`); only an answered `content` (not a detected one) keeps store findings off the board. Recorded in report.json `siteKind` with the source that decided.",
  )
  .option("--skip-adversarial", "Skip the break-it probes", false)
  .option(
    "--specs <repoDir>",
    "Store repo checkout (installed): run its tests/qa regression suite against --url; a test that fails again is a high finding",
  )
  .option(
    "--allow-order",
    "Let the checkout flow SUBMIT the Pix order (also needs checkout.placeOrder=true in .parityrc.json). Creates a real unpaid order.",
    false,
  )
  .option("--board <name>", "File findings on a board after the run: studio")
  .option("--yes", "Actually create/update cards. Without it the board step is a dry run.", false)
  .option("--allow-automation", "File even if the board's triage column starts an agent", false)
  .option(
    "--min-severity <sev>",
    "Lowest severity that becomes a card: critical|high|medium|low",
    "medium",
  )
  .option("--repo <owner/name>", "Repository to put on the cards (must be imported into the org)")
  .option(
    "--artifacts-url <url>",
    "Public base URL where this run's artifacts are uploaded; screenshot paths on cards become links",
  )
  .option("--output <dir>", "Output directory", "./parity-output")
  .option("--open", "Open the HTML report after the run", false)
  .option("--json", "Emit one-line JSON instead of pretty text", false)
  .option(
    "--timeout <min>",
    "Watchdog ceiling in minutes (default: derived from flows + crawl)",
    (v) => Number(v),
  )
  .option(
    "--fail-on <severities>",
    "Severities that cause exit 1 (default: critical,high)",
    "critical,high",
  )
  .option("--no-auto-selectors", "Disable LLM-based selector discovery")
  .option("--refresh-selectors", "Bypass selector cache and re-run discovery", false)
  .option("--no-learn", "Don't write to learned-selectors.json")
  .option("--login-email <email>", "Login email (also PARITY_LOGIN_EMAIL)")
  .option("--login-password <pwd>", "Login password (also PARITY_LOGIN_PASSWORD)")
  .action(async (opts) => {
    if (!opts.url) {
      console.error("error: required option '--url <url>' not specified");
      process.exit(2);
    }
    process.exit(await sweepCommand(opts));
  });

sweep.addCommand(
  new Command("regress")
    .description(
      "Run only the store's tests/qa regression suite against --url — fast, no browser crawl, no LLM; for a daily job or every deploy. Exit 0 all passed, 1 a test failed again (regression), 2 nothing ran (missing install, all skipped). --json for the agent that audits the output.",
    )
    .requiredOption("--url <url>", "Site to test (production, or a PR preview)")
    .requiredOption("--specs <repoDir>", "Store repo checkout with tests/qa installed")
    .option("--json", "Emit one-line JSON", false)
    .action(async (opts) => {
      const issues = regressionIssues(runRegressionSpecs(opts.specs, opts.url));
      const regressed = issues.some((i) => !i.inconclusive);
      const unverified = issues.some((i) => i.inconclusive);
      if (opts.json) console.log(JSON.stringify({ url: opts.url, issues }));
      else if (!issues.length) console.log(chalk.green("  regression suite: all passed"));
      else
        for (const i of issues)
          console.log((i.inconclusive ? chalk.yellow : chalk.red)(`  ${i.summary}`));
      // A real regression wins over a setup problem: exit 1 means "a fixed bug is back".
      process.exit(regressed ? 1 : unverified ? 2 : 0);
    }),
);

sweep.addCommand(
  new Command("file")
    .description(
      "File an existing sweep run's findings on the Studio board (default: the newest sweep run). Merges <run>/sweeper-issues.json written by the `sweeper` agent. Dry run unless --yes.",
    )
    .option("--run <runId>", "Sweep run id (default: newest sweep in --output)")
    .option("--output <dir>", "Output directory", "./parity-output")
    .option("--board <name>", "Board: studio", "studio")
    .option("--yes", "Actually create/update cards", false)
    .option("--allow-automation", "File even if the board's triage column starts an agent", false)
    .option("--min-severity <sev>", "critical|high|medium|low", "medium")
    .option("--repo <owner/name>", "Repository to put on the cards")
    .option("--artifacts-url <url>", "Public base URL for this run's artifacts")
    .option(
      "--profile <kind>",
      "Site kind: commerce | content. Default: the run's recorded `siteKind`, unless a higher-precedence answer (qa.json `site`, migration.json `siteProfile`, .parityrc.json `profile`) is readable now. Only an ANSWERED `content` leaves out findings of store-only checks, flows and probes (each listed with its reason); a detected `content` files them, with a note",
    )
    .option("--json", "Emit JSON", false)
    .action(async (opts) => {
      process.exit(await sweepFileCommand(opts));
    }),
);

sweep.addCommand(
  new Command("schedule")
    .description(
      "Print the deco control-plane JOB_CREATE payload for a monthly sweep (k8s cron job running the parity image). Does not call the control plane — /parity:sweep schedule does, through the MCP.",
    )
    .requiredOption("--url <url>", "Site URL to sweep")
    .option("--site <site>", "Registered control-plane site (derives the org)")
    .option("--org <org>", "Owning org slug (if not derivable from --site)")
    .option("--cron <expr>", "5-field UTC cron", DEFAULT_SWEEP_CRON)
    .option("--image <image>", "Container image", `${DEFAULT_SWEEP_IMAGE}:latest`)
    .option("--name <name>", "Job name (default: parity-sweep-<host>)")
    .option("--max-pages <n>", "Crawl cap", (v) => Number(v))
    .option("--min-severity <sev>", "Lowest severity filed")
    .option("--repo <owner/name>", "Repository on the cards")
    .option(
      "--profile <kind>",
      "commerce | content, forwarded to the job's `parity sweep --profile` (the job's container may have no qa.json or .parityrc.json to read it from)",
    )
    .option("--json", "Emit the payload as one JSON line", false)
    .action(async (opts) => {
      process.exit(await sweepScheduleCommand(opts));
    }),
);

program
  .command("baseline")
  .description("Manage baselines")
  .addCommand(
    new Command("set")
      .argument("<runId>", "Run ID to mark as baseline")
      .requiredOption("--name <name>", "Baseline name")
      .option("--output <dir>", "Output directory", "./parity-output")
      .action(async (runId, opts) => {
        process.exit(await baselineSet(runId, opts));
      }),
  )
  .addCommand(
    new Command("list").action(() => {
      process.exit(baselineList());
    }),
  )
  .addCommand(
    new Command("unset").argument("<name>", "Baseline name to remove").action((name) => {
      process.exit(baselineUnset(name));
    }),
  )
  .addCommand(buildCompareCommand("diff", false));

program
  .command("replay")
  .description(
    "Re-run the checks on a recording made with `parity run --record <dir>`, with no browser. Exit 0 = replayed (and matched expected.json with --expect), 1 = differs from expected.json, 2 = nothing could be judged (not a recording, incomplete, nothing compared, no expected.json).",
  )
  .argument("<dir>", "Recording directory")
  .option("--json", "Emit structured JSON", false)
  .option("--out <dir>", "Keep artifacts (diff PNGs) here instead of a temp dir removed afterwards")
  .option("--expect", "Compare the outcome with <dir>/expected.json", false)
  .option(
    "--update-expected",
    "Write <dir>/expected.json from this replay (keeps its notes)",
    false,
  )
  .action(async (dir, opts) => {
    process.exit(await replayCommand(dir, opts));
  });

program
  .command("accept")
  .description(
    "Record findings the USER accepted as-is, in .parityignore. They stay in the report but leave the headline score (`rawScore` keeps them). Never run by an agent on its own — accepting is how a real gap disappears from view.",
  )
  .addCommand(
    new Command("add")
      .description(
        "Accept every finding in a scope. Scope = --check and/or --id, narrowed by --page and --match. No --page = every page.",
      )
      .option("--check <name>", "Check name (meta-seo-parity) or module (network)")
      .option("--id <issueId>", "One issue id (only stable ids are worth accepting)")
      .option("--page <key>", "Only this page key, e.g. /::desktop")
      .option(
        "--match <text>",
        "Only findings whose summary/details contain this (case-insensitive)",
      )
      .requiredOption("--note <why>", "Why the difference is accepted — required")
      .action((opts) => {
        process.exit(acceptAdd(opts));
      }),
  )
  .addCommand(
    new Command("list").description("List recorded acceptances with their index").action(() => {
      process.exit(acceptList());
    }),
  )
  .addCommand(
    new Command("remove")
      .description("Remove an acceptance by index (from `parity accept list`) — e.g. a stale one")
      .argument("<index>", "Entry index")
      .action((index) => {
        process.exit(acceptRemove(Number(index)));
      }),
  );

program
  .command("list")
  .description("List saved runs")
  .option("--output <dir>", "Output directory", "./parity-output")
  .action((opts) => {
    process.exit(listCommand(opts.output));
  })
  .addCommand(
    new Command("modules")
      .description(
        "List the 8 selectable check modules (M3 module selection) with their descriptions, checks, and flows — see --only/--skip on `parity run`.",
      )
      .option("--json", "Emit structured JSON instead of human-readable text", false)
      .action((opts) => {
        process.exit(listModulesCommand(Boolean(opts.json)));
      }),
  );

program
  .command("queue")
  .description("The migration work queue (migration.json + the .parity/queue-sync.json overlay)")
  .addCommand(
    new Command("show")
      .description(
        "Print the queue as the hub reads it: migration.json's queue with the PR links and PR-derived status that the queue hook and `queue sync` keep in .parity/queue-sync.json merged over it. Read the queue with this, not by cat-ing migration.json. Exit 2 when --card names no card.",
      )
      .option("--dir <path>", "Directory holding migration.json", ".parity")
      .option("--card <id>", "Only this card")
      .action((opts) => {
        process.exit(queueShowCommand({ dir: opts.dir, card: opts.card }));
      }),
  )
  .addCommand(
    new Command("sync")
      .description(
        "Reconcile queue statuses (written to .parity/queue-sync.json, never migration.json) with the state of each card's PRs on GitHub: all merged -> done (a recorded deferral stays), open -> in_review, draft -> in_progress, closed unmerged -> todo with a note. Cards with no PR, or whose PRs gh cannot read, are never touched. Emits a status event per change (by queue-sync); additive fields prState and mergedAt. Idempotent.",
      )
      .option("--dir <path>", "Directory holding migration.json", ".parity")
      .option("--dry-run", "Print the changes without writing", false)
      .option("--json", "Machine-readable output", false)
      .action(async (opts) => {
        process.exit(await queueSyncCommand({ dir: opts.dir, dryRun: opts.dryRun, json: opts.json }));
      }),
  );

program
  .command("plan")
  .description("Inspect/update the migration-plan.json component contract")
  .addCommand(
    new Command("set-status")
      .description(
        "Mark a component's outcome as the orchestrator works. `as-is` = divergence accepted (prod is still the reference); `upgrade` = the target is deliberately ahead, so prod is NOT the reference — pair it with `plan set-reference`; `vanished` = was live at capture, gone from prod now — built and shipped disabled (requires --note).",
      )
      .argument("<name>", "Component name (case- and separator-insensitive)")
      .argument("<status>", "pending | partial | done | as-is | upgrade | skipped | vanished")
      .option(
        "--note <text>",
        'Why, stored as the row\'s reference note. Required for `vanished`: "<capture date>: <why it is gone from prod>".',
      )
      .option(
        "--create <scope>",
        "Create the row when the capture never found this component — `global` or `page`. A zero-height overlay header or a portal-rendered panel can be missed by detection, which leaves the plan unable to hold a decision about it. Recorded as origin `manual`, so it stays visible that somebody added it rather than the capture observing it.",
      )
      .option(
        "--dir <path>",
        "Directory holding migration-plan.json (default: the target repo's .parity/)",
        ".parity",
      )
      .action((name, status, opts) => {
        if (opts.create && opts.create !== "global" && opts.create !== "page") {
          console.error("--create must be `global` or `page`");
          process.exit(2);
        }
        process.exit(
          planSetStatusCommand(opts.dir, name, status, {
            create: opts.create as "global" | "page" | undefined,
            note: opts.note,
          }),
        );
      }),
  )
  .addCommand(
    new Command("reconcile")
      .description(
        "Catch the plan up with the run: propose status moves from migration.json (closed pages), the target repo's files + build phase (ported), the closing report/queue/hunter items (no open finding), merged+approved PRs in events.jsonl, recorded verifications and decisions. Forward-only; never touches as-is/upgrade/skipped/vanished. Dry-run unless --apply; run it at every round close.",
      )
      .option("--apply", "Write the moves (fires status events); default only prints them", false)
      .option("--dry-run", "Print the moves without writing (the default)", false)
      .option("--dir <path>", "Directory holding migration-plan.json", ".parity")
      .option("--target-dir <path>", "Target repo: a component is ported only when its file exists there")
      .option("--report <path>", "Closing report.json to check findings against (default: latest under <dir>/parity-output/runs)")
      .action((opts) => {
        process.exit(
          planReconcileCommand(opts.dir, {
            apply: Boolean(opts.apply) && !opts.dryRun,
            targetDir: opts.targetDir,
            report: opts.report,
          }),
        );
      }),
  )
  .addCommand(
    new Command("redo")
      .description(
        "Rebuild the plan's rows from the sections the store declares (VTEX IO's block tree), read from the recording of production or a capture that read them: no visit to the store. MERGES into the plan on record: decided rows (done, as-is, upgrade, verified, notes) and pages (status, navigation) stay; a guessed row nobody ported is folded into the section that holds it, or left as vanished with its reason. Dry-run unless --apply; refused while an agent holds a page.",
      )
      .option("--apply", "Write the redone plan; default only prints what it would change", false)
      .option("--dir <path>", "Directory holding migration-plan.json", ".parity")
      .option("--json", "Print the result as JSON", false)
      .action((opts) => {
        process.exit(planRedoCommand(opts.dir, { apply: Boolean(opts.apply), json: Boolean(opts.json) }));
      }),
  )
  .addCommand(
    new Command("set-page-status")
      .description("Mark a page pending|code|done|skipped (code = route built, content missing)")
      .argument("<path>", "Page path, e.g. / or /refrigeracion")
      .argument("<status>", "pending | code | done | skipped")
      .option(
        "--dir <path>",
        "Directory holding migration-plan.json (default: the target repo's .parity/)",
        ".parity",
      )
      .option(
        "--token <token>",
        "Lease token from `plan claim`: the write is refused (exit 2, claim-lost) when the page is no longer held under it",
      )
      .action((path, status, opts) => {
        process.exit(planSetPageStatusCommand(opts.dir, path, status, { token: opts.token }));
      }),
  )
  .addCommand(
    new Command("claim")
      .description(
        "Take a 90 s lease on a page so parallel workers never build the same one (renew with `plan heartbeat` every 15 s). Prints the token. No path = the first pending, then code, page nobody holds. Exit 2 = held by a live claim / nothing to claim; an expired claim is taken over.",
      )
      .argument("[path]", "Page path (omit to take the next free page)")
      .option("--by <name>", "Who holds the lease (worker id)", process.env.PARITY_AGENT || "cli")
      .option("--dir <path>", "Directory holding migration-plan.json", ".parity")
      .action((path, opts) => {
        process.exit(planClaimCommand(opts.dir, path, opts.by));
      }),
  )
  .addCommand(
    new Command("heartbeat")
      .description("Renew a page lease. Exit 2 = claim-lost: stop working the page.")
      .argument("<path>", "Page path")
      .argument("<token>", "Token printed by `plan claim`")
      .option("--dir <path>", "Directory holding migration-plan.json", ".parity")
      .action((path, token, opts) => {
        process.exit(planLeaseCommand(opts.dir, "heartbeat", path, token));
      }),
  )
  .addCommand(
    new Command("release")
      .description("Drop a page lease (only under its own token). Exit 2 = claim-lost.")
      .argument("<path>", "Page path")
      .argument("<token>", "Token printed by `plan claim`")
      .option("--dir <path>", "Directory holding migration-plan.json", ".parity")
      .action((path, token, opts) => {
        process.exit(planLeaseCommand(opts.dir, "release", path, token));
      }),
  )
  .addCommand(
    new Command("add-page")
      .description(
        "Add a page the capture missed to the plan (merge: a page already in the plan is left untouched). Kind comes from the URL shape, demoted to `other` on a content site, unless --kind is given.",
      )
      .argument("<path>", "Page path or same-origin URL, e.g. /blog or /especialidades")
      .option("--kind <kind>", "Page kind to record (e.g. institutional, blog, plp); default: decided like capture does")
      .option(
        "--dir <path>",
        "Directory holding migration-plan.json (default: the target repo's .parity/)",
        ".parity",
      )
      .action((path, opts) => {
        process.exit(planAddPageCommand(opts.dir, path, { kind: opts.kind }));
      }),
  )
  .addCommand(
    new Command("add-component")
      .description(
        "Add a component the plan does not list to a page (merge: an existing row only gains the page). For a page built from a design whose sections are loose layers, not Figma components: the row is what `set-reference`, `set-status` and `audit` work on. With --design-node and --selector it also sets the design reference in one step.",
      )
      .argument("<name>", "Component name, e.g. GuideHero")
      .requiredOption("--page <path>", "A page already in the plan (plan add-page adds one)")
      .option("--design-node <file#nodeId>", "A node in an imported .fig to judge it against (needs --selector)")
      .option("--selector <css>", "The candidate element that node is judged against")
      .option("--note <why>", "Recorded on the reference (default: from the design)")
      .option(
        "--dir <path>",
        "Directory holding migration-plan.json (default: the target repo's .parity/)",
        ".parity",
      )
      .action((name, opts) => {
        process.exit(
          planAddComponentCommand(opts.dir, name, {
            page: opts.page,
            designNode: opts.designNode,
            selector: opts.selector,
            note: opts.note,
          }),
        );
      }),
  )
  .addCommand(
    new Command("status")
      .description(
        "Migration inventory: components settled vs remaining, pages done vs awaiting CMS content",
      )
      .option(
        "--dir <path>",
        "Directory holding migration-plan.json (default: the target repo's .parity/)",
        ".parity",
      )
      .option("--json", "Emit structured JSON instead of human-readable text", false)
      .action((opts) => {
        process.exit(planStatusCommand(opts.dir, Boolean(opts.json)));
      }),
  )
  .addCommand(
    new Command("page")
      .description(
        "Per-page worksheet: every component the capture saw on this page, what to do about it (build | validate | upgrade | as-is | settled), and a runnable `parity section` command for the checkable ones. The unit of work a migration closes is a page, not a global queue.",
      )
      .argument("<path>", "Page path, e.g. / or /refrigeracion")
      .option(
        "--dir <path>",
        "Directory holding migration-plan.json (default: the target repo's .parity/)",
        ".parity",
      )
      .option("--cand <url>", "Candidate base URL — required for runnable validation commands")
      .option("--json", "Emit structured JSON instead of human-readable text", false)
      .action((path, opts) => {
        process.exit(
          planPageCommand(opts.dir, path, { cand: opts.cand, json: Boolean(opts.json) }),
        );
      }),
  )
  .addCommand(
    new Command("board")
      .description(
        "Per-page kanban: every sampled page in a derived lane (triage | backlog | building | review | done) with what blocks it. Lanes come from each page's components, so a page cannot read as done while a component it needs is missing.",
      )
      .option(
        "--dir <path>",
        "Directory holding migration-plan.json (default: the target repo's .parity/). Repeat it to merge scoped plans into one board; a component the scopes record differently is listed as a conflict.",
        (value: string, previous: string[] | undefined) => [...(previous ?? []), value],
      )
      .option("--cand <url>", "Candidate base URL — enriches cards with validation state")
      .option(
        "--board <where>",
        "terminal (default) | studio — push one card per page to the deco Studio task board (uses the `bunx decocms auth login` session, or PARITY_STUDIO_URL + PARITY_STUDIO_TOKEN; falls back to terminal when unset or unreachable)",
        "terminal",
      )
      .option(
        "--repo <owner/name>",
        "Repository stored on each card, so the board knows where the work lives",
      )
      .option(
        "--fixes <path>",
        "JSON file of client-legible fixes to mirror as cards: [{title, body?, prUrl?, state: open|in_review|closed}]",
      )
      .option("--json", "Emit structured JSON instead of human-readable text", false)
      .action(async (opts) => {
        process.exit(
          await planBoardCommand(opts.dir ?? [".parity"], {
            cand: opts.cand,
            json: Boolean(opts.json),
            board: opts.board,
            repo: opts.repo,
            fixes: opts.fixes,
          }),
        );
      }),
  )
  .addCommand(
    new Command("notes")
      .description(
        "Read the client's comments off the Studio cards — the input channel for 'compare this component against site X instead'. They are proposals: apply with set-reference/set-status, then --post a confirmation back.",
      )
      .option(
        "--dir <path>",
        "Directory holding migration-plan.json (default: the target repo's .parity/)",
        ".parity",
      )
      .option("--page <path>", "Only this page")
      .option("--post <body>", "Post a confirmation comment on --page instead of reading")
      .option("--json", "Emit structured JSON instead of human-readable text", false)
      .action(async (opts) => {
        process.exit(
          await planNotesCommand(opts.dir, {
            json: Boolean(opts.json),
            page: opts.page,
            post: opts.post,
          }),
        );
      }),
  )
  .addCommand(
    new Command("set-provenance")
      .description(
        "Record where a shipped component came from: `library` (reused from the shared target template) or `built` (written for this migration). A multi-store rollout is priced on store N costing less than store N-1, and reuse is the only mechanism that delivers that — unrecorded, 'the next one is cheaper' stays an assertion.",
      )
      .argument("<name>", "Component name (case- and separator-insensitive)")
      .argument("<provenance>", "library | built")
      .option(
        "--dir <dir>",
        "Directory holding migration-plan.json (default: the target repo's .parity/)",
        ".parity",
      )
      .action((name: string, provenance: string, o: { dir: string }) =>
        process.exit(planSetProvenanceCommand(o.dir, name, provenance)),
      ),
  )
  .addCommand(
    new Command("touch")
      .description(
        "Count one human intervention against a page — a person pointing at a defect the tooling did not surface. This is the metric that says whether the loop is converging: one real page took fourteen rounds of pasted screenshots. A counter, not a log; the magnitude is the signal.",
      )
      .argument("<page>", "Page path, e.g. /")
      .option(
        "--dir <dir>",
        "Directory holding migration-plan.json (default: the target repo's .parity/)",
        ".parity",
      )
      .option("--json", "Emit one-line JSON instead of pretty text", false)
      .action((page: string, o: { dir: string; json?: boolean }) =>
        process.exit(planTouchCommand(o.dir, page, { json: o.json })),
      ),
  )
  .addCommand(
    new Command("set-reference")
      .description(
        "Point a component's comparison at something other than prod (a site the better component came from), and record WHY it diverges. Without this, an intentional improvement is reported as a defect on every run.",
      )
      .argument("<name>", "Component name (case- and separator-insensitive)")
      .requiredOption("--note <why>", "Why this component diverges — required, not decoration")
      .option("--url <url>", "Reference site base URL (default: the plan's prod URL)")
      .option("--selector <sel>", "Selector on the reference site, when it differs")
      .option(
        "--design-node <file#nodeId>",
        "A node in an imported .fig (e.g. .parity/design/source.fig#12:34): `plan audit` renders it and judges the candidate's element (--selector, required with it) against it",
      )
      .option(
        "--dir <path>",
        "Directory holding migration-plan.json (default: the target repo's .parity/)",
        ".parity",
      )
      .action((name, opts) => {
        process.exit(
          planSetReferenceCommand(opts.dir, name, {
            url: opts.url,
            selector: opts.selector,
            designNode: opts.designNode,
            note: opts.note,
          }),
        );
      }),
  )
  .addCommand(
    new Command("merge")
      .description(
        "Bring a freshly captured plan into the canonical one, keeping every recorded decision (ported / as-is / upgrade / verified). Use this instead of copying the file — a copy reverts the decisions.",
      )
      .argument("<source>", "Directory holding the freshly captured migration-plan.json")
      .option(
        "--dir <path>",
        "Destination directory holding the canonical migration-plan.json",
        ".parity",
      )
      .action((source, opts) => {
        process.exit(planMergeCommand(opts.dir, source));
      }),
  )
  .addCommand(
    new Command("verify")
      .description(
        "Record that a component was actually compared against its reference. A `done` row with no verification only means the code exists.",
      )
      .argument("<name>", "Component name (case- and separator-insensitive)")
      .argument(
        "<verdict>",
        "pass | fail | inconclusive. `inconclusive` means the comparison could not be made (wrong element count, different sizes, an unstable reference) — the row stays open rather than settling, because nothing was measured.",
      )
      .option("--note <text>", "What was seen")
      .option(
        "--page <path>",
        "The page the component itself was compared on. Without it the verdict is kept as someone's judgement and never counts as a measurement (not identical, not differs)",
      )
      .option("--at <iso>", "Timestamp (default: now)")
      .option(
        "--dir <path>",
        "Directory holding migration-plan.json (default: the target repo's .parity/)",
        ".parity",
      )
      .action((name, verdict, opts) => {
        process.exit(planVerifyCommand(opts.dir, name, verdict, { note: opts.note, at: opts.at, page: opts.page }));
      }),
  )
  .addCommand(
    new Command("audit")
      .description(
        "Measure inventory components on prod and the candidate (the heatmap engine, scoped to each component's element, on a page where it appears) and record each verdict the way `plan verify` does. identical = pass, differs = fail, inconclusive = not found / hidden / different height / motion, never a guess. Components with no page edge are located by scanning prod pages and the edges are added to the plan. A component whose reference has a `designNode` (plan set-reference --design-node) is judged against that rendered .fig node instead, with the edge-tolerant approve judge, and needs no prod. Exits 1 when anything differs, 2 when nothing could be compared.",
      )
      .option("--prod <url>", "Production base URL (optional only when every component to audit has a design node)")
      .requiredOption("--cand <url>", "Candidate base URL")
      .option("--dir <path>", "Directory holding migration-plan.json", ".parity")
      .option("--limit <n>", "Audit at most N components", (v) => Number.parseInt(v, 10))
      .option("--only <names>", "Comma-separated component names (a comma inside a name: \\,)", splitNames)
      .option("--page <path>", "Measure on this plan page only (globals included), with no scan of other prod pages; stops when the candidate does not answer it")
      .option("--order <list>", "Bucket priority: never-verified,touched,rotation (rotation = oldest check first)")
      .option("--touched <files...>", "Files or component names changed this round (the `touched` bucket)")
      .option("--viewports <list>", "Comma-separated viewports", DEFAULT_VIEWPORTS)
      .option("--parallel <n>", "Components in flight at once", (v) => Number.parseInt(v, 10), 2)
      .option("--max-minutes <n>", "Stop starting components after N minutes", (v) => Number.parseFloat(v))
      .option("--scan-pages <n>", "Upper bound on prod pages scanned (plan, golden, routes the run touched, sitemap sample) to find where components with no page edge render", (v) => Number.parseInt(v, 10), 40)
      .option("--golden <dir>", "A recording of prod: each component's prod side is cut from it, or read live where it cannot be placed; its pages also join the edge scan (its DOM is reused when it holds section markers)")
      .option("--no-render", "Scan server HTML only (default: also read each page's rendered DOM after the autoscroll)")
      .option("--scan-minutes <n>", "Time budget for the edge scan", (v) => Number.parseFloat(v), 20)
      .option("--resume", "Skip components already audited by the last run", false)
      .option("--wait <ms>", "Extra ms after networkidle", "2000")
      .option("--out-dir <dir>", "Screenshots and heatmaps (default: <dir>/audit)")
      .option("--json", "Emit one-line JSON", false)
      .action(async (opts) => {
        process.exit(await planAuditCommand(opts));
      }),
  );

program
  .command("studio")
  .description(
    "Work the deco Studio task board: list tasks, read one, take one, move it, comment. Auth: the `bunx decocms auth login` session (org via PARITY_STUDIO_ORG), or PARITY_STUDIO_URL (…/api/<org>/mcp/self) + PARITY_STUDIO_TOKEN. Writes are dry runs unless --yes.",
  )
  .addCommand(
    new Command("tasks")
      .description(
        "List the board's tasks, most urgent first. Done, archived and merged cards are hidden unless --all or --status asks for them.",
      )
      .option("--status <list>", "Only these columns, comma-separated (e.g. todo,in_review)")
      .option("--repo <owner/name>", "Only tasks on this repository")
      .option("--type <type>", "bug | feature | chore | spike | security")
      .option("--search <text>", "Match title or description")
      .option("--all", "Include done, archived and merged cards", false)
      .option("--limit <n>", "Show at most n", (v) => Number(v))
      .option("--json", "Emit structured JSON instead of human-readable text", false)
      .action(async (opts) => {
        process.exit(
          await studioTasksCommand({
            status: opts.status,
            repo: opts.repo,
            type: opts.type,
            search: opts.search,
            all: Boolean(opts.all),
            limit: opts.limit,
            json: Boolean(opts.json),
          }),
        );
      }),
  )
  .addCommand(
    new Command("show")
      .description("One task in full: description, linked PRs and open comments.")
      .argument("<task>", "Task number (#471 or 471) or id (board_…)")
      .option("--json", "Emit structured JSON instead of human-readable text", false)
      .action(async (task, opts) => {
        process.exit(await studioShowCommand({ task, json: Boolean(opts.json) }));
      }),
  )
  .addCommand(
    new Command("take")
      .description(
        "Take a task: move it to in_progress and comment who took it, so nobody starts it twice. Only from triage/todo unless --force; refuses a column with an automation unless --allow-automation. Dry run unless --yes.",
      )
      .argument("<task>", "Task number (#471 or 471) or id (board_…)")
      .option("--by <name>", "Name for the comment (default: git user.name)")
      .option("--force", "Take it even if it is past todo", false)
      .option(
        "--allow-automation",
        "Allow landing it in a column that starts the board's agent",
        false,
      )
      .option("--yes", "Actually move it. Without it, this is a dry run.", false)
      .action(async (task, opts) => {
        process.exit(
          await studioTakeCommand({
            task,
            by: opts.by,
            force: Boolean(opts.force),
            allowAutomation: Boolean(opts.allowAutomation),
            yes: Boolean(opts.yes),
          }),
        );
      }),
  )
  .addCommand(
    new Command("move")
      .description(
        "Move a task to another column (triage, todo, in_progress, in_review, approved, merged, post_deploy_validation, done, archived — whatever this board has). Refuses a column with an automation unless --allow-automation. Dry run unless --yes.",
      )
      .argument("<task>", "Task number (#471 or 471) or id (board_…)")
      .argument("<column>", "Target column key")
      .option("--comment <text>", "Also leave a comment saying why")
      .option(
        "--allow-automation",
        "Allow landing it in a column that starts the board's agent",
        false,
      )
      .option("--yes", "Actually move it. Without it, this is a dry run.", false)
      .action(async (task, column, opts) => {
        process.exit(
          await studioMoveCommand({
            task,
            to: column,
            comment: opts.comment,
            allowAutomation: Boolean(opts.allowAutomation),
            yes: Boolean(opts.yes),
          }),
        );
      }),
  )
  .addCommand(
    new Command("comment")
      .description(
        "Comment on a task, prefixed [parity] so `plan notes` never reads it back as client input. Dry run unless --yes.",
      )
      .argument("<task>", "Task number (#471 or 471) or id (board_…)")
      .argument("<body>", "Comment text")
      .option("--yes", "Actually post it. Without it, this is a dry run.", false)
      .action(async (task, body, opts) => {
        process.exit(await studioCommentCommand({ task, body, yes: Boolean(opts.yes) }));
      }),
  );

// The same tree the standalone `vtex-cms` bin serves — kept here so agents that already say
// `parity cms …` keep working without a second install.
registerCommands(
  program.command("cms").description(`${DESCRIPTION} Same as the standalone \`vtex-cms\` bin.`),
);

// The same tree the standalone `catalog` bin serves.
registerCatalogCommands(
  program
    .command("catalog")
    .description(`${CATALOG_DESCRIPTION} Same as the standalone \`catalog\` bin.`),
);

program
  .command("serve")
  .argument("<runId>", "Run ID to serve")
  .description(
    "[deprecated: use `parity report <runId>` to open a report, `parity cockpit` for the live prod × cand view] Spawns a local HTTP server that serves a run directory. It existed for the report's Side-by-side tab, which moved to the cockpit.",
  )
  .option("--output <dir>", "Output directory where runs live", "./parity-output")
  .option("--port <n>", "Fixed port (default: auto-pick free port)", (v) => Number(v))
  .option("--no-open", "Don't open the browser automatically")
  .action(async (runId, opts) => {
    deprecatedNotice("serve", "report <runId> (or `parity cockpit`)");
    process.exit(await serveCommand(runId, opts));
  });

program
  .command("timeline")
  .description(
    "Where did a migration's time and tokens go. Reads <dir>/events.jsonl (agent-start/agent-stop, measure, phase-change, paused/resumed, score) and prints wall-clock per phase and round, per agent type (count, total, median, share of wall-clock), the longest runs, concurrency (0/1/2/3+ agents running), measurement time, pauses, score against elapsed time, and token use by agent, kind, phase, round and tool, read from the Claude Code transcripts the events point at. An agent-start with no stop is listed as still running or never reported, never counted as zero; a run whose transcript cannot be read is `not measured`, never 0. Exits 0, or 2 with `nothing recorded` on a missing or empty log.",
  )
  .option("--dir <dir>", "Directory holding events.jsonl (the target's .parity/)", ".parity")
  .option(
    "--since <iso|duration>",
    "Only events at or after this time (ISO timestamp, or 90m / 6h / 2d back from now)",
  )
  .option("--round <n>", "Only the events of one round (events carrying a numeric `round`)")
  .option(
    "--transcripts <dir>",
    "A Claude Code project dir (~/.claude/projects/<project>) to search for transcripts when the events do not point at them",
  )
  .option(
    "--prices <file>",
    "JSON {model: {input, output, cacheRead, cacheCreation}} in currency per million tokens; cost is printed only when given",
  )
  .option("--json", "Emit the report as JSON", false)
  .action((opts) => {
    process.exit(timelineCommand(opts));
  });

program
  .command("usage")
  .description(
    "The CLI's own LLM calls, from <dir>/llm-usage.jsonl, by feature (call site) and by model: calls, empty and error rate, p50/p90 latency, input/output/cache tokens, cache hit ratio, cost. Tokens a provider did not report print `-` (not measured, never 0). `--by agent|phase|round` groups the agent dispatches instead (their tokens are read from the transcripts into the same file first). The numbers to hold a model-tier change against (see src/llm/models.ts). Exits 0, or 2 with `nothing recorded` on a missing or empty ledger.",
  )
  .option("--dir <dir>", "Directory holding llm-usage.jsonl (the target's .parity/)", ".parity")
  .option(
    "--since <iso|duration>",
    "Only calls at or after this time (ISO timestamp, or 90m / 6h / 2d back from now)",
  )
  .option("--json", "Emit the report as JSON", false)
  .option("--by <key>", "Group the agent dispatches instead: agent | phase | round")
  .option("--prices <file>", "Price table (USD per million tokens, per model id) to cost agent dispatches; or PARITY_PRICES")
  .option("--collect-only", "Read the agents' transcripts into the ledger and print nothing (the agent-stop hook)", false)
  .option("--no-collect", "Do not read transcripts first")
  .action((opts) => {
    process.exit(usageCommand({ ...opts, noCollect: opts.collect === false }));
  });

program
  .command("agents")
  .description(
    "One row per agent type from <dir>/events.jsonl and the usage ledger: runs, mean minutes, mean tokens per run (output, input+cache write, cache read), cost, models, first-attempt approval and rework. Approval comes from `review-verdict` events (the gates' decisions) joined to the producer attempt they judged (`agent-start.attempt`); an agent with no verdict shows `-`, never 100%. Cost from the default price table (src/llm/prices.ts) or --prices / PARITY_PRICES; ≥ marks a floor. Reads the agents' transcripts into the ledger first. Exit 2 when there is nothing to report.",
  )
  .option("--dir <dir>", "The target's .parity/", ".parity")
  .option("--round <n>", "Only dispatches of this round")
  .option("--phase <phase>", "Only dispatches of this phase")
  .option("--prices <file>", "Price table (USD per million tokens, per model id); or PARITY_PRICES")
  .option("--json", "Emit the report as JSON", false)
  .option("--no-collect", "Do not read transcripts first")
  .action((opts) => {
    process.exit(agentsCommand({ ...opts, noCollect: opts.collect === false }));
  });

program
  .command("tools")
  .argument("[dirs...]", "The migrations' .parity/ dirs (or their target repos) to add up (default .parity)")
  .description(
    "Which tools the hub's agents used, which they were told to use and left, and why. Read from the steps ledgers (<dir>/steps/<dispatch>.jsonl) and events.jsonl: per parity command and per agent role the calls, dispatches, failures, refusals by reason, time and size of the output returned to the agent (the commands inside `parity exec` count as themselves); what agents did by hand instead (own browser script, own parser, script file, fetch, gh, git, grep); where the text agents read came from, by purpose; for each command an agent file or brief told it to run and it did not, the reason the code knows (refused, failed, failed before, capability off) or the agent gave (`toolsSkipped` in PARITY_RESULT), else `not-said`; the CLI's commands nobody called, over how many dispatches, migrations and phases (`not enough runs to tell` under 50 dispatches and 2 migrations); candidates to join, fix or drop, with counts and dispatch ids; and what QA found with a command the card's producer never ran (found late). Names and counts only: no command text, URL, path or output. Exit 0, or 2 with nothing to report.",
  )
  .option("--json", "Emit the report as JSON", false)
  .action((dirs, opts) => {
    process.exit(toolsCommand(dirs, opts));
  });

program
  .command("time")
  .description(
    "How long a migration took and why it stopped. From <dir>/events.jsonl: wall-clock, active and stopped hours (stops by reason: usage-limit, auth, machine-down, waiting-owner, ci, crash, unknown), per phase and round; work time by agent type and outcome (median/p90); tokens by agent and by account label. Logs without halt-* events get stops rebuilt from paused/resumed and silences over 30 min, counted `unknown`, never active. --round n gives the figures the round-summary carries (wallMs, activeMs, haltMs). Exit 0, or 2 `no data` on a missing/empty log.",
  )
  .option("--dir <dir>", "Directory holding events.jsonl (the target's .parity/)", ".parity")
  .option("--round <n>", "Only one round (events carrying a numeric `round`)")
  .option("--transcripts <dir>", "A Claude Code project dir to search for transcripts when events do not point at them")
  .option("--steps", "Per kind of step instead: total, count, median and p90; the longest ones; work done again; waiting by reason; wall and summed time apart", false)
  .option("--top <n>", "With --steps: how many of the longest spans to list (default 10)")
  .option("--compare <dir>", "With --steps: another migration's .parity (or a copy of one round's) to compare kind by kind")
  .option("--json", "Emit the report as JSON", false)
  .action((opts) => {
    process.exit(timeCommand(opts));
  });

program
  .command("cost")
  .description(
    "What a migration cost: model (llm-usage.jsonl) plus machine (the worker tasks' spans in events.jsonl, priced per kind of worker). Measured and estimated are apart: a cost the provider reported vs tokens times the price table; machine seconds are measured, their price is the operator's own figure. No price for a kind of worker = its time is shown and the price reads `not set`, never 0; an old log without spans says machine time `not recorded`. Exit 0, or 2 on no data or bad input.",
  )
  .option("--dir <dir>", "Directory holding events.jsonl and llm-usage.jsonl (the target's .parity/)", ".parity")
  .option("--by <key>", "Group by page | card | phase | role | worker | step")
  .option("--machine-prices <json>", 'Price per kind of worker, e.g. \'{"local":{"watts":120,"usdPerKwh":0.2},"container":{"usdPerHour":0.08}}\'; or PARITY_MACHINE_PRICES')
  .option("--prices <file>", "Model price table (USD per million tokens, per model id); or PARITY_PRICES")
  .option("--json", "Emit the report as JSON", false)
  .action((opts) => {
    process.exit(costCommand(opts));
  });

program
  .command("event")
  .argument("<type>", "Event type: phase-change | dispatch | bench | score | note | …")
  .description(
    "Record a migration event into <dir>/events.jsonl — the sanctioned emission path for hooks and the orchestrator. `parity hub` and `parity cockpit` tail this file into their live activity feed.",
  )
  .option("--dir <dir>", "Directory holding events.jsonl (the target's .parity/)", ".parity")
  .option(
    "--data <json>",
    'JSON object of event fields, e.g. \'{"agent":"porter","component":"hero"}\'',
  )
  .action((type, opts) => {
    process.exit(eventCommand(type, opts));
  });

program
  .command("question")
  .description(
    "Parked questions (`.parity/questions.jsonl`, append-only, last line per id wins). `add` parks one (validated; prints the id; emits question-parked), `answer` answers an open one (records by + via; emits question-answered), `list` shows them. The only sanctioned writer of the file.",
  )
  .addCommand(
    new Command("add")
      .requiredOption("--kind <kind>", "judgement | hard-stop | credential")
      .requiredOption("--phase <phase>", "The phase that parked it")
      .requiredOption("--question <text>", "One line")
      .option("--option <text>", "A possible answer (repeatable)", (v, acc: string[] = []) => [...acc, v])
      .requiredOption("--applied <text>", "The default the run went on with, or `blocked`")
      .requiredOption("--blocks <text>", "What cannot advance until it is answered")
      .option("--id <id>", "Explicit id (default: the next free q-<phase>-<n>)")
      .option("--dir <dir>", "The target's .parity/", ".parity")
      .action((opts) => {
        process.exit(questionAddCommand(opts));
      }),
  )
  .addCommand(
    new Command("answer")
      .argument("<id>", "The question id")
      .argument("<answer>", "One of its options, or free text")
      .option("--by <who>", "Who answered", "user")
      .option("--via <via>", "cli | cockpit | hub", "cli")
      .option("--dir <dir>", "The target's .parity/", ".parity")
      .action((id, answer, opts) => {
        process.exit(questionAnswerCommand(id, answer, opts));
      }),
  )
  .addCommand(
    new Command("list")
      .option("--open", "Only questions not yet answered", false)
      .option("--json", "Emit JSON", false)
      .option("--dir <dir>", "The target's .parity/", ".parity")
      .action((opts) => {
        process.exit(questionListCommand(opts));
      }),
  );

program
  .command("feedback")
  .description(
    "What agents report about parity itself (`.parity/feedback.jsonl`, issue #606). `record` writes one line locally (offline; evidence required: a command and its timing, a finding id or a recording path), `list` shows them, `file` drafts issues at the end of a round: grouped by cause fingerprint, hostnames/urls/paths/ids replaced, blocked on a secret-shaped string, capped. Without `--repo` it only writes feedback-drafts.md; with `--repo` it files (an existing issue gets a comment instead) and `--dry-run` prints only. Defects that belong to another repository are never filed here.",
  )
  .addCommand(
    new Command("record")
      .requiredOption("--trigger <trigger>", "false-positive | missed-defect | nondeterminism | not-compared | missing-command | slow-command | broken-command | wrong-instruction | transform-defect | framework-defect | missing-knowledge | waited-for-human | spend-without-output | repeated-decision | rework")
      .requiredOption("--reason <text>", "One line: what happened")
      .requiredOption("--evidence <text>", "The proof: command + timing, finding id, recording path")
      .option("--agent <name>", "Agent type (default: $PARITY_AGENT)")
      .option("--dir <dir>", "The target's .parity/", ".parity")
      .action((opts) => {
        process.exit(feedbackRecordCommand(opts));
      }),
  )
  .addCommand(
    new Command("list")
      .option("--json", "Emit JSON", false)
      .option("--dir <dir>", "The target's .parity/", ".parity")
      .action((opts) => {
        process.exit(feedbackListCommand(opts));
      }),
  )
  .addCommand(
    new Command("file")
      .option("--repo <owner/name>", "File into this repository (needs an authenticated `gh`)")
      .option("--dry-run", "Print what would be filed; write nothing", false)
      .option("--owner-approved", "Allow --repo when PARITY_AGENT is set (an agent); only with the owner's OK", false)
      .option("--cap <n>", "Most issues filed per run", "5")
      .option("--dir <dir>", "The target's .parity/", ".parity")
      .action((opts) => {
        process.exit(feedbackFileCommand(opts));
      }),
  );

program
  .command("lesson")
  .alias("lessons")
  .description(
    "Evidence-gated lessons (`.parity/lessons.json`): a cue + an action + the run findings that proved it. `add` refuses a lesson with no evidence; `list` shows only active ones (what dispatch prompts paste); `retire` takes one out with a reason; `withdraw` removes a reversed finding's evidence and retires every lesson left with none. `plan verify <c> fail`, `plan audit` and `accept --id` withdraw automatically. With a shared home, `promote` shares lessons across migrations of the same stack, `list` merges them in marked by origin, and `draft-knowledge` prints a scrubbed draft for skills/knowledge/. `candidates` proposes lessons from finished migrations' records and `accept` takes one into the shared home; `repeats` groups the failures and review defects they share. See docs/lessons.md.",
  )
  .addCommand(
    new Command("add")
      .requiredOption("--cue <text>", "When it applies — what the agent sees (one line, ≤160)")
      .requiredOption("--action <text>", "What to do then (one line, ≤320)")
      .option(
        "--evidence <run:ref>",
        "Run id + what proved it: an issue id, a sweep fingerprint, a selector id or component:<plan name> (repeatable, ≥1 required)",
        (v, acc: string[] = []) => [...acc, v],
      )
      .option("--dir <dir>", "The target's .parity/", ".parity")
      .action((opts) => {
        process.exit(lessonAddCommand(opts));
      }),
  )
  .addCommand(
    new Command("list")
      .option("--all", "Include retired lessons, with the reason", false)
      .option("--json", "Emit JSON", false)
      .option("--dir <dir>", "The target's .parity/", ".parity")
      .action((opts) => {
        process.exit(lessonListCommand(opts));
      }),
  )
  .addCommand(
    new Command("retire")
      .argument("<id>", "The lesson id (l-<n>), or a finding of this run (f-<hash>)")
      .requiredOption("--reason <why>", "Why it no longer holds — required")
      .option("--dir <dir>", "The target's .parity/", ".parity")
      .action((id, opts) => {
        process.exit(lessonRetireCommand(id, opts));
      }),
  )
  .addCommand(
    new Command("withdraw")
      .description(
        "A finding was reversed: withdraw every evidence row citing <ref>. Exits 1 when nothing cited it.",
      )
      .argument("<ref>", "The evidence ref (issue id, fingerprint, selector id, component:<name>)")
      .requiredOption("--reason <why>", "What reversed it")
      .option("--dir <dir>", "The target's .parity/", ".parity")
      .action((ref, opts) => {
        process.exit(lessonWithdrawCommand(ref, opts));
      }),
  )
  .addCommand(
    new Command("stats")
      .description(
        "What the hub's agents were given, what they said they used, and how many cards closed at first pass with and without it; then the findings of this run. Rates only with enough closed cards on both sides.",
      )
      .option("--json", "Emit JSON", false)
      .option("--dir <dir>", "The target's .parity/", ".parity")
      .action((opts) => {
        process.exit(lessonStatsCommand(opts));
      }),
  )
  .addCommand(
    new Command("promote")
      .description(
        "Merge active lessons with live evidence into the shared home (PARITY_LESSONS_HOME / .parityrc.json lessonsHome), keyed by source → target stack. A no-op with no home.",
      )
      .option("--dir <dir>", "The target's .parity/", ".parity")
      .option(
        "--include-learned",
        "Also the lessons the hub learned from agents' reports: read them first, other migrations will follow them",
      )
      .action((opts) => {
        process.exit(lessonPromoteCommand(opts));
      }),
  )
  .addCommand(
    new Command("draft-knowledge")
      .description(
        "Print a markdown draft of shared lessons seen in >= N migrations, evidence dropped and URLs/hosts/emails stripped, for a person to review into skills/knowledge/. Never writes. Exits 2 when nothing qualifies.",
      )
      .option("--min <n>", "Minimum distinct migrations", "3")
      .option("--redact <terms>", "Comma-separated terms (client names) to replace with <client>")
      .option("--dir <dir>", "The target's .parity/", ".parity")
      .action((opts) => {
        process.exit(lessonDraftKnowledgeCommand(opts));
      }),
  )
  .addCommand(
    new Command("candidates")
      .description(
        "Read finished migrations' .parity/ folders and print candidate lessons for their stack, grouped by problem: what to look for, what to do, in how many migrations, and the run, card and PR that proved each. The bar is a lesson's (merged, measured at the target after the merge, passed by QA, not reversed); an older record that lacks a field is listed apart as not proven. A selector or a cause needs proof in 2 migrations. Writes nothing, no model call. Exits 2 when there is no candidate.",
      )
      .argument("<folders...>", "Finished migrations' .parity/ folders (or the repos holding them)")
      .option("--json", "Emit JSON", false)
      .action((folders, opts) => {
        process.exit(lessonCandidatesCommand(folders, opts));
      }),
  )
  .addCommand(
    new Command("accept")
      .description(
        "A person's yes to one candidate from `lesson candidates`: it goes to the shared home (PARITY_LESSONS_HOME / .parityrc.json lessonsHome) with its evidence, scrubbed, marked as an agent's words. Refuses one that is not proven.",
      )
      .argument("<id>", "The candidate id (c-<hash>)")
      .argument("<folders...>", "The same folders `lesson candidates` read")
      .action((id, folders) => {
        process.exit(lessonAcceptCommand(id, folders));
      }),
  )
  .addCommand(
    new Command("repeats")
      .description(
        "Read finished migrations' .parity/ folders together and group the failures (an agent that said it failed, a failed step) and the review/QA defects (a gate's changes, a card-followup) that repeat in 2+ migrations, by normalized signature or the gate's rule. Each group says in how many migrations, cards and dispatches, with pointers (folder, events line, card, the card whose change carried it or \"not recorded\"), and its gap from the record only: no-knowledge, not-loaded (routing), loaded, or unknown (never no-knowledge), and for a defect the earlier card whose PR changed its file, or not known. --drafts writes one scrubbed draft lesson per group for a person to review. Read-only on the folders, no model call. Exits 0 with a repeat, 1 when a folder could not be read, 2 with none or too few migrations.",
      )
      .argument("<folders...>", "Finished migrations' .parity/ folders (or the repos holding them)")
      .option("--min <n>", "Migrations a problem must be seen in", "2")
      .option("--knowledge <dir>", "The skills/knowledge/ folder to search (default: the plugin's)")
      .option("--drafts <dir>", "Write one draft lesson per group here (never inside a folder read)")
      .option("--json", "Emit JSON", false)
      .action((folders, opts) => {
        process.exit(lessonRepeatsCommand(folders, opts));
      }),
  );

program
  .command("knowledge")
  .description(
    "The skill-gap log: `gap` records a playbook/knowledge lookup that found nothing (`<dir>/skill-gaps.jsonl`), `gaps` ranks them by frequency across one or more .parity/ dirs.",
  )
  .addCommand(
    new Command("gap")
      .argument("<topic>", "What was looked for, one line")
      .option("--agent <name>", "Who looked (default $PARITY_AGENT)")
      .option("--looked <path>", "The file that was read and did not cover it")
      .option("--dir <dir>", "The target's .parity/", ".parity")
      .action((topic, opts) => {
        process.exit(knowledgeGapCommand(topic, opts));
      }),
  )
  .addCommand(
    new Command("gaps")
      .argument("[dirs...]", ".parity/ dirs to aggregate (default .parity)")
      .option("--json", "Emit JSON", false)
      .action((dirs, opts) => {
        process.exit(knowledgeGapsCommand(dirs, opts));
      }),
  );

program
  .command("loop")
  .description("Autonomy-loop state the Stop hook keeps in .parity/loop.json.")
  .addCommand(
    new Command("state")
      .description(
        "Is the run draining for a context restart (`drainForRestart`)? Reads the loop.json next to the nearest .parity/migration.json above --dir, the file the hook writes. Exits 0 not draining, 1 draining (dispatch nothing), 2 unreadable.",
      )
      .option("--dir <path>", "Where to start looking for .parity/migration.json", ".")
      .option("--json", "Emit one-line JSON", false)
      .action((opts) => {
        process.exit(loopStateCommand(opts));
      }),
  )
  .addCommand(
    new Command("stagnation")
      .description(
        "The round-level stagnation gate: did the last 2 rounds file any finding the board had never seen (`findings-filed` events from `parity qa file --dir --round`), and did the score rise? Exits 0 moving, 1 stagnant (no new finding and no score gain), 2 cannot judge (a round with no filing or no score recorded).",
      )
      .option("--dir <dir>", "The target's .parity/ directory", ".parity")
      .option("--json", "Emit one-line JSON", false)
      .action((opts) => {
        process.exit(loopStagnationCommand(opts));
      }),
  )
  .addCommand(
    new Command("page")
      .argument("<path>", "A page of the migration plan")
      .description(
        "The hub's loop for ONE page (triage, fix, gates, re-measure), experimental. Alone it only prints what the router would do next. With --run it does it: it starts paid model sessions, pushes branches and opens PRs in the target, files cards, and stops for everything only a person may do (a merge, a login, a checkout). Exits 0 stopped at its target (or only looked), 1 ended before it (the reason is printed), 2 could not run.",
      )
      .option("--dir <dir>", "The target's .parity/ directory", ".parity")
      .option("--run", "Start the loop. Costs money.", false)
      .option("--json", "Emit one-line JSON", false)
      .action(async (page, opts) => {
        const { loopPageCommand } = await import("./commands/loop-page.ts");
        process.exit(await loopPageCommand(page, opts));
      }),
  )
  .addCommand(
    new Command("run")
      .description(
        "The hub's loop for the WHOLE migration, experimental: pages in milestone order, each through the page loop, and around them the phases. A phase the hub has no code for yet is parked as a question for a person, never skipped. Alone it only prints what the run router would do next. With --run it does it, with every cost of `loop page --run`, up to three pages side by side while the run has agents free. Merging stays with a person. Exits 0 stopped with the migration done (or only looked), 1 ended before it (the reason is printed), 2 could not run.",
      )
      .option("--dir <dir>", "The target's .parity/ directory", ".parity")
      .option("--run", "Start the loop. Costs money.", false)
      .option("--json", "Emit one-line JSON", false)
      .action(async (opts) => {
        const { loopRunCommand } = await import("./commands/loop-run.ts");
        process.exit(await loopRunCommand(opts));
      }),
  );

program
  .command("budget")
  .description(
    "The run's token budget (`budget.tokens` in migration.json) against what it spent: the orchestrator and agent transcripts the event log points at (as `parity timeline` reads them) plus parity's own LLM ledger (llm-usage.jsonl). Records a `budget-usage` event the autonomy Stop hook stops on at 100%. Exits 0 ok/warn (warn at 80%), 1 spent, 2 cannot judge (no budget set, nothing measured).",
  )
  .option("--dir <dir>", "The target's .parity/ directory", ".parity")
  .option("--transcripts <dir>", "Extra directory to look for Claude Code transcripts in")
  .option("--json", "Emit one-line JSON", false)
  .action((opts) => {
    process.exit(budgetCommand(opts));
  });

program
  .command("watch")
  .description(
    "One idempotent step of the outside watcher: record a heartbeat while a claude session runs in the target, and open/close halts (auth, crash, machine-down, unknown) in events.jsonl. Run it from cron every minute and at boot.",
  )
  .option("--dir <dir>", "The target's .parity/ directory", ".parity")
  .option("--target <dir>", "Directory a live session's cwd must be in or under (default: parent of --dir)")
  .option("--tmux <session>", "tmux session to read for login errors")
  .option("--boot", "This run is the first after a boot", false)
  .option("--restart-cmd <path>", "Absolute path of a command to run (detached, no shell, no args) when a crash halt has been open --restart-after minutes. CLI only: never read from watch.json")
  .option("--restart-after <min>", "Minutes a crash halt must be open before --restart-cmd runs (default 5)")
  .option("--json", "Emit the step's result as JSON", false)
  .action((opts) => {
    process.exit(watchCommand(opts));
  });

program
  .command("workers")
  .description("Parallel headless workers on one migration plan, coordinated by the page lease (plan claim).")
  .addCommand(
    new Command("up")
      .description(
        "Start N workers and record them in <dir>/workers.json. `local` spawns detached `claude -p` looping claim -> port -> set-page-status --token -> release (logs in <dir>/workers/). `conductor-cloud` creates one Conductor cloud workspace per worker via the `conductor` CLI, each given a disjoint slice of the open pages. `deco-sandbox` is not wired: --dry-run prints the SANDBOX_ENSURE request, otherwise it exits 1.",
      )
      .option("--backend <name>", "local | conductor-cloud | deco-sandbox", "local")
      .option("-n <count>", "Number of workers", "1")
      .option("--dir <path>", "The target's .parity/ (holds migration-plan.json)", ".parity")
      .option("--project-id <id>", "conductor-cloud: Conductor project (default: the repo's origin URL)")
      .option("--branch <name>", "conductor-cloud: branch the workspaces start from (default: current)")
      .option("--dry-run", "Print what would be started, start nothing", false)
      .action((opts) => {
        process.exit(workersUpCommand(opts));
      }),
  )
  .addCommand(
    new Command("status")
      .description("List the workers in <dir>/workers.json and whether each is still running.")
      .option("--dir <path>", "The target's .parity/", ".parity")
      .action((opts) => {
        process.exit(workersStatusCommand(opts));
      }),
  )
  .addCommand(
    new Command("down")
      .description(
        "Stop every worker in <dir>/workers.json (local: SIGTERM its process group; conductor-cloud: archive the workspace). Exit 1 if any could not be stopped; those stay recorded.",
      )
      .option("--dir <path>", "The target's .parity/", ".parity")
      .action((opts) => {
        process.exit(workersDownCommand(opts));
      }),
  );

// A worker on another machine joins a migration a hub conducts (#1071). Not `workers`, which starts the old
// plugin's sessions on this machine.
program
  .command("worker")
  .description("This machine works for a migration a hub conducts (see docs/hub.md, \"Workers that join\").")
  .addCommand(
    new Command("join")
      .description(
        "Sign in to the hub with a machine credential (PARITY_MACHINE_TOKEN or --credential-file, never an argument), say what this machine has and take as many tasks as it has room for, each in a folder of its own that is removed after it. Only outgoing connections. Ctrl-C once: finish the current task and leave; twice: give it back and leave.",
      )
      .requiredOption("--hub <url>", "The hub: https, plain http only to loopback, or to a private network address with --private-http")
      .requiredOption("--migration <id>", "The migration to work for, as the hub names it (/m/<id>/)")
      .option("--parallel <n>", "The most tasks at once (default: the hub decides, by this machine's mode and what it has free)", (v) => Number(v))
      .option("--roles <list>", "Only these roles (comma-separated: fixer,porter,command…); default any the credential allows")
      .option("--name <name>", "How the hub's screen names this worker")
      .option("--no-browser", "Take no task that needs a browser")
      .option("--private-http", "Allow plain http to a private network address (a home or office network you trust)")
      .option("--credential-file <path>", "A file holding the machine credential")
      .option("--own-account", "Run agents on this computer's own Claude login, kept here and never sent; only for a migration with no organization, or the one the hub runs with --subscription-org")
      .option("--root <dir>", "Where the tasks' folders go (default: a new folder in the system's temp dir, removed at the end)")
      .action(async (opts) => {
        const { joinWorker } = await import("./commands/worker-join.ts");
        process.exit(
          await joinWorker({
            ...opts,
            roles: opts.roles ? String(opts.roles).split(",").map((r: string) => r.trim()).filter(Boolean) : undefined,
          }),
        );
      }),
  );

// What a container of the worker image runs for one task (`PARITY_WORKER=container`): the task on stdin, its
// result on stdout. Hidden: nobody types it, the hub's container worker does.
program
  .command("worker-task", { hidden: true })
  .description("Run ONE worker task read from stdin and print its result (the container worker's entry point).")
  .action(async () => {
    const { workerTaskCommand } = await import("./hub/worker-task.ts");
    process.exit(await workerTaskCommand());
  });

// One component's facts for its porter (`hub/port-facts.ts`), made in a process of their own so the hub keeps
// answering while two pages of megabytes and production's stylesheets are parsed. Hidden: the porting loop runs it.
program
  .command("port-facts", { hidden: true })
  .description("Make ONE component's port facts from --input (JSON) and print them as one JSON line.")
  .requiredOption("--input <json>", "What `portFacts` takes, as JSON")
  .action(async (opts) => {
    const { portFacts } = await import("./hub/port-facts.ts");
    const line = `${JSON.stringify(await portFacts(JSON.parse(opts.input)))}\n`;
    // Out first, then exit: a keep-alive socket of a download would otherwise hold the process open.
    process.stdout.write(line, () => process.exit(0));
  });

program
  .command("site")
  .description("Whole-site maps built in the background while a migration runs.")
  .addCommand(
    new Command("index")
      .description(
        "Crawl the prod sitemap (plus routes the run touched) slowly, read each page's rendered DOM, and map components to pages in <dir>/site-index.json. Resumable (state on disk), rate-limited, honours robots.txt, never logs in. Merges discovered page->component edges and each component's `reach` into migration-plan.json additively; components never seen after a COMPLETE crawl are listed as legacy candidates for the owner, never decided. Emits index-progress events. `--status` prints one JSON line; `--stop` signals the running crawler.",
      )
      .option("--dir <path>", "The target's .parity/ (holds migration-plan.json, events.jsonl)", ".parity")
      .option("--prod <url>", "Prod base URL (optional when site-index.json exists: a resume reads it from there)")
      .option("--max-pages <n>", "Bound the crawl to the first N pages of the scan list (a bounded crawl never reports legacy candidates). Stored in site-index.json: a resume stays bounded unless --full", (v) => Number(v))
      .option("--full", "On a resume, drop the stored --max-pages bound and crawl the whole scan list")
      .option("--rate <pages/min>", "Pages started per minute across all workers (default 6)", (v) => Number(v), 6)
      .option("--parallel <n>", "Pages in flight, 1-2", (v) => Number(v), 1)
      .option("--every <n>", "Flush, merge the plan and emit index-progress every N pages", (v) => Number(v), 10)
      .option("--status", "Print the index state as one JSON line and exit")
      .option("--stop", "Stop the running crawler (SIGTERM, flushes first; SIGKILL after 20 s if it is hung) and exit")
      .option("--remerge", "Re-apply the index on disk to the plan (section keys, aliases, file-derived keys) without crawling, and exit")
      .action(async (opts) => {
        if (opts.status) process.exit(siteIndexStatus(opts.dir));
        if (opts.remerge) process.exit(siteIndexRemerge(opts.dir));
        if (opts.stop) process.exit(await siteIndexStop(opts.dir));
        process.exit(await siteIndexCommand(opts));
      }),
  );

program
  .command("task")
  .description(
    "The owner's inbox for a running migration: `add` queues a task the orchestrator must pick up (an owner card, high priority), `ls` shows each task with the status the orchestrator recorded (received, queued, deferred, in-progress, done, dropped).",
  )
  .addCommand(
    new Command("add")
      .argument("<text>", "What the owner wants done")
      .option("--dir <dir>", "The target's .parity/", ".parity")
      .option("--via <via>", "Where the task came from: cli | web | mcp", "cli")
      .option("--component <name>", "The plan component this is about")
      .option("--page <path>", "The page it is on, e.g. /cart")
      .option("--selector <css>", "CSS selector of the element")
      .option("--side <side>", "Which site the owner was looking at: prod | cand")
      .option("--viewport <vp>", "desktop | mobile (or WxH)")
      .option("--screenshot <path>", "Path to a screenshot of the spot")
      .option("--comment", "A comment on a card (needs --component): relayed to the agent working on it", false)
      .option("--to <session>", "A message for one session, not a task: a dispatch id from events.jsonl, or `orchestrator`. Relayed verbatim with SendMessage; never becomes a card")
      .option("--no-wake", "Do not type into the session's tmux pane to wake an idle session")
      .action((text, opts) => {
        process.exit(taskAddCommand(text, opts));
      }),
  )
  .addCommand(
    new Command("ls")
      .option("--dir <dir>", "The target's .parity/", ".parity")
      .option("--json", "Emit JSON", false)
      .action((opts) => {
        process.exit(taskLsCommand(opts));
      }),
  );

program
  .command("chat")
  .description(
    "The migration's thread in deco.chat. `say` answers there, through the local hub (hub token, never the bot token): the orchestrator uses it for an inbox item that came `via: chat`.",
  )
  .addCommand(
    new Command("say")
      .argument("<text>", "The answer, short, in the language of the person who asked")
      .option("--dir <dir>", "The target's .parity/", ".parity")
      .option("--reply-to <messageId>", "The deco.chat line being answered (from the inbox item); it is acked done")
      .option("--hub <url>", "The hub (or PARITY_HUB_URL)")
      .option("--token <token>", "The hub token (or PARITY_HUB_TOKEN)")
      .action(async (text, opts) => {
        process.exit(await chatSayCommand(text, opts));
      }),
  );

program
  .command("card")
  .description(
    "A card's thread (`.parity/cards/<component>.jsonl`, append-only): owner comments, agent outcomes, QA verdicts and decisions. The orchestrator pastes `ls` into every dispatch on that card; each agent's report adds a line with `log`.",
  )
  .addCommand(
    new Command("log")
      .argument("<component>", "The plan component (the card)")
      .requiredOption("--kind <kind>", "comment | outcome | verdict | decision")
      .requiredOption("--text <text>", "One line")
      .option("--agent <name>", "Who it is from")
      .option("--dir <dir>", "The target's .parity/", ".parity")
      .action((component, opts) => {
        process.exit(cardLogCommand(component, opts));
      }),
  )
  .addCommand(
    new Command("ls")
      .argument("<component>", "The plan component (the card)")
      .option("--last <n>", "Newest N entries", "10")
      .option("--max-chars <n>", "Cap on the text, newest first", "2000")
      .option("--json", "Emit JSON", false)
      .option("--dir <dir>", "The target's .parity/", ".parity")
      .action((component, opts) => {
        process.exit(cardLsCommand(component, opts));
      }),
  );

program
  .command("route")
  .description(
    "A card's route against the policy floor of phases/triage-fix.md. `check` reads what the change touches (diff file list + a content scan for auth/session/cart/checkout/server fn/cache/env/proxy, logic vs visual-only), compares it with the card's planned route and, with --pr, with state.gates[<pr>]. Exit 0 ok, 1 missing required steps (printed; the orchestrator adds them, never removes), 2 cannot judge (no route or no diff). Emits `route-check`.",
  )
  .addCommand(
    new Command("check")
      .requiredOption("--dir <dir>", "The target's .parity/")
      .option("--card <id>", "Queue card id (or title); with --pr defaults to the queue card that carries the PR")
      .option("--pr <n>", "PR number: reads `gh pr diff` and checks state.gates[<n>]")
      .option("--repo <owner/name>", "Repo the PR lives in (default: state.target.repo); passed to every `gh pr` call")
      .option("--diff-files <file>", "A unified diff or a file list; `-` reads stdin")
      .option("--json", "Emit JSON", false)
      .action((opts) => {
        process.exit(routeCheckCommand(opts));
      }),
  )
  .addCommand(
    new Command("batch")
      .description("Which waiting queue cards may share one writer agent / worktree / PR: same round and component (else page), no security/perf/CMS/test steps, at most --max-cards; the batch route is the union of its cards' routes")
      .requiredOption("--dir <dir>", "The target's .parity/")
      .option("--max-cards <n>", "Cards per batch", (v) => Number.parseInt(v, 10), 4)
      .option("--json", "Emit JSON", false)
      .action((opts) => {
        process.exit(routeBatchCommand(opts));
      }),
  );

// `parity design`: a Figma file (.fig) as a source of truth for a migration.
const withDesignSource = (c: Command) =>
  c
    .option("--dir <dir>", "The .parity directory holding design/source.fig", ".parity")
    .option("--file <file>", "A .fig path, or the hosted file id with --remote")
    .option("--remote", "Read from the hosted figma-file MCP (PARITY_FIGMA_MCP_URL / _TOKEN)", false)
    .option("--json", "Machine-readable output", false);

program
  .command("design")
  .description(
    "Figma as a design source, read from a local .fig (no Figma account or API): `import` it into .parity/design/, then `pages`, `inspect` (the values Figma draws), `search`, `tokens`, `render` a node to PNG, `assets` (icons, baked images, fonts) and `diff` a frame against a candidate URL with an edge-tolerant judge (exit 0 identical / 1 differs / 2 inconclusive). --remote reads a hosted figma-file MCP instead.",
  )
  .addCommand(
    new Command("import")
      .argument("<file>", "A .fig exported from Figma (File > Save local copy)")
      .option("--dir <dir>", "The .parity directory to import into", ".parity")
      .option("--remote-publish", "Also upload it to the hosted figma-file MCP", false)
      .action(async (file, opts) => {
        process.exit(await designImportCommand(file, opts));
      }),
  )
  .addCommand(
    withDesignSource(new Command("pages").description("Pages and their top-level frames")).action(
      async (opts) => {
        process.exit(await designPagesCommand(opts));
      },
    ),
  )
  .addCommand(
    withDesignSource(
      new Command("inspect")
        .argument("<node>", "Node id like 1:2 (or a Figma URL node-id 1-2)")
        .description("Resolved tree: layout, colours via variables, baked font size, borders"),
    ).action(async (node, opts) => {
      process.exit(await designInspectCommand(node, opts));
    }),
  )
  .addCommand(
    withDesignSource(
      new Command("search")
        .argument("<query>", "Substring of a layer name or text")
        .option("--type <type>", "FRAME, TEXT, SYMBOL (component), INSTANCE, CANVAS …")
        .option("--under <node>", "Only inside this node"),
    ).action(async (query, opts) => {
      process.exit(await designSearchCommand(query, opts));
    }),
  )
  .addCommand(
    withDesignSource(new Command("tokens").description("Styles and variables, resolved")).action(
      async (opts) => {
        process.exit(await designTokensCommand(opts));
      },
    ),
  )
  .addCommand(
    withDesignSource(
      new Command("render")
        .argument("<node>", "Node id")
        .option("--layer <name>", "Render one named layer inside the node")
        .option("--scale <n>", "Device pixel ratio", "2")
        .option("--area <area>", "drawn (default; children overflowing the node, like Figma's export) | box (the node's own box)")
        .option("--out <file>", "PNG path (default parity-output/design/<node>.png)"),
    ).action(async (node, opts) => {
      process.exit(await designRenderCommand(node, opts));
    }),
  )
  .addCommand(
    withDesignSource(
      new Command("assets")
        .description("Export icons (SVG), images baked to the pixel grid, fonts (OTF with kerning)")
        .option("--out <dir>", "Output directory (default parity-output/design/assets)")
        .option("--node <node>", "Only under this node (default: every frame)")
        .option("--only <kinds>", "icons,images,fonts", "icons,images,fonts")
        .option("--scale <n>", "Device pixel ratio the images are baked for", "2"),
    ).action(async (opts) => {
      process.exit(await designAssetsCommand(opts));
    }),
  )
  .addCommand(
    new Command("changes")
      .description(
        "What changed between the imported design and the version it replaced (`import` keeps it as design/source.prev.fig): nodes added, removed or changed (position, size, text, image, style), per frame, top to bottom. Exit 0 no changes, 1 changes, 2 nothing compared (no earlier version).",
      )
      .option("--dir <dir>", "The .parity directory holding design/source.fig", ".parity")
      .option("--file <path>", "The newer .fig (default <dir>/design/source.fig)")
      .option("--prev <path>", "The older .fig (default: source.prev.fig next to the newer one)")
      .option("--frame <node...>", "Only these frames (ids or names)")
      .option("--json", "Machine-readable output", false)
      .action(async (opts) => {
        process.exit(await designChangesCommand(opts));
      }),
  )
  .addCommand(
    new Command("plan")
      .description(
        "Write <dir>/migration-plan.json from the imported design (components, frames as pages): the plan a new site from a design has instead of a `parity migrate` capture. Existing decisions are kept.",
      )
      .option("--dir <dir>", "The .parity directory holding design/source.fig", ".parity")
      .option("--target <name>", "Target playbook name recorded on the plan")
      .option("--path <route>", "The route of the page, when the design is one page (default: from the frame's name)")
      .option("--force", "Replace a plan that belongs to another source", false)
      .action((opts) => {
        process.exit(designPlanCommand(opts));
      }),
  )
  .addCommand(
    withDesignSource(
      new Command("diff")
        .description("Render a frame and judge a candidate URL against it")
        .requiredOption("--frame <node>", "Frame node id")
        .requiredOption("--cand <url>", "Candidate page URL")
        .option("--selector <css>", "Compare this element instead of the page")
        .option("--viewport <WxH>", "CSS px (default: the frame's size)")
        .option("--scale <n>", "Device pixel ratio for both sides", "2")
        .option("--wait <ms>", "Extra wait before capturing", "0")
        .option("--out-dir <dir>", "Artifacts (default parity-output/design/<frame>)"),
    ).action(async (opts) => {
      process.exit(await designDiffCommand(opts));
    }),
  );

program
  .command("intake")
  .description(
    "The migration intake (.parity/intake.json): everything `discovery` would ask, answered up front by a UI or a file. `validate` checks a file, `schema` prints its JSON Schema (for a wizard), `targets` lists the registered targets, `detect` fingerprints a prod URL, `gaps` says which contract items the intake leaves for discovery to ask.",
  )
  .addCommand(
    new Command("validate")
      .argument("<file>", "Path to an intake.json")
      .option("--json", "Emit {ok, errors} as JSON", false)
      .action((file, opts) => {
        process.exit(intakeValidateCommand(file, opts));
      }),
  )
  .addCommand(
    new Command("schema").action(() => {
      process.exit(intakeSchemaCommand());
    }),
  )
  .addCommand(
    new Command("targets").action(() => {
      process.exit(intakeTargetsCommand());
    }),
  )
  .addCommand(
    new Command("gaps").argument("<file>", "Path to an intake.json").action((file) => {
      process.exit(intakeGapsCommand(file));
    }),
  )
  .addCommand(
    new Command("detect")
      .requiredOption("--url <prodUrl>", "The live site to fingerprint")
      .option("--dir <path>", "Local checkout of the site: reads the deco TanStack major (v7 routes to framework-upgrade)")
      .option("--target <id>", "The target the owner picked (a deco TanStack site going elsewhere is a normal port)")
      .option("--json", "Compact one-line JSON", false)
      .action(async (opts) => {
        process.exit(await intakeDetectCommand(opts));
      }),
  );

program
  .command("report")
  .argument("<runId>", "Run ID, or the run directory itself (runs/<runId>/)")
  .description(
    "Open the HTML report for a run in the default browser, rendering report.html from report.json first if the run has none (`parity run` only writes it with --html). With --section, extract a single tab to stdout instead — useful for agents that need just the SEO/Network/Vitals slice without parsing the whole report. Issue #74.",
  )
  .option("--output <dir>", "Output directory", "./parity-output")
  .option(
    "--section <name>",
    "Extract one tab to stdout instead of opening the report. Valid names: summary, visualdiff, seo, issues, vitals, cache, checks, pages, console, network, diff.",
  )
  .option(
    "--json",
    "Pair with --section to emit a normalized JSON projection of the section (from report.json) instead of the raw HTML slice.",
  )
  .option(
    "--deck",
    "Render the presentation deck instead: one topic per full-viewport page, advanced sideways, in a single self-contained HTML file. For showing the result to someone rather than debugging it. Issue #290.",
    false,
  )
  .option("--out <path>", "Where to write the deck (default: deck.html in the run dir)")
  .option("--lang <pt|en>", "Initial deck language; the in-page toggle still switches live", "en")
  .option("--open", "Open the rendered deck in the browser", false)
  .option(
    "--plan-dir <dir>",
    "With --deck: dir holding migration-plan.json. Adds the component heat map (grouped by page, plus global) and the block-by-block table. Without it those pages are omitted, not drawn empty. Issue #291.",
  )
  .option(
    "--brand <file>",
    "With --deck: brand file (same shape as .parity/report-brand.json) whose fields override the resolved brand colours, fonts and logo.",
  )
  .option("--no-live-brand", "With --deck: do not fetch prod's home to fill missing brand fields")
  .action(async (runId, opts) => {
    process.exit(
      await reportCommand(runId, {
        brand: opts.brand,
        noLiveBrand: opts.liveBrand === false,
        output: opts.output,
        section: opts.section,
        json: opts.json,
        deck: Boolean(opts.deck),
        out: opts.out,
        lang: opts.lang === "pt" ? "pt" : "en",
        open: Boolean(opts.open),
        planDir: opts.planDir,
      }),
    );
  });

/**
 * `compare` compares a run against a saved *baseline*, not two sites — the
 * name promised the wrong comparison. Canonical form now lives under
 * `baseline diff`, where the data already lives; `compare` stays registered
 * as a deprecated top-level alias. Issue #415.
 */
function buildCompareCommand(name: string, deprecated: boolean): Command {
  return new Command(name)
    .argument("<runId>", "Run ID to compare")
    .requiredOption("--against <name>", "Baseline name to compare against")
    .option("--output <dir>", "Output directory", "./parity-output")
    .description(
      `${deprecated ? "[deprecated: use `parity baseline diff`] " : ""}Compare a run against a baseline`,
    )
    .action((runId, opts) => {
      if (deprecated) deprecatedNotice("compare", "baseline diff");
      process.exit(compareCommand(runId, opts.against, opts.output));
    });
}

program.addCommand(buildCompareCommand("compare", true));

program
  .command("pr")
  .description(
    "CI/CD entry point: compare a PR preview URL against prod and emit a Markdown comment ready to paste into a PR (or write to $GITHUB_STEP_SUMMARY with --github). Internally a thin wrapper around `parity run` with sane PR defaults (preset=ci, mobile-only, purchase-journey). Issue #79.",
  )
  .requiredOption("--prod <url>", "Production URL (source of truth)")
  .requiredOption("--preview <url>", "PR preview URL to compare against prod")
  .option("--github", "Also write the Markdown to $GITHUB_STEP_SUMMARY", false)
  .option("--out <path>", "Write the Markdown comment to this file instead of stdout")
  .option("--preset <name>", "Preset bundle: smoke | ci | full", "ci")
  .option("--output <dir>", "Output directory for runs/<id>/", "./parity-output")
  .action(async (opts) => {
    process.exit(
      await prCommand({
        prod: opts.prod,
        preview: opts.preview,
        github: opts.github,
        out: opts.out,
        preset: opts.preset,
        output: opts.output,
      }),
    );
  });

const cacheTopCommand = program
  .command("cache")
  .option(
    "--routes <path>",
    "routes.json (or its directory) — the fixed route allow-list. Default ./.parity/routes.json when it exists; absent = unscoped, invalid = exit 2. Out-of-scope pages are never discovered, crawled or measured. See docs/scope.md.",
  )
  .description(
    "Cache analysis focused on cand. Crawls N pages (lighter than `vitals`: no screenshots, no vitals, no scroll), groups requests by category, lists MISS-asset opportunities.",
  )
  .option("--prod <url>", "Production URL (optional reference)")
  // Not `.requiredOption()`: `cache` now has a subcommand (`probe`), and
  // commander validates a parent's requiredOptions before it even looks at
  // which subcommand was requested — `parity cache probe --url X` would
  // wrongly demand `--cand` too. Validated by hand in the action instead,
  // which only runs when `cache` itself (no subcommand) is invoked.
  .option("--cand <url>", "Candidate URL (foco)")
  .option(
    "--urls <list-or-file>",
    "Comma-separated paths or .txt file (1/line). Overrides sitemap.",
  )
  .option("--limit <n>", "Max pages to crawl from sitemap", (v) => Number(v), 30)
  .option(
    "--pages <n>",
    "[deprecated] use --limit instead — --pages now always means a list of paths, everywhere in parity. Kept working for one release cycle. Issue #413.",
    (v) => Number(v),
  )
  .option("--viewports <list>", "mobile,desktop", "mobile")
  .option("--concurrency <n>", "Parallel workers (1-8)", (v) => Number(v), 6)
  .option("--cand-only", "Skip prod entirely (faster, no comparison)", false)
  .option("--output <dir>", "Output directory", "./parity-output")
  .option("--open", "Open the HTML report when done", false)
  .action(async (opts) => {
    if (!opts.cand) {
      cacheTopCommand.error("required option '--cand <url>' not specified");
    }
    process.exit(await cacheCommand(opts));
  });

/**
 * "cache-gap" of what? It probes the cache KEY on the candidate worker —
 * no browser — so it lives as `cache probe`, a subcommand of `cache` (the
 * other cache question: is this thing cacheable at all). `cache-gap` stays
 * registered as a deprecated top-level alias. Issue #415.
 */
function buildCacheProbeCommand(name: string, deprecated: boolean): Command {
  return new Command(name)
    .description(
      `${deprecated ? "[deprecated: use `parity cache probe`] " : ""}Find cache GAPS on the candidate worker: which decorations break the edge cache key, which routes never cache, and how big each loader entry is. Repeated-request probe over plain HTTP — no browser.`,
    )
    .requiredOption("--url <url>", "Candidate URL (this command is candidate-only)")
    .option(
      "--limit <n>",
      "Routes for the breadth phase (0 skips the HTML phase)",
      (v) => Number(v),
      20,
    )
    .option(
      "--pages <n>",
      "[deprecated] use --limit instead — --pages now always means a list of paths, everywhere in parity. Kept working for one release cycle. Issue #413.",
      (v) => Number(v),
    )
    .option(
      "--urls <list-or-file>",
      "Comma-separated paths or .txt file (1/line). Overrides sitemap.",
    )
    .option(
      "--samples <n>",
      "Measuring requests per variant, after the settle",
      (v) => Number(v),
      3,
    )
    .option(
      "--settle <ms>",
      "Delay between priming and measuring (covers ctx.waitUntil)",
      (v) => Number(v),
      3000,
    )
    .option("--deep <n>", "Routes carried into the differential phase", (v) => Number(v), 5)
    .option(
      "--decorations <list>",
      "utm,gclid,srsltid,skuId,nonce",
      "utm,gclid,srsltid,skuId,nonce",
    )
    .option("--loaders", "Probe loaders via /deco/invoke (default: on iff --dir given)")
    .option(
      "--dir <path>",
      "Site repo root; reads <dir>/.deco/blocks.gen.json for real loader props",
    )
    .option(
      "--cand-major <n>",
      "Candidate's deco major (7|8); 8 skips the /deco/invoke loader phase. Default: probe /deco/meta",
      (v) => (Number(v) === 8 ? 8 : 7),
    )
    .option("--loader-limit <n>", "Distinct (loader,props) pairs to probe", (v) => Number(v), 25)
    .option("--loader-samples <n>", "Samples per loader, per mode", (v) => Number(v), 8)
    .option(
      "--loader-cache-bytes <n>",
      "Byte cap used for the eviction estimate",
      (v) => Number(v),
      33554432,
    )
    .option("--concurrency <n>", "Parallel workers (1-8)", (v) => Number(v), 4)
    .option(
      "--max-requests <n>",
      "Hard ceiling; aborts and writes a partial report",
      (v) => Number(v),
      1500,
    )
    .option(
      "--routes <path>",
      "routes.json (or its directory) — the fixed route allow-list. Default ./.parity/routes.json when it exists; absent = unscoped, invalid = exit 2. See docs/scope.md.",
    )
    .option("--ua <string>", "Desktop user-agent override")
    .option("--output <dir>", "Output directory", "./parity-output")
    .option("--json", "Print a one-line JSON summary", false)
    .option("--open", "Open the HTML report when done", false)
    .action(async (opts) => {
      if (deprecated) deprecatedNotice("cache-gap", "cache probe");
      process.exit(await cacheGapCommand(opts));
    });
}

cacheTopCommand.addCommand(buildCacheProbeCommand("probe", false));
program.addCommand(buildCacheProbeCommand("cache-gap", true));

program
  .command("loadtest")
  .option(
    "--routes <path>",
    "routes.json (or its directory) — the fixed route allow-list. Default ./.parity/routes.json when it exists; absent = unscoped, invalid = exit 2. Out-of-scope pages are never discovered, crawled or measured. See docs/scope.md.",
  )
  .description(
    "Constant-arrival-rate HTTP load (no browser) over sitemap paths, cycling device UAs so every cache segment is warmed; reports latency, status mix and hit rate per segment, device and path kind",
  )
  .requiredOption("--url <url>", "Base URL to load")
  .option("--paths-from <source>", "Where paths come from when --paths is absent", "sitemap")
  .option(
    "--paths <list-or-file>",
    "Comma-separated paths or .txt file (1/line). Overrides the sitemap.",
  )
  .option("--limit <n>", "Cap the number of distinct paths (0 = all)", (v) => Number(v), 0)
  .option(
    "--rps <n>",
    `Requests per second, constant arrival (max ${MAX_RPS})`,
    (v) => Number(v),
    10,
  )
  .option("--duration <s>", `Seconds of load (max ${MAX_DURATION_SEC})`, (v) => Number(v), 60)
  .option("--devices <list>", "Device UAs to rotate: mobile,tablet,desktop", "mobile,desktop")
  .option("--json", "Print the full result as JSON", false)
  .action(async (opts) => {
    process.exit(await loadtestCommand(opts));
  });

program
  .command("vitals")
  .option(
    "--routes <path>",
    "routes.json (or its directory) — the fixed route allow-list. Default ./.parity/routes.json when it exists; absent = unscoped, invalid = exit 2. Out-of-scope pages are never discovered, crawled or measured. See docs/scope.md.",
  )
  .description(
    "Crawls multiple pages (via sitemap.xml or --urls) and compares Web Vitals prod vs cand on each. HTML output with the top worst/best expanded.",
  )
  .requiredOption("--prod <url>", "Production URL (base)")
  .requiredOption("--cand <url>", "Candidate URL (base)")
  .option(
    "--urls <list-or-file>",
    "Comma-separated paths or .txt file (1/line). Overrides sitemap discovery.",
  )
  .option("--limit <n>", "Max pages discovered from sitemap.xml", (v) => Number(v), 20)
  .option("--viewports <list>", "mobile,desktop", "mobile")
  .option("--concurrency <n>", "Parallel workers (1-8)", (v) => Number(v), 4)
  .option(
    "--runs <n>",
    "Repeat each page's vitals navigation N times and compare against the median (reduces run-to-run jitter false positives). Default 1 (no repeat). Issue #179.",
    (v) => {
      const n = Number(v);
      if (!Number.isInteger(n) || n < 1) throw new InvalidArgumentError("must be an integer >= 1");
      return n;
    },
    1,
  )
  .option(
    "--no-lighthouse",
    "Skip Lighthouse and use the fast warm Playwright collector (unthrottled — NOT comparable to PageSpeed). For fast iteration only. Default: Lighthouse (Slow 4G + 4× CPU) so numbers match PageSpeed. #264.",
  )
  .option(
    "--lighthouse-concurrency <n>",
    "Parallel Lighthouse processes. Low by default (cores/2, capped 2) — Lighthouse measures CPU, so more parallelism inflates the numbers.",
    (v) => Number(v),
  )
  .option(
    "--psi",
    "Read PageSpeed Insights (public API; optional key in env PARITY_PSI_KEY, never logged) instead of local Lighthouse: the numbers the client sees, lab (LCP/CLS/TBT/FCP/SI/TTFB) plus CrUX field data when present. --viewports picks the strategy; --runs takes the median. Both URLs must be public: a localhost --cand is refused. A page PSI cannot read is inconclusive, never a pass. #504.",
  )
  .option(
    "--memory",
    "Also read browser memory per page in report.json (`memory`): JS heap after a forced garbage collection, DOM nodes and event listeners once settled, and their growth after leaving and coming back 3 times in the same document (a likely leak in a client-side router). Median and spread over at least 5 fresh loads (more with --runs); fewer than 2 readings is inconclusive, never zero; two readings differ only when their bands (median ± spread) do not overlap. Ignored with --psi. #1069.",
  )
  .option("--output <dir>", "Output directory", "./parity-output")
  .option("--open", "Open the HTML report when done", false)
  .action(async (opts) => {
    process.exit(await vitalsCommand(opts));
  });

program
  .command("journey")
  .description(
    "CI-friendly: runs only the purchase journey (home → PLP → PDP → shipping → cart → cart shipping → checkout) and compares prod vs cand step by step.",
  )
  .requiredOption("--prod <url>", "Production URL")
  .requiredOption("--cand <url>", "Candidate URL")
  .option("--viewports <list>", "mobile,desktop", "mobile")
  .option("--cep <cep>", "CEP for shipping calc", "01310-100")
  .option("--output <dir>", "Output directory for runs/<id>/", "./parity-output")
  .option("--junit <file>", "Write JUnit XML to this path")
  .option("--github", "Emit GitHub Actions annotations (::error, ::warning) for failures")
  .option("--json", "Emit a one-line JSON status object to stdout (machine-readable)")
  .option("--no-report", "Skip writing report.html / report.json")
  .option("--no-auto-selectors", "Skip LLM-based selector discovery")
  .option(
    "--accept-prod-quirks",
    "Demote prod-side cart-empty journey failures (the session loses the cart between pages) from failed to skipped. The cart-reveal-mode-divergence check still emits critical if prod/cand markup intents differ, so this flag never masks a real regression. See issue #12.",
    false,
  )
  .option("--pt", "Tell the LLM to respond in Brazilian Portuguese. Issue #67.")
  .action(async (opts) => {
    if (opts.pt) {
      const { setLlmLanguage } = await import("./llm/client.ts");
      setLlmLanguage("pt");
    }
    process.exit(await journeyCommand(opts));
  });

program
  .command("benchmark")
  .option(
    "--routes <path>",
    "routes.json (or its directory) — the fixed route allow-list. Default ./.parity/routes.json when it exists; absent = unscoped, invalid = exit 2. Out-of-scope pages are never discovered, crawled or measured. See docs/scope.md.",
  )
  .description(
    [
      "User Navigation Benchmark: warm before/after story for a migration.",
      "Simulates a real journey (home → PLP → scroll/paginate → PDP → switch variant) on",
      "both sites, hovering to prefetch and warming caches first, times each phase, records",
      "a HAR, measures Web Vitals with Lighthouse, and emits ONE self-contained HTML report",
      "(PT/EN toggle) you can share with a client.",
    ].join("\n"),
  )
  .requiredOption("--prod <url>", "Production URL (the 'before')")
  .requiredOption("--cand <url>", "Candidate URL (the 'after')")
  .option("--viewports <list>", "mobile,desktop (pick one or both)", "mobile,desktop")
  .option("--warmup-runs <n>", "Journey passes to warm caches before measuring", "2")
  .option("--measured-runs <n>", "Measured passes per side (median, kills variance)", "3")
  .option("--paginations <n>", "How many times to scroll/paginate the PLP", "3")
  .option(
    "--pagination-cap-ms <n>",
    "How long one scroll waits for new cards; slower loads are truncated to this (#274)",
    "5000",
  )
  .option(
    "--plp <path>",
    "Pin the PLP path (skip auto-discovery), e.g. /roupas — useful to force a clothing category with real color variants",
  )
  .option(
    "--journey <type>",
    "Journey shape: commerce (home→PLP→PDP→variant) | content (home→page A→page B, for blog/custom sites with no PLP/PDP). Auto-detected from the prod home page when omitted. Issue #251.",
  )
  .option(
    "--pages <paths>",
    "Content journey: candidate content pages, comma-separated (e.g. /blog,/sobre). The first two that load on BOTH sites are measured, instead of scraping the home nav. Implies --journey content when --journey is omitted",
  )
  .option("--cep <cep>", "CEP (kept for overlay/region dismissal parity)", "01310-100")
  .option("--output <dir>", "Output directory for runs/<id>/", "./parity-output")
  .option("--no-vitals", "Skip the Lighthouse web-vitals pass (faster iteration)")
  .option("--no-auto-selectors", "Skip LLM-based selector discovery")
  .option("--lang <pt|en>", "Default report language (toggle switches live)", "pt")
  .option("--open", "Open the HTML report when done", false)
  .option("--pt", "Tell the LLM to respond in Brazilian Portuguese. Issue #67.")
  .action(async (opts) => {
    if (opts.pt) {
      const { setLlmLanguage } = await import("./llm/client.ts");
      setLlmLanguage("pt");
    }
    process.exit(await benchmarkCommand(opts));
  });

program
  .command("prompt")
  .argument("<runId>", "Run ID")
  .description("Generate a Markdown prompt of ranked issues ready to paste into any LLM")
  .option("--output <dir>", "Output directory where runs live", "./parity-output")
  .option("--out <file>", "Write to file instead of stdout")
  .option(
    "--min-severity <sev>",
    "Only include issues at or above this severity (critical|high|medium|low)",
    "low",
  )
  .option("--limit <n>", "Cap the number of issues included", (v) => Number(v), 20)
  .action((runId, opts) => {
    process.exit(
      promptCommand(runId, {
        output: opts.output,
        out: opts.out,
        minSeverity: opts.minSeverity,
        limit: opts.limit,
      }),
    );
  });

program
  .command("explain")
  .argument("<runId>", "Run ID")
  .argument("<issueId>", "Issue ID")
  .option("--output <dir>", "Output directory", "./parity-output")
  .option("--pt", "Tell the LLM to respond in Brazilian Portuguese. Issue #67.")
  .description("LLM deep-dive on a specific issue (requires ANTHROPIC_API_KEY)")
  .action(async (runId, issueId, opts) => {
    if (opts.pt) {
      const { setLlmLanguage } = await import("./llm/client.ts");
      setLlmLanguage("pt");
    }
    process.exit(await explainCommand(runId, issueId, opts.output));
  });

program
  .command("summary")
  .argument("<runId>", "Run ID")
  .description(
    "A run's measurement in a few lines, so nobody reads report.json: verdict and score, severity counts, issues per check, the top root causes (id, severity, check, count, one line) and, with --vs, the delta against another run by issue id (fixed / new / persisting; the score delta only between runs of the same score formula). An inconclusive run prints no score and exits 2. Exit 0 summary printed, 2 run not found or inconclusive.",
  )
  .option("--output <dir>", "Output directory", "./parity-output")
  .option("--vs <runId>", "Previous run to compare against")
  .option("--limit <n>", "Top issues to list", (v) => Number.parseInt(v, 10), 10)
  .option("--json", "Emit JSON", false)
  .action((runId, opts) => {
    process.exit(summaryCommand(runId, opts));
  });

program
  .command("css-trace")
  .description(
    "Inspect which CSS rules (from which stylesheets) are affecting a DOM element. Single URL mode lists every matched rule; --prod + --cand mode diffs computed styles between the prod and cand sides.",
  )
  .option("--url <url>", "Single URL to inspect (mutually exclusive with --prod/--cand)")
  .option("--prod <url>", "Production URL (for comparison mode)")
  .option("--cand <url>", "Candidate URL (for comparison mode)")
  .requiredOption(
    "--selector <sel>",
    "CSS selector for the target element (e.g. 'html', '[data-aside]', '.drawer-side')",
  )
  .option(
    "--filter <props>",
    "Comma-separated property names to focus on (e.g. 'scrollbar-gutter,position,width')",
  )
  .option("--viewport <viewport>", "mobile, tablet, or desktop", "desktop")
  .option("--settle <ms>", "Wait this many ms after `load` for hydration", (v) => Number(v), 1500)
  .option("--json", "Output JSON instead of pretty text", false)
  .action(async (opts) => {
    process.exit(
      await cssTraceCommand({
        url: opts.url,
        prod: opts.prod,
        cand: opts.cand,
        selector: opts.selector,
        filter: opts.filter,
        viewport: opts.viewport,
        settleMs: opts.settle,
        json: opts.json,
      }),
    );
  });

program
  .command("css-modules")
  .description(
    'Find CSS Module classes passed as literal strings (`handle("a", "a--half")` instead of `styles["a--half"]`) — they never match the hashed name, so the style is silently dead after a migration. Exit 1 on findings, 2 when nothing was scanned (issue #388).',
  )
  .argument("[dir]", "Source root to scan", "src")
  .option("--json", "Emit one-line JSON instead of human-readable text", false)
  .action((dir, opts) => {
    process.exit(cssModulesCommand({ dir, json: opts.json }));
  });

program
  .command("console")
  .description(
    "Single-page console capture. Boots Playwright on --url, waits for the page to settle, then prints any console errors/warnings + network failures. No LLM, no checks — designed for sub-10s debug loops (issue #31).",
  )
  .requiredOption("--url <url>", "URL to load")
  .option("--viewport <viewport>", "mobile | desktop | tablet", "mobile")
  .option("--wait <ms>", "Extra ms to wait after networkidle so client-side errors land", "2000")
  .option(
    "--filter <types>",
    "Comma-separated subset of error,warning,log,info,debug (default: error,warning)",
  )
  .option("--json", "Emit one-line JSON instead of human-readable text", false)
  .action(async (opts) => {
    process.exit(await consoleCommand(opts));
  });

program
  .command("html")
  .description(
    "Dump page HTML or diff prod vs cand HTML for a section. No LLM, no checks — sub-10s debug loop (issue #31).",
  )
  .option("--url <url>", "Single-side mode: dump HTML of this URL")
  .option("--prod <url>", "Diff mode: prod URL (use together with --cand --diff)")
  .option("--cand <url>", "Diff mode: cand URL (use together with --prod --diff)")
  .option("--selector <sel>", "Narrow output to a CSS selector (outer HTML of first match)")
  .option("--pretty", "Format HTML with prettier", false)
  .option("--diff", "Diff mode (required with --prod/--cand). Prints unified diff", false)
  .option("--viewport <viewport>", "mobile | desktop | tablet", "mobile")
  .option(
    "--wait <ms>",
    "Extra ms after networkidle so SSR/hydration settles",
    (v) => Number(v),
    2000,
  )
  .option(
    "--no-resolve-deferred",
    "Do not resolve deferred (htmx hx-get + intersect/revealed/load) sections; the HTML keeps their placeholders",
  )
  .option(
    "--fresh",
    "Read production live even when the migration keeps a read of the same page younger than 15 minutes. Without it, inside a migration a page of production (source.prodUrl) read cleanly is reused, and stderr and `reused` say from when; a candidate or any other URL is always read.",
    false,
  )
  .option("--json", "Emit one-line JSON instead of pretty text", false)
  .action(async (opts) => {
    process.exit(await htmlCommand(opts));
  });

program
  .command("check")
  .argument("<name>", "check name (kebab-case, e.g. console-errors-baseline)")
  .description(
    "Run a single check against a prod×cand pair on one page. Skips sitemap discovery, the other 13 checks, and the LLM aggregation. Sub-10s loop for verifying a single fix (issue #31). `content-freshness` is the exception: no prod, no browser — it compares the CMS content the candidate serves (/.decofile) with .deco/blocks at --ref in --repo. Run it instead of a deploy or `sync:kv` (issue #484).",
  )
  // Not `requiredOption`: content-freshness has no prod side. Every other
  // check still refuses to run without it (below).
  .option("--prod <url>", "Production URL (base). Required by every check but content-freshness")
  .requiredOption("--cand <url>", "Candidate URL (base)")
  .option("--viewports <list>", "Comma-separated mobile,desktop,tablet", "mobile")
  .option("--page <path>", "Pathname to capture (e.g. /promo-2025)", "/")
  .option("--repo <dir>", "content-freshness: target repo (read via git, never checked out)", ".")
  .option(
    "--ref <ref>",
    "content-freshness: git ref holding the expected .deco/blocks",
    "origin/main",
  )
  .option("--json", "Emit one-line JSON instead of pretty text", false)
  .action(async (name, opts) => {
    if (name === "content-freshness") {
      process.exit(
        await contentFreshnessCommand({
          cand: opts.cand,
          repo: opts.repo,
          ref: opts.ref,
          json: opts.json,
        }),
      );
    }
    if (!opts.prod) {
      console.error(`error: required option '--prod <url>' not specified for check '${name}'`);
      process.exit(2);
    }
    process.exit(
      await checkCommand({
        name,
        prod: opts.prod,
        cand: opts.cand,
        viewports: opts.viewports,
        page: opts.page,
        json: opts.json,
      }),
    );
  });

/** Commander collector for `--prod-cookie`: validates here so a typo exits 2 instead of throwing mid-capture. */
/**
 * `--block-writes`, `--keep-consent`, `--browser-path` (#1242), `--block-tags`, `--consent`: one definition for
 * every command that compares against production, so they read the same on `run`, `heatmap` and `section`.
 */
function captureOption(
  name: "block-writes" | "keep-consent" | "browser-path" | "block-tags" | "consent",
): Option {
  if (name === "block-tags")
    return new Option(
      "--block-tags",
      "Abort the tag manager's container script (gtm.js, Tealium, Adobe) on both sides, so ads, A/B tools and widgets it injects are on neither. The checks of requests to vendors then say `not measured`. With --golden it is taken from the recording.",
    );
  if (name === "consent")
    return new Option(
      "--consent <where:name=value>",
      "Start with the consent already given: cookie:<name>=<value> or storage:<name>=<value> (localStorage), set before any page script, on the compared sites' own hosts only, both sides. The banner is then never clicked. `parity consent-detect` finds it. With --golden it is taken from the recording.",
    ).argParser((v: string) => {
      try {
        return parseConsent(v);
      } catch (err) {
        throw new InvalidArgumentError((err as Error).message);
      }
    });
  if (name === "block-writes")
    return new Option(
      "--block-writes",
      "Stop requests that write (a cart, a newsletter, a beacon) before they leave the browser, on both sides. Reads by POST (GraphQL queries, deco loader invokes, a VTEX shipping simulation) pass; a POST it cannot tell is stopped and named, and then a match is inconclusive. Refuses the flows that exist to write. `run` does not measure the vitals with it. See docs/cli.md.",
    );
  if (name === "keep-consent")
    return new Option(
      "--keep-consent",
      "Never click the cookie banner: keep the consent state the caller set up (a storage state, a cookie). Default: accepted, as always.",
    );
  return new Option(
    "--browser-path <file>",
    "Use this Chromium. Missing or not starting = inconclusive (exit 2); no other browser is launched or downloaded.",
  );
}

function collectCookie(value: string, prev: string[]): string[] {
  if (value.indexOf("=") <= 0) throw new InvalidArgumentError("expected name=value");
  return [...prev, value];
}

/** Commander collector for `--prod-header`/`--cand-header`. The error never echoes the value. */
function collectHeader(value: string, prev: string[]): string[] {
  if (value.indexOf(":") <= 0) throw new InvalidArgumentError('expected "Name: value"');
  return [...prev, value];
}

program
  .command("ab-detect")
  .description(
    "Is prod A/B-testing this component? Opens N fresh sessions, hashes what --selector (or the page) rendered in each, and records experiment signals (cookies/storage keys, variant attributes, A/B SDK globals). Exit 0 = no A/B seen (same structure, no signal differs), 1 = A/B detected or possible (same structure but experiment signals differ between sessions — a behaviour-only test); either way it names the signals to pin with --prod-cookie, 2 = inconclusive.",
  )
  .requiredOption("--url <url>", "Production page URL")
  .option("--sessions <n>", "Fresh sessions to open (min 2)", "3")
  .option("--selector <sel>", "Component to compare across sessions. Without it, the whole page.")
  .option("--viewport <viewport>", "mobile | desktop | tablet", "mobile")
  .option("--wait <ms>", "Extra ms after networkidle so hydration settles", "2000")
  .option("--json", "Emit one-line JSON instead of pretty text", false)
  .action(async (opts) => {
    process.exit(await abDetectCommand(opts));
  });

program
  .command("consent-detect")
  .description(
    "Which cookie or localStorage entry keeps this site's consent banner away? Loads the page with the tag manager blocked, accepts the banner, and proves each entry that changed on fresh visitors: with only it there is no banner, without it there is. Also reads its value after a reject. Exit 0 = proven (the value for --consent), 2 = not, with the reason.",
  )
  .requiredOption("--url <url>", "Page URL")
  .option("--viewport <viewport>", "mobile | desktop | tablet", "desktop")
  .option("--json", "Emit one-line JSON instead of pretty text", false)
  .action(async (opts) => {
    process.exit(await consentDetectCommand(opts));
  });

program
  .command("heatmap")
  .description(
    "Is the candidate PIXEL-IDENTICAL to prod — yes, no, or 'nothing was compared'. Zero tolerance, no LLM, no flag to loosen it: one differing pixel fails. Sweeps mobile→2560px so a broken breakpoint cannot hide at the one size you checked, and captures prod twice first so a page that is not identical to itself reports its own noise floor instead of blaming the candidate. Use `parity section` to find out WHY something differs; use this to decide WHETHER it does. The text starts with same, different, could not judge or error (a page or the browser failed), then what differs per viewport, what was left out of the comparison, and the file with the full result.",
  )
  .option("--prod <url>", "Production URL (the reference). Optional with --golden.")
  .requiredOption("--cand <url>", "Candidate URL")
  .option(
    "--golden <dir>",
    "A --record recording: prod's full-page frame, its repeat (noise floor) and box tree come from it, so only the candidate is loaded (seconds, prod untouched). With --selector, prod's side is cut from that frame by the element's box in the recorded page. Preset viewports only; anything it cannot answer (a selector the recorded page does not place on exactly one element, a literal WxH size, --prod-cookie/--prod-storage-state, a page or viewport it lacks) reads prod live from --prod (or the recording's prod URL) and says so on stderr.",
  )
  .option(
    "--selector <sel>",
    "Compare only this section instead of the whole page. Without it the comparison is full-page. In section mode the element's own box is compared too: an x offset or a width change fails, a move down (what sits above it) and its gaps to its neighbours are named and left.",
  )
  .option(
    "--cand-selector <sel>",
    "Selector on the CANDIDATE side, when the ported component no longer answers to --selector. Defaults to --selector.",
  )
  .option(
    "--prod-storage-state <file>",
    "Playwright storageState (cookies + localStorage) for the production side, to compare pages behind a login. Without it an authenticated page measures the login redirect.",
  )
  .option("--cand-storage-state <file>", "Same, for the candidate side")
  .option(
    "--prod-cookie <name=value>",
    "Cookie set on the production side before navigation; repeatable. Pins prod to one A/B variant (see `parity ab-detect`) so the comparison stops depending on which bucket a fresh context drew.",
    collectCookie,
    [],
  )
  .option(
    "--base <url>",
    "The base branch's preview, for judging a PR. Measures it against prod too and fails only on findings cand has and base does not: a diff main already carried is listed as pre-existing, not blamed on the PR. Prod's own verdict stays on each viewport as `absolute`. A base that cannot be compared makes the verdict inconclusive, never a pass.",
  )
  .option(
    "--viewports <list>",
    "Comma-separated; each entry is a preset (mobile|tablet|desktop) or a literal <width>x<height>, and every entry must be clean for the run to pass. `all` expands to the full sweep (mobile→2560px) — worth it to close a page, too slow to put in a per-component loop, which is why it is not the default.",
    DEFAULT_VIEWPORTS,
  )
  .option("--wait <ms>", "Extra ms after networkidle so hydration settles", "2000")
  .option(
    "--pr <number>",
    "Publish the verdict as a PR comment, with the diff images inline. Reporting only — a failure to publish never changes the verdict or the exit code.",
  )
  .option("--repo <owner/name>", "Repo for --pr. Defaults to whatever `gh` infers from the cwd.")
  .option(
    "--out-dir <dir>",
    "Where to write the screenshots and heatmaps",
    "./parity-output/heatmap",
  )
  .addOption(captureOption("block-writes"))
  .addOption(captureOption("keep-consent"))
  .addOption(captureOption("browser-path"))
  .addOption(captureOption("block-tags"))
  .addOption(captureOption("consent"))
  .option(
    "--fresh",
    "Measure again even when the migration's .parity/measure-cache/ holds this answer. Without it, production's cut of the component from the same recording is reused, and so is a whole viewport whose candidate is a hub preview at the same commit (only for the porter's or fixer's own run; QA and the hub's gate always measure the candidate). Every reused answer says so on stderr and in `reused`, with when it was measured.",
    false,
  )
  .option("--json", "Emit one-line JSON instead of pretty text", false)
  .action(async (opts) => {
    process.exit(
      await heatmapCommand({
        fresh: opts.fresh,
        prod: opts.prod,
        golden: opts.golden,
        cand: opts.cand,
        base: opts.base,
        selector: opts.selector,
        candSelector: opts.candSelector,
        prodStorageState: opts.prodStorageState,
        candStorageState: opts.candStorageState,
        prodCookies: opts.prodCookie,
        viewports: opts.viewports,
        wait: opts.wait,
        pr: opts.pr,
        repo: opts.repo,
        outDir: opts.outDir,
        json: opts.json,
        capture: captureOptionsOf(opts),
      }),
    );
  });

program
  .command("section")
  .description(
    "Focused prod×cand comparison of one section: HTML diff + screenshot + computed-styles diff, plus an opt-in numeric box-tree diff (--box-tree). No flags = all 3 facets. Designed for the 'in DOM but invisible' debug loop (issue #31).",
  )
  .option(
    "--prod <url>",
    "Production URL (base, e.g. https://www.example.com). Required unless --task.",
  )
  .option(
    "--cand <url>",
    "Candidate URL (base, e.g. https://example.deco-cx.workers.dev). Required unless --task; with --task, pass it to point at a local build.",
  )
  .option("--selector <sel>", "CSS selector for the section to compare. Required unless --task.")
  .option(
    "--golden <dir>",
    "A --record recording: prod's HTML facet (--output-html) is read from the recorded page, so prod is not loaded. Styles, screenshot, box tree, css-source and --prompt read geometry, which a recording does not hold: asking for any of them (no facet flag = all of them) reads prod live from --prod (or the recording's prod URL) and says so on stderr. With it, --prod is optional.",
  )
  .option(
    "--task <dir>",
    "A cockpit task dir (.parity/tasks/<id>): takes the page, the prod/cand pair and the exact frame size the reviewer saw. Explicit flags override it.",
  )
  .option(
    "--cand-selector <sel>",
    "CSS selector on the CANDIDATE side, when the ported component no longer matches --selector (VTEX IO class names → hashed CSS Modules, data-fs-* attributes, …). Defaults to --selector.",
  )
  .option(
    "--output-html",
    "Include the HTML diff facet (default: on if no facet flag passed)",
    false,
  )
  .option("--screenshot", "Include the screenshot facet (locator screenshot per side)", false)
  .option("--computed-styles", "Include the computed-styles diff facet", false)
  .option(
    "--heatmap",
    "Run pixelmatch on the two screenshots and analyze diff regions (bounding box + hotspots). Implies --screenshot.",
    false,
  )
  .option(
    "--box-tree",
    "Walk the selector's whole subtree on both sides and report numeric box deltas, biggest first (`margin-top: 32px → 24px  -8`). Deterministic, no LLM — this is the answer to 'everything is a little off', which a pixelmatch percentage and a vision paragraph cannot give.",
    false,
  )
  .option(
    "--css-source",
    "For each divergent computed-style property, resolve which CSS rule (stylesheet + selector) produced it via CDP. Useful when the LLM needs to know which file to edit.",
    false,
  )
  .option(
    "--prompt",
    "Emit an LLM-ready bundle: <prefix>-bundle.json (machine-readable) + <prefix>-prompt.md (opinionated Markdown with embedded images). Implies all signals.",
    false,
  )
  .option(
    "--llm-summary",
    "After building the bundle, invoke Claude (needs ANTHROPIC_API_KEY) and print a 1-paragraph 'what I understood' summary. Does NOT generate a patch. Implies --prompt.",
    false,
  )
  .option(
    "--all",
    "Turn on every diagnostic facet at once (html + screenshot + computed-styles + heatmap + css-source + prompt + llm-summary) — the pixel-perfect debug shortcut formerly known as `parity fix`. Issue #415.",
    false,
  )
  .option(
    "--no-llm",
    "With --all, skip the LLM call (still writes the markdown bundle). Use when offline or to avoid API costs.",
  )
  .option(
    "--prod-storage-state <file>",
    "Playwright storageState (cookies + localStorage) for the production side, to compare pages behind a login. Without it an authenticated page measures the login redirect.",
  )
  .option("--cand-storage-state <file>", "Same, for the candidate side")
  .option(
    "--prod-cookie <name=value>",
    "Cookie set on the production side before navigation; repeatable. Pins prod to one A/B variant (see `parity ab-detect`) so the comparison stops depending on which bucket a fresh context drew.",
    collectCookie,
    [],
  )
  .option("--viewport <viewport>", "mobile | desktop | tablet", "mobile")
  .option("--wait <ms>", "Extra ms after networkidle so hydration settles", "2000")
  .option("--out-dir <dir>", "Where to write the screenshots", "./parity-output/sections")
  .option(
    "--plan-dir <dir>",
    "Run dir holding migration-plan.json. Its component rows are the only place the prod-side spelling of a component (`site/sections/Hero/HeroBannerV2.tsx`) and the cand-side one (`HeroSlideshow`) are written down together, so reading it lets the label pass pair nodes whose markup does not agree. Without it, unlabelled nodes fall back to the structural path.",
  )
  .addOption(captureOption("block-writes"))
  .addOption(captureOption("keep-consent"))
  .addOption(captureOption("browser-path"))
  .addOption(captureOption("block-tags"))
  .addOption(captureOption("consent"))
  .option("--json", "Emit one-line JSON instead of pretty text", false)
  .action(async (opts, cmd) => {
    let fromTask: ReturnType<typeof sectionArgsFromTask> | null = null;
    if (opts.task) {
      try {
        fromTask = sectionArgsFromTask(opts.task);
      } catch (err) {
        console.error((err as Error).message);
        process.exit(2);
      }
    }
    const pick = <T>(flag: T | undefined, task: T | undefined) => flag ?? task;
    const prod = pick(opts.prod, fromTask?.prod);
    const cand = pick(opts.cand, fromTask?.cand);
    const selector = pick(opts.selector, fromTask?.selector);
    if ((!prod && !opts.golden) || !cand || !selector) {
      console.error("section needs --prod (or --golden), --cand and --selector (or --task <dir>)");
      process.exit(2);
    }
    // The task's device wins over the flag's DEFAULT, never over a flag you typed.
    const viewportTyped = cmd.getOptionValueSource("viewport") === "cli";
    process.exit(
      await sectionCommand({
        planDir: opts.planDir,
        prod,
        golden: opts.golden,
        cand,
        selector,
        candSelector: pick(opts.candSelector, fromTask?.candSelector),
        prodStorageState: opts.prodStorageState,
        candStorageState: opts.candStorageState,
        prodCookies: opts.prodCookie,
        ...(fromTask?.viewportSize && !viewportTyped
          ? { viewportSize: fromTask.viewportSize }
          : {}),
        outputHtml: opts.all ? true : opts.outputHtml,
        screenshot: opts.all ? true : opts.screenshot,
        computedStyles: opts.all ? true : opts.computedStyles,
        boxTree: opts.all ? true : opts.boxTree,
        heatmap: opts.all ? true : opts.heatmap,
        cssSource: opts.all ? true : opts.cssSource,
        prompt: opts.all ? true : opts.prompt,
        llmSummary: opts.all ? Boolean(opts.llm) : opts.llmSummary,
        viewport: viewportTyped || !fromTask ? opts.viewport : fromTask.viewport,
        wait: opts.wait,
        outDir: opts.outDir,
        json: opts.json,
        capture: captureOptionsOf(opts),
      }),
    );
  });

program
  .command("scenarios")
  .description(
    "List the environment scenarios a run can be asked for (slow network, low power, in-app browsers, return visit, keyboard, accessibility tree) and the device-only ones that are a guided checklist. --md prints the docs table (docs/scenarios.md).",
  )
  .option("--md", "Print the Markdown table (the source of docs/scenarios.md)", false)
  .option("--json", "Emit JSON", false)
  .action((opts) => {
    process.exit(scenariosCommand(opts));
  });

program
  .command("ios")
  .description(
    "Render in REAL Mobile Safari (Xcode iOS Simulator) — one page (--url) or prod × cand (--prod/--cand, or --task <dir>) with a pixel diff. --selector scrolls the element into view first. Boots the Simulator if needed and shuts down what it booted; exit 2 when Xcode is missing (nothing measured).",
  )
  .option("--url <url>", "One page to render")
  .option("--prod <url>", "Production page URL")
  .option(
    "--cand <url>",
    "Candidate page URL (a local preview works: the Simulator reaches the Mac's localhost)",
  )
  .option("--selector <sel>", "Element to scroll into view (prod side, or the only side)")
  .option("--cand-selector <sel>", "Element on the candidate side, when it differs")
  .option("--task <dir>", "A cockpit task dir: takes the page and the prod/cand pair from it")
  .option("--device <name>", "Simulator device", "iPhone 17")
  .option("--wait <ms>", "Wait after opening each page", "12000")
  .option("--out-dir <dir>", "Where the screenshots go", "./parity-output/ios")
  .option("--json", "Emit one-line JSON", false)
  .action(async (opts) => {
    process.exit(await iosCommand(opts));
  });

program
  .command("nav-modes")
  .description(
    "How links navigate on a live site: for each page of the plan in scope with no recorded `navigation`, click a real link to it and say whether the document was loaded again (`reload`) or the page changed in place (`spa`). A route it could not measure takes the mode of the other measured pages of its kind, or stays unmeasured, always with why. Exit 2 when no route got a mode.",
  )
  .requiredOption("--url <url>", "The site to click on (production)")
  .option("--dir <dir>", "The migration's .parity directory (its plan and routes.json)", ".parity")
  .option("--only <paths>", "Comma-separated plan paths to measure (default: every undecided one)")
  .option("--viewport <viewport>", "mobile | tablet | desktop", "desktop")
  .option("--json", "Emit one-line JSON", false)
  .action(async (opts) => {
    process.exit(await navModesCommand(opts));
  });

program
  .command("pair")
  .description(
    "Given one element on one side, find the same element on the other side — the cockpit's click-to-pair, from the CLI. Prints a reload-stable selector for both, the match method (text/image/position) and both boxes. Exit 2 on no match or an ambiguous one; pass the pair to `parity section --selector … --cand-selector …`.",
  )
  .requiredOption("--prod <url>", "Production page URL")
  .requiredOption("--cand <url>", "Candidate page URL")
  .requiredOption("--selector <sel>", "The element you have, on --side")
  .option("--side <side>", "Which side --selector is on: prod | cand", "cand")
  .option("--viewport <viewport>", "mobile | tablet | desktop", "desktop")
  .option("--wait <ms>", "Extra ms after load so hydration settles", "1500")
  .option("--json", "Emit one-line JSON", false)
  .action(async (opts) => {
    if (opts.side !== "prod" && opts.side !== "cand") {
      console.error("--side must be prod or cand");
      process.exit(2);
    }
    process.exit(await pairCommand(opts));
  });

program
  .command("cockpit")
  .description(
    "Serve the migration on a local page: the same React app as `parity hub`, with the writes on (component status and as-is / upgrade decisions, headless tasks, settings, PRs). Loopback only. The pre-React page (per-page board, worksheet, bench deltas, run verdict) stays at /legacy.",
  )
  .option(
    "--dir <dir>",
    "Directory holding migration-plan.json + migration.json (default: the target repo's .parity/)",
    ".parity",
  )
  .option("--output <dir>", "Directory holding runs/", "./parity-output")
  .option("--bench-dir <dir>", "Directory holding bench-*.json", "./parity-output/bench")
  .option("--prod <url>", "Production URL, to show the side-by-side panes")
  .option("--cand <url>", "Candidate URL, to show the side-by-side panes")
  .option("--port <port>", "Port to bind (default: an open one)")
  .option(
    "--host <host>",
    "Interface to bind. Loopback only (127.0.0.1, localhost, ::1): the server is unauthenticated and its writes start agents in the repo; anything else is refused. Use `parity hub` to reach a run from elsewhere.",
    "127.0.0.1",
  )
  .option("--no-open", "Do not open a browser")
  .action(async (opts) => {
    process.exit(
      await cockpitCommand({
        dir: opts.dir,
        output: opts.output,
        benchDir: opts.benchDir,
        prodUrl: opts.prod,
        candUrl: opts.cand,
        port: opts.port,
        host: opts.host,
        open: opts.open,
      }),
    );
  });

program
  .command("hub")
  .description(
    "Serve the running migration to a phone and to MCP clients: run state (an alert when the loop stopped), agents, live events, rounds, hunter findings, the queue, parked questions you can answer, and owner tasks you can send (appended to inbox.jsonl). The cockpit app at / (the lite page at /lite) and a Streamable HTTP MCP endpoint at /mcp whose RUN_OVERVIEW tool opens the same page as an MCP App (ui://parity/hub). With the admin token (or as an admin signed in) it also launches, starts and pauses migrations; without it, read-only except the inbox and answers. A non-loopback --host requires a token.",
  )
  .option(
    "--dir <dir>",
    "A target repo's .parity/ directory; repeat for several migrations (`name=path` names one). Default: .parity when there is no --config",
    (v: string, prev: string[]) => [...prev, v],
    [] as string[],
  )
  .option("--config <file>", "JSON list of migrations, local ({id,name,dir}) or another hub ({id,name,url,token}); `orgId` is the owner when people sign in. Default: ~/.config/parity/hub.json when no --dir is given")
  .option("--output <dir>", "Directory holding runs/ (default: <dir>/parity-output)")
  .option("--host <host>", "Interface to bind. Anything but loopback requires --token.", "127.0.0.1")
  .option("--port <port>", "Port to bind", "4400")
  .option("--token <token>", "Shared secret (or PARITY_HUB_TOKEN). Web: ?token= once, then a cookie. MCP: Authorization: Bearer.")
  .option("--admin-token <token>", "Second secret that allows LAUNCHING a migration from the wizard (or PARITY_HUB_ADMIN_TOKEN). Unset: only the browser that opens the one-time address printed on 127.0.0.1 can launch. Must differ from --token.")
  .option("--trust-access", "Behind Cloudflare Access: accept a valid Cf-Access-Jwt-Assertion instead of the token for the web app and /mcp (never for launching). Needs --access-team and --access-aud.")
  .option("--access-team <team>", "Access team name, <team>.cloudflareaccess.com (or PARITY_ACCESS_TEAM)")
  .option("--access-aud <aud>", "AUD tag of the Access application (or PARITY_ACCESS_AUD)")
  .option("--launch-root <dir>", "Where launched migrations are created (default ~/migrations)")
  .option("--prod <url>", "Production URL for the side-by-side panes (default: migration.json source.prodUrl)")
  .option("--cand <url>", "Candidate URL for the side-by-side panes. The panes proxy only the prod and candidate hosts.")
  .option("--notify-url <url>", "Incoming webhook (Slack, Google Chat, Discord…) told about each new parked question and each run that stops, so the owner hears without opening the hub (or PARITY_HUB_NOTIFY_URL)")
  .option("--public-url <url>", "The hub's public address, linked from each notification (or PARITY_HUB_PUBLIC_URL)")
  .option("--sign-in-org <id>", "People sign in with deco Studio, and only members of this organization (its Studio id, not the slug; several: comma-separated) get in, each to its own migrations (`orgId` in the config file) (or PARITY_HUB_SIGN_IN_ORG). The hub token and the admin token stop working, and the side by side needs --compare-url. Off loopback it needs an https --public-url. See docs/hub.md")
  .option("--admins <list>", "With --sign-in-org: who may change things, as comma-separated Studio user ids or verified emails (or PARITY_HUB_ADMINS). Everyone else in the organization only reads")
  .option("--studio-url <url>", "With --sign-in-org: the Studio to sign in with (or PARITY_HUB_STUDIO_URL; default https://studio.decocms.com)")
  .option("--subscription-org <id>", "With --sign-in-org: the one organization of the list that is the hub's own operator and may add a Claude subscription (`claude setup-token`) besides API keys (or PARITY_HUB_SUBSCRIPTION_ORG; set the variable, not only this flag, when `parity loop` also runs in a terminal: it reads only the variable). Every other organization uses API keys only")
  .option("--compare-url <url>", "With --sign-in-org: an origin used only for the compared sites, on another hostname than the hub's, e.g. https://compare.example.net or, one host per migration (required with several organizations), https://*.compare.example.net; on this machine http://*.localhost:4400 (or PARITY_HUB_COMPARE_URL). Without it the side by side and the previews stay off")
  .option("--include-archived", "List the migrations marked \"archived\": true in the config too (default: counted on the home, not listed, never read)")
  .action(async (opts) => {
    process.exit(
      await hubCommand({
        notifyUrl: opts.notifyUrl,
        publicUrl: opts.publicUrl,
        includeArchived: opts.includeArchived,
        signInOrg: opts.signInOrg,
        admins: opts.admins,
        studioUrl: opts.studioUrl,
        compareUrl: opts.compareUrl,
        subscriptionOrg: opts.subscriptionOrg,
        dir: opts.dir,
        config: opts.config,
        output: opts.output,
        host: opts.host,
        port: opts.port,
        token: opts.token,
        prod: opts.prod,
        cand: opts.cand,
        adminToken: opts.adminToken,
        launchRoot: opts.launchRoot,
        trustAccess: opts.trustAccess,
        accessTeam: opts.accessTeam,
        accessAud: opts.accessAud,
      }),
    );
  });

program
  .command("mcp")
  .description(
    "Expose the migration over MCP on stdio: state, plan status, the per-page board, a page worksheet, saved run verdicts, and (with --allow-writes) the status/provenance/touch verbs. Thin wrappers over what the CLI already computes — no second brain. This is a server, not a UI: rendering a board is a job for whatever host consumes MCP, and keeping the lane rules here is what stops a second implementation of them drifting somewhere else.",
  )
  .option(
    "--dir <dir>",
    "Directory holding migration-plan.json + migration.json (default: the target repo's .parity/)",
    ".parity",
  )
  .option("--output <dir>", "Directory holding runs/", "./parity-output")
  .option(
    "--cand-url <url>",
    "Candidate base URL, so worksheets and boards can build runnable commands",
  )
  .option(
    "--allow-writes",
    "Let the mutating tools run. Off by default: an MCP client can call anything the server lists, and the plan is committed state.",
    false,
  )
  .option(
    "--design-remote",
    "Read the DESIGN_* tools from the hosted figma-file MCP (PARITY_FIGMA_MCP_URL / _TOKEN, file id from PARITY_FIGMA_FILE) instead of .parity/design/source.fig",
    false,
  )
  .action(async (opts) => {
    process.exit(
      await mcpCommand({
        dir: opts.dir,
        output: opts.output,
        candUrl: opts.candUrl,
        allowWrites: opts.allowWrites,
        designRemote: opts.designRemote,
      }),
    );
  });

program
  .command("routes")
  .description(
    "The fixed route allow-list of a migration (.parity/routes.json, PRODUCTION paths). When the file exists, every command, check and agent follows only it; without it nothing is scoped. Invalid file or empty allow = exit 2 everywhere, never 'unscoped' and never 'nothing allowed'. Every edit logs a routes-changed event. See docs/scope.md.",
  )
  .addCommand(
    new Command("show")
      .description("Print the list; --preview adds which plan pages and already-seen routes fall in and out")
      .option("--dir <path>", "The migration's .parity directory", ".parity")
      .option("--preview", "Show what the list keeps and drops", false)
      .option("--json", "Emit one-line JSON", false)
      .action((opts) => {
        process.exit(routesShowCommand({ dir: opts.dir, preview: opts.preview, json: opts.json }));
      }),
  )
  .addCommand(
    new Command("set")
      .description("Replace the list. /x is exactly /x, /x/** is /x and everything under it, * is one segment; deny beats allow")
      .requiredOption("--allow <patterns>", "Comma-separated allow patterns (never empty)")
      .option("--deny <patterns>", "Comma-separated deny patterns")
      .option("--dir <path>", "The migration's .parity directory", ".parity")
      .option("--by <who>", "Recorded in routes-changed (default: $PARITY_AGENT or cli)")
      .action((opts) => {
        process.exit(routesSetCommand({ dir: opts.dir, allow: opts.allow, deny: opts.deny, by: opts.by }));
      }),
  )
  .addCommand(
    new Command("add")
      .description("Add one pattern to allow (or to deny with --deny); creates routes.json when absent")
      .argument("<pattern>")
      .option("--deny", "Add to deny instead of allow", false)
      .option("--dir <path>", "The migration's .parity directory", ".parity")
      .option("--by <who>", "Recorded in routes-changed")
      .action((pattern, opts) => {
        process.exit(routesAddCommand({ dir: opts.dir, pattern, asDeny: opts.deny, by: opts.by }));
      }),
  )
  .addCommand(
    new Command("remove")
      .description("Remove one pattern. Refused for a pattern not in the list and for the last allow entry (delete the file to run unscoped)")
      .argument("<pattern>")
      .option("--dir <path>", "The migration's .parity directory", ".parity")
      .option("--by <who>", "Recorded in routes-changed")
      .action((pattern, opts) => {
        process.exit(routesRemoveCommand({ dir: opts.dir, pattern, by: opts.by }));
      }),
  );

const capabilities = program
  .command("capabilities")
  .description(
    "What this migration turns on and off (.parity/capabilities.json): purchase-journey, catalog, cms-content, login, perf, browser-sweep. Without the file the defaults come from siteProfile and the intake (a content site starts without purchase-journey, catalog and login). An invalid file or an unknown capability is exit 2, never 'all on'. Every edit logs a capabilities-changed event. `run`, `e2e`, `sweep`, `check` and `readiness` obey it and report what is off as excluded, never as a pass; the hub's dispatch refuses an agent that is off; the plugin's does not read it yet. See docs/capabilities.md.",
  )
  // Without this the parent takes a subcommand's --dir and the edit lands in ./.parity instead.
  .enablePositionalOptions()
  // A mistyped subcommand is an argument to the default action, which would print the state and exit 0.
  .allowExcessArguments(false)
  .option("--dir <path>", "The migration's .parity directory", ".parity")
  .option("--json", "Emit one-line JSON, with the checks and agents each capability owns", false)
  .action((opts) => process.exit(capabilitiesShowCommand(opts)));
const capabilitiesEdit = (cmd: Command) =>
  cmd
    .option("--reason <why>", "Shown wherever the capability is reported as excluded (required to turn one off)")
    // No default here: it would hide a --dir given before the subcommand, and the edit would land in ./.parity.
    .option("--dir <path>", "The migration's .parity directory (default: .parity)")
    .option("--by <who>", "Recorded in capabilities-changed (default: $PARITY_AGENT or cli)");
const capabilitiesEditOpts = (opts: { dir?: string; reason?: string; by?: string }) => ({
  ...opts,
  dir: opts.dir ?? capabilities.opts<{ dir: string }>().dir,
});
capabilities.addCommand(
  capabilitiesEdit(new Command("enable").description("Turn capabilities on").argument("<capability...>")).action((ids, opts) =>
    process.exit(capabilitiesToggleCommand(ids, true, capabilitiesEditOpts(opts))),
  ),
);
capabilities.addCommand(
  capabilitiesEdit(new Command("disable").description("Turn capabilities off; needs --reason").argument("<capability...>")).action(
    (ids, opts) => process.exit(capabilitiesToggleCommand(ids, false, capabilitiesEditOpts(opts))),
  ),
);
capabilities.addCommand(
  capabilitiesEdit(
    new Command("set").description("Decide all of them at once: the named ones on, every other one off").argument("<capability...>"),
  ).action((ids, opts) => process.exit(capabilitiesSetCommand(ids, capabilitiesEditOpts(opts)))),
);

program
  .command("coverage")
  .description(
    "How much of the migration surface any run compared: plan pages, site-index routes and plan components, each covered (both sides, every viewport, in one run), partial or unseen. Lists what was never compared — the next work queue. Exits 0 all covered, 1 something partial/unseen, 2 no inventory (nothing to compare, never 100%).",
  )
  .option("--dir <path>", "The migration's .parity directory", ".parity")
  .option("--output <path>", "Parity output dir holding runs/ (default: <dir>/parity-output)")
  .option("--json", "Emit one-line JSON", false)
  .action((opts) => {
    process.exit(coverageCommand({ dir: opts.dir, output: opts.output, json: opts.json }));
  })
  .addCommand(
    new Command("waive")
      .description(
        "Owner decision: an uncovered plan page stops blocking go-live (readiness `coverage`), with a written reason. Recorded as a `decision` event plus a `state.decisions` entry (`surface: \"coverage\"`). The page is listed as waived, never as covered. An agent passes --delegated (or runs with PARITY_AGENT set) and is refused unless the run contract has `autonomy.decisions: \"delegated\"`.",
      )
      .argument("<path>", "The plan page's path, as listed by `parity coverage`")
      .requiredOption("--reason <why>", "Why this page does not need a both-sides comparison before go-live")
      .option("--delegated", "Waived by an agent under the run contract (recorded `delegated: true`)", false)
      .option("--dir <path>", "The migration's .parity directory", ".parity")
      .action((path, opts) => {
        process.exit(waiveCommand({ dir: opts.dir, path, reason: opts.reason, delegated: opts.delegated }));
      }),
  );

program
  .command("readiness")
  .description(
    "Is this migration ready to go live? Judged from files on disk, never from an agent's word: score vs parity.target, open high/critical cards, login and checkout-to-Pix on the candidate, components verified identical, site index and legacy decisions, qa-sweep, perf regressions, parked questions, source drift. An item never measured is `unknown`, which is not a pass. Exits 0 ready, 1 something fails, 2 nothing fails but an item could not be judged. With no migration.json and a qa.json written by `parity qa init`, it judges standalone QA instead: the profile decides which items apply, the ones it turns off are listed as excluded with their reason (never counted as a pass), only runs of the prod and candidate in qa.json are read, from whichever of <dir>/parity-output and the parity-output next to <dir> holds the newest of them. An invalid qa.json is reported (exit 2), never skipped.",
  )
  .option("--dir <path>", "The migration's (or standalone QA's) .parity directory", ".parity")
  .option("--output <path>", "Parity output dir holding runs/ (default: <dir>/parity-output; standalone QA also looks at the parity-output next to <dir>)")
  .option("--min-identical <pct>", "Share of in-use components that must be measured identical", "90")
  .option("--milestone <id>", "Judge only a milestone's pages and flows (see `parity milestones`); site-wide items stay and are marked")
  .option("--cutover", "Also judge the checklist's `cutover` items, which can only be verified while the site switches over. The gate for calling a migration done; without it they are shown and do not count. Go-live notes left in migration.json, or one that cannot be read, keep the item unknown (exit 2) until every note is moved and the key deleted; with nothing noted anywhere, a note (`cutoverNote` in --json) says so. See docs/qa-checklist.md", false)
  .option("--json", "Emit one-line JSON", false)
  .action((opts) => {
    process.exit(
      readinessCommand({ dir: opts.dir, output: opts.output, minIdentical: Number(opts.minIdentical), json: opts.json, milestone: opts.milestone, cutover: opts.cutover }),
    );
  });

program
  .command("doctor")
  .description(
    "Is the migration's data where it belongs? Lists top-level migration.json keys and .parity entries that are not in the layout registry (src/migrate/state-layout.ts) with the place the data belongs when there is one: a scopePages key (routes.json), an intake copy beside intake.json, round0..N keys (rounds/), migration-plan.local.json, loose golden-* dirs and .pid/.log files. attic/ is ignored. Exits 0 clean, 1 something outside the registry, 2 no migration.json to check -- never 0 on nothing checked.",
  )
  .option("--dir <path>", "The migration's .parity directory", ".parity")
  .option("--json", "Emit one-line JSON", false)
  .option(
    "--plugin",
    "Instead, check the local plugin install: copies under ~/.claude/plugins/cache/parity/parity/<version> other than the loaded one, and agents in them that pin a dated model id. Exit 0 clean, 1 warnings.",
  )
  .action((opts) => {
    if (opts.plugin) process.exit(pluginDoctorCommand({ json: opts.json }));
    process.exit(doctorCommand({ dir: opts.dir, json: opts.json }));
  });

program
  .command("golden")
  .description(
    "The ONE current prod recording, .parity/golden/. `replace <recording>` moves a finished `run --record` dir in, deletes the previous golden, points state.golden at it and logs a golden-replaced event. Old recordings are not kept.",
  )
  .addCommand(
    new Command("replace")
      .argument("<recording>", "A finished `parity run --record <dir>` directory (moved, not copied)")
      .option("--dir <path>", "The migration's .parity directory", ".parity")
      .option("--score <n>", "The run's score the replacement was made at (stored in the event)")
      .option("--json", "Emit one-line JSON", false)
      .action((recording, opts) => {
        process.exit(
          goldenReplaceCommand({ dir: opts.dir, from: recording, score: opts.score === undefined ? undefined : Number(opts.score), json: opts.json }),
        );
      }),
  )
  .addCommand(
    new Command("measure")
      .description(
        "Compare a recording's two loads of production with each other, offline, and write prod-varies.json into it: what the store has against itself, which a run with --golden then sets aside. The hub runs it after each recording. Exit 0 measured, 2 no readable recording.",
      )
      .argument("<recording>", "A `run --record` directory recorded with production on both sides")
      .requiredOption("--out-dir <dir>", "Scratch folder for the diff images")
      .option("--ab <json>", "What `parity ab-detect` said of production, to name the variant kept")
      .action(async (recording, opts) => {
        process.exit(await goldenMeasureCommand({ at: recording, outDir: opts.outDir, ab: opts.ab }));
      }),
  );

program
  .command("state")
  .description("Read and write migration data at its one home. `get <name>` returns ONE registered migration.json key or file, never the whole state; `set` / `merge` are the only way to write migration.json (registered keys only, atomic).")
  .addCommand(
    new Command("get")
      .description(
        "Print one registered migration.json key (or intake.json, events.jsonl, rounds/handover.md). migration.json is ~200 KB on a real run: read the key you need, not the file. events.jsonl is filtered: --type, --since, --limit (default 50, max 500). An unregistered name exits 2 with the place that data lives. A key that is not set prints null and says so on stderr.",
      )
      .argument("<name>", "A migration.json key (phase, source, queue, ...), intake.json or events.jsonl")
      .option("--dir <path>", "The migration's .parity directory", ".parity")
      .option("--type <types>", "events.jsonl only: comma-separated event types")
      .option("--since <iso|duration>", "events.jsonl only: ISO time or 90m / 6h / 2d back from now")
      .option("--limit <n>", "events.jsonl only: newest N events after filtering", (v) => Number(v))
      .option("--json", "One-line JSON", false)
      .action((name, opts) => {
        process.exit(
          stateGetCommand({ dir: opts.dir, name, json: opts.json, type: opts.type, since: opts.since, limit: opts.limit }),
        );
      }),
  )
  .addCommand(
    new Command("set")
      .description("Replace ONE registered migration.json key. Refuses an unregistered key (with its home), a pointer key that grows sub-keys, and a rewrite of source.snapshot. Atomic; logs state-set {key}.")
      .argument("<key>", "A registered migration.json key")
      .option("--json <value>", "The value, as JSON text")
      .option("--file <path>", "Read the JSON from a file, or - for stdin")
      .option("--dir <path>", "The migration's .parity directory", ".parity")
      .option("--init", "Create .parity/ and an empty state when there is none (the first write)", false)
      .action((key, opts) => {
        process.exit(stateSetCommand({ dir: opts.dir, key, json: opts.json, file: opts.file, init: opts.init }));
      }),
  )
  .addCommand(
    new Command("merge")
      .description("Shallow-merge an object into one registered key (<key> given), or apply an object of registered keys in ONE write (no <key>). Scalars replace, objects merge, a LIST is refused (it would drop the older entries): use `append`.")
      .argument("[key]", "A registered key whose object value is merged into; omit to pass {key: value, ...}")
      .option("--json <value>", "The object, as JSON text")
      .option("--file <path>", "Read the JSON from a file, or - for stdin")
      .option("--dir <path>", "The migration's .parity directory", ".parity")
      .option("--init", "Create .parity/ and an empty state when there is none (the first write)", false)
      .action((key, opts) => {
        process.exit(stateSetCommand({ dir: opts.dir, key, json: opts.json, file: opts.file, merge: true, init: opts.init }));
      }),
  )
  .addCommand(
    new Command("append")
      .description("Add items to a list key (queue, decisions) and keep every entry already there; with no <key>, an object of {key: [items]} in one write.")
      .argument("[key]", "A registered list key; omit to pass {key: [items], ...}")
      .option("--json <value>", "One item, a list of items, or (no <key>) an object of lists, as JSON text")
      .option("--file <path>", "Read the JSON from a file, or - for stdin")
      .option("--dir <path>", "The migration's .parity directory", ".parity")
      .option("--init", "Create .parity/ and an empty state when there is none", false)
      .action((key, opts) => {
        process.exit(stateSetCommand({ dir: opts.dir, key, json: opts.json, file: opts.file, append: true, init: opts.init }));
      }),
  );

program
  .command("deps")
  .description(
    "Are @tanstack/react-router and @tanstack/react-start at least the versions the installed @decocms/tanstack is built against? The deco packages float (^8.4) while templates pin TanStack exactly; the build passes and every page 500s at runtime. Run after an install, in the target. Exits 0 aligned, 1 drift (prints the `bun add` fix), 2 cannot tell.",
  )
  .option("--dir <path>", "The target checkout", ".")
  .option("--json", "Emit one-line JSON", false)
  .action((opts) => {
    process.exit(depsCommand({ dir: opts.dir, json: opts.json }));
  });

program
  .command("milestones")
  .description(
    "What the owner wants shipped first: the milestones (state.milestones, else intake scope.milestones, else the default purchase journey: home, plp, pdp, cart, checkout + the purchase-journey and checkout flows), resolved to the plan's page paths. Entries that match no plan page are listed as `missing` (e.g. a checkout the crawl cannot reach), never dropped.",
  )
  .option("--dir <path>", "The migration's .parity directory", ".parity")
  .option("--json", "Emit one-line JSON", false)
  .action((opts) => {
    process.exit(milestonesCommand({ dir: opts.dir, json: opts.json }));
  });

program
  .command("drift")
  .description(
    "How far has the SOURCE repo moved since the migration was cut (or last reconciled)? Reads source.repo and reconciledTo.sha ?? snapshot.sha from .parity/migration.json (flags override), fetches, and reports the commits and changed files since, grouped by path, with `.deco/` excluded. Read-only: never writes the state file. Exits 0 no drift, 1 drift, 2 could not tell (no base, not a git repo, unknown base, no upstream, fetch failed) -- never 0 on a git failure.",
  )
  .option(
    "--source <path>",
    "Local clone of the source repo (default: source.repo from the state file)",
  )
  .option("--base <sha>", "Commit to measure from (default: reconciledTo.sha, else snapshot.sha)")
  .option("--state <path>", "Migration state file", ".parity/migration.json")
  .option("--head <ref>", "Ref to measure to", "@{upstream}")
  .option("--no-fetch", "Skip `git fetch`; measure against what is already local")
  .option("--json", "Emit one-line JSON instead of text", false)
  .action((opts) => {
    process.exit(
      driftCommand({
        source: opts.source,
        base: opts.base,
        state: opts.state,
        head: opts.head,
        fetch: opts.fetch,
        json: opts.json,
      }),
    );
  });

program
  .command("browser")
  .description(
    "Share one headless Chromium between parity commands. `parity browser serve` starts it and prints `export PARITY_BROWSER_WS=ws://…`; any command run with that variable connects (own isolated context) instead of launching a browser, and falls back to launching its own when the endpoint is unreachable. Commands that need launch-only options (--headed, slow-mo, classic scrollbars) always launch their own.",
  )
  .addCommand(
    new Command("serve")
      .description("Start the shared browser and block until SIGINT/SIGTERM")
      .action(async () => {
        process.exit(await browserServeCommand());
      }),
  );

program
  .command("deco")
  .description("Mechanical helpers for a deco target's CMS content")
  .addCommand(
    new Command("port-page")
      .description(
        "Port ONE CMS page block from a v7 source into a v8 target, deterministically: unwrap the Lazy, SingleDeferred and Deferred wrappers and apply the legacy type renames, rejoin strings split into numeric keys, report `ids: [null]` (--drop-null-ids empties it, --keep-null-ids records that it stays), copy the saved blocks it references under the same name (a different file already in the target is kept and reported), and remove the keys `deco check` calls `unknown field` (it runs `deco check --json` from the target's node_modules/.bin, or reads --prune-from). Exit 0 written and checked clean; 1 written but a conflict, a remaining problem, an `ids: [null]` or no check needs a decision (never a pass); 2 nothing written.",
      )
      .argument("<block>", "A block file path, or a saved block's name under <source>/.deco/blocks")
      .requiredOption("--into <target>", "The v8 target repo")
      .option("--source <dir>", "The v7 source repo (default: the block path's repo, else .)")
      .option("--prune-from <file>", "A `deco check --json` report to prune from when deco cannot run in the target")
      .option("--drop-null-ids", "Remove null from `ids` arrays (an empty array makes the VTEX product loaders fall through to their other modes)", false)
      .option("--keep-null-ids", "Record that `ids: [null]` stays on purpose: still listed, but it no longer holds the exit code at 1", false)
      .option("--json", "Emit the report as one line of JSON", false)
      .action((block, opts) => {
        process.exit(portPageCommand(block, opts));
      }),
  )
  .addCommand(
    new Command("field")
      .description(
        "Read or change ONE field of a content block in a decofile (a `.deco/blocks/*.json`, or a file of many blocks: start the path with the block's name). Without --set/--text it prints the field's value. A field the file does not have is refused with the fields that are there; only that value's bytes change, and the result is checked to differ from the file in that value alone. Exit 0 read or written; 2 refused, nothing written.",
      )
      .argument("<file>", "The decofile or block file")
      .argument("<path>", "The field: dotted (sections.0.props.title) or a JSON pointer (/Header - Desktop/logo)")
      .option("--set <json>", "The new value, as JSON ('\"text\"', 3, true, {…})")
      .option("--text <string>", "The new value, as a string, without JSON quoting")
      .option("--json", "Emit one line of JSON: {ok, file, path, before, after} or {ok: false, refused}", false)
      .action((file, path, opts) => {
        process.exit(decoFieldCommand(file, path, opts));
      }),
  );

program
  .command("capacity")
  .description(
    "May one more heavy agent (dev server + headless Chromium + a gate run) start on this machine now, and how many more? Measures cores, 1-minute load, available memory, swap and free disk, then slots = min(--max, memory, cpu, swap, disk) floored at 0; swap caps only while available memory could not fit --max agents (used swap is sticky). The load already includes running agents, so --running is echoed, never subtracted: re-run before each start. Read-only. Exits 0 admit, 1 no headroom, 2 could not measure enough to decide (an unreadable input caps at 1, never counts as headroom).",
  )
  .option("--dir <path>", "Directory whose volume's free disk is measured", ".")
  .option("--running <n>", "Agents the caller already has running (echoed back; not subtracted)")
  .option(
    "--strays",
    "Also list TCP listeners whose process runs inside a linked worktree of --dir (lsof): stray = no live agent in .parity/events.jsonl, owner unknown = agents are live, unknown = lsof unreadable",
    false,
  )
  .option(
    "--under <path>",
    "Like --strays but only under this directory, and every listener there is stray (the check at an agent's stop)",
  )
  .option(
    "--reap",
    "Instead of measuring: SIGTERM every server listening from a worktree under <dir>/.parity/worktrees that (a) no longer exists (left up by an agent, its worktree removed after the merge) or (b) still exists but whose branch's PR has merged with none open (one `gh pr list`; an unreadable list, a detached or default-branch worktree and a closed-unmerged PR are never reaped) or (c) is a detached `rN-main` round preview while a newer round's `rM-main` is itself serving (the newest is never touched). It then REMOVES worktrees under <dir>/.parity/worktrees (`git worktree remove`, never --force, after stopping the processes whose cwd is inside, by PID) when the worktree is clean and its commits are published and its branch's PR is merged or closed with none open, or it is the `rN-main` preview of a round before the current one; a dirty, locked, unpublished, no-PR, open-PR or active-round worktree is kept and says why (--dry-run lists it all first). The one non-read-only mode; the hooks run it detached at every agent stop and at the end of a turn",
    false,
  )
  .option("--dry-run", "With --reap: list what would be stopped and removed; change nothing", false)
  .option("--emit", "With --reap: write stale-process / worktree-removed / reap-run events to .parity/events.jsonl, at most once per 2 minutes (what the hooks run)", false)
  .option("--max <n>", "Ceiling on parallel agents (default 5)")
  .option("--per-agent-gb <n>", "Memory one agent needs, GB (default 1.5)")
  .option("--reserve-gb <n>", "Memory never handed to agents, GB (default 2)")
  .option("--per-agent-cores <n>", "Cores one agent keeps busy (default 2)")
  .option("--reserve-cores <n>", "Cores never handed to agents (default 0)")
  .option(
    "--swap-threshold <ratio>",
    "Swap used/total above which the swap cap applies (default 0.75)",
  )
  .option("--swap-cap <n>", "Slots allowed while swap is above the threshold (default 2)")
  .option("--per-agent-disk-gb <n>", "Disk one agent needs, GB (default 1)")
  .option("--reserve-disk-gb <n>", "Disk never handed to agents, GB (default 3)")
  .option("--json", "Emit one-line JSON instead of text", false)
  .action((opts) => {
    process.exit(capacityCommand(opts));
  });

const preview = program
  .command("preview")
  .description(
    "The previews the hub serves itself when nothing deploys the target: a production build of ONE commit, on loopback, in its own worktree, refreshed on the same URL when the commit moves. The hub reserves a task's preview and gives its URL as `cand_url`; run `up` after each commit to serve your HEAD there.",
  );
preview
  .command("up")
  .description(
    "Build and serve the reserved preview --key at a commit (default: HEAD of the current directory, which must be a worktree of the target's clone). Already up at that commit = answered at once. With no place on the machine it waits for one by itself, up to --wait seconds, and says so: do not write a loop around it. The text starts with serving, error or could not judge (nothing is served, so nothing can be measured). Exits 0 served (prints the URL and the commit), 1 its install, build or start failed (prints the log's end), 2 not started (unknown key, no recipe for the target, no place within the wait).",
  )
  .requiredOption("--dir <path>", "The migration's .parity directory")
  .requiredOption("--key <key>", "The preview's key, as the brief names it")
  .option("--sha <sha>", "The commit to serve; default HEAD of the current directory")
  .option(
    "--wait <seconds>",
    "How long to wait for a place when the machine is full. The default leaves a build its time within an agent's 120 s shell limit",
    String(WAIT_S),
  )
  .option("--no-wait", "Answer at once when there is no place")
  .option("--json", "One JSON line", false)
  .action(async (opts) => process.exit(await previewUp(opts)));
preview
  .command("down")
  .description("Stop the preview --key (found by pid and directory, never by name or port).")
  .requiredOption("--dir <path>", "The migration's .parity directory")
  .requiredOption("--key <key>", "The preview's key")
  .option("--json", "One JSON line", false)
  .action(async (opts) => process.exit(await previewDown(opts)));
preview
  .command("list")
  .description("The previews on record: key, URL, the commit each serves, its log.")
  .requiredOption("--dir <path>", "The migration's .parity directory")
  .option("--json", "JSON", false)
  .action((opts) => process.exit(previewList(opts)));

program
  .command("exec")
  .description(
    "Run ONE command and keep its whole output out of the caller's context: stdout+stderr go to .parity/logs/<id>.log, and only the exit code, the time, every error/warning line with its line number (tsc, biome, next build, yarn/npm), the last 20 lines and the log path are printed. Deterministic, no LLM. The command is argv after `--` (run directly, no shell) or comes on stdin (run by bash -c; a quoted heredoc keeps its lines bare for the PreToolUse guards). Exits with the command's own code (127 could not start, 2 no command).",
  )
  .argument("[cmd...]", "The command and its arguments, after `--`")
  .allowUnknownOption()
  .passThroughOptions()
  .action((cmd: string[]) => {
    process.exit(execCommand(cmd));
  });

program
  .command("gate")
  .description(
    "Fast pre-commit regression gate: did this change break a page that was fine at the last accepted state? Loads each page x viewport once (one browser, sequential, primed) and compares status, server HTML size, NEW section-crash / hydration / uncaught errors, page height after the scroll, interactive element count, server-rendered first-viewport sections and click-blocking overlays against `<dir>/gate-baseline.json`, a baseline of the candidate itself (NOT prod: that is `parity run`). No flows, no pixel diff, no vitals: it judges a page as it loads, so an interaction that breaks (a drawer that opens and ignores clicks) is not caught. Exits 0 no regression with at least one page compared, 1 a regression, 2 could not judge (cold or degraded candidate, no pages, no baseline, nothing compared) -- never 0 on an empty comparison. --update-baseline accepts the current state, and refuses when any page is unjudgeable. The text leads with the exit code, the verdict and the summary, then what could not be judged, then per viewport the cells that moved with their reasons (unchanged ones as a count); the full result is always written to a file named on the last line, so do not cut the output with tail.",
  )
  .requiredOption("--cand <url>", "Candidate base URL")
  .option(
    "--pages <list>",
    "Comma-separated paths (default: --golden's pages, else the baseline's)",
  )
  .option("--pages-file <path>", "File of paths, one per line")
  .option(
    "--golden <dir>",
    "A --record recording: its pages, and prod's page height, control count and server HTML (size and content), so a change toward prod is an improvement",
  )
  .option("--viewports <list>", "mobile,tablet,desktop", "mobile,desktop")
  .option("--dir <path>", "Directory holding gate-baseline.json (the target's .parity)", ".parity")
  .option("--only <list>", "Restrict to these paths (the pages a change touched)")
  .option(
    "--update-baseline",
    "Accept the current state as the baseline (merges; refuses if any page is unjudgeable)",
    false,
  )
  .option("--json", "Print the full result as one-line JSON instead of the short text (it is in the file either way)", false)
  .action(async (opts) => {
    process.exit(await gateCommand(opts));
  });

// One list shared by every step option: commander keeps a separate value per option, which would
// lose the order of `--click a --type b --click c`.
const probeSteps = stepCollector();
const probeStep = probeSteps.collect;

program
  .command("probe")
  .description(
    "Read ONE page, fast, and print only what was asked: section tops and heights, which links / images / text differ (multiset diff, normalised hrefs), console messages matching a pattern, matching network responses, an element's box and computed style (by CSS selector or by its visible text), or whether a click lands and what it does. Use it INSTEAD of a throwaway browser script. It is `capturePage --lean` (the gate's fixed-depth scroll, animations frozen) plus in-page reads, on --cand and/or --prod, both viewports. --golden takes prod's side from a recording so prod is not hit in a fix loop (inventories, console and requests only: a recording holds no geometry). Every mode states how many items it read; a selector that matches nothing, a side that did not answer, zero items on both sides, or an empty diff on a page that appends on scroll is inconclusive, never a match. Exits 0 read and nothing differs, 1 something differs, 2 could not read or compare. With one side only nothing is compared (`compared: false`). Prints a short answer: same, different, could not judge (one side only is always this, with exit 0) or error (a page or the browser failed: no response, a 5xx) first, with the exit and the summary, then per viewport the page height of each side and what differs (5 entries per list, with how many more), equal reads as one count; the full result is always written to a file whose path is the last line. --json prints that full result instead (the shape code reads).",
  )
  .option("--cand <url>", "Candidate base URL")
  .option("--prod <url>", "Production base URL (live)")
  .option("--golden <dir>", "A --record recording: prod's side comes from it when every asked mode can be answered from it (not --sections / --select / --text-anchor / --click)")
  .option(
    "--page <path>",
    "Path (+ query) to read; repeat it for several pages in ONE call (one browser, one short answer per page). Default: /",
    (v: string, prev: string[] = []) => [...prev, v],
  )
  .option("--viewports <list>", "mobile,tablet,desktop", "mobile,desktop")
  .option("--scroll <mode>", "none | depth:<viewports> | full (default: the gate's fixed depth; full with --golden, which was recorded scrolled to the end)")
  .option("--sections", "Top-level sections per side: name, top, height, placeholder; pairing, per-section delta, page height", false)
  .option("--links", "Normalised href inventory and the multiset diff (missing / extra on cand)", false)
  .option("--images", "Distinct image sources and the diff", false)
  .option("--text", "Leaf text blocks (HTML text, not layout-visible) and the diff", false)
  .option("--within <selector>", "Scope --links / --images / --text to elements matching this CSS selector")
  .option("--console", "Console errors and warnings per side, classified; lists only what is NEW on cand, counted by class (hydration, section-crash, csp, not-found, request-failed, generic): no grep needed. --match narrows by message text", false)
  .option("--requests", "Network responses matching --match: counts by status, first ones, the diff", false)
  .option("--match <regex>", "Pattern for --console (message text) and --requests (URL); substring when not a valid regex")
  .option(
    "--select <css>",
    "An element's box, computed style, text and links per side, and the diff; repeat it to read several elements on the SAME load (never loop the command over selectors)",
    (v: string, prev: string[] = []) => [...prev, v],
  )
  .option("--text-anchor <text>", "Same as --select, finding the deepest element that contains this visible text")
  .option("--ancestors <n>", "With --select / --text-anchor: also the boxes of n ancestors")
  .option(
    "--screenshot <path>",
    "With --select / --text-anchor: screenshot of the element (<path>-<side>-<viewport>.png)",
  )
  .option(
    "--click <css|text:...>",
    "Alone: scroll the target into view, report what elementFromPoint hits at its centre, click it, wait a bounded settle, and report URL change, dialog opened, overlay, new console errors. With any other read flag, or repeated: a STEP of the sequence that runs before the read",
    probeStep("click"),
  )
  .option(
    "--click-text <text>",
    "Step: click the first element showing this visible text",
    probeStep("click-text"),
  )
  .option(
    "--click-role <role:name>",
    "Step: click by ARIA role and accessible name (getByRole), e.g. 'button:Open menu': reaches icon-only controls without coordinates",
    probeStep("click-role"),
  )
  .option(
    "--type <css=text>",
    "Step: type the text into the field character by character, then wait for the network to go idle and settle (autocomplete)",
    probeStep("type"),
  )
  .option(
    "--select-option <css=value|label>",
    "Step: choose an option of a native <select> by value or label (a custom dropdown is a sequence of --click)",
    probeStep("select-option"),
  )
  .option(
    "--ordered",
    "Compare the SEQUENCE for --links / --text / --images / --select links, not only the multiset: reports the first divergent index and both sequences from there (capped by --limit)",
    false,
  )
  .option(
    "--shot <path>",
    "After the sequence, save a viewport screenshot per side: <path>-<side>-<viewport>.png (paths are in the JSON)",
  )
  .option(
    "--allow-missing",
    "A selector / scope that matches nothing is a finding (0 vs n), not 'could not compare'",
    false,
  )
  .option(
    "--dismiss-consent",
    "Accept the cookie banner before the live reads (never done by default: a blocked click is a finding)",
    false,
  )
  .option("--limit <n>", "Entries listed per category (totals are always complete)", "20")
  .option("--text-max <n>", "Cut text blocks at this many characters", "120")
  .option("--json", "Print the full result as one-line JSON instead of the short answer (it is in the file either way)", false)
  .option("--pretty", "Print the full result as indented JSON", false)
  .addHelpText(
    "after",
    `
Question -> flag (one example each; every call reads both viewports unless --viewports says otherwise):
  Where does each section start, how tall?   probe --cand $C --prod $P --sections
  WHICH links differ (not how many)?         probe --cand $C --golden $G --links [--within 'header']
  Which images / text blocks differ?         probe --cand $C --golden $G --images | --text
  What console errors are NEW on cand?       probe --cand $C --golden $G --console   (new ones only, by class)
  Does this console message appear?          probe --cand $C --golden $G --console --match 'hydrat|script tag'
  Which requests matched, with what status?  probe --cand $C --golden $G --requests --match '/api/'
  Where is this element, what style?         probe --cand $C --prod $P --text-anchor 'Frete gratis' --ancestors 3
  Several elements / pages, one load each?   probe --cand $C --prod $P --select '.a' --select '.b' --page / --page /c/x
  Does this click work, what blocks it?      probe --cand $C --prod $P --click 'text:Add to cart'
  Type, then read (autocomplete)?            probe --cand $C --prod $P --type 'input[name=q]=rel' --requests --match autocomplete
  Choose an option, then read?               probe --cand $C --prod $P --select-option 'select.sort=price asc' --links --ordered
  Chain steps in order, then read?           probe --cand $C --prod $P --click '#buy' --click-role 'button:Close' --text --within '.drawer'
Steps run in argument order, the same on both sides; a step that fails makes that side inconclusive (exit 2), never a match.
Exit 0 read and nothing differs, 1 differs, 2 could not read or compare (never a pass).
Output: short by default, and the full JSON is always written to the file named on the last line: read that file
rather than measuring again, and never cut the output with head/tail (it is already bounded and says what it left out).`,
  )
  .action(async (opts) => {
    process.exit(
      await probeCommand({
        ...opts,
        page: undefined,
        pages: opts.page,
        select: undefined,
        selects: opts.select,
        steps: probeSteps.steps,
      }),
    );
  });

program
  .command("inventory")
  .description(
    "With no --kind: the STORE's inventory, deterministic and model-free. Routes from every child sitemap, the home's header/footer/body links and one level from each template, and the platform's declared routes, each with where it was found, its status and its redirect; templates (page kind + ordered sections; content and one-viewport-only sections never split one), read from a bounded sample per kind; sections per template (VTEX IO: block id and app@major) and in how many templates each repeats; apps with decision null; and what to look at (landing pages, sitemap pages linked from none read, linked pages missing from the sitemap, redirects, errors, not read: a block page or a challenge is never an empty page). Writes <dir>/inventory.json. --progress: % migrated per template and for the store (each template once) from the inventory and the plan's rows, with each page's parity score when a run measured it; left-out sections shown beside, never counted; nothing measured prints \"not measured\". Exits 0 complete, 1 partial (a bound stopped it), 2 nothing read; --progress 0 measured, 2 not measured. With --kind: inventory a listing (--kind plp) or product page (--kind pdp) per side and viewport; with --cand and --prod, list what differs STRUCTURALLY: product card count and the price / installment / badge / swatch share of the cards (cards are found by image + product link + text, never by class name), facet groups, sort options, pagination mode, above-grid banner, breadcrumb, SEO text; PDP: variants, price and installments, buy CTAs, shipping simulation, rating. Prices, product identity and option counts are not judged (--ordered adds card order). Use it INSTEAD of a throwaway browser script. --page takes a comma list: banners are per-category, sample several. A page with zero cards is inconclusive, never clean. Exits 0 read and nothing differs, 1 differs, 2 could not read or compare.",
  )
  .option("--kind <kind>", "plp | pdp: one page's anatomy (absent: the store's inventory)")
  .option("--cand <url>", "Candidate base URL")
  .option("--prod <url>", "Production base URL")
  .option("--dir <dir>", "Store inventory: the migration's .parity (inventory.json, routes.json, the plan)", ".parity")
  .option("--progress", "Store inventory: % migrated per template and for the store, from inventory.json and the plan", false)
  .option("--max-time <s>", "Store inventory: total time bound in seconds (default 600)")
  .option("--concurrency <n>", "Store inventory: requests at once, 1-4 (default 2)")
  .option("--delay <ms>", "Store inventory: pause between one worker's requests (default 500; robots.txt crawl-delay when longer)")
  .option("--sample <n>", "Store inventory: pages read per page kind (default 5; landing/content pages up to 40)")
  .option("--max-pages <n>", "Store inventory: pages requested at most (default 200)")
  .option("--page <paths>", "Path(s) (+ query) to read, comma separated")
  .option("--viewports <list>", "mobile,tablet,desktop", "mobile,desktop")
  .option("--scroll <mode>", "none | depth:<viewports> | full (default: the gate's depth)")
  .option("--ordered", "Also compare card order (product keys): catalogs that differ will differ here", false)
  .option("--json", "JSON instead of compact text", false)
  .action(async (opts) => {
    process.exit(await inventoryCommand(opts));
  });

const evalCmd = program
  .command("eval")
  .description(
    "Measure two agents on the same fixed tasks. `run` runs one side's agent on a task and scores the commit it ends in, `score` judges one finished commit, `report` compares the results. Only `run` calls a model. See docs/eval.md.",
  );

evalCmd
  .command("run")
  .description(
    "Run one side's agent on a task: a fresh clone of the start commit with no path to the reference, a session with no settings, memory, skills or MCP servers of this machine, and the task's model, budget, turns and minutes. The commit it ends in is scored like `score`. No commit is a fail of the agent, a session that broke is inconclusive, and both stay in --results with their cost. Nothing is pushed. Side hub runs the hub's page loop on a one-card migration, with a local bare remote as the PR and the PR's head served locally as its preview, and scores the PR's head (see docs/eval.md, section Side hub). Exits 0 pass, 1 fail, 2 inconclusive or could not run.",
  )
  .argument("<task>", "Task file (JSON), with maxTurns and maxMinutes")
  .requiredOption("--side <name>", "plugin or hub")
  .option("--plugin <dir>", "Side plugin: a checkout of this repository, loaded as the only plugin. Side hub, optional: where the agents' prompts come from")
  .option("--plugin-commit <sha>", "Side plugin: the commit --plugin must be at, with no local change")
  .option("--build", "Side plugin: install and build the checkout's CLI first. Without it, a CLI built from another commit is refused", false)
  .option("--results <file>", "Results file, appended to", "./parity-output/eval/results.jsonl")
  .option("--json", "Print the result line instead of text", false)
  .action(async (task: string, opts) => {
    process.exit(await evalRunCommand({ ...opts, task }));
  });

evalCmd
  .command("score")
  .description(
    "Score one finished commit: check it out in a clean directory, build and serve it, run `parity run --golden` against the task's frozen production, check that it does not proxy, embed or paste production, and run the task's acceptance command. Appends one line to --results. Exits 0 pass, 1 fail, 2 inconclusive (golden missing or changed, acceptance skipped, nothing measured).",
  )
  .argument("<task>", "Task file (JSON). It can be outside the repository; its directory is the parity config")
  .requiredOption("--commit <sha>", "Full SHA of the commit to score")
  .requiredOption("--side <name>", "Who produced the commit: plugin, hub, reference, start")
  .option("--repo <url|path>", "Where to fetch the commit from (default: the task's repo)")
  .option("--metrics <file>", "JSON with what the agent's run took: costUsd, wallSeconds, firstPassApproval, dispatches")
  .option("--results <file>", "Results file, appended to", "./parity-output/eval/results.jsonl")
  .option("--json", "Print the result line instead of text", false)
  .action(async (task: string, opts) => {
    process.exit(await evalScoreCommand({ ...opts, task }));
  });

evalCmd
  .command("report")
  .description(
    "Median, spread between repeats and cost per page that reached the target, per task and side, with every run that did not pass listed, and the decision: the challenger wins only when it is worse on nothing. A difference smaller than the spread is a tie; fewer than 2 repeats is inconclusive. Exits 0 decided, 2 inconclusive.",
  )
  .option("--results <file>", "Results file", "./parity-output/eval/results.jsonl")
  .option("--baseline <side>", "Side to beat", "plugin")
  .option("--challenger <side>", "Side that has to win", "hub")
  .option("--json", "Emit JSON instead of a Markdown table", false)
  .action((opts) => {
    process.exit(evalReportCommand(opts));
  });

program
  .command("variance")
  .description(
    "Measure whether a score change is attributable to the code. Run `parity run` twice against UNCHANGED code, then pass both run ids: this reports the score spread and, more usefully, WHICH checks reported differently. A check whose status flips between two runs of the same code is not measuring the code, and every score it contributes to is unfalsifiable until it is named. Exits 1 when unstable, 2 when the runs are not comparable.",
  )
  .argument("<runIds...>", "Two or more saved run ids of the same host pair")
  .option("--score-budget <points>", "Score spread tolerated before calling it unstable", "1")
  .option("--output <dir>", "Output directory holding the runs", "./parity-output")
  .option("--json", "Emit one-line JSON instead of pretty text", false)
  .action((runIds: string[], opts) => {
    process.exit(
      varianceCommand({
        runIds,
        output: opts.output,
        scoreBudget: opts.scoreBudget,
        json: opts.json,
      }),
    );
  });

program
  .command("locate")
  .description(
    "Where is this element on each side? Give it a label — a data-section value or the text the element starts with — and it reports the node it matched on each side, its box and its type, at one or more viewports. It REFUSES when either side has more than one candidate instead of taking the first, which is the mistake every hand-written version of this makes. Exits 1 when any label could not be located on both sides.",
  )
  .option("--prod <url>", "Reference URL. Optional with --golden.")
  .requiredOption("--cand <url>", "Candidate URL")
  .option(
    "--golden <dir>",
    "A --record recording: prod's box tree comes from it, so prod is not loaded. Only for the default --selector body; a narrower root, a page/viewport the recording lacks or a truncated tree reads prod live from --prod (or the recording's prod URL) and says so in the caveats.",
  )
  .option(
    "--label <text...>",
    "A data-section/data-testid value, or the text the element starts with. Repeatable.",
  )
  .option("--selector <sel>", "Root to search inside", "body")
  .option(
    "--viewports <list>",
    "Comma-separated: mobile, tablet, desktop. A type defect is often one breakpoint, so measuring three is how you tell a responsive rule from a broken one.",
    "mobile,desktop",
  )
  .option("--wait <ms>", "Extra ms after networkidle so hydration settles", "2000")
  .option(
    "--plan-dir <dir>",
    "Run dir holding migration-plan.json, so a source-side spelling of a component resolves to the cand-side name.",
  )
  .option("--json", "Emit one-line JSON instead of pretty text", false)
  .action(async (opts) => {
    process.exit(
      await locateCommand({
        prod: opts.prod,
        golden: opts.golden,
        cand: opts.cand,
        labels: opts.label ?? [],
        selector: opts.selector,
        viewports: opts.viewports,
        wait: opts.wait,
        planDir: opts.planDir,
        json: opts.json,
      }),
    );
  });

program
  .command("bench")
  .description(
    "Compare ONE component in ISOLATION. Both sides mount it at a harness route (/__parity/bench?component=X&props=<base64>) with the same props, so the page stops being a confounder: no lazy-load timing, no carousel position, no cookie banner, no A/B flag. Seconds per run instead of a full-page capture, so many components can converge concurrently. Pass --prod-selector to compare against a live page instead of a second harness.",
  )
  .requiredOption("--component <name>", "Component name the harness route resolves")
  .requiredOption("--cand <url>", "Candidate harness base URL (e.g. http://localhost:3000)")
  .requiredOption(
    "--prod <url>",
    "Reference: a second harness base (the source repo's dev server), or a live page when --prod-selector is given",
  )
  .option(
    "--props <file>",
    "JSON file of props to mount with. Prefer the real values from the source CMS over invented ones — a component fed placeholder content converges on placeholder layout.",
  )
  .option("--selector <sel>", "Component root inside the harness", "[data-parity-bench]")
  .option(
    "--prod-selector <sel>",
    "Treat --prod as a live PAGE and find the component at this selector. Use before a source dev server exists.",
  )
  .option("--cand-selector <sel>", "Same, for the candidate side")
  .option("--viewport <viewport>", "mobile | desktop | tablet", "desktop")
  .option("--wait <ms>", "Extra ms after networkidle so hydration settles", "1000")
  .option(
    "--out-dir <dir>",
    "Where to write screenshots + the result JSON",
    "./parity-output/bench",
  )
  .option(
    "--fail-on-diff",
    "Exit 1 when geometry or motion is not clean (for a convergence loop)",
    false,
  )
  .option(
    "--plan-dir <dir>",
    "Run dir holding migration-plan.json — its component rows carry both sides' spellings of a component, so the label pass can pair nodes whose markup does not agree.",
  )
  .option("--json", "Emit one-line JSON instead of pretty text", false)
  .action(async (opts) => {
    process.exit(
      await benchCommand({
        component: opts.component,
        prod: opts.prod,
        cand: opts.cand,
        props: opts.props,
        selector: opts.selector,
        prodSelector: opts.prodSelector,
        candSelector: opts.candSelector,
        viewport: opts.viewport,
        wait: opts.wait,
        outDir: opts.outDir,
        failOnDiff: opts.failOnDiff,
        planDir: opts.planDir,
        json: opts.json,
      }),
    );
  });

program
  .command("states")
  .description(
    "Compare a component's INTERACTIVE states, not just its resting frame. Two deterministic signals: declared motion (transitions, animations and the @keyframes bodies they point at, per interactive element) and hover effects (hover each element in turn, re-read the box tree, and report which effects prod has that cand lost). This is the instrument behind 'the hover effects are not the same' — no LLM, no screenshots to eyeball.",
  )
  .requiredOption("--prod <url>", "Production URL (source of truth)")
  .requiredOption("--cand <url>", "Candidate URL (migrated)")
  .option(
    "--selector <sel>",
    "CSS selector for the component, on both sides. Shorthand for passing --prod-selector and --cand-selector the same value.",
  )
  .option(
    "--prod-selector <sel>",
    "CSS selector on the PRODUCTION side. On a legacy-to-modern migration the two sides frequently share no selector at all — a prod PDP with no <main>, a header nine levels deeper than the port's — and widening to `body` to find one string that resolves on both is the worst place to run this. Give each side its own.",
  )
  .option("--cand-selector <sel>", "CSS selector on the CANDIDATE side. Defaults to --selector.")
  .option(
    "--max-states <n>",
    "How many interactive elements to hover per component (per card when the selector matches product cards). A mega-nav has hundreds of links sharing one hover rule; N distinct effects is the signal. The output says when the cap cut anything.",
    "12",
  )
  .option(
    "--max-cards <n>",
    "When a selector matches several visible elements, the ones that look like a product card (image + link + price) are measured one by one and paired by product name, then by position. This caps how many per side.",
    "4",
  )
  .option(
    "--hover-settle <ms>",
    "Wait after hovering before re-reading. A pure CSS transition needs none — its end state is already in the computed style on the first frame — but anything gated on a JS timer (hover intent, a debounce) needs the whole timer, and 'moves nothing' measured too early reads exactly like a broken hover. When the first read finds nothing, a second is taken at 4x this before concluding, so a site without hover-intent never pays for one.",
    "250",
  )
  .option("--viewport <viewport>", "mobile | desktop | tablet", "desktop")
  .option("--wait <ms>", "Extra ms after networkidle so hydration settles", "2000")
  .option(
    "--plan-dir <dir>",
    "Run dir holding migration-plan.json. Its component rows are the only place the prod-side spelling of a component (`site/sections/Hero/HeroBannerV2.tsx`) and the cand-side one (`HeroSlideshow`) are written down together, so reading it lets the label pass pair nodes whose markup does not agree. Without it, unlabelled nodes fall back to the structural path.",
  )
  .option("--json", "Emit one-line JSON instead of pretty text", false)
  .action(async (opts) => {
    process.exit(
      await statesCommand({
        planDir: opts.planDir,
        prod: opts.prod,
        cand: opts.cand,
        selector: opts.selector,
        prodSelector: opts.prodSelector,
        candSelector: opts.candSelector,
        maxStates: opts.maxStates,
        maxCards: opts.maxCards,
        hoverSettle: opts.hoverSettle,
        viewport: opts.viewport,
        wait: opts.wait,
        json: opts.json,
      }),
    );
  });

program
  .command("open-states")
  .description(
    "What opens on a click or a hover (a side menu, the minicart, the search panel, a mega menu, filters, a size guide, a modal): found from what the markup declares, opened, and read open. `record` writes production's openings into a recording it has; `compare` opens the same ones on a candidate and compares contents, levels, box tree and how they close.",
  )
  .addCommand(
    new Command("record")
      .description(
        "Open production's openings and write them into the recording (open-states.json + open-states/), each once per viewport: HTML, box tree, picture, links in order, second levels, and whether Escape or a click outside closes it. Never submits, buys, logs in or leaves the page. Only that file changes: the recording's pages are not recorded again. Exit 0 recorded, 2 nothing found or no recording.",
      )
      .requiredOption("--recording <dir>", "The recording (<target>/.parity/golden)")
      .option("--plan-dir <dir>", "<target>/.parity: its plan names the kinds of page, so each kind is visited once")
      .option("--pages <list>", "Pages to visit instead (comma-separated paths)")
      .option("--viewports <list>", "Viewports (default: the recording's)")
      .option("--per-page <n>", "Openings per page at most", "8")
      .option("--budget <s>", "Seconds per viewport at most", "150")
      .option("--json", "One line of JSON", false)
      .action(async (opts) => {
        process.exit(await openStatesRecordCommand(opts));
      }),
  )
  .addCommand(
    new Command("compare")
      .description(
        "Open each recorded opening on the candidate (its trigger found by kind and name) and compare it with production's: which links, in which order, at which level; the panel's box tree; whether Escape or a click outside closes it. Inconclusive, naming the side, when it does not open on one; never equal when nothing was compared. With --dir the result is kept for the hub (open-states-compare.json). Exit 0 all the same, 1 one differs, 2 nothing compared or one not judged.",
      )
      .requiredOption("--cand <url>", "Candidate origin")
      .option("--dir <dir>", "<target>/.parity (its golden/ is the recording)")
      .option("--recording <dir>", "A recording elsewhere")
      .option("--only <list>", "Opening ids or plan rows, comma-separated")
      .option("--viewports <list>", "Viewports (default: the recording's)")
      .option("--json", "One line of JSON", false)
      .action(async (opts) => {
        process.exit(await openStatesCompareCommand(opts));
      }),
  )
  .addCommand(
    new Command("show")
      .description(
        "One recorded opening, as a port needs it, from the recording only (no browser, no network): what opens and closes it, the panel's box against the viewport and its picture; an outline of the open panel with sizes relative to it and only the styles that are not the default or inherited (equal siblings once, with a count and each one's text and href); its links by level; the recording's CSS rules for its classes, media queries kept, most-used first. Bounded, and it says what it left out. Exit 0 shown, 2 the id is not recorded or did not open at --viewport (the recorded ids are listed).",
      )
      .argument("<id>", "The opening's id (open-states.json, a plan row's opens)")
      .option("--dir <dir>", "<target>/.parity (its golden/ is the recording; its briefs/facts/cache holds the stylesheets)")
      .option("--recording <dir>", "A recording elsewhere")
      .option("--viewport <vp>", "mobile or desktop (default: the first it opened at, the phone first)")
      .option("--within <text or key>", "Narrow the outline and the CSS to one part: a text in it, a box-tree key or #n from the outline")
      .option("--json", "One line of JSON", false)
      .action((id, opts) => {
        process.exit(openStatesShowCommand(id, opts));
      }),
  );

program
  .command("overlay")
  .description(
    "Does opening an overlay move the page? For each trigger: read the <html> box width and a header anchor's x at rest, click the trigger, wait for the overlay, read again, close it (Escape or --close), read again. Any delta is an `overlay-layout-shift` — a scroll lock that removes the scrollbar without compensating. Exit 0 clean, 1 shift, 2 inconclusive (trigger matched nothing, overlay never opened/closed, or no scrollbar to remove).",
  )
  .requiredOption(
    "--url <url...>",
    "Page(s) to check. Pass prod and cand together to measure both; each is judged on its own.",
  )
  .requiredOption("--trigger <sel...>", "Selector(s) of the element that opens each overlay")
  .option(
    "--open <sel>",
    "Selector visible while the overlay is open. Default: an increase in open dialogs, checked daisyUI drawer toggles, aria-expanded or a scroll lock on html/body.",
  )
  .option("--close <sel>", "Selector to click to close the overlay. Default: press Escape.")
  .option("--anchor <sel>", "Header element whose x is tracked", "header a")
  .option(
    "--viewport <viewport>",
    "mobile | desktop | tablet (mobile has overlay scrollbars — nothing to measure)",
    "desktop",
  )
  .option("--wait <ms>", "Extra ms after networkidle so hydration settles", "2000")
  .option("--settle <ms>", "Wait after open/close before reading, for transitions", "400")
  .option("--json", "Emit one-line JSON instead of pretty text", false)
  .action(async (opts) => {
    process.exit(
      await overlayCommand({
        url: opts.url,
        trigger: opts.trigger,
        open: opts.open,
        close: opts.close,
        anchor: opts.anchor,
        viewport: opts.viewport,
        wait: opts.wait,
        settle: opts.settle,
        json: opts.json,
      }),
    );
  });

const qa = program
  .command("qa")
  .description(
    "The shared QA core, for findings that are not a monthly sweep (a migration's triage, the pixel gate).",
  );
qa.addCommand(
  new Command("file")
    .description(
      "File a JSON list of findings (Issue[] or {issues}) as cards on the Studio board through the same core as `sweep file`: grouping (findings sharing a `rootCause` are one card, across checks and sources), card-reviewer holds/rewrites from card-review.json next to the file, Library evidence, regression-spec section, update instead of duplicate. Proof gate: a finding with no evidence file on disk and no `verify` command, or citing evidence that is not on disk, is held as `unproven` with its reason, never filed and never dropped silently. No summary card. Dry run unless --yes.",
    )
    .requiredOption("--issues <file>", "JSON file with the findings")
    .requiredOption("--url <url>", "Site the findings are about")
    .option("--board <name>", "Board: studio", "studio")
    .option("--yes", "Actually create/update cards", false)
    .option("--allow-automation", "File even if the board's triage column starts an agent", false)
    .option("--min-severity <sev>", "critical|high|medium|low", "medium")
    .option("--repo <owner/name>", "Repository on the cards")
    .option("--json", "Emit JSON (dry run includes each card's body)", false)
    .option(
      "--dir <dir>",
      "The migration's .parity/ directory: a real filing records a `findings-filed` event there. When its contract keeps the cards off Studio (`board.destination` is not studio) nothing is sent, and the findings are counted against its own queue",
    )
    .option("--round <n>", "Round the findings belong to, carried on the event", (v) =>
      Number.parseInt(v, 10),
    )
    .option(
      "--source <name>",
      "Finding source (measure, hunt, perf, benchmark, drift…), carried on the event",
    )
    .option(
      "--site <kind>",
      "commerce | content, as you state it. Default: qa.json `site`, then migration.json `siteProfile` (in --dir, or ./.parity), then .parityrc.json `profile`; nobody answered = nothing filtered. On `content`, findings of store-only checks, flows and probes are not filed; each is listed with its reason",
    )
    .action(async (opts) => {
      process.exit(
        await qaFileCommand({
          site: opts.site,
          dir: opts.dir,
          round: opts.round,
          source: opts.source,
          issues: opts.issues,
          url: opts.url,
          board: opts.board,
          yes: opts.yes,
          allowAutomation: opts.allowAutomation,
          minSeverity: opts.minSeverity,
          repo: opts.repo,
          json: opts.json,
        }),
      );
    }),
);

const qaCards = new Command("cards").description(
  "The Studio board as standalone QA reads it: `sync` writes the board's cards for this QA's candidate into <dir>/queue-sync.json, and `parity readiness` then judges `cards` from the board instead of the newest run's findings.",
);
qaCards.addCommand(
  new Command("sync")
    .description(
      "Read the Studio board (read-only) and write this QA's cards into <dir>/queue-sync.json: only cards carrying the marker `parity sweep --board` and `parity qa file` write for the candidate host in qa.json (a card a person typed is counted, never attributed). Every attempt is recorded, a failed one too, so readiness says the board could not be read instead of falling back. Readiness reads `cards` as unknown while the last read failed, was of another candidate, is older than the newest run or than 48 h, or misses a high finding of the newest run; a high finding whose card went done before the run fails as a regression. `parity qa run` re-reads the board when a sync exists. Exit 0 read (an empty board too), 2 not read.",
    )
    .option("--dir <path>", "The dir holding qa.json", ".parity")
    .option("--timeout <s>", "Seconds to wait for the board before recording a failed read", (v) => Number(v), 60)
    .option("--json", "Emit one line of JSON: the read's record, the file, open and open high/critical counts", false)
    .action(async (opts) => {
      process.exit(await qaCardsSyncCommand({ dir: opts.dir, timeout: opts.timeout, json: opts.json }));
    }),
);
qa.addCommand(qaCards);

const qaChecklist = new Command("checklist").description(
  "The QA checklist (.parity/qa/checklist.json): every human-judged item of a site's QA, by section — pages, features, third parties, forms, routes and SEO, performance, security, and the device-only scenarios no emulator reproduces (VoiceOver, iOS Low Power Mode, a link tapped inside WhatsApp/Instagram/Facebook). Items backed by checks show the newest run's verdict as a suggestion, never as the status. Once started it is the go-live item `qa-checklist`: unknown while anything is open, fail on a failure. See docs/qa-checklist.md.",
);
qaChecklist.addCommand(
  new Command("init")
    .description("Start the checklist from the templates, or add the template items it lacks. Existing items (status, note, evidence) are never touched; a qa/manual.json from an earlier version is read and carried over.")
    .option("--dir <dir>", "The .parity/ directory", ".parity")
    .option("--cand <url>", "Candidate base URL the item links open")
    .option("--prod <url>", "Production base URL, to compare against")
    .option("--home <path>", "Home path", "/")
    .option("--plp <path>", "A category (listing) path")
    .option("--pdp <path>", "A product path")
    .option("--search <path>", "A search results path, e.g. /s?q=camiseta")
    .option("--sections <list>", "Only these sections (pages,features,third-party,forms,seo,performance,security,device)")
    .option("--json", "Emit JSON", false)
    .action((opts) => process.exit(qaChecklistInitCommand(opts))),
);
qaChecklist.addCommand(
  new Command("add")
    .description("Add one item the templates do not have. --section cutover holds what can only be verified while the site switches over: it does not count for `parity readiness`, only for `parity readiness --cutover`. Refuses an id already in use")
    .argument("<id>", "Item id: lowercase letters, digits and dashes")
    .requiredOption("--section <s>", "pages | features | third-party | forms | seo | performance | security | device | cutover | custom")
    .requiredOption("--label <text>", "What to verify")
    .option("--detail <text>", "How to verify it, and what to expect")
    .option("--path <path>", "Candidate path the item opens")
    .option("--dir <dir>", "The .parity/ directory", ".parity")
    .option("--json", "Emit JSON", false)
    .action((id, opts) => process.exit(qaChecklistAddCommand(id, opts))),
);
qaChecklist.addCommand(
  new Command("list")
    .description("Every item by section with its status, the automated suggestion and the note")
    .option("--dir <dir>", "The .parity/ directory", ".parity")
    .option("--output <dir>", "Where runs live (default: <dir>/parity-output and ./parity-output)")
    .option("--json", "Emit JSON (with each item's link and suggestion)", false)
    .action((opts) => process.exit(qaChecklistListCommand(opts))),
);
qaChecklist.addCommand(
  new Command("record")
    .description("Record a verdict on one item. partial, fail and blocked need --note; an item that attests a readiness item needs --by and --note to be done. --evidence copies photos/videos into .parity/qa/evidence/")
    .argument("<id>", "Item id (see `parity qa checklist list`)")
    .requiredOption("--status <s>", "todo | partial | done | fail | blocked")
    .option("--note <text>", "What happened, on which device or page (required unless done)")
    .option("--evidence <file>", "Photo or video, repeatable (png, jpg, webp, heic, mp4, mov; max 20 MB)", (v: string, prev: string[] = []) => [...prev, v])
    .option("--side <side>", "Which side the evidence shows: prod | cand | device")
    .option("--by <name>", "Who checked it")
    .option("--dir <dir>", "The .parity/ directory", ".parity")
    .option("--json", "Emit JSON", false)
    .action((id, opts) => process.exit(qaChecklistRecordCommand(id, opts))),
);
qa.addCommand(qaChecklist);

qa.addCommand(
  new Command("init")
    .description(
      "Start QA of a site that no migration orchestrates: writes <dir>/qa.json (and nothing else: never intake.json), which switches `parity readiness --dir <dir>` to standalone mode. The profile (`--kind`) and store versus content (`--site`) are YOUR answers and are never guessed: without --kind the command asks on a terminal and refuses elsewhere; without --site every store item stays and what the home page looks like is recorded only as a suggestion. Never overwrites qa.json (--force) and refuses a dir that holds a migration.json. See docs/qa-profiles.md.",
    )
    .option("--url <url>", "The live site under QA (the prod to pair with); not for new-site")
    .option("--cand <url>", "The candidate under test (required for new-site: it is the only site). When set, runs against another candidate are not read")
    .option("--kind <kind>", `Profile: ${QA_PROFILE_IDS.join(" | ")}, or its intake kind (framework, storefront-replatform, commerce-backend-swap, new-site, framework-upgrade)`)
    .option("--site <kind>", "commerce | content, as you state it. Only `content` drops login, checkout and the purchase journey. Absent: a detected suggestion is recorded and changes nothing. Not the migration profile: that is --kind")
    .option("--pages <paths>", 'Comma-separated paths to compare, e.g. "/,/p/x" (normalised: /a and /a/ are one page). The score, cards and coverage items read these')
    .option("--target <score>", "Score the candidate must reach (0-100). No default")
    .option("--dir <path>", "Where qa.json goes", ".parity")
    .option("--force", "Replace an existing qa.json (its attestations and milestones go with it)", false)
    .option("--json", "Emit JSON", false)
    .action(async (opts) => {
      process.exit(
        await qaInitCommand({
          dir: opts.dir,
          url: opts.url,
          cand: opts.cand,
          kind: opts.kind,
          site: opts.site,
          pages: opts.pages,
          target: opts.target,
          force: opts.force,
          json: opts.json,
        }),
      );
    }),
);
qa.addCommand(
  new Command("attest")
    .description(
      "Record in qa.json that a person checked a readiness item no run can judge for this profile (e.g. checkout after a commerce backend swap; `parity qa profiles` marks them). Refused for any item a run judges. Readiness then shows it as a pass with who, when and the note.",
    )
    .argument("<item>", "The readiness item id, e.g. checkout")
    .option("--by <who>", "Who checked it")
    .option("--note <text>", "What was checked, on which host, with what outcome")
    .option("--dir <path>", "The dir holding qa.json", ".parity")
    .option("--json", "Emit JSON", false)
    .action((item, opts) => {
      process.exit(qaAttestCommand({ dir: opts.dir, item, by: opts.by, note: opts.note, json: opts.json }));
    }),
);
qa.addCommand(
  new Command("milestone")
    .description(
      "Add, change or remove one milestone in qa.json (what ships first: pages, the flows readiness judges for it, an optional target). Edits only `milestones`, never the rest of the contract or its attestations. In standalone QA these come before intake.json in `parity milestones`, `parity readiness --milestone <id>` and `parity qa run --scope <id>`. A path qa.json does not list, or a page kind (home, pdp: needs a plan), is accepted, said, and reported as missing by every reader, never dropped. Refused in a dir that holds a migration.json.",
    )
    .argument("<id>", "Milestone id: letters, digits, '.', '_' or '-' (it is what --scope takes)")
    .option("--name <text>", "Display name (default: the id, or the current name)")
    .option("--pages <list>", "Comma-separated paths (/cart) or page kinds (home, pdp). Required to create; replaces the list")
    .option("--flows <list>", 'Comma-separated flows readiness judges for it (purchase-journey, login, checkout); "" for none. Replaces the list')
    .option("--target <score>", "Score its pages must reach together (0-100)")
    .option("--remove", "Remove the milestone (the last one removed drops the field)", false)
    .option("--dir <path>", "The dir holding qa.json", ".parity")
    .option("--json", "Emit JSON", false)
    .action((id, opts) => {
      process.exit(
        qaMilestoneCommand({ dir: opts.dir, id, name: opts.name, pages: opts.pages, flows: opts.flows, target: opts.target, remove: opts.remove, json: opts.json }),
      );
    }),
);
qa.addCommand(
  new Command("show")
    .description("Print qa.json, validated. Exits 2 when it is absent or invalid, listing every error.")
    .option("--dir <path>", "The dir holding qa.json", ".parity")
    .option("--json", "Emit one-line JSON", false)
    .action((opts) => {
      process.exit(qaShowCommand({ dir: opts.dir, json: opts.json }));
    }),
);
qa.addCommand(
  new Command("run")
    .description(
      "Measure and judge a standalone QA in one go. Reads <dir>/qa.json, runs what the profile says (`parity run` against the live site, or `parity e2e` for a new site; then `parity sweep` when the profile has one), writes <dir>/readiness.json and exits with the SAME code as `parity readiness` (0 ready, 1 something fails, 2 something could not be judged). It never decides pass or fail itself: the runs are judged by the readiness reader, so a run of another site, prod against itself, or a run that compared too few pages still counts for nothing, and an item no run covered stays `unknown`, never a pass. A step that throws or never returns leaves that evidence stale, so the exit is never 0 then. Never files board cards; once `parity qa cards sync` has run, it re-reads the board after its steps (a failed re-read is a step error). See docs/qa-profiles.md.",
    )
    .option("--dir <path>", "The dir holding qa.json", ".parity")
    .option("--output <dir>", "Where runs are written and read (default <dir>/parity-output)")
    .option(
      "--scope <paths|milestone>",
      "Comma-separated site PATHS, e.g. /,/p/x (no URL, host, query, glob, `a->b` pair or file), or one milestone id (`parity milestones`; qa.json's first): narrows the `run` to those pages. A milestone runs the qa.json pages it resolves to and readiness is judged scoped to it (its pages and flows, like `readiness --milestone`); what it names that resolves to no page is reported, never dropped. An unknown id, or a milestone that resolves to no page, exits 2 before a browser starts. A narrower run informs but does not close the score, which needs every page in qa.json. Not for new-site (e2e) and skips the sweep, which crawls everything",
    )
    .option("--no-sweep", "Skip the sweep step (readiness then judges the sweep already on disk, if any)")
    .option("--step-timeout <min>", "Give up waiting for a step (run, e2e or sweep) that does not return after this many minutes; the step is recorded as an error and what it left on disk is still judged", (v) => Number(v), 90)
    .option("--dry-run", "Print what would run and stop: no browser, no file", false)
    .option("--json", "Silence this command's own text and end with one line of JSON: the readiness reading plus `qaRun` (steps, scope, output). The runners it calls keep printing their own progress above it", false)
    .action(async (opts) => {
      process.exit(
        await qaRunCommand(
          {
            dir: opts.dir,
            output: opts.output,
            scope: opts.scope,
            sweep: opts.sweep,
            stepTimeoutMin: opts.stepTimeout,
            dryRun: opts.dryRun,
            json: opts.json,
          },
          defaultQaRunners,
        ),
      );
    }),
);
qa.addCommand(
  new Command("profiles")
    .description(
      "The QA profile table: which checks, flows and readiness items apply to each kind of migration. --md prints docs/qa-profiles.md (generated from the same table, so there is no second list).",
    )
    .option("--md", "Print the Markdown doc", false)
    .option("--json", "Emit JSON", false)
    .action((opts) => {
      process.exit(qaProfilesCommand({ md: opts.md, json: opts.json }));
    }),
);

program
  .command("buy")
  .description(
    "Does the buy button still put the product in the cart? On each viewport and in an anonymous session, click the buy button a visitor can really reach (hidden, covered, inert and disabled ones are skipped) on --page's shelf and then on the product page, and watch for the cart request or the add-to-cart navigation, on --cand and on --base. It stops at the cart: no cart or checkout document is ever loaded, no form is filled, no order is possible, and every answer says so. No model. Exits 0 when the candidate adds to the cart as the base does, 1 when the base does and the candidate does not, 2 when it could not tell (no buy button, out of stock, the base fails too, a page did not load): never a pass.",
  )
  .requiredOption("--cand <url>", "The site to judge (a PR's preview)")
  .requiredOption("--base <url>", "The same site without the change")
  .option("--page <path>", "A page with a shelf: its buy button is clicked first")
  .option("--product <path>", "The product page to buy on; with --page, used when that page has no shelf")
  .option("--viewports <list>", "mobile,tablet,desktop", "mobile,desktop")
  .option("--json", "Print the full result as one-line JSON", false)
  .action(async (opts) => {
    process.exit(await buyCommand(opts));
  });

program
  .command("rerender")
  .description(
    "What does one interaction repaint? Click an element and report which page sections were remounted (a new element) vs only updated, skeletons that appeared, white flashes in the screencast, the requests fired, and when the screen settled. A tool for the sweeper: e.g. choosing a size should update the price, never remount the header or blank the page. --sheet writes the key frames.",
  )
  .requiredOption("--url <url>", "Page to open")
  .option("--selector <sel>", "Element to click (visible match)")
  .option("--text <text>", "Element to click, by exact visible text")
  .option("--settle <ms>", "Wait after the click before reading", (v) => Number(v), 4000)
  .option("--viewport <viewport>", "desktop | mobile", "desktop")
  .option("--sheet <png>", "Write a contact sheet of the key frames")
  .option("--json", "Emit one-line JSON", false)
  .action(async (opts) => {
    process.exit(
      await rerenderCommand({
        url: opts.url,
        selector: opts.selector,
        text: opts.text,
        settleMs: opts.settle,
        viewport: opts.viewport,
        sheet: opts.sheet,
        json: opts.json,
      }),
    );
  });

program
  .command("stress")
  .description(
    "Click one element N times like an impatient shopper and measure what the site did: requests per click, duplicates (same method+URL+body = no debounce), failed requests, console errors, whether the control disabled itself, the final state. A tool for the sweeper agent: the numbers are facts, whether the outcome is a bug is its call.",
  )
  .requiredOption("--url <url>", "Page to open")
  .option("--selector <sel>", "Element to click (visible match)")
  .option("--text <text>", "Element to click, by exact visible text")
  .option("--before <sel>", "Click this once before the burst (e.g. open the minicart)")
  .option("--times <n>", "Clicks", (v) => Number(v), 10)
  .option(
    "--interval <ms>",
    "Pause between clicks (0 = as fast as the mouse goes)",
    (v) => Number(v),
    0,
  )
  .option("--settle <ms>", "Wait after the burst before reading", (v) => Number(v), 4000)
  .option("--viewport <viewport>", "desktop | mobile", "desktop")
  .option("--screenshot <path>", "Save the final state")
  .option("--json", "Emit one-line JSON", false)
  .action(async (opts) => {
    process.exit(
      await stressCommand({
        url: opts.url,
        selector: opts.selector,
        text: opts.text,
        before: opts.before,
        times: opts.times,
        intervalMs: opts.interval,
        settleMs: opts.settle,
        viewport: opts.viewport,
        screenshot: opts.screenshot,
        json: opts.json,
      }),
    );
  });

program
  .command("fix")
  .description(
    "[deprecated: use `parity section --all`] Pixel-perfect debug shortcut: run `parity section` with ALL signals on (HTML + screenshot + computed-styles + box-tree + heatmap + CSS source) and emit an LLM-ready Markdown bundle. When ANTHROPIC_API_KEY is set, also prints a 1-paragraph summary of what Claude understood from the signals — does NOT generate a patch (you ask for that in a follow-up turn).",
  )
  .requiredOption("--prod <url>", "Production URL (source of truth)")
  .requiredOption("--cand <url>", "Candidate URL (migrated)")
  .requiredOption("--selector <sel>", "CSS selector for the section to fix")
  .option(
    "--cand-selector <sel>",
    "CSS selector on the CANDIDATE side, when the ported component no longer matches --selector. Defaults to --selector.",
  )
  .option("--viewport <viewport>", "mobile | desktop | tablet", "mobile")
  .option("--wait <ms>", "Extra ms after networkidle so hydration settles", "2000")
  .option("--out-dir <dir>", "Where to write the bundle + screenshots", "./parity-output/sections")
  .option("--json", "Emit one-line JSON instead of pretty text", false)
  .option(
    "--no-llm",
    "Skip the LLM call (still writes the markdown bundle). Use when offline or to avoid API costs.",
  )
  .option("--pt", "Tell the LLM to respond in Brazilian Portuguese. Issue #67.")
  .action(async (opts) => {
    deprecatedNotice("fix", "section --all");
    if (opts.pt) {
      const { setLlmLanguage } = await import("./llm/client.ts");
      setLlmLanguage("pt");
    }
    process.exit(
      await fixCommand({
        prod: opts.prod,
        cand: opts.cand,
        selector: opts.selector,
        candSelector: opts.candSelector,
        viewport: opts.viewport,
        wait: opts.wait,
        outDir: opts.outDir,
        json: opts.json,
        noLlm: !opts.llm,
      }),
    );
  });

program
  .command("extract")
  .option(
    "--routes <path>",
    "routes.json (or its directory) — the fixed route allow-list. Default ./.parity/routes.json when it exists; absent = unscoped, invalid = exit 2. Out-of-scope pages are never discovered, crawled or measured. See docs/scope.md.",
  )
  .description(
    "Single-site AI-ready component extraction (M5). No prod×cand comparison — captures structured data (HTML, computed styles, screenshot, assets, links, text) about a site's UI components (header, footer, nav, shelves, hero, minicart, ...) to feed an AI agent doing a from-scratch migration with no source code access.",
  )
  .requiredOption("--url <url>", "Site to extract from")
  .option(
    "--pages <list>",
    'Comma-separated pages: literal paths/URLs, and/or "category-auto"/"pdp-auto" to auto-discover a PLP/PDP from the home page. Default: "/" (home only).',
  )
  .option(
    "--components <list>",
    "Comma-separated role allowlist, e.g. header,footer,nav,shelf,banner,hero,minicart. Default: all detected components.",
  )
  .option("--viewport <viewport>", "mobile | desktop | tablet", "mobile")
  .option("--format <fmt>", "md | json | both", "both")
  .option("--out <dir>", "Output directory", "./parity-extract")
  .option(
    "--no-llm",
    "Skip the optional LLM component-relabeling pass (heuristic detection always runs regardless).",
  )
  .option("--json", "Emit one-line JSON instead of pretty text", false)
  .action(async (opts) => {
    process.exit(
      await extractCommand({
        routes: opts.routes,
        url: opts.url,
        pages: opts.pages,
        components: opts.components,
        viewport: opts.viewport,
        format: opts.format,
        outDir: opts.out,
        noLlm: !opts.llm,
        json: opts.json,
      }),
    );
  });

/**
 * `migrate` sounds like it changes code — it scrapes a site and writes a
 * folder. It doesn't touch a line of code, and the name collided with
 * `/parity:migrate` (the slash command that runs the whole 14-phase
 * migration): same name, incomparable scopes. Canonical name is now
 * `capture` — the command already prints "phase 1 theme+assets: scraping"
 * and writes `capture.json`, so the code knew the right name all along.
 * `migrate` stays registered as a deprecated top-level alias. Issue #415.
 */
function buildCaptureCommand(name: string, deprecated: boolean): Command {
  return new Command(name)
    .description(
      `${deprecated ? "[deprecated: use `parity capture`] " : ""}Single-site, phased migration capture (theme → sitemap → components). No prod×cand comparison — produces a target-agnostic, token-lean bundle + prompt for a migration agent: site theme (colors/typography/spacing as Tailwind tokens), classified pages, and per-component detail (suggested Tailwind classes, interaction hints, e2e selectors). Works whether or not the source code exists. Pass --target faststore to append a target playbook. Resumable: re-runs skip a completed phase unless --refresh.`,
    )
    // `migrate` also hosts the `new` subcommand, and Commander checks a parent's required
    // options before dispatching to it: so there the requirement moves into the action.
    [deprecated ? "option" : "requiredOption"]("--url <url>", "Site to capture from")
    .option(
      "--pages <list>",
      'Comma-separated pages: literal paths/URLs, and/or "category-auto"/"pdp-auto". Default: "/,category-auto,pdp-auto" (home + a PLP + a PDP).',
    )
    .option(
      "--components <list>",
      "Comma-separated role allowlist, e.g. header,footer,nav,shelf,minicart. Default: all detected.",
    )
    .option("--target <name>", "Target playbook to append to the prompt (e.g. faststore)")
    .option(
      "--viewport <viewport>",
      "Primary viewport for component capture: mobile | desktop | tablet",
      "mobile",
    )
    .option(
      "--viewports <list>",
      "Comma-separated viewports for theme + site screenshots (e.g. mobile,desktop). Default: --viewport only.",
    )
    .option(
      "--component-viewports",
      "Also capture every component at the non-primary --viewports. Keeps a per-viewport HTML only when it differs from the primary (normalised) and a screenshot only when its bytes differ. Costs one extra page load per viewport per page.",
      false,
    )
    .option(
      "--download-component-assets",
      "Save every component's images into components/<dir>/images/ and record each local path (or why it failed) in imageFiles[], so a component that later vanishes from prod can still be rebuilt. One file per URL across the run, capped at 200 files / 50 MB.",
      false,
    )
    .option(
      "--sample <spec>",
      "Extra pages to sample from the sitemap by kind, e.g. 'plp=2,pdp=2,other=3,search=1' (other = institutional). Default samples a few of each incl. institutional pages.",
    )
    .option("--format <fmt>", "md | json | both", "both")
    .option(
      "--source <dir>",
      "Path to the source repo. When set, the component inventory is read from CODE (exhaustive, exact names) and the VTEX-IO runtime scrape is gated on the source actually being VTEX IO. Without it, everything comes from the live capture (original behaviour).",
    )
    .option(
      "--source-kind <kind>",
      "Override source auto-detection: deco-fresh | vtex-io | wake | live-only. Only needed when detection fails.",
    )
    .option(
      "--no-source-hunt",
      "Skip the on-disk search for a source repo when --source is omitted. Without --source the command sweeps sibling directories for one.",
    )
    .option(
      "--storage-state <file>",
      "Playwright storageState (cookies + localStorage) to capture pages behind a login (my account, checkout). Without it those pages capture the login redirect.",
    )
    .option(
      "--routes <path>",
      "routes.json (or its directory) — the fixed route allow-list. Default ./.parity/routes.json when it exists; absent = unscoped, invalid = exit 2. See docs/scope.md.",
    )
    .option("--out <dir>", "Output directory (stable per host, for resume)", "./parity-migrate")
    .option("--refresh", "Re-run all phases even if cached artifacts exist", false)
    .option("--open", "Open the generated index.html visual report in the browser", false)
    .option(
      "--no-llm",
      "Skip the optional LLM component-relabeling pass (heuristic detection always runs regardless).",
    )
    .option("--json", "Emit one-line JSON instead of pretty text", false)
    .action(async (opts) => {
      if (deprecated) {
        if (!opts.url) program.error("error: required option '--url <url>' not specified");
        deprecatedNotice("migrate", "capture");
      }
      process.exit(
        await migrateCommand({
          routes: opts.routes,
          url: opts.url,
          pages: opts.pages,
          components: opts.components,
          target: opts.target,
          source: opts.source,
          sourceKind: opts.sourceKind,
          noSourceHunt: !opts.sourceHunt,
          viewport: opts.viewport,
          viewports: opts.viewports,
          componentViewports: opts.componentViewports,
          downloadComponentAssets: opts.downloadComponentAssets,
          sample: opts.sample,
          storageState: opts.storageState,
          format: opts.format,
          outDir: opts.out,
          refresh: opts.refresh,
          open: opts.open,
          noLlm: !opts.llm,
          json: opts.json,
        }),
      );
    });
}

program.addCommand(buildCaptureCommand("capture", false));
program.addCommand(
  buildCaptureCommand("migrate", true).addCommand(
    new Command("new")
      .description(
        "Start a migration from an intake: creates <root>/<slug>/{source,target}, clones the source read-only and the target, writes target/.parity/intake.json and starts a tmux session `migration-<slug>` running Claude Code, then types /parity:migrate once the pane is idle. Refuses when the session or the folder exists.",
      )
      .requiredOption("--intake <file>", "An intake.json (see `parity intake schema`)")
      .option("--root <dir>", "Where migrations live", "~/migrations")
      .option("--name <slug>", "Folder/session slug (default: the brand, else the prod host)")
      .option("--plugin-dir <dir>", "The parity plugin checkout (default: found from this install)")
      .option("--confirm-as <who>", "Stamp autonomy.confirmedBy with this name and now: you are confirming the contract")
      .option("--dry-run", "Print the plan and change nothing", false)
      .action(async (opts) => {
        process.exit(await migrateNewCommand(opts));
      }),
  ),
);
program
  .command("learned")
  .description("Inspect the learned-selectors library")
  .addCommand(
    new Command("stats").description("Print learned-selectors stats per platform").action(() => {
      process.exit(learnedStats());
    }),
  )
  .addCommand(
    new Command("validate")
      .description(
        "Debug: run selector discovery + live-validation against a single URL and print a table (not part of `parity run`)",
      )
      .requiredOption("--url <url>", "URL to fetch + discover + validate")
      .action(async (opts: { url: string }) => {
        process.exit(await learnedValidate(opts.url));
      }),
  );

// Guarded so tests can `import { program } from "./cli.ts"` and drive it
// directly (parseAsync + mocked commands) without the import itself invoking
// a real CLI run. Issue #415.
export { program };
/**
 * What an agent dispatch reads from the package, for scripts/pack-smoke.ts to load from an installed
 * tarball (#907): no command loads an agent, a skill or the dispatch policy without a model call.
 * Imported on call, so the CLI's start does not pay for the hub.
 */
export async function dispatchParts() {
  const [{ agentKitRoot }, { loadAgent }, { judge }, { skillPart }] = await Promise.all([
    import("./agent-kit.ts"),
    import("./hub/dispatch.ts"),
    import("./hub/dispatch-policy.ts"),
    import("./llm/skill.ts"),
  ]);
  return { agentKitRoot, loadAgent, judge, skillPart };
}
// Not `import.meta.main`: the bundle compiles it to `require.main == require.module`, both undefined in
// an ES module under node, so importing dist/cli.js ran the CLI. The path node or bun was given, links
// resolved (the `parity` bin is one), is what says this file is the one being run.
const invoked = (() => {
  try {
    return realpathSync(process.argv[1] ?? "") === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
})();
if (invoked) {
  // Before any command runs: a 0.x plugin calling a 1.x CLI must not half-run (#907).
  enforcePluginHandshake(getPackageVersion());
  program.parseAsync(process.argv);
}
