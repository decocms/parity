import { existsSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import chalk from "chalk";
import ora from "ora";
import type { Browser } from "playwright";
import { runAllChecks } from "../checks/index.ts";
import {
  assertRecordDirFree,
  recordFetch,
  saveCheckContext,
  saveFetchLog,
} from "../storage/capture-store.ts";
import { packFields } from "../storage/packed-html.ts";
import { getPackageVersion } from "../util/version.ts";
import type { CheckContext } from "../checks/index.ts";
import { type CaptureResult, probeFullPage } from "./heatmap.ts";
import { describeModuleCounts } from "../checks/lib/counts.ts";
import { formatAcceptedSeverities, planDecisionRules } from "../diff/expected-divergence.ts";
import {
  prodVariesReport,
  prodVariesSummary,
  readProdVaries,
  variesMap,
} from "../migrate/prod-varies.ts";
import {
  type NotCovered,
  appLeaveOutRules,
  appsView,
  notCoveredBy,
  notCoveredLine,
} from "../migrate/app-decisions.ts";
import { loadInventory } from "../migrate/inventory.ts";
import { waitingLinksOf, waitingPaths } from "../migrate/page-score.ts";
import { loadPlan } from "../migrate/plan.ts";
import type { ExpectedDivergence } from "../types/schema.ts";
import { computeScoreBand, formatScoreBand, scoreBandCaveat } from "../diff/score-band.ts";
import { MODULES, type ModuleName, resolveSelection } from "../checks/modules.ts";
import { allowsEverything, filterInScope, inScope, scopeOrExit } from "../scope/routes.ts";
import {
  type CapabilitiesOff,
  capabilitiesOff as capabilitiesOffIn,
  capabilitiesOffOrExit,
  excludedLines,
  isExcluded,
  offMessage,
  offOwner,
  profileRefusals,
  turnedOn,
} from "../scope/capabilities.ts";
import { resolveSitemapUrls } from "../diff/sitemap.ts";
import { launchBrowser, newContext, stopTracing, userAgentFor } from "../engine/browser.ts";
import { captureScenarioTask, planScenarioTasks, SCENARIO_MAX_PAGES } from "../engine/scenario-pass.ts";
import { resolveScenarios } from "../engine/scenarios.ts";
import { captureKey } from "../checks/lib/pairing.ts";
import { capturePage, installVitalsCollector, newVitalsContext } from "../engine/collect.ts";
import { installDataLayerRecorder } from "../engine/datalayer.ts";
import { probeActions } from "../engine/datalayer-actions.ts";
import { runFlow } from "../engine/flows.ts";
import { promptForModuleSelection } from "../engine/interactive-module-prompt.ts";
import { disableInteractive, isInteractiveMode } from "../engine/interactive-selector-prompt.ts";
import { fetchHomeHtml, runSelectorDiscoveryPass } from "../engine/selector-discovery-pass.ts";
import { steadyActions } from "../checks/datalayer-on-action.ts";
import { isPdpPage } from "../checks/lib/product-evidence.ts";
import {
  BrowserPathError,
  type CaptureOptionSet,
  type CaptureOptionsRecord,
  type ConsentEntry,
  WRITING_FLOWS,
  captureOptionsLines,
  captureOptionsOf,
  captureOptionsRecord,
  describeCaptureOptions,
  captureRules,
  recordedRules,
  stoppedReadReason,
} from "../engine/capture-options.ts";
import { type StoppedRequest, mergeStops, writeGuardOf } from "../engine/write-guard.ts";
import { discoverPagesFromSitemap } from "../engine/sitemap-discover.ts";
import { emitMeasure } from "../measure-event.ts";
import { SCORE_VERSION, computeVerdict } from "../engine/verdict.ts";
import { scoreChecks } from "../engine/score-run.ts";
import { loadParityIgnore, loadParityRc } from "../ignore/parser.ts";
import {
  type Platform,
  type SiteProfile,
  detectPlatform,
  recordedProfile,
  siteProfileWithEvidence,
} from "../learned/platform.ts";
import { describeSiteKind, resolveSiteKind } from "../qa/site-kind.ts";
import { promoteStepsFromFlow } from "../learned/promote.ts";
import { type LearnedSelectors, loadLearned, saveLearned } from "../learned/repo.ts";
import {
  disableLlm,
  isLlmAvailable,
  providerLabel,
  setForcedProvider,
  setLlmLanguage,
} from "../llm/client.ts";
import { fingerprintPdp, matchPdps } from "../llm/match-pdp.ts";
import {
  type ModelTier,
  type Provider,
  applyModelOverrides,
  parseFeatureOverrides,
} from "../llm/models.ts";
import { groupIssues, rankTopIssues } from "../report/group-issues.ts";
import { renderHtmlReport } from "../report/render.ts";
import { notComparedText } from "../report/visual-split.ts";
import { keepsRendering } from "../hub/contract.ts";
import { compareToBaseline, listBaselines, loadBaseline } from "../storage/baselines.ts";
import {
  type RunPaths,
  createRunDir,
  findComparableRuns,
  findPreviousRun,
  newRunId,
  pruneRuns,
  writeRunReportHtml,
  writeRunReportJson,
} from "../storage/fs.ts";
import { JsonlWriter, checkToJsonl } from "../storage/jsonl.ts";
import {
  goldenAge,
  goldenPlatform,
  goldenReportField,
  loadGolden,
  makeRelocator,
  mergeGoldenContext,
  planGoldenRun,
  installGoldenFetch,
} from "../engine/golden.ts";
import type {
  CheckResult,
  FlowCapture,
  FlowName,
  Issue,
  PageCapture,
  PagePairMeasurement,
  Run,
  SeoSummary,
  Side,
  Verdict,
  Viewport,
  VisualDiffSummary,
} from "../types/schema.ts";
import { stepProgress } from "../step-progress.ts";
import { attachSpinnerHeartbeat } from "../util/heartbeat.ts";
import { type RunCaveat, detectRunCaveats } from "../engine/run-context.ts";
import {
  type SidePin,
  describePin,
  isEmptyPin,
  pinFetchHeaders,
  pinNames,
  resolveSidePin,
} from "../engine/side-pin.ts";
import {
  type VitalsWarmConfig,
  newVitalsWarmStats,
  resolveVitalsWarm,
  setVitalsWarm,
  VITALS_WARM_TIMEOUT_MS,
} from "../engine/vitals-warm.ts";
import { isLocalhost } from "../util/localhost.ts";
import {
  type CandProbe,
  buildCandHealthReport,
  judgeRecheck,
  markDegradedCaptures,
  recheckCand,
} from "../engine/cand-health.ts";
import {
  type PrimeResult,
  isColdCandidate,
  needsRetry,
  planCandPrime,
  primeCandUrls,
} from "../engine/cand-prime.ts";
import { parsePageList, validatePageEntry } from "../util/pages.ts";
import {
  TimingRegistry,
  buildFlowBreakdown,
  formatCaptureProfile,
  formatTimingsSummary,
} from "../util/timing.ts";

export interface RunOptions {
  /** `--block-writes` / `--keep-consent` / `--browser-path` (#1242): see engine/capture-options.ts. */
  blockWrites?: boolean;
  keepConsent?: boolean;
  blockTags?: boolean;
  consent?: ConsentEntry;
  browserPath?: string;
  prod: string;
  cand: string;
  flows: string;
  /** `--flows`/`--flow` was typed; a typed default is indistinguishable from the value alone. */
  flowsGiven?: boolean;
  /**
   * The profile, flows and modules were worked out by a caller (`qa run`, from qa.json), not typed.
   * What the capability registry turned off is then dropped out loud, as a default is, never refused.
   */
  derived?: boolean;
  viewports: string;
  cep: string;
  /** `--scenario a,b` — environment scenarios (engine/scenarios.ts). Default: `.parityrc.json` `scenarios`. */
  scenario?: string;
  /** `--prod-cookie name=value`, repeatable — pins prod to one A/B variant (see engine/side-pin.ts). */
  prodCookie?: string[];
  candCookie?: string[];
  /** `--prod-header "Name: value"`, repeatable — the header twin of `prodCookie`. */
  prodHeader?: string[];
  candHeader?: string[];
  /** Site profile scoping. Auto-detected from platform when unset. #254/#255. */
  profile?: "commerce" | "content";
  runs: string;
  baseline?: string;
  output: string;
  failOn: string;
  open?: boolean;
  /**
   * Also write report.html. Off by default: agents read report.json, and the HTML (17 MB on a full
   * run) is for the rare human who opens it, which `parity report <runId>` renders on demand.
   * `--open` implies it.
   */
  html?: boolean;
  /** When false, skip LLM-based selector discovery (default: true if API key set) */
  autoSelectors?: boolean;
  /** Force discovery to re-run even if a cached entry exists */
  refreshSelectors?: boolean;
  /** When false, don't write to learned-selectors.json (read-only mode) */
  learn?: boolean;
  /** Add-to-cart confirmation deadline in ms (overrides rc.addToCartConfirmMs). Issue #143. */
  addToCartTimeout?: number;
  /** Extra pages (beyond flows) to crawl just for Web Vitals coverage. Default 10. */
  vitalsPages?: number;
  /**
   * How many viewports run concurrently during collect. Default 2, which
   * means the standard `mobile,desktop` set runs fully in parallel (with
   * each viewport already running its prod+cand sides in parallel via
   * `runOneSide`). Set to 1 on memory-constrained machines or for runs
   * with >2 viewports if Chromium memory becomes an issue.
   */
  maxViewportConcurrency?: number;
  /** Pages to compare visually (heatmap: pixel + box-tree diff). Default 5. */
  visualPages?: number;
  /** Disable the visual-diff capture pass entirely. */
  noVisualDiff?: boolean;
  /** What commander actually sets for `--no-visual-diff` (`false`). Read via `resolveVisualPagesLimit`. */
  visualDiff?: boolean;
  /**
   * Comma-separated paths to compare visually. When set, overrides
   * sitemap-based sampling — the caller takes responsibility for picking
   * which routes get verified. Recommended for agent loops that need
   * deterministic coverage of specific flows (home, /account, a known PDP).
   */
  pages?: string;
  /** Path to a text file with one path per line. Overrides --pages when both are set. */
  pagesFile?: string;
  /** Dir with `migration-plan.json`; falls back to `./.parity`. Its decided components accept matching findings. */
  planDir?: string;
  /** `routes.json` (or the directory holding it); default `<planDir|.parity>/routes.json`. */
  routes?: string;
  /** Named bundle of defaults. Individual flags still override the preset. */
  preset?: "smoke" | "full" | "ci";
  /**
   * Bypass intermediary caches: append cache-busting query param + send
   * Cache-Control/Pragma: no-cache on every navigation. Use right after a
   * deploy to avoid false failures from stale CF edge content.
   */
  bypassCache?: boolean;
  /**
   * Before measurement, hit each target URL once with a cache-buster so the
   * Worker serves a fresh response. Pairs with --bypass-cache after deploys.
   */
  warmup?: boolean;
  /**
   * Warm each side's URL before every vitals-measured navigation, so a cold
   * first hit on one side is not reported as a regression. Default true;
   * `--no-warm` turns it off, `--bypass-cache` overrides it. See
   * engine/vitals-warm.ts.
   */
  warm?: boolean;
  /**
   * Request each candidate URL once, one at a time, before the capture passes when the candidate
   * is a local dev server. Default true; `--no-prime-cand` turns it off. See engine/cand-prime.ts.
   */
  primeCand?: boolean;
  /**
   * Demote prod-side cart-empty failures to `skipped` when the VTEX
   * session quirk hits (cart genuinely empty after navigation). The
   * separate `cart-reveal-mode-divergence` check still emits `critical`
   * if prod and cand markup intents differ — so this flag never masks
   * a real regression. Issue #12.
   */
  acceptProdQuirks?: boolean;
  /** Cand is the final domain: staging leniency off (see `checks/lib/staging.ts`). */
  candIsProduction?: boolean;
  /** `--different-product [paths]`: `true` = every page, a string = comma-separated paths. */
  differentProduct?: boolean | string;
  /**
   * `--record <dir>`: save the exact input the checks ran on (captures with html, resolved rc,
   * visual probes, referenced files, and the fetches the checks made) for later replay.
   * Never changes the run's result — a failure to record is a warning.
   */
  record?: string;
  /**
   * `--golden <dir>`: use the prod half of a `--record` recording as the reference and capture
   * only cand. `--prod` becomes optional (defaults to the recording's). See engine/golden.ts.
   */
  golden?: string;
  /** Print the capture profile after the run (`PageCapture.timings`, always recorded). */
  timings?: boolean;
  /** Keep this many newest runs of the same prod/cand pair; older ones are deleted. 0 = keep all. */
  keepRuns?: number;
  /**
   * Wall-clock cap for the whole run (minutes). On expiry, parity writes
   * a partial report and exits 130. Default: 30. Issue #56.
   */
  timeout?: number;
  /**
   * Alias for `flows` when only one flow is being run. CLI sugar that
   * commander maps before `runCommand` is invoked. Issue #53.
   */
  flow?: string;
  /**
   * Stream check results as JSON-Lines to a file path or `-` for stdout.
   * Lets agents/scripts consume each check as it completes, instead of
   * scraping the HTML report. Issue #53.
   */
  json?: string;
  /**
   * Tell the LLM to respond in Brazilian Portuguese. Only affects
   * LLM-generated content (issues, explain, prompts) — the static
   * HTML report stays in English. Issue #67.
   */
  pt?: boolean;
  /**
   * Force LLM provider. `claude-code` uses the local `claude` CLI via the
   * Claude Agent SDK. Defaults to auto-detect. Issue #66.
   */
  llm?: "anthropic" | "openrouter" | "claude-code" | "none" | "auto";
  /**
   * Per-feature model override: `<feature>=<model>,...`. See `src/llm/models.ts`
   * for the list of features. Issue #66.
   */
  llmModel?: string;
  /** Override the default tier (haiku/sonnet/opus). Issue #66. */
  llmTierDefault?: "haiku" | "sonnet" | "opus";
  /** Bump the reasoning-heavy features (explain/aggregation/visual) to opus. #256. */
  llmPremium?: boolean;
  /** Force every LLM call to use this exact model ID. Issue #66. */
  llmModelDefault?: string;
  /**
   * Disable the interactive selector prompt that auto-fires when running
   * in a TTY without an LLM provider. Set by `--no-interactive`. Issue #72.
   */
  interactive?: boolean;
  /**
   * Comma-separated module names and/or `check:<name>` entries to scope
   * the run to (M3 module selection). See `src/checks/modules.ts`.
   * Absent → all modules run (full back-compat).
   */
  only?: string;
  /**
   * Comma-separated module names and/or `check:<name>` entries to
   * subtract from the resolved set (applied after `--only`, or from the
   * full module set when `--only` is absent).
   */
  skip?: string;
  /**
   * Free-text reason for this run's scope — plumbed through to
   * `Run.selectionReason` in report.json. Purely informational for now;
   * a later phase may surface it more prominently.
   */
  why?: string;
}

type PresetDefaults = Partial<
  Pick<
    RunOptions,
    | "flows"
    | "viewports"
    | "vitalsPages"
    | "visualPages"
    | "noVisualDiff"
    | "autoSelectors"
    | "only"
  >
>;

/**
 * Named bundles of defaults so users don't have to remember every flag.
 * Individual flags passed by the user always win over preset values.
 */
const PRESETS: Record<NonNullable<RunOptions["preset"]>, PresetDefaults> = {
  // ~30s smoke run — homepage only, one viewport, skip extra crawls + LLM
  smoke: {
    flows: "homepage",
    viewports: "mobile",
    vitalsPages: 0,
    visualPages: 0,
    noVisualDiff: true,
    autoSelectors: false,
  },
  // Full audit — purchase journey + search + cart interactions, both viewports,
  // visual diff, extra vitals. Catches more regressions at the cost of ~2× runtime.
  full: {
    flows: "purchase-journey,search,cart-interactions",
    viewports: "mobile,desktop",
    vitalsPages: 10,
    visualPages: 5,
  },
  // CI-friendly — purchase journey on mobile, smaller crawls, no extra browser opens
  ci: {
    flows: "purchase-journey",
    viewports: "mobile",
    vitalsPages: 5,
    visualPages: 3,
    // Module-scoped (M3): CI cares about functional regressions, HTML
    // structure and console errors — not full SEO/visual/vitals audits.
    // Explicit `--only`/`--skip` from the user still wins (see applyPreset).
    only: "e2e,html,console",
  },
};

/**
 * Which flows to capture once module selection (`--only`/`--skip`) is in play.
 *
 * Issue #350: an explicit `--flows` used to be UNIONED with everything the selected modules need,
 * so `--flows plp` silently became all eight flows — and eight flows launching in parallel exhaust
 * the launch-phase budget, so the run timed out and reported a partial result. An explicit flag is
 * a scope, not an additive hint.
 *
 * The trap that made it easy to miss: the union fired for users who never passed `--only`. The
 * interactive module prompt writes `opts.only` as soon as any module is unchecked, and unchecking
 * one module does not shrink the flow set — `e2e` alone needs 7 flows and every other module needs
 * `homepage`, so 7-of-8 modules still resolves to all 8.
 *
 * `starved` is the flows the selected modules wanted that an explicit `--flows` left out; the
 * caller warns about them. Silently widening the scope was the bug, and silently narrowing it would
 * be the same mistake pointed the other way.
 *
 * Exported for unit testing; not meant to be called outside `runCommand`.
 */
/**
 * `--flows none`: capture no flow at all. A migration fix loop that names its pages (`--pages`)
 * gets everything it judges from the visual pass, and the purchase journey alone was most of the
 * collect phase. `none` is explicit on purpose: an empty `--flows` is a typo, and a typo must not
 * silently drop the checkout from a run that was meant to cover it. The checks that read a flow
 * report `skipped` when it was not captured (they already did, for `--flows homepage`), and the
 * run carries a `flows-skipped` caveat so the report says so without anyone reading the command.
 */
export function parseFlowsOption(raw: string): { flows: FlowName[]; none: boolean } {
  const names = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (names.length === 1 && names[0]!.toLowerCase() === "none") return { flows: [], none: true };
  return { flows: names as FlowName[], none: false };
}

export function resolveScopedFlows(args: {
  /** Parsed `--flows`/`--flow`. Empty when the user did not set it. */
  explicitFlows: FlowName[];
  /** What the selected modules need captured (a Set, as `resolveSelection` returns it). */
  selectionFlows: Iterable<FlowName>;
}): { flows: FlowName[]; starved: FlowName[] } {
  const needed = Array.from(args.selectionFlows);
  const flows =
    args.explicitFlows.length > 0
      ? Array.from(new Set(args.explicitFlows))
      : Array.from(new Set(needed));
  const starved = needed.filter((f) => !flows.includes(f));
  return { flows, starved };
}

/**
 * What the user named that the capability registry turned off, as messages; any one stops the run.
 * A flag may only narrow. A flow or module turned off by a decision in capabilities.json is an error.
 * One that is off only by default (`siteProfile: content`) is dropped out loud instead, because
 * the standard recipes name `plp,pdp` on every site; it is an error only when nothing asked is left.
 */
export function offRequests(
  off: CapabilitiesOff,
  asked: { profile?: string; flows?: readonly string[]; only?: string },
): string[] {
  const out = profileRefusals(off, asked.profile);
  for (const f of asked.flows ?? []) {
    const o = offOwner(off, "flows", f);
    if (o?.source === "file") out.push(offMessage(`flow ${f}`, o));
  }
  const entries = (asked.only ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  const dead = entries.flatMap((entry) => {
    const names = entry.startsWith("check:")
      ? [entry.slice("check:".length).trim()]
      : Object.hasOwn(MODULES, entry)
        ? MODULES[entry as ModuleName].checks
        : [];
    const owners = names.flatMap((n) => offOwner(off, "checks", n) ?? []);
    const first = owners[0];
    return first && owners.length === names.length ? [{ entry, first }] : [];
  });
  for (const { entry, first } of dead)
    if (first.source === "file" || dead.length === entries.length) out.push(offMessage(`--only ${entry}`, first));
  return out;
}

/**
 * The flows left once the ones owned by an off capability are gone; the SAME array when none is.
 * Never nothing: baseline checks still need pages. The home stands in, and for the purchase journey,
 * which visited them, also a listing and a product page (when `catalog` is on).
 */
export function withoutOffFlows(flows: FlowName[], off: CapabilitiesOff): FlowName[] {
  const applies = (f: FlowName) => !offOwner(off, "flows", f);
  if (flows.every(applies)) return flows;
  const standIn: FlowName[] = flows.includes("purchase-journey") ? ["homepage", "plp", "pdp"] : ["homepage"];
  return [...new Set([...standIn, ...flows])].filter(applies);
}

/**
 * Issue #178 (problem 2): `--pages`/`--pages-file` only scope the
 * visual-diff and vitals-extra-pages capture passes (see
 * `resolveExplicitPages` below, used for `visualPathsLimit`/`visualPaths`).
 * The `flows` crawl (default `purchase-journey`, or whatever `--flows`
 * names) discovers its own target pages independently — via
 * `.parityrc.json` `*UrlHint` overrides, sitemap/category-link discovery, or
 * hardcoded homepage click-throughs (see `src/engine/flows/*.ts`) — and
 * ignores `--pages` entirely. Surfacing that once, at the point flows are
 * about to run, beats letting users find out via 5 confused migration runs.
 * Exported for unit testing; not meant to be called outside `runCommand`.
 */
export function pagesFlowsScopeWarning(
  opts: Pick<RunOptions, "pages" | "pagesFile">,
  flows: readonly string[],
): string | null {
  if (!opts.pages && !opts.pagesFile) return null;
  if (flows.length === 0) return null;
  return `--pages/--pages-file only scope the visual-diff/vitals passes — the flows crawl (${flows.join(",")}) discovers its own pages; use --flows or .parityrc.json *UrlHint overrides to scope that.`;
}

function caveatsOrUndefined(caveats: RunCaveat[]): RunCaveat[] | undefined {
  return caveats.length > 0 ? caveats : undefined;
}

/**
 * Sitemap-dependent crawl passes are wasted work when no selected module
 * needs them — auto-zero them, only when the caller never touched the flag. Mutates `opts`;
 * returns the notes to print. Exported for unit testing.
 */
export function applySelectionDefaults(opts: RunOptions, modules: ModuleName[]): string[] {
  const notes: string[] = [];
  const needsSitemapPages = modules.some((m) => MODULES[m].needsSitemapPages);
  const needsVisualPass = modules.some((m) => MODULES[m].needsVisualPass);
  const VITALS_PAGES_DEFAULT = 10;
  const VISUAL_PAGES_DEFAULT = 5;
  if (!needsSitemapPages && opts.vitalsPages === VITALS_PAGES_DEFAULT) {
    opts.vitalsPages = 0;
    notes.push("vitals-pages auto-set to 0 (no selected module needs sitemap-page crawling)");
  }
  // Explicit --pages are only ever captured by the visual-diff pass; zeroing
  // it here dropped them silently and the report measured the flows' home
  // instead (#480).
  if (
    !needsVisualPass &&
    opts.visualPages === VISUAL_PAGES_DEFAULT &&
    !opts.pages &&
    !opts.pagesFile
  ) {
    opts.visualPages = 0;
    opts.noVisualDiff = true;
    notes.push("visual-pages auto-set to 0 (no selected module needs the visual-diff pass)");
  }
  return notes;
}

/**
 * How many pages the visual pass captures; 0 turns it (and the visual check,
 * which then reports `skipped`) off.
 *
 * `--no-visual-diff` arrives from commander as `visualDiff: false`, not as
 * `noVisualDiff` — presets and selection defaults set the latter, the flag
 * sets the former. Reading only `noVisualDiff` made the flag a no-op that
 * still paid the ~4 min visual pass. Both spellings are honoured here.
 */
export function resolveVisualPagesLimit(
  opts: RunOptions,
  explicitPathCount: number | null,
): number {
  if (opts.noVisualDiff || opts.visualDiff === false) return 0;
  return explicitPathCount ?? opts.visualPages ?? 5;
}

function applyPreset(opts: RunOptions): RunOptions {
  if (!opts.preset) return opts;
  const preset = PRESETS[opts.preset];
  if (!preset) return opts;
  // Merge preset BENEATH user-provided opts (user wins on every key explicitly set)
  // We detect "user-provided" as "not equal to commander's static default".
  const merged: RunOptions = { ...opts };
  // Defaults from commander that we treat as "not user-set" for the preset merge
  const COMMANDER_DEFAULTS: Record<string, unknown> = {
    flows: "purchase-journey",
    viewports: "mobile,desktop",
    vitalsPages: 10,
    visualPages: 5,
  };
  const mergedRec = merged as unknown as Record<string, unknown>;
  for (const [k, v] of Object.entries(preset)) {
    const currentVal = mergedRec[k];
    const defaultVal = COMMANDER_DEFAULTS[k];
    const isUserSet = currentVal !== undefined && currentVal !== defaultVal;
    if (!isUserSet) {
      mergedRec[k] = v;
    }
  }
  return merged;
}

const SEVERITY_RANK: Record<Issue["severity"], number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

/**
 * Apply `--llm*` flags to the provider/model registry. Returns a user-facing
 * error string if any flag was malformed; `null` on success. Called once
 * before any LLM activity. Issue #66.
 */
function applyLlmOptions(opts: RunOptions): string | null {
  const llmFlag = opts.llm;
  if (llmFlag && llmFlag !== "auto") {
    if (llmFlag === "none") {
      disableLlm();
    } else {
      const map: Record<string, Provider> = {
        anthropic: "anthropic",
        openrouter: "openrouter",
        "claude-code": "claude-agent-sdk",
      };
      const target = map[llmFlag];
      if (!target)
        return `--llm: invalid provider "${llmFlag}" (valid: anthropic, openrouter, claude-code, none, auto)`;
      const err = setForcedProvider(target);
      if (err) return err;
    }
  }
  if (opts.llmModel) {
    const { overrides, errors } = parseFeatureOverrides(opts.llmModel);
    if (errors.length) return `--llm-model: ${errors.join("; ")}`;
    applyModelOverrides({ perFeature: overrides });
  }
  if (opts.llmTierDefault) {
    const tier = opts.llmTierDefault as ModelTier;
    if (!["haiku", "sonnet", "opus"].includes(tier)) {
      return `--llm-tier-default: invalid tier "${opts.llmTierDefault}" (valid: haiku, sonnet, opus)`;
    }
    applyModelOverrides({ defaultTier: tier });
  }
  if (opts.llmModelDefault) {
    applyModelOverrides({ defaultModel: opts.llmModelDefault });
  }
  if (opts.llmPremium) {
    applyModelOverrides({ premium: true });
  }
  return null;
}

/**
 * Decides whether `--fail-on` should flip the exit code to 1. Runs
 * unconditionally — no `--ci` flag required (issue #178: `--ci` used to be
 * the only thing gating this check, but had no other effect anywhere in the
 * codebase, so a run with blocking issues silently exited 0 unless the
 * caller also remembered `--ci`).
 */
export function evaluateFailOnGate(
  allIssues: Issue[],
  failOn: string[],
  verdictStatus?: Verdict["status"],
): { exitCode: 0 | 1; message?: string } {
  // An inconclusive run has no issues to filter — it measured nothing — so the severity gate below
  // would pass it as clean. "No evidence" must not be indistinguishable from "evidence, all good"
  // to a CI gate, which is the whole failure in #350.
  if (verdictStatus === "inconclusive") {
    return {
      exitCode: 1,
      message:
        "\n  ✖ run inconclusivo — nenhum check executou, poucos julgaram, algum check no escopo não comparou nada, ou as páginas pedidas não foram medidas; não há resultado para aprovar — exit 1",
    };
  }
  const blocking = allIssues.filter((i) => failOn.includes(i.severity));
  if (blocking.length === 0) return { exitCode: 0 };
  return {
    exitCode: 1,
    message: `\n  ✖ ${blocking.length} issue(s) bloqueante(s) [${failOn.join(", ")}] — exit 1`,
  };
}

/**
 * How many prior comparable runs the score band looks at. Enough to show a
 * spread, few enough that a month-old run does not widen today's band.
 */
const SCORE_BAND_RUNS = 4;

/** Just the check names and statuses from a saved report, for the band. */
function readRunChecks(reportPath: string): Array<{ name: string; status: CheckResult["status"] }> {
  try {
    const raw = JSON.parse(readFileSync(reportPath, "utf8")) as {
      checks?: Array<{ name?: string; status?: string; excluded?: CheckResult["excluded"] }>;
    };
    return (raw.checks ?? [])
      .filter(
        (c): c is { name: string; status: CheckResult["status"] } =>
          typeof c.name === "string" && typeof c.status === "string" && !isExcluded(c),
      )
      .map((c) => ({ name: c.name, status: c.status }));
  } catch {
    return [];
  }
}

export async function runCommand(rawOpts: RunOptions): Promise<number> {
  const startedAt = Date.now();
  const meta: { pages?: number; viewports?: number; score?: number } = {};
  const exit = await runCommandInner(rawOpts, meta);
  // `run` has no --dir: the migration's `.parity` in the cwd, only if it exists.
  emitMeasure(resolve(".parity"), {
    command: "run",
    seconds: (Date.now() - startedAt) / 1000,
    ...meta,
    exit,
  });
  return exit;
}

async function runCommandInner(
  rawOpts: RunOptions,
  meta: { pages?: number; viewports?: number; score?: number },
): Promise<number> {
  // Before the single-site check below: with a golden, `--prod` is optional (the recording knows it).
  const goldenLoaded = rawOpts.golden ? loadGolden(rawOpts.golden) : undefined;
  if (goldenLoaded && "error" in goldenLoaded) {
    console.error(chalk.red(`  ${goldenLoaded.error}`));
    return 2;
  }
  const goldenRec = goldenLoaded?.rec;
  const userProd = rawOpts.prod;
  // Issue #141: `run` is a prod↔cand comparison and needs both URLs. When
  // only a single site is given, steer the user to `parity e2e` (which runs
  // the flows + all checks in single-site mode) instead of forcing a
  // degenerate `--prod X --cand X` self-comparison.
  if (!rawOpts.prod && !goldenRec) {
    const target = rawOpts.cand ?? "<url>";
    console.error(
      `${chalk.yellow("Single-site run?")} \`parity run\` compares two URLs (prod↔cand).\n  For one site, use: ${chalk.cyan(`parity e2e --url ${target}`)}\n  (runs the functional flows + all checks in single-site mode — no prod baseline needed).`,
    );
    return 2;
  }
  const opts = applyPreset(rawOpts);
  if (goldenRec) opts.prod = goldenRec.meta.prodUrl;
  // Both sides get the same options, and a golden is prod's side, captured once: its rules are taken from it.
  const { capture, mismatch } = captureRules(
    captureOptionsOf(opts),
    goldenRec?.meta.captureOptions,
    [opts.prod, opts.cand],
  );
  const ruleGap = goldenRec ? mismatch : null;
  if (ruleGap) {
    console.error(
      chalk.red(`  --golden ${opts.golden}: ${ruleGap}. Record prod again with the same options.`),
    );
    return 2;
  }
  if (capture) console.log(chalk.dim(`  capture options: ${describeCaptureOptions(capture)}`));
  // Before any capture: finding out the directory is taken after a multi-minute run would
  // either lose the run or tempt overwriting someone's recording.
  if (opts.record) {
    try {
      assertRecordDirFree(opts.record);
    } catch (err) {
      console.error(chalk.red(`  ${(err as Error).message}`));
      return 2;
    }
  }
  if (rawOpts.preset) {
    console.log(chalk.dim(`  preset: ${rawOpts.preset}`));
  }
  // Resolved before the first request: the profile/platform probe below is
  // already a prod fetch, and an unpinned one can read the other build.
  let pins: Record<Side, SidePin>;
  try {
    const pinRc = loadParityRc().pin;
    pins = {
      prod: resolveSidePin(opts.prod, pinRc?.prod, opts.prodCookie, opts.prodHeader),
      cand: resolveSidePin(opts.cand, pinRc?.cand, opts.candCookie, opts.candHeader),
    };
  } catch (err) {
    console.error(chalk.red(`  ${(err as Error).message}`));
    return 2;
  }
  for (const side of ["prod", "cand"] as const) {
    if (!isEmptyPin(pins[side]))
      console.log(chalk.dim(`  ${side} pinned: ${describePin(pins[side])}`));
  }
  const pinContext = (side: Side) => ({ cookies: pins[side].cookies, headers: pins[side].headers });
  if (opts.pt) setLlmLanguage("pt");
  // commander stores --no-interactive as `interactive: false`. We only act
  // on the explicit false; undefined leaves auto-detect alone. Issue #72.
  if (opts.interactive === false) disableInteractive();
  const llmCfgErr = applyLlmOptions(opts);
  if (llmCfgErr) {
    console.error(chalk.red(`  ${llmCfgErr}`));
    return 2;
  }
  // Read AFTER --llm flags are applied: --llm none disables the LLM even when
  // the env has a key. The visual pass no longer depends on it (heatmap engine).
  const llmStillAvailable = isLlmAvailable();
  // --- Capabilities (`.parity/capabilities.json`, else the migration's recorded siteProfile) ---
  // Before the prompt and the preset's own `--only`: only what the USER named can contradict it.
  const parityDir = resolve(opts.planDir ?? ".parity");
  let capabilitiesOff = capabilitiesOffOrExit(parityDir);
  const flowsGiven = rawOpts.flowsGiven ?? (rawOpts.flows ?? "purchase-journey") !== "purchase-journey";
  const refused = rawOpts.derived
    ? []
    : offRequests(capabilitiesOff, {
        profile: rawOpts.profile,
        flows: flowsGiven ? parseFlowsOption(rawOpts.flows).flows : [],
        only: rawOpts.only,
      });
  if (refused.length > 0) {
    for (const m of refused) console.error(chalk.red(`  ✖ ${m}`));
    return 2;
  }
  const sayOff = (off: CapabilitiesOff) => {
    for (const [id, o] of Object.entries(off))
      console.log(chalk.yellow(`  capability off: ${id} (${o.reason}); its checks are excluded, not passed`));
  };
  sayOff(capabilitiesOff);

  // M3 module selection (docs/ROADMAP-1.0.md phase A): resolve --only/--skip
  // into a concrete module/check/flow set. When neither flag (nor --preset,
  // which may set --only itself) is given in a TTY, nudge the dev with an
  // interactive checkbox prompt instead of silently running everything;
  // non-TTY/scripted callers just get a one-line heads-up and proceed
  // unchanged (no hard requirement — see ROADMAP-1.0's non-goals).
  let interactivePromptShown = false;
  if (!opts.only && !opts.skip && !rawOpts.preset) {
    if (process.stdin.isTTY && opts.interactive !== false) {
      const chosen = await promptForModuleSelection();
      interactivePromptShown = true;
      if (chosen && chosen.length < Object.keys(MODULES).length) {
        opts.only = chosen.join(",");
      }
    }
  }

  // --- Route scope (`.parity/routes.json`, opt-in) --------------------------------------------
  // Loaded before anything touches the sites. An invalid file stops the run: reading it as
  // "no scope" would crawl the whole domain, reading it as "nothing allowed" would report an
  // empty run as clean — both are the answer someone was hoping for.
  const routesScope = scopeOrExit({ routes: opts.routes, dir: opts.planDir });
  if (routesScope) {
    console.log(chalk.dim(`  routes scope: allow ${routesScope.allow.join(", ")}${routesScope.deny.length ? ` · deny ${routesScope.deny.join(", ")}` : ""}`));
  }

  // --- Site kind (commerce vs content) — scopes modules/flows/CEP (#254/#255) ---
  // Resolve BEFORE selection so a content site auto-drops the commerce e2e
  // journey/PLP/PDP/CEP instead of running them empty. One resolution for run,
  // e2e and sweep (`resolveSiteKind`): --profile, qa.json `site`, .parityrc.json
  // `profile`, migration.json `siteProfile`, then a golden's recorded profile,
  // then detection on the prod home (reused later for platform detection). The
  // rc profile is read from the FILE here: it used to be overwritten by this
  // run's own detection before anything read it.
  // A failed fetch defaults to `commerce` — the safe, unchanged behavior.
  let earlyProdHtml: string | null = null;
  const fileRc = loadParityRc();
  const resolvedKind = await resolveSiteKind({
    flag: opts.profile,
    dir: opts.planDir,
    rcProfile: fileRc.profile,
    golden: goldenRec?.ctx.rc.profile,
    detect: async () => {
      // Prod is not touched with a golden, not even for one recorded before it kept the profile.
      if (goldenRec) return null;
      const pv = (opts.viewports.split(",")[0]?.trim() as Viewport) || "mobile";
      earlyProdHtml = await fetchHomeHtml(opts.prod, pv, pinFetchHeaders(pins.prod));
      if (!earlyProdHtml) return null;
      const { profile: kind, evidence } = siteProfileWithEvidence({ url: opts.prod, html: earlyProdHtml });
      return { kind, evidence };
    },
  });
  if (!resolvedKind.ok) {
    console.error(chalk.red(`  ${resolvedKind.error}`));
    return 2;
  }
  const siteKind = resolvedKind.site;
  const profile: SiteProfile = siteKind.kind;
  console.log(chalk.dim(`  site kind: ${describeSiteKind(siteKind)}`));
  const isContentProfile = profile === "content";
  // A migration that recorded `content` is narrowed by its capabilities, check by check. The block
  // below drops the whole e2e module, and stays for a content site nobody recorded.
  let contentByRegistry = isContentProfile && recordedProfile(parityDir) === "content";
  // A store capability turned on in the file beats the kind, wherever the kind came from: the others go off, not the module.
  if (isContentProfile && !contentByRegistry && turnedOn(parityDir).flows.size > 0) {
    contentByRegistry = true;
    const said = capabilitiesOff;
    capabilitiesOff = capabilitiesOffIn(parityDir, true);
    sayOff(Object.fromEntries(Object.entries(capabilitiesOff).filter(([id]) => !Object.hasOwn(said, id))));
  }
  let moduleDropReason: string | undefined;
  if (isContentProfile && !contentByRegistry && !opts.only && !opts.skip) {
    opts.only = "seo,visual,vitals,cache,console,html,network";
    moduleDropReason =
      "profile: content → e2e module dropped (commerce purchase-journey/cart make no sense on a content site); pass --profile commerce to force";
    console.log(chalk.yellow(`  INCONCLUSIVE: ${moduleDropReason}`));
  }

  // The guard pauses every request for a round trip to this process, one side's far more than the
  // other's: a vitals delta would measure the guard. The module is left out, and says so.
  if (capture?.blockWrites) {
    opts.skip = opts.skip ? `${opts.skip},vitals` : "vitals";
    console.log(chalk.dim("  --block-writes: the vitals module is not measured (see docs/cli.md)"));
  }
  const selection = resolveSelection({ only: opts.only, skip: opts.skip });
  if (selection.errors.length > 0) {
    console.error(chalk.red("  --only/--skip: invalid value(s):"));
    for (const e of selection.errors) console.error(chalk.red(`    - ${e}`));
    console.error(chalk.dim(`\n  valid modules: ${Object.keys(MODULES).join(", ")}`));
    return 2;
  }
  const hasSelection = Boolean(opts.only || opts.skip);

  const FLOWS_COMMANDER_DEFAULT = "purchase-journey";
  const userSetFlows = rawOpts.flows !== undefined && rawOpts.flows !== FLOWS_COMMANDER_DEFAULT;

  let flows: FlowName[];
  const parsedFlows = parseFlowsOption(opts.flows);
  const flowsSkipped = userSetFlows && parsedFlows.none;
  if (flowsSkipped) {
    flows = [];
    console.log(
      chalk.dim(
        "  flows: none (--flows none) — no flow is captured; checks that read a flow report skipped",
      ),
    );
  } else if (hasSelection) {
    const explicitFlows = userSetFlows ? parsedFlows.flows : [];
    const scoped = resolveScopedFlows({ explicitFlows, selectionFlows: selection.flows });
    flows = scoped.flows;
    console.log(
      chalk.dim(
        `  modules: ${selection.modules.join(", ") || "(none)"} → flows: ${flows.join(",")}${
          explicitFlows.length > 0 ? " (scoped by --flows)" : ""
        }`,
      ),
    );
    if (scoped.starved.length > 0) {
      console.log(
        chalk.yellow(
          `  ! --flows leaves out ${scoped.starved.join(",")}, which the selected modules capture from — those checks may have nothing to analyze`,
        ),
      );
    }
  } else {
    flows = opts.flows.split(",").map((s) => s.trim()) as FlowName[];
    if (!interactivePromptShown) {
      console.log(
        chalk.dim(
          "  no --only/--skip given — running ALL modules; pass --only to scope the run for a lighter/faster result",
        ),
      );
    }
  }

  // Content profile: PLP/PDP don't exist — scope flows to the homepage (plus
  // any content route the user asked for explicitly), never plp/pdp (#255).
  if (isContentProfile && !contentByRegistry && !flowsSkipped) {
    const before = flows.join(",");
    flows = flows.filter((f) => f !== "plp" && f !== "pdp");
    if (!flows.includes("homepage")) flows.unshift("homepage");
    if (before !== flows.join(",")) {
      console.log(
        chalk.dim(
          `  profile: content → flows scoped to ${flows.join(",")} (dropped plp/pdp; was: ${before}); CEP skipped`,
        ),
      );
    }
  }

  const applicable = withoutOffFlows(flows, capabilitiesOff);
  if (applicable !== flows) {
    console.log(chalk.dim(`  capabilities: flows ${applicable.join(",")} (was ${flows.join(",")})`));
    flows = applicable;
  }

  // A route scope: flows find their own pages by clicking from the home (nav, categories, PDP
  // links), which a URL filter cannot bound. Only the home flow can be pinned, and only when
  // the home itself is in scope; every other flow is dropped, loudly.
  if (routesScope && !flowsSkipped) {
    const before = flows.join(",");
    flows = allowsEverything(routesScope)
      ? flows
      : inScope("/", routesScope)
        ? flows.filter((f) => f === "homepage")
        : [];
    if (before !== flows.join(",")) {
      console.log(
        chalk.dim(
          `  routes scope: flows ${flows.join(",") || "none"} (dropped ${before}: they discover pages by clicking and cannot be bounded to the allow-list)`,
        ),
      );
    }
  }

  // A flow that exists to write (a cart, a login, a checkout) cannot run with its writes stopped and
  // still mean anything, nor run without the guard the caller asked for: it is refused, before any load.
  const writing = capture?.blockWrites
    ? flows.filter((f) => (WRITING_FLOWS as readonly string[]).includes(f))
    : [];
  if (writing.length) {
    console.error(
      chalk.red(
        `  --block-writes: flow(s) ${writing.join(",")} exist to write and are refused. Pass --flows without them (e.g. --flows homepage,plp,pdp,search).`,
      ),
    );
    return 2;
  }

  const pagesScopeWarning = pagesFlowsScopeWarning(opts, flows);
  if (pagesScopeWarning) {
    console.log(chalk.dim(`  ${pagesScopeWarning}`));
  }

  if (hasSelection) {
    for (const note of applySelectionDefaults(opts, selection.modules)) {
      console.log(chalk.dim(`  ${note}`));
    }
  }

  const viewports = opts.viewports.split(",").map((s) => s.trim()) as Viewport[];
  const failOn = opts.failOn
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean) as Issue["severity"][];

  // Everything the golden can be checked against is known now; none of it needs a browser or prod.
  let explicitForGolden: PagePathPair[] | null = null;
  if (goldenRec) {
    try {
      explicitForGolden = resolveExplicitPages(opts.pagesFile, opts.pages);
    } catch (err) {
      console.error(chalk.red(`  ${(err as Error).message}`));
      return 2;
    }
  }
  const goldenPlan = goldenRec
    ? planGoldenRun(goldenRec, {
        prod: userProd,
        viewports,
        checkNames: hasSelection ? selection.checkNames : undefined,
        capabilitiesOff,
        flows,
        explicitPages: explicitForGolden,
        visualPagesLimit: resolveVisualPagesLimit(opts, explicitForGolden?.length ?? null),
        vitalsPagesLimit: opts.vitalsPages ?? (isLocalhost(opts.cand) ? 3 : 10),
      })
    : undefined;
  if (goldenRec && goldenPlan) {
    if (goldenPlan.errors.length > 0) {
      console.error(chalk.red(`  --golden ${opts.golden}: cannot use this recording:`));
      for (const e of goldenPlan.errors) console.error(chalk.red(`    - ${e}`));
      return 2;
    }
    const age = goldenAge(goldenRec.meta.recordedAt);
    const line = `  prod: from golden ${opts.golden} (recorded ${goldenRec.meta.recordedAt}, ${age.text}) — prod is not captured by this run`;
    console.log(
      age.warn ? chalk.yellow(`${line}; older than a week, prod may have moved`) : chalk.dim(line),
    );
    for (const w of goldenPlan.warnings) console.log(chalk.yellow(`  ! ${w}`));
    if (goldenRec.missingFiles.length > 0) {
      console.log(
        chalk.yellow(
          `  ! ${goldenRec.missingFiles.length} file(s) the golden references were missing when it was saved`,
        ),
      );
    }
  }

  // A golden carries the rc the recorded run resolved (prod-discovered selectors included).
  const rc = goldenRec ? structuredClone(goldenRec.ctx.rc) : fileRc;
  rc.profile = profile;
  // Content sites have no shipping/CEP flow — skip it (#255). Commerce keeps
  // the CLI value / .parityrc default.
  rc.cep = isContentProfile ? "" : opts.cep || rc.cep;
  // --add-to-cart-timeout overrides .parityrc.json addToCartConfirmMs (#143).
  if (typeof opts.addToCartTimeout === "number" && Number.isFinite(opts.addToCartTimeout)) {
    rc.addToCartConfirmMs = opts.addToCartTimeout;
  }
  // Resolved before any browser starts: a typo or a device-only id must cost nothing and say why.
  const scenarioIds = opts.scenario !== undefined ? opts.scenario.split(",") : (rc.scenarios ?? []);
  const scenarioRes = resolveScenarios(scenarioIds);
  if (!scenarioRes.ok) {
    console.error(chalk.red(`\n  ✖ --scenario: ${scenarioRes.reason}\n`));
    return 2;
  }
  const scenarios = scenarioRes.scenarios;
  const ignore = loadParityIgnore();
  // Plan decisions (#541). An explicit --plan-dir that holds no plan is an error worth saying; the
  // implicit ./.parity simply may not exist (a plain `parity run` outside a migration).
  let planRules: ExpectedDivergence[] = [];
  try {
    const plan = loadPlan(resolve(opts.planDir ?? ".parity"));
    if (plan) planRules = planDecisionRules(plan);
    else if (opts.planDir)
      console.error(chalk.yellow(`  --plan-dir: no migration-plan.json in ${opts.planDir}`));
  } catch (err) {
    console.error(chalk.yellow(`  plan decisions not read: ${(err as Error).message}`));
  }
  // Apps the owner left out (#1067): their own sections are accepted like an as-is row, and the run
  // says which, beside the score. A score that drops a section unsaid reads as a covered page.
  let notCovered: NotCovered[] = [];
  try {
    const apps = appsView(resolve(opts.planDir ?? ".parity"));
    planRules = [...planRules, ...appLeaveOutRules(apps)];
    notCovered = notCoveredBy(apps);
  } catch (err) {
    console.error(chalk.yellow(`  app decisions not read: ${(err as Error).message}`));
  }

  if (isLlmAvailable()) {
    console.log(chalk.dim(`  llm: ${providerLabel()}`));
  } else {
    console.log(chalk.dim("  llm: offline (LLM keys ausentes — selector discovery pulado)"));
  }
  if (isInteractiveMode()) {
    console.log(
      chalk.dim(
        "  interactive: enabled — TTY + no LLM. Missing selectors will pause to prompt (disable with --no-interactive). Issue #72.",
      ),
    );
  }

  // Pre-flight: confirm both URLs respond before spending 10 minutes on a
  // doomed run. We send the UA of the first viewport so the warm-up hits the
  // same device-segmented cache bucket the measurement loop will read from.
  const primaryViewport = viewports[0] ?? "mobile";
  const preflight = await preflightCheck(
    opts.prod,
    opts.cand,
    primaryViewport,
    pins,
    Boolean(goldenRec),
    capture,
  );
  if (!preflight.ok) {
    console.error(chalk.red("\n  ✖ pre-flight falhou:"));
    for (const err of preflight.errors) console.error(chalk.red(`    - ${err}`));
    console.error(chalk.dim("\n  dica: verifique se as URLs estão corretas e acessíveis"));
    return 2;
  }

  // Load learned-selectors library + detect platform from prod home
  const learned = loadLearned();
  const learnedBefore = JSON.stringify(learned);
  let platform: Platform = "custom";
  // Reuse the home HTML already fetched for profile auto-detection (avoids a
  // second GET); re-fetch only if profile was set explicitly via --profile.
  const prodHomeHtml = goldenRec
    ? null
    : (earlyProdHtml ??
      (await fetchHomeHtml(opts.prod, primaryViewport, pinFetchHeaders(pins.prod))));
  if (goldenRec) platform = goldenPlatform(goldenRec);
  if (prodHomeHtml) {
    platform = detectPlatform({ url: opts.prod, html: prodHomeHtml });
    console.log(chalk.dim(`  Detected platform: ${platform === "custom" ? "unknown" : platform}`));
  }
  const prodHost = hostOf(opts.prod);
  let promotedCount = 0;
  let deprecatedCount = 0;

  // LLM-based selector discovery (auto, but user .parityrc.json overrides
  // always win). Shared with `parity e2e` via runSelectorDiscoveryPass —
  // grounds PDP/PLP-only keys in real markup, live-validates, merges into
  // rc.selectors, and seeds learned-selectors. Mutates rc + learned in place.
  // A golden's rc already holds what discovery found on prod; discovering again would load prod.
  const wantsAutoSelectors = opts.autoSelectors !== false && isLlmAvailable() && !goldenRec;
  // Capture the browser handed back by discovery so we can reuse it for the
  // main collect pass instead of launching a second Chromium (issue #167).
  // Mirrors `e2e.ts`. Without this, `parity run` left the discovery/live-
  // validation Chromium open for the whole run (an orphaned process alongside
  // the main browser) and drove machines into the OOM killer.
  let discoveryBrowser: Browser | null = null;
  if (wantsAutoSelectors) {
    discoveryBrowser = await runSelectorDiscoveryPass({
      url: opts.prod,
      viewport: primaryViewport,
      rc,
      learned,
      platform,
      host: prodHost,
      refreshSelectors: opts.refreshSelectors === true,
      homeHtml: prodHomeHtml,
      parityDir,
      capture,
    });
  }

  const runId = newRunId();
  const paths = createRunDir(opts.output, runId);
  const startedAt = Date.now();
  const timestamp = new Date().toISOString();

  // Issue #53: JSON-Lines streaming for agents/scripts. Opened now so the
  // metadata line lands before any check noise; closed in `finally`.
  const jsonl = opts.json ? new JsonlWriter(opts.json) : null;
  jsonl?.write({
    type: "metadata",
    schemaVersion: "1.0",
    runId,
    prodUrl: opts.prod,
    candUrl: opts.cand,
    flows: flows as string[],
    viewports: viewports as string[],
    timestamp,
  });

  console.log(chalk.bold(`\n  parity run ${runId}`));
  console.log(chalk.dim(`  prod: ${opts.prod}`));
  console.log(chalk.dim(`  cand: ${opts.cand}`));
  console.log(
    chalk.dim(
      `  profile: ${profile} · flows: ${flows.join(", ") || "none"} · viewports: ${viewports.join(", ")}${rc.cep ? ` · CEP: ${rc.cep}` : ""}\n`,
    ),
  );

  const spinner = ora("Launching browser…").start();
  let browser: Browser | null = null;
  /** `--block-writes` / `--keep-consent` / `--browser-path`: what the report says of them (#1242). */
  let captureRecord: CaptureOptionsRecord | undefined;
  const allFlowCaptures: FlowCapture[] = [];
  const allPageCaptures: PageCapture[] = [];

  // Always-visible elapsed counter. From the moment "Launching browser…"
  // appears the user sees `⏱ 04:32 · <whatever the current label is>`
  // refreshed every second — no more silent terminals for minutes. The
  // `setSpinnerLabel` wrapper is used in place of `spinner.text = …`
  // anywhere that wants to set what's *happening now*; the ticker
  // re-renders the prefix every second from the stored label so the
  // elapsed time always advances even if no new step events arrive.
  let currentSpinnerLabel = "Launching browser…";
  const renderSpinner = (): void => {
    const elapsedSec = Math.floor((Date.now() - startedAt) / 1000);
    const min = Math.floor(elapsedSec / 60);
    const sec = elapsedSec % 60;
    const mmss = `${min.toString().padStart(2, "0")}:${sec.toString().padStart(2, "0")}`;
    spinner.text = `${chalk.dim(`⏱ ${mmss} ·`)} ${currentSpinnerLabel}`;
  };
  const setSpinnerLabel = (label: string): void => {
    currentSpinnerLabel = label;
    renderSpinner();
  };
  setSpinnerLabel("Launching browser…");
  const elapsedTicker = setInterval(renderSpinner, 1000);
  elapsedTicker.unref?.();

  // Per-phase timing accumulator. Each phase boundary pushes its duration
  // so the report header + console summary can show where the wall-clock
  // actually went (observability follow-up to #56's `currentPhase`).
  const timings = new TimingRegistry();
  let phaseStart = performance.now();
  const stampPhase = (label: string): void => {
    timings.push(label, performance.now() - phaseStart);
    phaseStart = performance.now();
  };

  // Issue #56: install SIGINT/SIGTERM + global timeout so a Ctrl-C or a
  // wedged phase doesn't leave the user with no report. The shutdown
  // helper is idempotent (a 2nd signal hard-exits 130).
  let currentPhase = "launch";
  let shuttingDown = false;
  const partialChecks: CheckResult[] = [];
  let goldenFetch: ReturnType<typeof installGoldenFetch> | undefined;
  // Close the browser but never let a wedged Chromium block process exit:
  // race the graceful close against a short cap. Previously `shutdown` fired
  // `browser.close()` fire-and-forget and immediately called
  // `process.exit(130)`, which killed Node before the close completed and
  // orphaned the Chromium process on every Ctrl-C / timeout (issue #167).
  // `browser.close()` terminates the Chromium subprocess; awaiting it (capped)
  // ensures that actually happens before we exit.
  const forceCloseBrowser = async (b: Browser | null, capMs: number): Promise<void> => {
    if (!b) return;
    await Promise.race([
      b.close().catch(() => undefined),
      new Promise<void>((resolve) => setTimeout(resolve, capMs)),
    ]);
  };
  const shutdown = async (reason: string) => {
    if (shuttingDown) {
      // 2nd signal: hard exit. The 1st already kicked off cleanup.
      process.stderr.write("\n  segunda interrupção — forçando saída.\n");
      process.exit(130);
    }
    shuttingDown = true;
    spinner.stop();
    process.stderr.write(
      `\n  ⚠ run interrompido (${reason}) durante "${currentPhase}" — escrevendo report parcial…\n`,
    );
    try {
      // Stamp the current in-flight phase so the user sees how long the
      // wedged phase lasted before the interrupt. Snapshot timings now
      // so the partial report carries the "where the time went so far"
      // data — the PR's motivating use case (review feedback on PR #60).
      stampPhase(currentPhase);
      const partialTimings = timings.finalize();
      const partial = buildPartialRun({
        runId,
        timestamp,
        prodUrl: opts.prod,
        candUrl: opts.cand,
        flows,
        viewports,
        cep: rc.cep,
        startedAt,
        flowCaptures: allFlowCaptures,
        checks: partialChecks,
        partialReason: `${reason} during ${currentPhase}`,
        timings: partialTimings,
      });
      const where = writeRunReport(paths, partial, Boolean(opts.html || opts.open), parityDir);
      process.stderr.write(`  report parcial:\n${where.map((l) => `  ${l}\n`).join("")}`);
      // Print the timing summary to stderr too so the shutdown path
      // surfaces it (success path prints to stdout).
      process.stderr.write(
        `\n${formatTimingsSummary(partialTimings, buildFlowBreakdown(allFlowCaptures))}\n`,
      );
    } catch (err) {
      process.stderr.write(`  falha escrevendo report parcial: ${(err as Error).message}\n`);
    }
    // Best-effort browser close, capped so a wedged Chromium can't block the
    // exit — then SIGKILL the subprocess so we never orphan it.
    await forceCloseBrowser(browser, 3_000);
    process.exit(130);
  };
  const onSignal = (sig: NodeJS.Signals) => {
    void shutdown(`signal ${sig}`);
  };
  process.on("SIGINT", onSignal);
  process.on("SIGTERM", onSignal);

  // One config shared by both sides and every viewport: equal treatment is
  // the whole point — warming only one side would manufacture the very
  // asymmetry it exists to remove.
  const warmPlan = resolveVitalsWarm(opts);
  const vitalsWarm: VitalsWarmConfig | undefined =
    warmPlan.loads > 0 ? { loads: warmPlan.loads, stats: newVitalsWarmStats() } : undefined;
  if (vitalsWarm) {
    console.log(
      chalk.dim(
        `  vitals warm-up: ${vitalsWarm.loads} throwaway load(s) per page on both sides before measuring (--no-warm to disable)`,
      ),
    );
  } else if (warmPlan.skippedReason === "bypass-cache") {
    console.log(chalk.dim("  vitals warm-up: off (--bypass-cache measures cold on purpose)"));
  }

  // A local dev candidate compiles each route on its first request; see engine/cand-prime.ts.
  // Independent of `--no-warm`/`--bypass-cache`: priming is cand-only and measures nothing, and a
  // compile cache is not an HTTP cache, so `--bypass-cache` does not make a cold compile any less cold.
  const primeEnabled = opts.primeCand !== false && isLocalhost(opts.cand);
  const primed = new Set<string>();
  // What each primed candidate URL answered while the server was fresh; see engine/cand-health.ts.
  const candBaselines = new Map<string, CandProbe>();
  const primeAcc: PrimeResult = { attempted: 0, failed: [], totalMs: 0 };
  const candRetry = { retried: 0, recovered: 0 };
  const retrying = new Set<object>();
  // Warm-up (both sides) and priming loads together: the share that never answered.
  const warmLoadsNow = () => ({
    total: primeAcc.attempted + (vitalsWarm?.stats.loads ?? 0),
    failed: primeAcc.failed.length + (vitalsWarm?.stats.failed ?? 0),
  });
  let coldWarned = false;
  // The warm-up's own failure count only prints after the last pass, which is how a run of
  // 18-of-22 timeouts scrolled past; say it as soon as the numbers so far show it.
  const warnIfCold = (): void => {
    const loads = warmLoadsNow();
    if (coldWarned || !isColdCandidate(loads)) return;
    coldWarned = true;
    console.log(
      chalk.yellow(
        `  ! ${loads.failed} of ${loads.total} warm-up/priming loads never answered — the server looks cold or unhealthy. Captures that follow will likely time out. Wait for it to finish starting, or request each route once, then re-run.`,
      ),
    );
  };
  const primeCand = async (candPaths: string[]): Promise<void> => {
    if (!primeEnabled || !browser) return;
    const urls = planCandPrime(opts.cand, candPaths, primed);
    if (urls.length === 0) return;
    console.log(
      chalk.dim(`  priming cand: ${urls.length} URL(s), one at a time (--no-prime-cand to skip)`),
    );
    const r = await primeCandUrls(
      browser,
      urls,
      primed,
      {
        viewport: viewports[0]!,
        cookies: pins.cand.cookies,
        headers: pins.cand.headers,
      },
      candBaselines,
    );
    primeAcc.attempted += r.attempted;
    primeAcc.failed.push(...r.failed);
    primeAcc.totalMs += r.totalMs;
    // Reported as its own timing line, so it must not also land in the phase it ran inside.
    phaseStart += r.totalMs;
    warnIfCold();
  };
  // One more sequential attempt, after a pass's parallel batch, for local-candidate captures that
  // never answered. Never prod, never a 404/500 (needsRetry). A recovered capture replaces the failed one.
  const retryColdCand = async <T extends { path: string; viewport: Viewport; side: Side }>(
    pass: "extra" | "visual",
    passTasks: T[],
    runTask: (t: T) => Promise<void>,
  ): Promise<void> => {
    const capOf = (t: T) => {
      const url = new URL(t.path, opts.cand).toString();
      return allPageCaptures.find(
        (c) => c.pass === pass && c.side === "cand" && c.viewport === t.viewport && c.url === url,
      );
    };
    for (const t of passTasks.filter((x) => needsRetry(x.side, opts.cand, capOf(x)))) {
      const old = capOf(t);
      const before = allPageCaptures.length;
      retrying.add(t);
      candRetry.retried++;
      await runTask(t);
      if (allPageCaptures.length === before) continue;
      const fresh = allPageCaptures[allPageCaptures.length - 1]!;
      if (fresh.status > 0) candRetry.recovered++;
      if (old) {
        allPageCaptures.splice(allPageCaptures.indexOf(old), 1);
        const fi = allFlowCaptures.findIndex((f) => f.pages.length === 1 && f.pages[0] === old);
        if (fi >= 0) allFlowCaptures.splice(fi, 1);
      }
    }
  };

  const timeoutMinutes = Math.max(1, Math.floor(opts.timeout ?? 30));
  const globalTimeoutTimer = setTimeout(() => {
    void shutdown(`timeout ${timeoutMinutes}min`);
  }, timeoutMinutes * 60_000);
  // Don't block process exit on the timer.
  globalTimeoutTimer.unref?.();

  try {
    // Reuse the discovery/live-validation browser when present, otherwise
    // launch a fresh one. Assigning to `browser` here means the SIGINT/timeout
    // `shutdown` handler and the outer `finally` both close it (issue #167).
    browser = discoveryBrowser ?? (await launchBrowser({ headless: true, capture }));

    if (opts.warmup) {
      const warmupSpinner = ora("Warmup: bustando cache em prod + cand…").start();
      const result = await warmupTargets({
        urls: goldenRec ? [opts.cand] : [opts.prod, opts.cand],
        headersFor: goldenRec
          ? [pinFetchHeaders(pins.cand)]
          : [pinFetchHeaders(pins.prod), pinFetchHeaders(pins.cand)],
        viewports,
        bypassCache: opts.bypassCache !== false,
      });
      if (result.failed.length === 0) {
        warmupSpinner.succeed(
          `Warmup ok — ${result.succeeded}/${result.attempted} workers serviram resposta fresca`,
        );
      } else if (result.succeeded > 0) {
        const failureSummary = result.failed
          .slice(0, 3)
          .map((f) => `${f.viewport}/${hostOf(f.url)} (${f.reason})`)
          .join("; ");
        warmupSpinner.warn(
          `Warmup parcial — ${result.succeeded}/${result.attempted} ok; ${result.failed.length} falha(s): ${failureSummary}`,
        );
      } else {
        const firstReason = result.failed[0]?.reason ?? "unknown";
        warmupSpinner.fail(
          `Warmup falhou — 0/${result.attempted} requests ok. Cache pode estar stale. Primeira falha: ${firstReason}`,
        );
      }
    }

    // Per-side runner. Sides for a given viewport are independent (each
    // creates its own BrowserContext, writes to its own HAR/trace path)
    // so prod and cand can — and now do — run in parallel. The function
    // returns its captures + promotion deltas instead of mutating the
    // outer accumulators directly; the caller merges after Promise.all
    // resolves so `learned`, `allFlowCaptures`, etc. never see partial
    // writes from the racing side.
    // Playwright tracing with screenshots+snapshots accumulates a large
    // per-context buffer in the Chromium process for the whole flow sequence
    // (up to 420s), across up to 4 concurrent contexts — a real memory cost.
    // Nothing in the report or checks reads the trace; it's a human debugging
    // artifact only. Gate it behind PARITY_TRACE=1 so the default run doesn't
    // pay for it.
    const traceEnabled = process.env.PARITY_TRACE === "1";
    // A golden stands in for prod in all three capture passes; only cand is captured live.
    const liveSides: Side[] = goldenRec ? ["cand"] : ["prod", "cand"];
    const runOneSide = async (
      viewport: Viewport,
      side: Side,
    ): Promise<{ captures: FlowCapture[]; pages: PageCapture[] }> => {
      const baseUrl = side === "prod" ? opts.prod : opts.cand;
      // Same reasoning for the HAR: ~18 MB per viewport × side (a fifth of a run dir), held in
      // Chromium for the whole flow sequence, and no check or report reads it — issue evidence is
      // screenshots. `PARITY_HAR=1` brings it back for a human debugging a request waterfall.
      const harEnabled = process.env.PARITY_HAR === "1";
      const harPath = harEnabled ? join(paths.harDir, `${viewport}-${side}.har`) : undefined;
      const tracePath = traceEnabled ? join(paths.tracesDir, `${viewport}-${side}.zip`) : null;
      const ctx = await newContext(browser!, {
        viewport,
        harPath,
        tracesDir: traceEnabled ? paths.tracesDir : undefined,
        cohortCookieValue: "control",
        noCache: opts.bypassCache,
        ...pinContext(side),
      });
      setVitalsWarm(ctx, vitalsWarm);
      await installVitalsCollector(ctx);
      const captures: FlowCapture[] = [];
      const pages: PageCapture[] = [];
      try {
        for (const flow of flows) {
          const flowStart = Date.now();
          let lastStepTotal = 0;
          const sideTag = side === "prod" ? chalk.cyan("prod") : chalk.magenta("cand");
          const prefix = `${chalk.dim(`[${viewport}/`)}${sideTag}${chalk.dim("]")}`;
          setSpinnerLabel(`${prefix} ${flow}: starting…`);
          // No count: the sides and viewports run their flows at once, each at its own step.
          stepProgress({ what: "flow", label: `${flow} (${viewport})` });
          const cap = await runFlow(flow, {
            baseUrl,
            accountHost: hostOf(opts.prod),
            side,
            viewport,
            rc,
            ctx,
            outDir: paths.screenshotsDir,
            runId,
            learned,
            platform,
            parityDir,
            recoveryBudget: 3,
            acceptProdQuirks: opts.acceptProdQuirks,
            onStep: (event) => {
              if (event.phase === "start") {
                lastStepTotal = event.total;
                setSpinnerLabel(
                  `${prefix} ${flow} ${chalk.dim(`${event.index}/${event.total}`)} ${event.name}…`,
                );
              }
            },
          });
          // Per-flow summary line: prints permanently above the live
          // spinner so the user can see exactly where each side ended.
          // Showing `2/9 stopped at open-minicart` makes the ratio
          // meaningful across sides ("desk got further than mobile").
          const okSteps = cap.steps?.filter((s) => s.status === "ok").length ?? 0;
          const recorded = cap.steps?.length ?? 0;
          const target = lastStepTotal || recorded;
          const failed = cap.steps?.find((s) => s.status === "failed");
          const lastStep = cap.steps?.[cap.steps.length - 1];
          const elapsedDim = chalk.dim(`${((Date.now() - flowStart) / 1000).toFixed(1)}s`);
          const counts = target > 0 ? chalk.dim(`${okSteps}/${target}`) : "";
          let glyph: string;
          let detail: string;
          if (failed) {
            glyph = chalk.red("✗");
            detail = `stopped at ${chalk.yellow(failed.name)}`;
          } else if (target > 0 && okSteps < target) {
            glyph = chalk.yellow("▴");
            detail = lastStep ? `ended at ${chalk.dim(lastStep.name)}` : "incomplete";
          } else {
            glyph = chalk.green("✓");
            detail = "";
          }
          const summary = `${glyph} ${prefix} ${flow} ${counts} ${detail} ${elapsedDim}`
            .replace(/\s+/g, " ")
            .trim();
          spinner.stopAndPersist({ symbol: "", text: summary });
          setSpinnerLabel(`${prefix} ${flow} done — next…`);
          spinner.start();
          captures.push(cap);
          for (const p of cap.pages) pages.push(p);
        }
      } finally {
        if (tracePath) await stopTracing(ctx, tracePath).catch(() => undefined);
        await ctx.close();
      }
      return { captures, pages };
    };

    // Per-viewport runner. Each viewport runs its two sides in parallel
    // (via runOneSide × Promise.all). Viewports themselves can also run
    // in parallel — up to `maxViewportConcurrency` (default 2, i.e. the
    // default mobile+desktop set runs fully parallel). Cap exists for
    // memory-constrained machines and for runs with >2 viewports.
    const runOneViewport = async (viewport: Viewport): Promise<void> => {
      const [prodResult, candResult] = await Promise.all([
        goldenRec ? { captures: [], pages: [] } : runOneSide(viewport, "prod"),
        runOneSide(viewport, "cand"),
      ]);
      // Merge into shared accumulators sequentially (single-threaded
      // after the awaits, so no need for locks). Promotion runs here too
      // so `learned` is never touched concurrently — promoteStepsFromFlow
      // is deterministic over captures, so the deferral changes no
      // semantics.
      for (const r of [prodResult, candResult]) {
        for (const cap of r.captures) {
          allFlowCaptures.push(cap);
          if (opts.learn !== false) {
            const result = promoteStepsFromFlow(learned, platform, prodHost, cap);
            promotedCount += result.promoted;
            deprecatedCount += result.deprecated;
          }
        }
        for (const p of r.pages) allPageCaptures.push(p);
      }
    };

    const maxViewportConcurrency = Math.max(1, opts.maxViewportConcurrency ?? 2);
    // Flows discover their own pages at run time, so only the entry page is known here; the
    // vitals and visual passes prime their own lists below, once discovery has produced them.
    await primeCand(["/"]);
    await runWithConcurrency(viewports, maxViewportConcurrency, runOneViewport);
    stampPhase("collect");
    warnIfCold();
    spinner.succeed("Coleta concluída");

    // LLM PDP cross-site matcher: confirm prod and cand opened the same product
    if (isLlmAvailable()) {
      const prodPdp = findPdpCapture(allFlowCaptures, "prod");
      const candPdp = findPdpCapture(allFlowCaptures, "cand");
      if (prodPdp && candPdp) {
        const fpProd = fingerprintPdp(prodPdp.html ?? "");
        const fpCand = fingerprintPdp(candPdp.html ?? "");
        const verdict = await matchPdps(fpProd, fpCand);
        if (verdict !== "same") {
          spinner.warn(
            `PDP cross-site matcher: '${verdict}' (prod="${fpProd.name ?? "?"}" cand="${fpCand.name ?? "?"}")`,
          );
        }
      }
    }

    // Persist learned-selectors if it changed
    if (opts.learn !== false && JSON.stringify(learned) !== learnedBefore) {
      saveLearned(learned);
    }

    // Extra vitals coverage: crawl additional pages from sitemap to enrich the Vitals tab.
    // Issue #55: a Vite/Webpack dev server (cand=localhost) never reaches
    // networkidle because HMR/SSE keep the network busy. We auto-detect and
    // (a) cap vitalsPages at 3 unless the user opted into more, (b) tell
    // capturePage to skip networkidle entirely.
    const candIsDevServer = isLocalhost(opts.cand);
    const vitalsPagesDefault = candIsDevServer ? 3 : 10;
    const vitalsPagesLimit = opts.vitalsPages ?? vitalsPagesDefault;
    // Issue #179: --runs repeats just the vitals-collecting navigation and
    // aggregates median/p75/min/max, shrinking the run-to-run jitter false
    // positives that `web-vitals-mobile` otherwise flags. Default 1 (off).
    const vitalsRuns = Math.max(1, Number.parseInt(opts.runs, 10) || 1);
    if (candIsDevServer && vitalsPagesLimit > 0) {
      console.log(
        chalk.dim(
          `  cand=localhost detectado — vitals-pages=${vitalsPagesLimit}, networkidle desabilitado (issue #55)`,
        ),
      );
    }
    if (browser && vitalsPagesLimit > 0) {
      currentPhase = "vitals-pages";
      const extraSpinner = ora("Coletando vitals em páginas extras…").start();
      const vitalsHb = attachSpinnerHeartbeat(extraSpinner, {
        baseText: "Coletando vitals em páginas extras…",
      });
      // try/finally ensures stampPhase runs even if an uncaught error
      // bubbles past the inner catch. Without this, phaseStart never
      // advances and the next phase silently absorbs the vitals time.
      // Review feedback on PR #60.
      try {
        const allUrls = goldenRec ? [] : await resolveSitemapUrls(opts.prod, undefined, { scope: routesScope });
        const visitedPaths = new Set<string>();
        for (const p of allPageCaptures) {
          try {
            visitedPaths.add(new URL(p.url).pathname);
          } catch {
            /* skip */
          }
        }
        const buckets = new Map<string, string[]>();
        for (const u of allUrls) {
          let p = "/";
          try {
            p = new URL(u).pathname || "/";
          } catch {
            continue;
          }
          if (visitedPaths.has(p)) continue;
          const seg = p.split("/").filter(Boolean)[0] ?? "_root";
          const arr = buckets.get(seg) ?? [];
          arr.push(p);
          buckets.set(seg, arr);
        }
        // Golden: the pages come from the recording, so each has a prod capture to pair with.
        const extraPaths: string[] = goldenPlan ? [...goldenPlan.extraPaths] : [];
        const keys = [...buckets.keys()];
        let idx = 0;
        while (
          extraPaths.length < vitalsPagesLimit &&
          keys.some((k) => (buckets.get(k)?.length ?? 0) > 0)
        ) {
          const k = keys[idx % keys.length]!;
          const next = buckets.get(k)!.shift();
          if (next) extraPaths.push(next);
          idx++;
        }
        if (extraPaths.length > 0) {
          extraSpinner.text = `${extraPaths.length} página(s) extras × 2 sides × ${viewports.length} viewport(s)…`;
          const mobileOnly = viewports.includes("mobile") ? (["mobile"] as Viewport[]) : viewports;
          const tasks: Array<{ path: string; viewport: Viewport; side: Side }> = [];
          for (const viewport of mobileOnly) {
            for (const path of extraPaths) {
              for (const side of liveSides) {
                tasks.push({ path, viewport, side });
              }
            }
          }
          let done = 0;
          stepProgress({ what: "capture", done, total: tasks.length });
          await primeCand(extraPaths);
          const runTask = async (task: (typeof tasks)[number]) => {
            const baseUrl = task.side === "prod" ? opts.prod : opts.cand;
            const fullUrl = new URL(task.path, baseUrl).toString();
            // Issue #55: skip networkidle when targeting a dev server (the side
            // that's localhost) — HMR / SSE keep network active indefinitely.
            const targetIsDevServer = isLocalhost(baseUrl);
            // Hard wall-clock per task so one wedged page can't stall the whole
            // worker. capturePage already has its own outer Promise.race (60s
            // outer deadline for non-fast captures, 35s for fast — plus 8s per
            // extra --runs repeat, issue #179), but this belt-and-suspenders
            // bound here ensures even a totally pathological case (browser
            // hang BEFORE Promise.race installs) doesn't poison the spinner.
            // Must stay >= capturePage's own outer deadline or this race would
            // fire first and silently drop the capture instead of returning
            // capturePage's own partial result. Issue #55.
            // Plus the warm-up, which capturePage runs before its own budget starts.
            const PER_TASK_WALLCLOCK_MS =
              35_000 +
              Math.max(0, vitalsRuns - 1) * 8_000 +
              (vitalsWarm ? vitalsWarm.loads * (VITALS_WARM_TIMEOUT_MS + 2_000) : 0);
            // `keepMotion`: vitals-only capture (no screenshot), so the
            // animation freeze would only hide real layout shifts (#190).
            const makeContext = async () => {
              const c = await newVitalsContext(browser!, {
                viewport: task.viewport,
                cohortCookieValue: "control",
                noCache: opts.bypassCache,
                keepMotion: true,
                ...pinContext(task.side),
              });
              setVitalsWarm(c, vitalsWarm);
              await installDataLayerRecorder(c).catch(() => undefined);
              return c;
            };
            try {
              const ctx = await makeContext();
              const page = await ctx.newPage();
              try {
                const cap = await Promise.race<PageCapture | null>([
                  capturePage(page, {
                    url: fullUrl,
                    side: task.side,
                    viewport: task.viewport,
                    screenshotPath: `${paths.screenshotsDir}/extra-${task.path.replace(/[/?&=]+/g, "_")}-${task.viewport}-${task.side}.png`,
                    settleMs: 1200,
                    timeoutMs: 20_000,
                    fast: true,
                    scrollToLoad: false,
                    skipScreenshot: true,
                    noNetworkIdle: targetIsDevServer,
                    runs: vitalsRuns,
                    newSampleContext: makeContext,
                  }),
                  new Promise<null>((resolve) => {
                    // .unref() so the timer never holds the event loop
                    // open past the parent run's natural completion.
                    const t = setTimeout(() => resolve(null), PER_TASK_WALLCLOCK_MS);
                    t.unref?.();
                  }),
                ]);
                if (!cap) {
                  // Wall-clock fired before capture returned. Skip; the next
                  // task continues. Without this guard, a hung page kept the
                  // worker busy until the outer global timeout fired.
                  return;
                }
                cap.pass = "extra";
                if (retrying.has(task)) cap.retried = true;
                allPageCaptures.push(cap);
                // Also include in a synthetic FlowCapture so the Vitals tab picks it up
                allFlowCaptures.push({
                  flow: "homepage",
                  side: task.side,
                  viewport: task.viewport,
                  pages: [cap],
                  totalDurationMs: cap.durationMs,
                });
              } finally {
                await page.close().catch(() => undefined);
                await ctx.close().catch(() => undefined);
              }
            } catch {
              /* tolerated */
            } finally {
              done++;
              vitalsHb.bump();
              extraSpinner.text = `[vitals extras] ${done}/${tasks.length} (último: ${task.path})`;
              // A page tried again (`retryColdCand`) counts past the total: its reader then leaves the count out.
              stepProgress({ what: "capture", label: task.path, done, total: tasks.length });
            }
          };
          await runCapturePool(tasks, opts.cand, runTask);
          await retryColdCand("extra", tasks, runTask);
          vitalsHb.stop();
          extraSpinner.succeed(`+${extraPaths.length} página(s) com vitals`);
        } else {
          vitalsHb.stop();
          extraSpinner.warn("Nenhuma página extra encontrada no sitemap");
        }
      } catch (err) {
        vitalsHb.stop();
        extraSpinner.warn(`vitals extras pulado: ${(err as Error).message}`);
      } finally {
        stampPhase("vitals-pages");
        warnIfCold();
      }
    }

    // Visual diff capture pass: home + sampled PLPs/PDPs from sitemap, with full-page screenshots
    const requestedPaths = resolveExplicitPages(opts.pagesFile, opts.pages);
    // A pair is in scope by its PROD path; the cand side follows the pair.
    const scopedPaths = requestedPaths && routesScope ? filterInScope(requestedPaths, routesScope, (p) => p.prod) : null;
    if (scopedPaths?.dropped.length) {
      console.log(chalk.yellow(`  routes scope: ${scopedPaths.dropped.length} requested page(s) outside the allow-list not captured: ${scopedPaths.dropped.map((p) => p.prod).join(", ")}`));
    }
    if (requestedPaths && scopedPaths && scopedPaths.kept.length === 0) {
      console.error(chalk.red("\n  ✖ every page given to --pages/--pages-file is outside routes.json: nothing to compare (this is not a pass)\n"));
      process.exit(2);
    }
    const explicitPaths = scopedPaths ? scopedPaths.kept : requestedPaths;
    const visualPagesLimit = resolveVisualPagesLimit(opts, explicitPaths?.length ?? null);
    // Heatmap probes of each visual-pass capture, for the visual check.
    const visualProbes = new Map<string, CaptureResult>();
    // The pages the scenario pass revisits: the visual pass's own sample when it ran.
    let scenarioPaths: PagePathPair[] = explicitPaths ?? [];
    if (browser && visualPagesLimit > 0) {
      currentPhase = "visual-diff";
      const visualSpinnerBaseText = explicitPaths
        ? `Visual diff: ${explicitPaths.length} página(s) explícita(s) via --pages/--pages-file…`
        : "Descobrindo páginas pra visual diff…";
      const visualSpinner = ora(visualSpinnerBaseText).start();
      const visualHb = attachSpinnerHeartbeat(visualSpinner, {
        baseText: visualSpinnerBaseText,
      });
      try {
        const visualPaths: PagePathPair[] =
          explicitPaths ??
          (goldenPlan
            ? goldenPlan.visualPaths
            : (await discoverPagesFromSitemap(opts.prod, { sampleSize: visualPagesLimit, scope: routesScope })).all.map(
                (p) => ({ prod: p.path, cand: p.path }),
              ));
        scenarioPaths = visualPaths;
        if (routesScope && visualPaths.length === 0) {
          visualSpinner.fail("routes scope removed every candidate page");
          console.error(chalk.red("\n  ✖ no page of the sitemap is inside routes.json: nothing to compare (this is not a pass). Pass --pages or widen the allow-list.\n"));
          process.exit(2);
        }
        // Always (re-)capture visual-diff pages with the visual-diff capture
        // settings (4s settleMs, 45s timeoutMs, scrollToLoad: true), even when
        // the same path was already captured by a flow (homepage, purchase-
        // journey). Flow captures use shorter settles tuned for click-driven
        // step flow, not for full-page screenshots — using them as the source
        // of truth for visual comparison produced false "missing-component"
        // diffs because lazy-loaded shelves below the fold hadn't rendered.
        // The duplicate captures end up in `allPageCaptures` but `pairCaptures`
        // keys by path::viewport and keeps the last one wins, so the
        // visual-diff capture (pushed after flows) is the one the check uses.

        // `pairKey` is the prod path for BOTH sides, so a pinned pair still
        // lands in one `pairCaptures` bucket instead of two orphans.
        const tasks: Array<{
          path: string;
          pairKey: string;
          viewport: Viewport;
          side: Side;
        }> = [];
        for (const viewport of viewports) {
          for (const pair of visualPaths) {
            for (const side of liveSides) {
              tasks.push({
                path: side === "prod" ? pair.prod : pair.cand,
                pairKey: pair.prod,
                viewport,
                side,
              });
            }
          }
        }

        if (tasks.length === 0) {
          visualHb.stop();
          visualSpinner.succeed(
            `Visual diff: páginas já capturadas em flows (${visualPaths.length} alvos)`,
          );
        } else {
          visualSpinner.text = `Visual diff: capturando ${tasks.length} screenshot(s) (${visualPaths.length} páginas × ${viewports.length} viewport(s) × 2 sides)…`;
          let done = 0;
          stepProgress({ what: "capture", done, total: tasks.length });
          await primeCand(visualPaths.map((p) => p.cand));
          // A recording made before banners were accepted holds production's: the candidate keeps its own, or the
          // banner itself would read as a difference on every page.
          const dismissCookies =
            !goldenRec || goldenRec.ctx.prodPages.some((p) => p.pass === "visual" && p.consent);
          // With the container loaded its pushes are mixed in; with writes stopped nothing can be put in a cart.
          const probesActions =
            capture?.blockTags &&
            !capture.blockWrites &&
            (!hasSelection || selection.checkNames.has("datalayer-on-action"));
          const runTask = async (task: (typeof tasks)[number]) => {
            const baseUrl = task.side === "prod" ? opts.prod : opts.cand;
            const fullUrl = new URL(task.path, baseUrl).toString();
            // Name the file after the side's OWN path — a pinned pair has two
            // different paths and must not collide on one screenshot filename.
            const safePath = task.path.replace(/[/?&=]+/g, "_") || "_root";
            const screenshotPath = `${paths.screenshotsDir}/visual-${safePath}-${task.viewport}-${task.side}.png`;
            try {
              const ctx = await newContext(browser!, {
                viewport: task.viewport,
                cohortCookieValue: "control",
                noCache: opts.bypassCache,
                // What `parity heatmap` captures with, so the two engines judge
                // the same pixels: box-tree rects are CSS px, so a dpr of 2.625
                // would need a scale factor to attribute a hotspot honestly, and
                // a 7x buffer pushes a tall home page past Chromium's ~16k
                // screenshot ceiling (see `captureSide` in heatmap.ts).
                deviceScaleFactor: 1,
                hideScrollbars: true,
                ...pinContext(task.side),
              });
              // These captures carry vitals too, and pairing keeps the last
              // capture per page — so they must be as warm as the flow ones.
              setVitalsWarm(ctx, vitalsWarm);
              await installVitalsCollector(ctx);
              await installDataLayerRecorder(ctx).catch(() => undefined);
              const page = await ctx.newPage();
              try {
                const cap = await capturePage(page, {
                  url: fullUrl,
                  side: task.side,
                  viewport: task.viewport,
                  screenshotPath,
                  // These screenshots are the source of truth for the LLM
                  // visual-diff verdict, so we trade a longer capture for
                  // correctness. The adaptive `scrollFullPage` now does
                  // inter-step skeleton waits AND keeps scrolling until
                  // page height is stable, so heavy pages routinely take
                  // 25-50s here. 90s timeoutMs gives the scroll its full
                  // 45s budget plus headroom for nav + settle + carousel
                  // stabilize + post-scroll skeleton safety net + the
                  // screenshot itself.
                  settleMs: 4_000,
                  timeoutMs: 90_000,
                  scrollToLoad: true,
                  pairKey: task.pairKey,
                  dismissCookies,
                });
                cap.pass = "visual";
                if (retrying.has(task)) cap.retried = true;
                allPageCaptures.push(cap);
                if (existsSync(screenshotPath)) {
                  const probeStart = Date.now();
                  visualProbes.set(
                    screenshotPath,
                    packFields(await probeFullPage(
                      page,
                      screenshotPath,
                      // Prod's second frame is the noise floor that licenses a
                      // zero-tolerance diff; cand needs none.
                      task.side === "prod" ? screenshotPath.replace(/\.png$/, "-repeat.png") : null,
                    )),
                  );
                  // The box tree / heatmap read is part of this capture's cost, after capturePage.
                  if (cap.timings) cap.timings.stages.boxTree = Date.now() - probeStart;
                }
                // Last: it clicks. On production only while it is recorded, never in a fix loop, and on the candidate
                // only where the recording has an event to compare.
                const held = goldenRec?.ctx.prodPages.find(
                  (p) => p.pass === "visual" && p.viewport === task.viewport && p.pairKey === task.pairKey,
                );
                const wanted = goldenRec
                  ? !!held && steadyActions(held).some((a) => a.events.length > 0)
                  : Boolean(opts.record);
                if (wanted && probesActions && cap.status >= 200 && cap.status < 300) {
                  const actionsStart = Date.now();
                  cap.dataLayerActions = await probeActions(
                    page,
                    {
                      ...{ baseUrl, side: task.side, viewport: task.viewport, rc, ctx, learned, platform },
                      outDir: paths.screenshotsDir,
                    },
                    {
                      product: held
                        ? !held.dataLayerActions?.some((a) => a.action === "product-click")
                        : isPdpPage(cap),
                      buy: !capabilitiesOff["purchase-journey"],
                      scope: routesScope,
                    },
                  ).catch(() => undefined);
                  if (cap.timings) cap.timings.stages.actions = Date.now() - actionsStart;
                }
              } finally {
                await page.close().catch(() => undefined);
                await ctx.close().catch(() => undefined);
              }
            } catch {
              /* tolerated */
            } finally {
              done++;
              visualHb.bump();
              visualSpinner.text = `[visual] ${done}/${tasks.length} (último: ${task.path})`;
              stepProgress({ what: "capture", label: task.path, done, total: tasks.length });
            }
          };
          await runCapturePool(tasks, opts.cand, runTask);
          await retryColdCand("visual", tasks, runTask);
          visualHb.stop();
          visualSpinner.succeed(`Visual diff: ${tasks.length} screenshot(s) capturado(s)`);
        }
      } catch (err) {
        visualHb.stop();
        visualSpinner.warn(`Visual diff descoberta pulada: ${(err as Error).message}`);
      } finally {
        stampPhase("visual-diff");
      }
    }

    if (vitalsWarm) {
      const w = vitalsWarm.stats;
      // Summed per capture; captures overlap (sides, viewports, 4 workers),
      // so the wall-clock cost is a fraction of this.
      console.log(
        chalk.dim(
          `  vitals warm-up: ${w.pages} page(s), ${w.loads} load(s)${w.failed ? `, ${w.failed} failed` : ""}, +${(w.totalMs / 1000).toFixed(1)}s summed across captures`,
        ),
      );
    }

    warnIfCold();
    if (primeAcc.attempted > 0) {
      const f = primeAcc.failed.map((u) => new URL(u).pathname);
      console.log(
        chalk.dim(
          `  cand priming: ${primeAcc.attempted} URL(s), ${(primeAcc.totalMs / 1000).toFixed(1)}s${f.length ? `, ${f.length} never answered: ${f.slice(0, 5).join(", ")}${f.length > 5 ? "…" : ""}` : ""}`,
        ),
      );
    }
    if (candRetry.retried > 0) {
      console.log(
        chalk.dim(
          `  cand retry: ${candRetry.retried} capture(s) retried after not answering, ${candRetry.recovered} recovered`,
        ),
      );
    }

    if (goldenRec && goldenPlan) {
      const merged = mergeGoldenContext(
        goldenRec,
        goldenPlan,
        {
          pages: allPageCaptures,
          flows: allFlowCaptures,
          visualProbes: visualPagesLimit > 0 ? visualProbes : undefined,
        },
        makeRelocator(paths.screenshotsDir),
      );
      allPageCaptures.splice(0, allPageCaptures.length, ...merged.pages);
      allFlowCaptures.splice(0, allFlowCaptures.length, ...merged.flows);
      visualProbes.clear();
      for (const [k, v] of merged.visualProbes ?? []) visualProbes.set(k, v);
    }

    // Scenario pass (`--scenario`). After the golden merge: a golden stands in for prod, and prod
    // was never captured under any scenario, so there is nothing to pair a scenario cand with.
    const scenarioPages: PageCapture[] = [];
    let scenarioRun: Run["scenarioRun"];
    if (scenarios.length > 0) {
      const requested = scenarios.map((s) => s.id);
      if (goldenRec) {
        scenarioRun = { requested, captures: [], skippedReason: "golden run: prod comes from a recording and was never captured under a scenario" };
        console.log(chalk.yellow(`  ! --scenario ignored on a golden run (${scenarioRun.skippedReason})`));
      } else if (!browser) {
        scenarioRun = { requested, captures: [], skippedReason: "no browser" };
      } else {
        currentPhase = "scenarios";
        const targets = scenarioPaths.length ? scenarioPaths : [{ prod: "/", cand: "/" }];
        if (targets.length > SCENARIO_MAX_PAGES) {
          console.log(chalk.dim(`  scenarios: first ${SCENARIO_MAX_PAGES} of ${targets.length} pages (each page costs scenarios × viewports × 2 loads)`));
        }
        const tasks = planScenarioTasks(scenarios, targets, viewports, liveSides);
        const scenarioSpinner = ora(`Cenários: ${tasks.length} captura(s) (${requested.join(", ")})…`).start();
        let done = 0;
        const errors: Map<(typeof tasks)[number], string> = new Map();
        await runCapturePool(tasks, opts.cand, async (task) => {
          try {
            scenarioPages.push(
              await captureScenarioTask(browser!, task, {
                baseUrl: task.side === "prod" ? opts.prod : opts.cand,
                screenshotsDir: paths.screenshotsDir,
                contextExtras: pinContext(task.side),
              }),
            );
          } catch (err) {
            // Said out loud in scenarioRun, never dropped: a capture that threw is a hole in the matrix.
            errors.set(task, (err as Error).message.slice(0, 200));
          } finally {
            done++;
            scenarioSpinner.text = `[cenários] ${done}/${tasks.length} (${task.scenario.id} ${task.path})`;
          }
        });
        scenarioRun = {
          requested,
          captures: [
            ...scenarioPages.map((p) => ({
              scenario: p.scenario as string,
              key: captureKey(p),
              viewport: p.viewport,
              side: p.side,
              status: p.status,
              finalUrl: p.finalUrl,
              screenshotPath: p.screenshotPath,
              ...(p.scenarioProbe?.error ? { error: p.scenarioProbe.error } : {}),
            })),
            ...[...errors].map(([t, error]) => ({
              scenario: t.scenario.id,
              key: `${t.pairKey}::${t.viewport}::${t.scenario.id}`,
              viewport: t.viewport,
              side: t.side,
              status: 0,
              finalUrl: "",
              screenshotPath: "",
              error,
            })),
          ],
        };
        const failed = errors.size;
        (failed ? scenarioSpinner.warn.bind(scenarioSpinner) : scenarioSpinner.succeed.bind(scenarioSpinner))(
          `Cenários: ${scenarioPages.length} captura(s)${failed ? `, ${failed} falharam` : ""}`,
        );
        stampPhase("scenarios");
      }
    }

    currentPhase = "checks";
    setSpinnerLabel("Rodando checks…");
    stepProgress({ what: "checks" });
    spinner.start();
    const checksHb = attachSpinnerHeartbeat(spinner, { baseText: "Rodando checks…" });
    // Read now: a page can be built while the captures run. An unreadable plan excuses nothing.
    let waitFor: Record<string, string> = {};
    try {
      waitFor = waitingPaths(loadPlan(parityDir), loadInventory(parityDir));
    } catch {
      /* said where the plan's decisions are read, above */
    }
    const checkCtx: CheckContext = {
      prodPages: allPageCaptures.filter((p) => p.side === "prod"),
      candPages: allPageCaptures.filter((p) => p.side === "cand"),
      prodFlows: allFlowCaptures.filter((f) => f.side === "prod"),
      candFlows: allFlowCaptures.filter((f) => f.side === "cand"),
      rc,
      ignore,
      outDir: paths.runDir,
      // Only when the pass ran: an absent map is how the visual check tells
      // "not asked" (skipped) from "asked and got nothing" (inconclusive).
      visualProbes: visualPagesLimit > 0 ? visualProbes : undefined,
      viewports,
      candIsProduction: opts.candIsProduction,
      scope: routesScope,
      ...(keepsRendering(parityDir) ? { keepRendering: true } : {}),
      ...differentProductOf(opts.differentProduct),
      ...(planRules.length > 0 ? { decisions: planRules } : {}),
      ...(Object.keys(waitFor).length > 0 ? { waitingPaths: waitFor } : {}),
      ...(Object.keys(capabilitiesOff).length > 0 ? { capabilitiesOff } : {}),
      ...(capture?.blockTags ? { tagsBlocked: true } : {}),
      ...(scenarios.length > 0 ? { scenarioPages, scenarioRequested: scenarios.map((s) => s.id) } : {}),
    };
    // Did the local candidate degrade during the passes? One sequential re-request of every primed
    // URL, then mark the captures that carry their own evidence. Before the recording is saved, so
    // `parity replay` reaches the same verdict. Nothing is watched without priming baselines.
    let candHealth: ReturnType<typeof buildCandHealthReport> | undefined;
    if (primeEnabled && candBaselines.size > 0) {
      const healthStart = performance.now();
      const recheck = judgeRecheck(
        candBaselines,
        await recheckCand([...candBaselines.keys()], { headers: pinFetchHeaders(pins.cand) }),
      );
      const marking = markDegradedCaptures(checkCtx.candPages, candBaselines, recheck);
      candHealth = buildCandHealthReport(candBaselines, recheck, marking);
      // Its own line, not part of `checks`: one sequential re-request of every primed URL.
      const healthMs = performance.now() - healthStart;
      timings.push("cand-health", healthMs);
      phaseStart += healthMs;
      if (marking.degraded) {
        console.log(
          chalk.yellow(
            `  ! the candidate server degraded during the run — ${marking.marked} capture(s) withheld as inconclusive (restart it and re-run)`,
          ),
        );
      }
    }
    // Pass partialChecks as the out-array so a SIGINT mid-runAllChecks
    // captures whatever already completed (review feedback on PR #59).
    // The returned `checks` is the SAME array reference, so assigning
    // back is unnecessary.
    // Saved before the checks, not after: that is the input they saw, and the `-repeat.png`
    // deletion below would otherwise take the noise floor with it. A recording failure must not
    // cost the run its result, so it degrades to a warning and the checks run unrecorded.
    let recordedOk = false;
    let goldenStale: string[] = [];
    // Regions are in the golden screenshot's pixels: only a run that compares with that image reads them (#908).
    const goldenVaries = goldenRec ? readProdVaries(resolve(opts.golden as string)) : null;
    if (opts.record) {
      try {
        saveCheckContext(opts.record, checkCtx, {
          prodUrl: opts.prod,
          candUrl: opts.cand,
          parityVersion: getPackageVersion(),
          checkNames: hasSelection ? [...selection.checkNames] : undefined,
          platform,
          // Its replay sets aside what this run sets aside.
          ...(goldenRec ? { prodVaries: goldenVaries } : {}),
          ...(recordedRules(capture) ? { captureOptions: recordedRules(capture) } : {}),
        });
        recordedOk = true;
      } catch (err) {
        console.error(chalk.yellow(`  --record: not saved (${(err as Error).message})`));
      }
    }
    const runChecks = () =>
      runAllChecks(checkCtx, partialChecks, hasSelection ? selection.checkNames : undefined);
    // Installed BEFORE recordFetch wraps fetch (when --record is set too): recordFetch must sit
    // on top of it so the new recording also holds the prod answers the golden served, and replays
    // on its own. The other order records only cand and the recording is born incomplete.
    goldenFetch = goldenRec
      ? installGoldenFetch(goldenRec.fetchLog, new URL(opts.prod).origin)
      : undefined;
    let checks: Awaited<ReturnType<typeof runAllChecks>>;
    if (recordedOk && opts.record) {
      const { result, log } = await recordFetch(runChecks);
      checks = result;
      try {
        saveFetchLog(opts.record, log);
        console.log(
          chalk.dim(`  recording saved: ${opts.record} (contains full page HTML — do not commit)`),
        );
      } catch (err) {
        console.error(chalk.yellow(`  --record: fetch log not saved (${(err as Error).message})`));
      }
    } else {
      checks = await runChecks();
    }
    if (goldenFetch) {
      goldenStale = goldenFetch.stale();
      goldenFetch.restore();
    }
    checksHb.stop();
    stampPhase("checks");
    spinner.succeed(`Checks concluídos (${checks.length})`);

    // Emit each completed check as a JSONL line for agents/scripts (#53).
    // Done in a batch here (vs streaming during runAllChecks) to keep this
    // PR minimally invasive — the writer is buffered + flushed per line so
    // Prod's second frame is the visual check's noise floor and nothing else: no report field
    // points at it, and it is a full-page PNG per visual page (~2.5 MB each). Gone once judged;
    // PARITY_KEEP_ARTIFACTS=1 keeps it for whoever is debugging the noise floor itself.
    if (process.env.PARITY_KEEP_ARTIFACTS !== "1") {
      for (const probe of visualProbes.values()) {
        if (probe.repeatScreenshot) rmSync(probe.repeatScreenshot, { force: true });
      }
    }
    // consumers still see them in order.
    if (jsonl) {
      for (const c of checks) jsonl.write(checkToJsonl(runId, c));
    }

    const {
      products,
      prodVaries,
      prodFindings,
      allIssues,
      acceptance,
      remainingIssues,
      moduleVerdicts,
      verdict: scored,
    } = scoreChecks(
      checks,
      ignore,
      {
        ...checkCtx,
        ...(goldenRec ? { prodVaries: variesMap(goldenVaries), prodFindings: goldenVaries?.findings } : {}),
      },
      planRules,
    );
    // `topIssues` used to come from an LLM ranking call. It hit its 60s timeout on every
    // measured run, so what shipped was the fallback — a bare severity sort that listed one
    // finding ten times. The grouping the report already uses ranks by root cause in
    // milliseconds and keeps the real ids (baselines, `explain`) and evidence the LLM dropped.
    const topIssues = rankTopIssues(remainingIssues);
    // Read now, not at the start: a page can be built while a long run measures. An unreadable plan excuses nothing.
    let waitingLinks: NonNullable<Run["waitingLinks"]> = [];
    try {
      waitingLinks = waitingLinksOf(allIssues, loadPlan(resolve(opts.planDir ?? ".parity")));
    } catch {
      /* said where the plan's decisions are read, above */
    }
    currentPhase = "report";

    // After acceptances, so it overrides them: a run that measured other pages
    // than the ones asked for has no result to report — accepted findings or
    // not, and no raw score either (#480).
    const pagePairs = explicitPaths
      ? measurePagePairs(
          explicitPaths,
          viewports,
          { prod: opts.prod, cand: opts.cand },
          allPageCaptures,
        )
      : undefined;
    captureRecord = captureOptionsRecord(capture, browser);
    if (captureRecord?.stopped)
      captureRecord.stopped = mergeStops(preflight.stopped, captureRecord.stopped);
    const verdict = verdictForStoppedReads(verdictForPagePairs(scored, pagePairs), captureRecord);
    // Record a module an automatic profile decision dropped so a report
    // reader — human or agent — can tell "e2e was not run" apart from "e2e
    // found nothing" (#409, #417: inconclusive is a state, not an absence).
    if (moduleDropReason) {
      verdict.modulesSkipped = [{ module: "e2e", reason: moduleDropReason }];
    }

    // Score trend vs the last completed run against the same host pair AND
    // (when this run used module selection) the same module set — a run
    // scored on `--only e2e` alone isn't apples-to-apples with a full run.
    const prevRun = findPreviousRun(opts.output, {
      prodUrl: opts.prod,
      candUrl: opts.cand,
      excludeRunId: runId,
      scoreVersion: SCORE_VERSION,
      modulesRun: verdict.modulesRun,
    });
    const previousRun = prevRun
      ? { ...prevRun, scoreDelta: verdict.score - prevRun.score }
      : undefined;

    // The band the score sits in. A bare integer that moves nine points on a
    // CSS corner radius trains people to ignore the tool; the same integer with
    // its spread — and the name of the check that flipped — is honest and still
    // steerable. Read from the last few COMPARABLE runs, so the comparison is
    // same host pair, same score version, same module set.
    const bandRuns = findComparableRuns(
      opts.output,
      {
        prodUrl: opts.prod,
        candUrl: opts.cand,
        excludeRunId: runId,
        scoreVersion: verdict.scoreVersion,
        modulesRun: verdict.modulesRun,
      },
      SCORE_BAND_RUNS,
    );
    const scoreBand = computeScoreBand(
      { verdict, checks: checks.filter((c) => !isExcluded(c)) },
      bandRuns.map((r) => ({
        score: r.score,
        checks: readRunChecks(r.reportPath),
      })),
    );

    let baselineSection: Run["baseline"] | undefined;
    if (opts.baseline) {
      try {
        const bl = loadBaseline(opts.baseline);
        const delta = compareToBaseline(
          {
            id: runId,
            issues: allIssues,
          } as unknown as Run,
          bl,
        );
        baselineSection = {
          name: opts.baseline,
          delta: {
            resolved: bl.issues.filter((i) => delta.resolved.includes(i.id)),
            new: allIssues.filter((i) => delta.new.includes(i.id)),
            regressions: allIssues.filter((i) => delta.regressions.includes(i.id)),
          },
        };
      } catch (err) {
        spinner.warn(`Baseline "${opts.baseline}" não carregou: ${(err as Error).message}`);
      }
    }

    // Pull the structured visual-diff summary out of the visual-regression check
    const visualCheck = checks.find((c) => c.name === "visual-regression-keyframes");
    const visualDiff = visualCheck?.data?.visualDiff as VisualDiffSummary | undefined;
    // Pull the structured SEO summary out of the seo-deep-audit check
    const seoCheck = checks.find((c) => c.name === "seo-deep-audit");
    const seo = seoCheck?.data?.seo as SeoSummary | undefined;

    // Finalize timings BEFORE rendering the HTML so the report can show
    // the breakdown. The "report" phase itself (writes + render) is timed
    // separately below and patched into the JSON afterwards — the HTML
    // bar chart will list every phase except `report`, which is fine
    // since the report rendering is typically <100ms and not the user's
    // bottleneck. Review feedback on PR #60.
    if (primeAcc.totalMs > 0) timings.push("prime-cand", primeAcc.totalMs);
    const runTimings = timings.finalize();
    runTimings.captures = allPageCaptures.map((p) => ({
      pass: p.pass ?? "flow",
      side: p.side,
      viewport: p.viewport,
      path: (() => {
        try {
          const u = new URL(p.url);
          return u.pathname + u.search;
        } catch {
          return p.url;
        }
      })(),
      durationMs: p.durationMs,
      ...(p.timings ? { timings: p.timings } : {}),
    }));

    meta.pages = verdict.pagesAnalyzed;
    meta.viewports = viewports.length;
    meta.score = verdict.score;
    const run: Run = {
      schemaVersion: "0.1",
      id: runId,
      timestamp,
      prodUrl: opts.prod,
      candUrl: opts.cand,
      flows,
      viewports,
      cep: rc.cep,
      durationMs: Date.now() - startedAt,
      verdict,
      previousRun,
      scoreBand,
      topIssues,
      issues: allIssues,
      checks,
      flowCaptures: allFlowCaptures,
      ...(scenarioRun ? { scenarioRun } : {}),
      visualDiff,
      seo,
      baseline: baselineSection,
      timings: runTimings,
      vitalsWarmup: vitalsWarm
        ? { enabled: true, loadsPerPage: vitalsWarm.loads, ...vitalsWarm.stats }
        : { enabled: false, skippedReason: warmPlan.skippedReason },
      candPrime:
        primeAcc.attempted > 0 || candRetry.retried > 0
          ? {
              attempted: primeAcc.attempted,
              failedUrls: primeAcc.failed,
              totalMs: primeAcc.totalMs,
              ...candRetry,
            }
          : undefined,
      selectionReason: opts.why,
      siteKind,
      ...(captureRecord ? { captureOptions: captureRecord } : {}),
      moduleVerdicts: moduleVerdicts.length > 0 ? moduleVerdicts : undefined,
      ...(notCovered.length ? { notCovered } : {}),
      ...(products.length ? { products } : {}),
      ...(waitingLinks.length ? { waitingLinks } : {}),
      ...(prodVaries ? { prodVaries: prodVariesReport(goldenVaries, prodVaries, prodFindings) } : {}),
      acceptedFindings:
        acceptance.accepted > 0 || acceptance.stale.length > 0
          ? {
              count: acceptance.accepted,
              bySeverity: acceptance.bySeverity,
              stale: acceptance.stale,
            }
          : undefined,
      caveats: caveatsOrUndefined(
        detectRunCaveats({
          prodUrl: opts.prod,
          candUrl: opts.cand,
          prodPages: checkCtx.prodPages,
          candPages: checkCtx.candPages,
          verdict,
          llmEnabled: llmStillAvailable,
          candIsProduction: opts.candIsProduction,
          prodPinned: !isEmptyPin(pins.prod),
          warmLoads: warmLoadsNow(),
          candHealth,
          flowsSkipped,
          products,
        }),
      ),
      candHealth,
      pinned:
        isEmptyPin(pins.prod) && isEmptyPin(pins.cand)
          ? undefined
          : { prod: pinNames(pins.prod), cand: pinNames(pins.cand) },
      pagePairs,
      golden: goldenRec
        ? goldenReportField(resolve(opts.golden as string), goldenRec.meta, goldenStale)
        : undefined,
    };

    const reportStart = performance.now();
    const reportWhere = writeRunReport(paths, run, Boolean(opts.html || opts.open), parityDir);
    const reportDurationMs = performance.now() - reportStart;
    // Patch the JSON with the actual `report` phase duration so
    // consumers reading `report.json.timings` see all phases. The HTML (with
    // --html) was already rendered above without it (acceptable trade-off).
    runTimings.phases.push({ phase: "report", durationMs: reportDurationMs });
    runTimings.totalMs += reportDurationMs;
    run.timings = runTimings;
    writeRunReportJson(paths.runDir, run);

    // Final JSONL record so consumers know the stream ended cleanly (#53).
    jsonl?.write({
      type: "complete",
      runId,
      totalDurationMs: Date.now() - startedAt,
      totalChecks: checks.length,
      totalIssues: allIssues.length,
      verdict: { status: verdict.status, score: verdict.score, scoreVersion: SCORE_VERSION },
    });

    printSummary(run, reportWhere, { promotedCount, deprecatedCount, platform });
    for (const l of captureOptionsLines(captureRecord)) console.log(chalk.dim(`  ${l}`));
    const stoppedRead = stoppedReadReason(captureRecord);
    if (stoppedRead && run.verdict.status === "inconclusive")
      console.log(chalk.yellow(`  ${stoppedRead}`));
    if (run.golden) {
      const age = goldenAge(run.golden.recordedAt);
      const say = age.warn ? chalk.yellow : chalk.dim;
      console.log(
        say(`     prod from golden ${run.golden.dir} (${age.text}); prod was not recaptured`),
      );
    }
    console.log(`\n${formatTimingsSummary(runTimings, buildFlowBreakdown(allFlowCaptures))}`);
    if (opts.timings) {
      console.log(`\n${formatCaptureProfile(allPageCaptures, checks, allFlowCaptures)}`);
    }

    if (pagePairs) {
      console.log(`\n  Page pairs (requested → measured):\n${formatPagePairTable(pagePairs)}`);
      const missed = pagePairs.filter((p) => !p.match).length;
      if (missed > 0) {
        pruneOldRuns(opts, runId);
        // No early return: the verdict is already `inconclusive`, so the
        // fail-on gate below exits 1 the same way it does for #350.
        console.log(
          chalk.red(
            `\n  ✖ ${missed}/${pagePairs.length} requested page pair(s) were not measured as requested — this report describes other pages; fix the URLs or the capture`,
          ),
        );
      }
    }

    const failOnGate = evaluateFailOnGate(remainingIssues, failOn, verdict.status);
    if (failOnGate.exitCode === 1) {
      console.log(chalk.red(failOnGate.message));
      return 1;
    }
    // After the fail-on gate: a real failure still exits 1, but a clean verdict that rests on
    // requests the golden never saw is not a pass, so it exits 2 like an incomplete replay.
    if (goldenStale.length > 0) {
      console.log(
        chalk.red(
          `\n  ✖ golden is stale for: ${goldenStale.join(", ")} — a check asked prod for something the recording never saw, so its result rests on no data; record a new golden (report.json golden.staleRequests)`,
        ),
      );
      return 2;
    }

    // --open used to start a blocking proxy server for the report's
    // Side-by-side iframes. That tab moved to `parity cockpit`, and the report
    // is a self-contained file, so opening it is enough — and the command
    // returns instead of holding the terminal until Ctrl+C.
    if (opts.open) {
      const { default: open } = await import("open");
      await open(paths.reportHtml).catch(() => undefined);
    }

    return 0;
  } catch (err) {
    spinner.fail(`Erro: ${(err as Error).message}`);
    console.error(err);
    // Emit a terminal error record so JSONL consumers can distinguish
    // "stream still going" from "crashed" without parsing exit codes
    // out-of-band. Review feedback on PR #64.
    jsonl?.write({
      type: "error",
      runId,
      message: (err as Error).message,
      durationMs: Date.now() - startedAt,
    });
    return 2;
  } finally {
    clearInterval(elapsedTicker);
    clearTimeout(globalTimeoutTimer);
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    goldenFetch?.restore();
    if (browser) await browser.close().catch(() => undefined);
    jsonl?.close();
  }
}

/**
 * Build a partial Run object from whatever was collected so far. Issue #56:
 * used by SIGINT/SIGTERM/--timeout shutdown path so the user always gets a
 * report.html even after an interruption. Renderers should check `partial`
 * before showing pass/fail verdicts as authoritative.
/**
 * `--keep-runs`: runs only pile up — nothing else ever deletes one. Runs after report.json is
 * written, so a failure here can't cost the current run. A baseline only stores issues, but its
 * `fromRunId` is how someone finds the screenshots behind it, so those runs are kept too.
 */
function pruneOldRuns(opts: RunOptions, runId: string): void {
  const keep = opts.keepRuns ?? 10;
  if (!Number.isFinite(keep) || keep <= 0) return;
  const protect = new Set([runId]);
  for (const b of listBaselines()) {
    try {
      protect.add((JSON.parse(readFileSync(b.path, "utf8")) as { fromRunId: string }).fromRunId);
    } catch {
      /* unreadable baseline — it protects nothing */
    }
  }
  try {
    const pruned = pruneRuns(opts.output, {
      prodUrl: opts.prod,
      candUrl: opts.cand,
      keep,
      protect,
    });
    if (pruned.length > 0) {
      console.log(
        chalk.dim(
          `  --keep-runs ${keep}: removed ${pruned.length} older run(s): ${pruned.join(", ")}`,
        ),
      );
    }
  } catch (err) {
    console.log(chalk.yellow(`  --keep-runs: pruning skipped (${(err as Error).message})`));
  }
}

/**
 * Build a partial Run object from whatever was collected so far. Issue #56:
 * used by SIGINT/SIGTERM/--timeout shutdown path so the user always gets a
 * report.html even after an interruption. Renderers should check `partial`
 * before showing pass/fail verdicts as authoritative.
 */
function buildPartialRun(args: {
  runId: string;
  timestamp: string;
  prodUrl: string;
  candUrl: string;
  flows: FlowName[];
  viewports: Viewport[];
  cep: string;
  startedAt: number;
  flowCaptures: FlowCapture[];
  checks: CheckResult[];
  partialReason: string;
  /** Snapshot of phase timings captured at shutdown. Review feedback on PR #60. */
  timings?: Run["timings"];
}): Run {
  const allIssues = args.checks.flatMap((c) => c.issues);
  const verdict = computeVerdict(args.checks.filter((c) => !isExcluded(c)), allIssues);
  return {
    schemaVersion: "0.1",
    id: args.runId,
    timestamp: args.timestamp,
    prodUrl: args.prodUrl,
    candUrl: args.candUrl,
    flows: args.flows,
    viewports: args.viewports,
    cep: args.cep,
    durationMs: Date.now() - args.startedAt,
    verdict,
    topIssues: rankTopIssues(allIssues),
    issues: allIssues,
    checks: args.checks,
    flowCaptures: args.flowCaptures,
    partial: true,
    partialReason: args.partialReason,
    timings: args.timings,
  };
}

/**
 * One page to compare. `prod` and `cand` are the same path in the common case;
 * they differ when the caller pinned an explicit pair.
 */
export interface PagePathPair {
  prod: string;
  cand: string;
}

/**
 * Parse one page entry into a prod/cand pair.
 *
 * `"/a"`        → both sides at `/a` (the common case).
 * `"/a->/b"`    → prod at `/a`, cand at `/b`.
 *
 * The arrow form exists because a partially-migrated site often has no path
 * parity: the reference PDP is a product the candidate hasn't ported, so
 * comparing `/cooktop.../p` against `/ar-condicionado.../p` is the only way to
 * diff a PDP at all. `->` rather than `prod=…,cand=…` so the same syntax works
 * inside the comma-separated `--pages` list, not just one-per-line in a file.
 */
export function parsePagePair(entry: string): PagePathPair {
  const arrow = entry.indexOf("->");
  if (arrow === -1) {
    const p = normalizePath(entry.trim());
    return { prod: p, cand: p };
  }
  const prod = normalizePath(entry.slice(0, arrow).trim());
  const cand = normalizePath(entry.slice(arrow + 2).trim());
  return { prod, cand };
}

/**
 * Resolve the list of pages the user wants to visually compare.
 *  - `--pages-file` (when present) wins over `--pages`. One entry per line,
 *    `#` starts a comment, empty lines are ignored.
 *  - `--pages` is a comma-separated list.
 *  - Either form accepts the `prod->cand` pair syntax (see `parsePagePair`).
 *  - Returns `null` when neither flag is set (caller falls back to sitemap
 *    sampling).
 *
 * Paths are normalized: whitespace trimmed, missing leading "/" prepended. We
 * DO NOT validate against the prod site here — invalid paths just yield 404
 * captures and surface as obvious diffs later.
 */
export function resolveExplicitPages(
  pagesFile: string | undefined,
  pagesList: string | undefined,
): PagePathPair[] | null {
  if (pagesFile) {
    if (!existsSync(pagesFile)) {
      throw new Error(`--pages-file não encontrado: ${pagesFile}`);
    }
    const raw = readFileSync(pagesFile, "utf-8");
    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !l.startsWith("#"));
    for (const line of lines) validatePageEntry(line, [], true);
    return lines.map(parsePagePair);
  }
  if (pagesList) {
    const parts = parsePageList(pagesList, { allowPairs: true, fallback: [] });
    if (parts.length === 0) return null;
    return parts.map(parsePagePair);
  }
  return null;
}

function normalizePath(p: string): string {
  return p.startsWith("/") ? p : `/${p}`;
}

/**
 * Did a capture that was asked for `requested` actually measure it? Compares
 * path and query only: http→https, www/apex and other host-only redirects
 * land on the same page and must not fail the run. A trailing slash and
 * query-param order are not differences either; params the site ADDS on
 * redirect (`?sc=1`) are tolerated, params it DROPS are not — `?page=2`
 * redirected to `/` is a different page.
 */
export function measuredSameTarget(requested: string, measured: string): boolean {
  let a: URL;
  let b: URL;
  try {
    a = new URL(requested);
    b = new URL(measured);
  } catch {
    return false;
  }
  const path = (u: URL) => {
    let p = u.pathname;
    try {
      p = decodeURI(p);
    } catch {
      /* malformed escape — compare raw */
    }
    return p.replace(/\/+$/, "") || "/";
  };
  if (path(a) !== path(b)) return false;
  for (const [k, v] of a.searchParams) {
    if (!b.searchParams.getAll(k).includes(v)) return false;
  }
  return true;
}

/**
 * Requested `--pages` pairs vs what the run actually captured, per viewport.
 * Matches the visual-diff captures by `pairKey` (the prod path on both sides)
 * and reads their post-redirect `finalUrl`. A pair with no capture is a
 * mismatch: a pass that threw and was "tolerated" left the report measuring
 * whatever the flows happened to visit instead (#480).
 */
export function measurePagePairs(
  pairs: PagePathPair[],
  viewports: Viewport[],
  bases: { prod: string; cand: string },
  pages: PageCapture[],
): PagePairMeasurement[] {
  const rows: PagePairMeasurement[] = [];
  for (const viewport of viewports) {
    for (const pair of pairs) {
      const measured = { prod: null as string | null, cand: null as string | null };
      let match = true;
      for (const side of ["prod", "cand"] as const) {
        // Last wins, like `pairCaptures`.
        const cap = pages
          .filter((p) => p.pairKey === pair.prod && p.side === side && p.viewport === viewport)
          .pop();
        measured[side] = cap ? cap.finalUrl || cap.url : null;
        const requested = new URL(pair[side], bases[side]).toString();
        if (!measured[side] || !measuredSameTarget(requested, measured[side]!)) match = false;
      }
      rows.push({ viewport, requested: { prod: pair.prod, cand: pair.cand }, measured, match });
    }
  }
  return rows;
}

/**
 * Any requested pair not measured as requested makes the run `inconclusive`
 * (score 0, exit 1 via `evaluateFailOnGate`): its checks judged other pages,
 * so a `pass` in report.json would be a claim about pages nobody asked for.
 */
export function verdictForPagePairs(
  verdict: Verdict,
  pagePairs: PagePairMeasurement[] | undefined,
): Verdict {
  if (!pagePairs?.some((p) => !p.match)) return verdict;
  // Overrides `.parityignore` acceptances too: they decide how a divergence
  // counts, and here there is no measurement of the requested pages to count.
  return { ...verdict, status: "inconclusive", score: 0, rawScore: undefined };
}

/**
 * `--block-writes` stopped a request it cannot tell from a read: a `pass` would be a claim about a
 * page that may have been measured without what that request loads, on both sides alike.
 */
export function verdictForStoppedReads(
  verdict: Verdict,
  rec: CaptureOptionsRecord | undefined,
): Verdict {
  if (verdict.status !== "pass" || !stoppedReadReason(rec)) return verdict;
  return { ...verdict, status: "inconclusive", score: 0, rawScore: undefined };
}

/** Plain-text requested-vs-measured table for the terminal. */
export function formatPagePairTable(rows: PagePairMeasurement[]): string {
  const shown = (u: string | null) => {
    if (!u) return "(not measured)";
    try {
      const x = new URL(u);
      return `${x.pathname}${x.search}`;
    } catch {
      return u;
    }
  };
  return rows
    .map((r) => {
      const req =
        r.requested.prod === r.requested.cand
          ? r.requested.prod
          : `${r.requested.prod} -> ${r.requested.cand}`;
      return `  ${r.match ? "✔" : "✖"} [${r.viewport}] ${req}  →  prod ${shown(r.measured.prod)} · cand ${shown(r.measured.cand)}`;
    })
    .join("\n");
}

/** Capture contexts a local candidate serves at once; see `runCapturePool`. */
const LOCAL_CAND_CAPTURES = 2;

/**
 * The capture passes' worker pool. Four contexts at once is fine for a deployed build; a local dev
 * server answers them by queueing, and a navigation that outlives its cap is ABORTED, which is what
 * wedges that kind of server's loader de-duplication (engine/cand-health.ts). So for a local
 * candidate the cand tasks get their own smaller pool, running next to prod's unchanged four: prod
 * is a remote site and loses nothing, cand gets fewer simultaneous loads and so fewer timeouts.
 * A remote candidate keeps the single pool of four.
 */
async function runCapturePool<T extends { side: Side }>(
  tasks: T[],
  candBase: string,
  fn: (t: T) => Promise<void>,
): Promise<void> {
  if (!isLocalhost(candBase)) return runWithConcurrency(tasks, 4, fn);
  await Promise.all([
    runWithConcurrency(
      tasks.filter((t) => t.side !== "cand"),
      4,
      fn,
    ),
    runWithConcurrency(
      tasks.filter((t) => t.side === "cand"),
      LOCAL_CAND_CAPTURES,
      fn,
    ),
  ]);
}

async function runWithConcurrency<T>(
  items: T[],
  workers: number,
  fn: (item: T) => Promise<void>,
): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (true) {
        const idx = next++;
        if (idx >= items.length) break;
        await fn(items[idx]!);
      }
    }),
  );
}

interface PreflightResult {
  ok: boolean;
  errors: string[];
  /** With `--block-writes`: what the pre-flight's own browser stopped (it loads prod too). */
  stopped?: StoppedRequest[];
}

/**
 * Ping prod and cand before the heavy capture phase. Catches typos, dead URLs,
 * and obvious 5xx so we fail fast (3 seconds) instead of 10 minutes in.
 */
async function preflightCheck(
  prodUrl: string,
  candUrl: string,
  viewport: Viewport,
  pins: Record<Side, SidePin>,
  /** `--golden`: prod is not going to be loaded by this run, so it is not probed either. */
  skipProd = false,
  capture?: CaptureOptionSet,
): Promise<PreflightResult> {
  const spinner = ora("Pre-flight: verificando URLs…").start();
  const errors: string[] = [];
  const ua = userAgentFor(viewport);

  // Use Playwright for probing so that sites behind JS challenges (e.g.
  // Cloudflare Managed Challenge / Turnstile) pass the pre-flight the same
  // way the real measurement passes do — the headless browser resolves the
  // JS challenge; a plain fetch always gets blocked by it.
  const browser = await launchBrowser({ headless: true, capture }).catch((err) => {
    // The browser the caller named is the only one: no fetch fallback stands in for it.
    if (err instanceof BrowserPathError) errors.push(err.message);
    return null;
  });

  async function probeWithBrowser(label: Side, url: string): Promise<void> {
    // Pinned like the measurement: a fallback cookie can route to a build
    // whose health is the one worth checking.
    const ctx = await browser!.newContext({
      userAgent: ua,
      ignoreHTTPSErrors: true,
      extraHTTPHeaders: pins[label].headers,
    });
    if (pins[label].cookies.length > 0) await ctx.addCookies(pins[label].cookies);
    const page = await ctx.newPage();
    try {
      const res = await page.goto(url, { waitUntil: "commit", timeout: 30_000 });
      const status = res?.status() ?? 0;
      if (status >= 500) errors.push(`${label}: HTTP ${status} (${url})`);
      // 4xx via Playwright means the origin genuinely rejects the request —
      // JS challenges always resolve to 2xx in a real browser
      else if (status >= 400) errors.push(`${label}: HTTP ${status} (${url})`);
    } catch (err) {
      const e = err as Error;
      errors.push(`${label}: ${e.message.split("\n")[0]} (${url})`);
    } finally {
      await ctx.close().catch(() => {});
    }
  }

  async function probeWithFetch(label: Side, url: string): Promise<void> {
    // Fallback when Playwright is not available (PARITY_SKIP_PLAYWRIGHT_INSTALL=1
    // or the binary download failed). Best-effort — JS-challenge sites will
    // still return 403 here, but that's better than crashing.
    const PREFLIGHT_TIMEOUT_MS = 30_000;
    const controller = new AbortController();
    const t = setTimeout(() => controller.abort(), PREFLIGHT_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        method: "GET",
        redirect: "follow",
        signal: controller.signal,
        headers: { "User-Agent": ua, ...pinFetchHeaders(pins[label]) },
      });
      if (res.status >= 500) errors.push(`${label}: HTTP ${res.status} ${res.statusText} (${url})`);
      else if (res.status >= 400)
        errors.push(`${label}: HTTP ${res.status} ${res.statusText} (${url})`);
    } catch (err) {
      const e = err as Error;
      const msg = e.name === "AbortError" ? `timeout (${PREFLIGHT_TIMEOUT_MS / 1000}s)` : e.message;
      errors.push(`${label}: ${msg} (${url})`);
    } finally {
      clearTimeout(t);
    }
  }

  async function probe(label: Side, url: string): Promise<void> {
    try {
      new URL(url);
    } catch {
      errors.push(`${label}: URL inválida (${url})`);
      return;
    }
    if (browser) {
      await probeWithBrowser(label, url);
    } else {
      await probeWithFetch(label, url);
    }
  }

  if (!errors.length)
    await Promise.all([skipProd ? undefined : probe("prod", prodUrl), probe("cand", candUrl)]);
  const stopped = writeGuardOf(browser)?.stopped();
  await browser?.close().catch(() => {});

  if (errors.length > 0) {
    spinner.fail("Pre-flight falhou");
    return { ok: false, errors };
  }
  spinner.succeed("Pre-flight OK");
  return { ok: true, errors: [], ...(stopped ? { stopped } : {}) };
}

/**
 * Append a unique `?_pcb=<ts>` query so CF/CDN treat the request as a unique
 * key, forcing the origin worker to serve a fresh response. Preserves any
 * existing query string and fragment.
 */
function addCacheBuster(url: string): string {
  try {
    const u = new URL(url);
    u.searchParams.set("_pcb", String(Date.now()));
    return u.toString();
  } catch {
    return url;
  }
}

/**
 * Pre-flight warmup: hit each target once per viewport with a cache-buster
 * and `Cache-Control: no-cache`. The worker is forced to render a fresh
 * response and any device-segmented cache buckets get populated with the
 * current deploy. Avoids the "deploy → parity sees stale" loop.
 */
interface WarmupResult {
  attempted: number;
  succeeded: number;
  failed: Array<{ url: string; viewport: Viewport; reason: string }>;
}

async function warmupTargets(opts: {
  urls: string[];
  /** Per-url pin headers, same index as `urls` — warming the other A/B variant warms nothing. */
  headersFor?: Array<Record<string, string>>;
  viewports: Viewport[];
  bypassCache: boolean;
}): Promise<WarmupResult> {
  const noCache: Record<string, string> = opts.bypassCache
    ? { "Cache-Control": "no-cache", Pragma: "no-cache" }
    : {};
  type Outcome = { ok: true } | { ok: false; url: string; viewport: Viewport; reason: string };
  const jobs: Array<Promise<Outcome>> = [];
  for (const [i, url] of opts.urls.entries()) {
    const headers = { ...opts.headersFor?.[i], ...noCache };
    for (const viewport of opts.viewports) {
      // Use the same per-viewport UA the browser will send (issue #25),
      // so the warmup populates the device-segmented cache bucket the
      // measurement loop will actually read from.
      const ua = userAgentFor(viewport);
      const target = addCacheBuster(url);
      jobs.push(
        fetch(target, {
          method: "GET",
          redirect: "follow",
          headers: { ...headers, "User-Agent": ua },
        })
          .then(
            (res): Outcome =>
              res.ok || (res.status >= 200 && res.status < 400)
                ? { ok: true }
                : { ok: false, url, viewport, reason: `HTTP ${res.status} ${res.statusText}` },
          )
          .catch(
            (err): Outcome => ({
              ok: false,
              url,
              viewport,
              reason: (err as Error).message ?? "fetch failed",
            }),
          ),
      );
    }
  }
  const results = await Promise.all(jobs);
  const succeeded = results.filter((r) => r.ok).length;
  const failed = results
    .filter((r): r is Extract<Outcome, { ok: false }> => !r.ok)
    .map(({ url, viewport, reason }) => ({ url, viewport, reason }));
  return { attempted: results.length, succeeded, failed };
}

function findPdpCapture(flows: FlowCapture[], side: Side): PageCapture | undefined {
  for (const fc of flows) {
    if (fc.side !== side) continue;
    if (fc.flow !== "purchase-journey" && fc.flow !== "pdp") continue;
    // PDP is the last page in the flow
    const last = fc.pages[fc.pages.length - 1];
    if (last) return last;
  }
  return undefined;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

function printSummary(
  run: Run,
  reportWhere: string[],
  meta: { promotedCount: number; deprecatedCount: number; platform: Platform },
): void {
  const { verdict } = run;
  const inconclusive = verdict.status === "inconclusive";
  const emoji = inconclusive
    ? chalk.dim("○")
    : verdict.status === "pass"
      ? chalk.green("✔")
      : verdict.status === "warn"
        ? chalk.yellow("⚠")
        : chalk.red("✖");
  // No number for an inconclusive run: printing `0/100` reads as "terrible", and printing anything
  // else reads as a measurement. Nothing was measured.
  const score = inconclusive
    ? chalk.dim("—")
    : verdict.status === "pass"
      ? chalk.green(verdict.score)
      : verdict.status === "warn"
        ? chalk.yellow(verdict.score)
        : chalk.red(verdict.score);

  const prev = run.previousRun;
  const scoreDelta = !prev
    ? chalk.dim("  (sem run anterior comparável)")
    : prev.scoreDelta > 0
      ? chalk.green(`  (+${prev.scoreDelta} vs run anterior: ${prev.score})`)
      : prev.scoreDelta < 0
        ? chalk.red(`  (${prev.scoreDelta} vs run anterior: ${prev.score})`)
        : chalk.dim(`  (= run anterior: ${prev.score})`);

  console.log("");
  if (inconclusive) {
    // Say what happened instead of showing a score line — a number here is what made #350
    // dangerous, since `100/100` got quoted as a result.
    const why = run.pagePairs?.some((p) => !p.match)
      ? "the requested --pages were not measured (table below)"
      : verdict.checksRun > 0
        ? `too little was judged (${verdict.checksJudged ?? 0} of ${verdict.checksRun} checks)`
        : "nothing was measured (0 checks ran)";
    console.log(`  ${emoji}  parity INCONCLUSIVE · ${why}`);
  } else {
    // Raw beside the headline, not instead of it: the headline is remaining work, the raw number
    // is how far cand still is from prod once the user's as-is decisions are counted (#481).
    const accepted = run.acceptedFindings?.count
      ? ` · raw ${verdict.rawScore} · ${run.acceptedFindings.count} accepted${formatAcceptedSeverities(run.acceptedFindings.bySeverity)}`
      : "";
    console.log(
      `  ${emoji}  parity ${verdict.status.toUpperCase()} · score ${score}/100 similarity to prod${accepted}${scoreDelta}`,
    );
  }
  if (verdict.notJudgedInScope?.length) {
    console.log(
      `     ${chalk.yellow("⚠")} in scope but nothing compared: ${verdict.notJudgedInScope.join(", ")}`,
    );
  }
  if (run.notCovered?.length)
    console.log(`     ${chalk.yellow("⚠")} ${notCoveredLine(run.notCovered)}`);
  if (run.visualDiff) console.log(`     ${chalk.dim(prodVariesSummary(run.prodVaries))}`);
  for (const line of excludedLines(run.checks)) console.log(`     ${chalk.dim(`excluded: ${line}`)}`);
  for (const e of run.acceptedFindings?.stale ?? []) {
    console.log(
      `     ${chalk.yellow("⚠")} stale acceptance (matched nothing — \`parity accept remove\`): ${[e.check, e.id, e.page, e.match].filter(Boolean).join(" · ")} — ${e.note}`,
    );
  }
  console.log(
    `     checks: ${chalk.green(verdict.checksPassed)} pass · ${chalk.red(verdict.checksFailed)} fail · ${chalk.dim(`${verdict.checksSkipped} skipped`)}`,
  );
  console.log(
    `     issues: ${chalk.red(verdict.critical)} critical · ${chalk.yellow(verdict.high)} high · ${verdict.medium} medium · ${chalk.dim(`${verdict.low} low`)}`,
  );
  // Beside the score, not buried: a reader who sees the integer and not its
  // stability will quote the integer. A flipping check is why the number moves
  // when the code does not, and naming it turns "the score is unreliable" into
  // "this check is unreliable", which someone can act on.
  const band = run.scoreBand;
  const bandLine = band ? formatScoreBand(band) : null;
  if (band && bandLine) {
    console.log(`     ${chalk.dim(bandLine)}`);
    const caveat = scoreBandCaveat(band);
    if (caveat) console.log(`     ${chalk.yellow("⚠")} ${caveat}`);
  }
  // Right under the score, not at the end: a reader who sees the number and not its limits will
  // quote the number. Issue #292.
  for (const c of run.caveats ?? []) {
    const mark = c.level === "warn" ? chalk.yellow("⚠") : chalk.dim("ℹ");
    console.log(`     ${mark} ${c.summary}`);
  }
  if (run.moduleVerdicts && run.moduleVerdicts.length > 0) {
    const perModule = run.moduleVerdicts
      .map((mv) => {
        const colored =
          mv.status === "pass"
            ? chalk.green(mv.score)
            : mv.status === "warn"
              ? chalk.yellow(mv.score)
              : chalk.red(mv.score);
        return `${mv.module} ${colored}`;
      })
      .join(" · ");
    console.log(`     modules: ${perModule} → composite ${score}`);
    // Audit counts: only modules that have some, then one line naming the rest so "not measured"
    // stays visible without a line each. Judgements summed over checks, not distinct pages.
    const counted = run.moduleVerdicts.filter((mv) => mv.counts && mv.counts.length > 0);
    for (const mv of counted) {
      const line = describeModuleCounts(mv.counts, mv.checksCounting, mv.checksRun);
      console.log(`     ${chalk.dim(`${mv.module} ${line}`)}`);
    }
    const uncounted = run.moduleVerdicts.filter((mv) => !mv.counts || mv.counts.length === 0);
    if (uncounted.length > 0) {
      console.log(
        `     ${chalk.dim(`no counts yet: ${uncounted.map((mv) => mv.module).join(", ")}`)}`,
      );
    }
  }
  if (verdict.modulesNotMeasured?.length) {
    console.log(
      `     ${chalk.dim(`modules not measured (out of the score): ${verdict.modulesNotMeasured.join(", ")}`)}`,
    );
  }
  if (run.visualDiff) {
    const vd = run.visualDiff;
    const parityIcon = vd.parityOk ? chalk.green("✔") : chalk.red("✖");
    const parityLabel = vd.parityOk ? chalk.green("OK") : chalk.red("DIFFS");
    const cacheNote = vd.pagesFromCache > 0 ? chalk.dim(` · ${vd.pagesFromCache} cached`) : "";
    // `pass` + `diffs` are the compared pages; the rest never reached a pixel diff, and "0 diffs"
    // beside them read as a clean visual module (see visual-split.ts).
    const notCompared = vd.pagesFailed > 0 ? ` · ${chalk.yellow(notComparedText(vd))}` : "";
    console.log(
      `     visual: ${parityIcon} parityOk=${parityLabel} · ${vd.pagesChecked} pages · ${chalk.red(vd.pagesWithDiffs)} diffs · ${chalk.green(vd.pagesPassed)} pass${notCompared}${cacheNote}`,
    );
  }
  if (run.topIssues.length > 0) {
    console.log("");
    console.log(chalk.bold("  Top issues:"));
    for (const g of groupIssues(run.topIssues).slice(0, 5)) {
      const i = g.sample;
      const sev =
        i.severity === "critical"
          ? chalk.red(`[${i.severity}]`)
          : i.severity === "high"
            ? chalk.yellow(`[${i.severity}]`)
            : chalk.dim(`[${i.severity}]`);
      const pagesNote = g.pages.length > 1 ? chalk.dim(` (${g.pages.length} páginas)`) : "";
      console.log(`     ${sev} ${i.summary}${pagesNote}`);
    }
  }
  if (meta.promotedCount > 0 || meta.deprecatedCount > 0) {
    console.log("");
    console.log(
      chalk.dim(
        `  📚 learned-selectors [${meta.platform}]: ${chalk.green(`+${meta.promotedCount}`)} promoted · ${chalk.yellow(meta.deprecatedCount)} deprecated`,
      ),
    );
  }
  console.log("");
  for (const line of reportWhere) console.log(chalk.dim(`  ${line}`));
  console.log("");
}

/**
 * report.json always; report.html only with --html/--open. Agents read the JSON, and the HTML is
 * 17 MB on a full run (96% of it the Network tab) for a page a human opens now and then, so it is
 * rendered on demand by `parity report`. Returns the lines telling the reader where to look.
 */
export function writeRunReport(
  paths: RunPaths,
  run: Run,
  html: boolean,
  parityDir?: string,
): string[] {
  writeRunReportJson(paths.runDir, run);
  if (html) {
    writeRunReportHtml(paths.runDir, renderHtmlReport(run, paths.runDir, parityDir));
    return [`→ ${paths.reportHtml}`];
  }
  // The run dir, not the bare id: it resolves whatever --output this run used.
  return [`→ ${paths.reportJson}`, `HTML report: parity report ${paths.runDir}`];
}

/** `--different-product` as the checks read it: absent says nothing, so the pages are read for it. */
function differentProductOf(
  flag: boolean | string | undefined,
): Pick<CheckContext, "differentProduct"> {
  if (flag === true) return { differentProduct: true };
  if (typeof flag !== "string") return {};
  const paths = flag
    .split(",")
    .map((p) => p.trim())
    .filter(Boolean)
    .map((p) => (URL.canParse(p) ? new URL(p).pathname : p));
  return paths.length ? { differentProduct: paths } : {};
}
