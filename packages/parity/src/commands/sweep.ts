/**
 * `parity sweep` — the monthly "try to break the whole store" run.
 *
 * Three verbs:
 *   - `sweep --url`          crawl + every functional flow + the sweep flows (account area,
 *                            adversarial probes, checkout to Pix) + all checks → report.json with
 *                            `mode: "sweep"`, a trend against the previous sweep of the same host,
 *                            and optionally the Studio board cards (`--board studio --yes`).
 *   - `sweep file --run`     file an existing run's findings on the board. Separate from the run
 *                            so the `sweeper` agent can confirm/enrich findings in between — it
 *                            writes `<run>/sweeper-issues.json`, which this verb merges in.
 *   - `sweep schedule`       build (and preview) the control-plane `JOB_CREATE` payload for a
 *                            monthly cron job. It does not call the control plane: that MCP is
 *                            authenticated by the Claude Code session, so the plugin's
 *                            `/parity:sweep schedule` makes the call with the payload printed here.
 *
 * The run itself is `e2eCommand` with `sweep` set (see `e2e.ts`): one flows loop, one watchdog,
 * one report shape. This file owns what is sweep-specific — flow selection, the trend, the board.
 */

import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type RoutesScope, scopeOrExit } from "../scope/routes.ts";
import { type CapabilitiesOff, capabilitiesDir, capabilitiesOffOrExit, offMessage, offOwner, profileRefusals, turnedOn } from "../scope/capabilities.ts";
import chalk from "chalk";
import { z } from "zod";
import { STUDIO_LOGIN_HINT, studioConfigFromEnv } from "../board/studio.ts";
import {
  type FileResult,
  type SweepRunInfo,
  fileSweepCards,
  hostOf,
} from "../board/sweep-cards.ts";
import { a11yIssues, probeA11y } from "../engine/a11y-audit.ts";
import { STORE_PROBES } from "../engine/flows/adversarial.ts";
import { menuLinkIssues, probeMenuLinks } from "../engine/menu-audit.ts";
import { HAMBURGER_SELECTORS } from "../engine/menu-links.ts";
import { politeFetch } from "../engine/noise.ts";
import { regressionIssues, runRegressionSpecs } from "../engine/regression-specs.ts";
import { selectorsFor } from "../engine/selectors.ts";
import { loadParityRc } from "../ignore/parser.ts";
import { type SiteProfile, siteProfileWithEvidence } from "../learned/platform.ts";
import {
  type SkippedFinding,
  type SkippedFlow,
  offFlowSkip,
  splitFlowsByProfile,
  splitStoreFindings,
} from "../board/store-findings.ts";
import {
  type SiteKind,
  describeSiteKind,
  filingSiteKind,
  flagSiteKind,
  resolveSiteKind,
} from "../qa/site-kind.ts";
import { getRunPaths, listRuns } from "../storage/fs.ts";
import { EvidenceRef, type FlowName, Issue } from "../types/schema.ts";
import { e2eCommand } from "./e2e.ts";
import { overlayIssues, probeOverlays } from "./overlay.ts";
import { interruptedFlows } from "../qa/runs.ts";

export interface SweepCommandOptions {
  /** routes.json (or its directory); default ./.parity/routes.json when present. */
  routes?: string;
  url: string;
  viewports: string;
  cep?: string;
  maxPages?: number;
  maxDepth?: number;
  /** Explicit flow list; default is every flow the config enables. */
  flows?: string;
  skipAdversarial?: boolean;
  /** Store repo checkout whose tests/qa regression suite runs against the site. */
  specs?: string;
  allowOrder?: boolean;
  board?: string;
  yes?: boolean;
  allowAutomation?: boolean;
  minSeverity?: string;
  repo?: string;
  artifactsUrl?: string;
  output: string;
  json?: boolean;
  open?: boolean;
  timeout?: number;
  failOn?: string;
  autoSelectors?: boolean;
  refreshSelectors?: boolean;
  learn?: boolean;
  loginEmail?: string;
  loginPassword?: string;
  /** `--profile commerce|content`: the owner's answer on this command line (`resolveSiteKind`). */
  profile?: string;
  /** The `.parity` dir holding `qa.json` / `migration.json`. Default `./.parity` (`parity qa run` passes its QA dir). */
  dir?: string;
}

const BASE_FLOWS: FlowName[] = [
  "homepage",
  "plp",
  "pdp",
  "purchase-journey",
  "search",
  "cart-interactions",
  "spa-navigation",
];

/**
 * Which flows a sweep runs, from the config and the environment. Pure, exported for the test:
 * the gating is the contract ("checkout only runs when you asked for it").
 */
export function selectSweepFlows(
  rc: { login?: { enabled?: boolean; autoAccount?: boolean }; checkout?: { enabled?: boolean } },
  env: { PARITY_LOGIN_EMAIL?: string; PARITY_LOGIN_PASSWORD?: string },
  opts: { skipAdversarial?: boolean } = {},
): FlowName[] {
  const flows: FlowName[] = [...BASE_FLOWS];
  // `login` must come right before `account-area`: the account flow reads the session login left
  // in the shared context, and nothing else runs in between to disturb it.
  // Env creds no longer gate it: the flow brings a cached or disposable account itself, unless
  // the config opts out of creating one and there is nothing in the env.
  const creds = !!env.PARITY_LOGIN_EMAIL && !!env.PARITY_LOGIN_PASSWORD;
  if (rc.login?.enabled !== false && (creds || rc.login?.autoAccount !== false)) flows.push("login", "account-area");
  if (!opts.skipAdversarial) flows.push("adversarial");
  if (rc.checkout?.enabled) flows.push("checkout");
  return flows;
}

// Lives beside the store-finding filter (one module owns what "store-only" means); re-exported for
// the callers and tests that import it from here.
export { type SkippedFlow, splitFlowsByProfile };

/**
 * What a sweep runs for a site kind. The default list is trimmed to what the site can exercise; an
 * explicit `--flows` is the operator's call and runs as given. Either way the kind decides the rest:
 * the adversarial flow drops its store probes on a content site (`STORE_PROBES`, listed here as
 * skipped), and the menu audit judges an empty listing as a store's only on a store. `store` used to
 * be "no flow was skipped", which an explicit `--flows` always satisfied: a content site swept with
 * `--flows` had its specialty lists filed as empty categories. The capability registry narrows on top
 * (`caps.off`), and what it turned on by decision stays (`caps.turnedOn`): `purchase-journey` off
 * drops the store halves of the probes on a store too. Pure, exported for the test.
 */
export function planSweepFlows(
  explicit: string | undefined,
  site: SiteKind,
  defaults: () => string[],
  caps: { off: CapabilitiesOff; turnedOn: ReadonlySet<string> } = { off: {}, turnedOn: new Set() },
): { flows: string; skipped: SkippedFlow[]; store: boolean } {
  const content = site.kind === "content";
  const cart = caps.off["purchase-journey"];
  const store = !content && !cart;
  const reason =
    cart && !content
      ? `capability purchase-journey is off (${cart.reason})`
      : `site profile is content (${site.source}: ${site.evidence}); no store to exercise`;
  // The store halves of the post-report probes (`addProbeFindings`), listed like the flows: a check
  // that did not run must read as skipped, never as a clean menu or a clean drawer.
  const probeHalves: SkippedFlow[] = store
    ? []
    : [
        { flow: "menu-links/empty-category", reason },
        { flow: "overlays/minicart", reason },
      ];
  const given = explicit?.trim() ?? "";
  if (!given) {
    const split = splitFlowsByProfile(defaults(), site.kind, `${site.source}: ${site.evidence}`, caps.turnedOn);
    const offSkips = split.run.flatMap((flow) => {
      const o = offOwner(caps.off, "flows", flow);
      return o ? [offFlowSkip(flow, o)] : [];
    });
    const run = split.run.filter((f) => !offSkips.some((s) => s.flow === f));
    return { flows: run.join(","), skipped: [...split.skipped, ...offSkips, ...probeHalves], store };
  }
  const skipped: SkippedFlow[] = [];
  const list = given.split(",").map((f) => f.trim());
  if (content && list.includes("adversarial"))
    for (const p of STORE_PROBES) skipped.push({ flow: `adversarial/${p}`, reason });
  return { flows: given, skipped: [...skipped, ...probeHalves], store };
}

/** The site's kind from its home; null when the home could not be read (the resolver then says `default`). */
export async function sweepSiteProfile(url: string): Promise<{ kind: SiteProfile; evidence: string } | null> {
  try {
    const res = await politeFetch(url, { redirect: "follow" }, { timeoutMs: 15_000 });
    // A 403/503 or a WAF challenge has no storefront markup and would read as content: not reading
    // the home is not evidence there is no store (same rule as e2e's fetchHomeHtml).
    if (!res.ok) return null;
    const headers: Record<string, string> = {};
    res.headers.forEach((v, k) => {
      headers[k] = v;
    });
    const { profile: kind, evidence } = siteProfileWithEvidence({ url, html: await res.text(), headers });
    return { kind, evidence };
  } catch {
    return null;
  }
}

export async function sweepCommand(opts: SweepCommandOptions): Promise<number> {
  const rc = loadParityRc();
  if (opts.loginEmail) process.env.PARITY_LOGIN_EMAIL = opts.loginEmail;
  if (opts.loginPassword) process.env.PARITY_LOGIN_PASSWORD = opts.loginPassword;
  // One dir for the registry and the site kind: the registry's defaults come from the same record.
  const dir = opts.dir ?? capabilitiesDir(opts.routes);
  const off = capabilitiesOffOrExit(dir);
  const refusedProfile = profileRefusals(off, opts.profile);
  if (refusedProfile.length > 0) {
    for (const m of refusedProfile) console.error(chalk.red(`  ✖ ${m}`));
    return 2;
  }
  if (off["browser-sweep"]) {
    console.error(chalk.red(`  ✖ ${offMessage("parity sweep", { capability: "browser-sweep", ...off["browser-sweep"] })}`));
    return 2;
  }
  // Store versus content, once (`resolveSiteKind`): the owner's answer first, detection only when
  // nobody answered. `e2e` receives the decision and does not re-read it.
  const resolved = await resolveSiteKind({
    flag: opts.profile,
    dir,
    rcProfile: rc.profile,
    detect: () => sweepSiteProfile(opts.url),
  });
  if (!resolved.ok) {
    console.error(chalk.red(`  ${resolved.error}`));
    return 2;
  }
  const site = resolved.site;
  if (!opts.json) console.log(chalk.dim(`  site kind: ${describeSiteKind(site)}`));
  const plan = planSweepFlows(
    opts.flows,
    site,
    () => selectSweepFlows(rc, process.env, { skipAdversarial: opts.skipAdversarial }),
    { off, turnedOn: turnedOn(dir).flows },
  );
  const flows = plan.flows;
  const skippedFlows = plan.skipped;
  // Under --json stdout carries one JSON line; the skips are in report.json `flowsSkipped`.
  if (!opts.json) for (const f of skippedFlows) console.log(chalk.yellow(`  pulado: ${f.flow} — ${f.reason}`));

  let completed: { runId: string; runDir: string; reportJson: string; reportHtml: string } | null =
    null;
  const sweepScope = scopeOrExit({ routes: opts.routes });
  const code = await e2eCommand({
    routes: opts.routes,
    url: opts.url,
    siteKind: site,
    dir,
    flows,
    viewports: opts.viewports,
    cep: opts.cep ?? rc.cep,
    timeout: opts.timeout,
    output: opts.output,
    open: false,
    json: opts.json,
    failOn: opts.failOn ?? "critical,high",
    autoSelectors: opts.autoSelectors,
    refreshSelectors: opts.refreshSelectors,
    learn: opts.learn,
    sweep: {
      crawl: {
        maxPages: opts.maxPages ?? rc.sweep?.maxPages,
        maxDepth: opts.maxDepth ?? rc.sweep?.maxDepth,
        sample: rc.sweep?.sample,
        excludePaths: rc.sweep?.excludePaths,
      },
      allowOrder: opts.allowOrder,
    },
    onComplete: (info) => {
      completed = info;
    },
  });
  if (!completed) return code === 0 ? 2 : code; // nothing written: the run never got to a report
  const done = completed as {
    runId: string;
    runDir: string;
    reportJson: string;
    reportHtml: string;
  };

  if (skippedFlows.length) {
    const rep = readReport(done.reportJson);
    if (rep) {
      // `e2e` lists the flows it dropped from an explicit `--flows` for an off capability.
      rep.flowsSkipped = [...(rep.flowsSkipped ?? []), ...skippedFlows];
      writeFileSync(done.reportJson, `${JSON.stringify(rep, null, 2)}\n`, "utf8");
    }
  }
  const cut = interruptionOf(readReport(done.reportJson));
  await addProbeFindings(
    opts.url,
    done.runDir,
    done.reportJson,
    rc,
    opts.json,
    opts.specs,
    plan.store,
    sweepScope,
    { skip: Boolean(cut) },
  );
  const trend = annotateTrend(opts.output, done.runId);
  if (!opts.json) {
    if (trend) {
      console.log(
        chalk.dim(
          `  trend vs ${trend.previousRunId}: ${trend.new} new · ${trend.recurring} recurring · ${trend.incomplete ? `resolved: not comparable (${trend.incomplete})` : `${trend.resolved} resolved`}`,
        ),
      );
    } else {
      console.log(chalk.dim("  trend: first sweep of this host"));
    }
    const missed = missedFloors(readReport(done.reportJson) ?? { flowCaptures: [] });
    if (missed.length)
      console.log(chalk.yellow(`  não alcançado (${missed.length}): ${missed.join(", ")}`));
    const unverified = readUnverified(done.reportJson);
    if (unverified.length) {
      console.log(
        chalk.yellow(
          `  não verificado (${unverified.length}): ${unverified.slice(0, 8).join(", ")}${unverified.length > 8 ? "…" : ""}`,
        ),
      );
    }
  }

  if (opts.board) {
    const fileCode = await sweepFileCommand({
      run: done.runId,
      output: opts.output,
      board: opts.board,
      yes: opts.yes,
      allowAutomation: opts.allowAutomation,
      minSeverity: opts.minSeverity,
      repo: opts.repo,
      artifactsUrl: opts.artifactsUrl,
      json: opts.json,
      dir,
    });
    if (fileCode !== 0) return fileCode;
  }
  if (opts.open) {
    try {
      const { default: open } = await import("open");
      await open(done.reportHtml);
    } catch {
      /* optional */
    }
  }
  const final = readReport(done.reportJson);
  const exit = sweepExitCode(code, final);
  if (exit !== code && !opts.json)
    console.log(
      chalk.yellow(`  sweep não terminou: ${interruptedFlows(final ?? {}).join(", ")}: exit ${exit}, não é um sweep limpo`),
    );
  return exit;
}

/** The watchdog's mark on a report (`e2e.ts` `watchdogFields`), which skips the probes and sets exit 2. */
export function interruptionOf(report: Pick<RawSweepReport, "interrupted"> | null): string | undefined {
  return report?.interrupted || undefined;
}

/**
 * CI, `sweep schedule` and agents read the exit code: a sweep that did not finish (watchdog cut, a
 * flow that timed out, a probe without a result) and found nothing to fail on is "could not judge"
 * (2), never clean (0).
 * A failing code stands: what an unfinished sweep found is real. Pure, exported for the test.
 */
export function sweepExitCode(code: number, report: Parameters<typeof interruptedFlows>[0] | null): number {
  // The same rule readiness reads (`interruptedFlows`): a watchdog cut, a flow sealed by its own
  // `flow-timeout`, a post-report probe without a result. One rule, so CI and readiness agree.
  return code === 0 && report && interruptedFlows(report).length ? 2 : code;
}

/* ───────────────────────────── trend ───────────────────────────── */

interface RawSweepReport {
  runId: string;
  mode?: string;
  url: string;
  timestamp: string;
  allIssues?: Issue[];
  /** Post-report probes the sweep did not finish (`addProbeFindings`): ran out their deadline, threw, or were skipped. */
  probesUnfinished?: ProbeUnfinished[];
  /** The watchdog cut the run (e2e.ts): the flows after the cut never ran. */
  interrupted?: string;
  totals?: SweepRunInfo["totals"];
  crawl?: { visited: number; discovered: number; skippedByCap: number };
  flowChecks?: { name: string; status: string; summary: string }[];
  flowCaptures?: { flow: string; viewport: string; steps?: { name?: string; status: string }[] }[];
  trend?: SweepRunInfo["trend"];
  /** Flows left out because the site is not a store; additive. */
  flowsSkipped?: SkippedFlow[];
  /** Store versus content and who decided it (`resolveSiteKind`); additive, absent on older runs. */
  siteKind?: SiteKind;
}

function readReport(path: string): RawSweepReport | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as RawSweepReport;
  } catch {
    return null;
  }
}

/** Newest earlier sweep of the same host. Raw read — older report shapes must not throw here. */
function findPreviousSweep(
  outputDir: string,
  host: string,
  excludeRunId: string,
): { runId: string; report: RawSweepReport } | null {
  for (const r of listRuns(outputDir)) {
    if (r.id === excludeRunId) continue;
    const rep = readReport(r.reportPath);
    if (!rep || rep.mode !== "sweep" || hostOf(rep.url) !== host) continue;
    return { runId: r.id, report: rep };
  }
  return null;
}

/** Pure diff of issue ids between two sweeps. Exported for the test. */
export function diffIssues(
  current: Issue[],
  previous: Issue[],
): { recurringIds: Set<string>; resolved: number; new: number } {
  const prev = new Set(previous.map((i) => i.id));
  const cur = new Set(current.map((i) => i.id));
  const recurringIds = new Set([...cur].filter((id) => prev.has(id)));
  return {
    recurringIds,
    resolved: [...prev].filter((id) => !cur.has(id)).length,
    new: cur.size - recurringIds.size,
  };
}

/**
 * Mark `recurring` on the run's issues and write `trend` into report.json. Mutates the file in
 * place: the report is the one artifact the board and the agent read, so the flags have to live
 * there, not in a sidecar.
 */
export function annotateTrend(outputDir: string, runId: string): SweepRunInfo["trend"] {
  const paths = getRunPaths(outputDir, runId);
  const report = readReport(paths.reportJson);
  if (!report) return null;
  const prev = findPreviousSweep(outputDir, hostOf(report.url), runId);
  if (!prev) {
    report.trend = null;
    writeFileSync(paths.reportJson, `${JSON.stringify(report, null, 2)}\n`, "utf8");
    return null;
  }
  // A probe that did not finish this time filed nothing: its findings from last time are not
  // "resolved", they were not looked for. Leave them out of the comparison.
  const unlooked = new Set((report.probesUnfinished ?? []).map((u) => PROBE_CHECKS[u.probe]));
  const d = diffIssues(
    report.allIssues ?? [],
    (prev.report.allIssues ?? []).filter((i) => !unlooked.has(i.check)),
  );
  for (const issue of report.allIssues ?? []) {
    if (d.recurringIds.has(issue.id)) issue.recurring = true;
  }
  // A cut run skips the crawl and every flow after the cut, and a flow that timed out finished
  // nothing: last sweep's findings there were not looked for, so "resolved" cannot be counted.
  // 0 (never an overclaim for a reader that ignores `incomplete`), with the reason beside it.
  const flowsCut = interruptedFlows(report).filter((x) => !x.startsWith("sonda "));
  report.trend = {
    previousRunId: prev.runId,
    recurring: d.recurringIds.size,
    resolved: flowsCut.length ? 0 : d.resolved,
    new: d.new,
    ...(flowsCut.length ? { incomplete: `sweep não terminou: ${flowsCut.join(", ")}` } : {}),
  };
  writeFileSync(paths.reportJson, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  return report.trend;
}

/** The probes `addProbeFindings` runs, injectable so a test can stand in for a probe that never answers. */
export interface SweepProbes {
  overlays: typeof probeOverlays;
  menuLinks: typeof probeMenuLinks;
  a11y: typeof probeA11y;
}
const REAL_PROBES: SweepProbes = { overlays: probeOverlays, menuLinks: probeMenuLinks, a11y: probeA11y };

/**
 * How long each post-report probe may take. They run AFTER report.json is written, each in its own
 * browser, and nothing bounded them: one Playwright call left waiting on a browser that was already
 * gone (seen on a real sweep: no child process, no socket, 0% CPU, the event loop idle in kevent)
 * kept `sweepCommand` from ever returning, so the CLI never reached its `process.exit` and the
 * sweep hung with its report on disk. A CI job or an agent waiting on it hangs with it. Generous
 * on purpose (the menu probe opens up to 40 links); the point is that there is an end.
 */
export const PROBE_DEADLINE_MS = { overlays: 3 * 60_000, menuLinks: 10 * 60_000, a11y: 4 * 60_000 } as const;

/**
 * `p`, or `fallback` once `ms` pass (`late`). A probe that throws settles as `fallback` too, marked
 * `failed`: a browser that could not launch found nothing because it looked at nothing, and the old
 * `.catch(() => [])` read that as a clean probe. The timer is cleared when `p` settles, so a probe
 * that finishes does not keep the process alive for the rest of its deadline.
 */
export async function withDeadline<T>(
  p: Promise<T>,
  ms: number,
  fallback: T,
): Promise<{ value: T; status: "ok" | "late" | "failed" }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<{ value: T; status: "late" }>((done) => {
    timer = setTimeout(() => done({ value: fallback, status: "late" }), ms);
  });
  try {
    return await Promise.race([
      p.then((value) => ({ value, status: "ok" as const })).catch(() => ({ value: fallback, status: "failed" as const })),
      late,
    ]);
  } finally {
    clearTimeout(timer);
  }
}

/** A post-report probe that did not finish, and why. Written to report.json (`probesUnfinished`, additive). */
export interface ProbeUnfinished {
  probe: keyof SweepProbes;
  why: "timeout" | "error" | "skipped";
}

/** The check ids each probe files (overlay.ts, menu-audit.ts, a11y-audit.ts). */
const PROBE_CHECKS: Record<keyof SweepProbes, string> = {
  overlays: "overlay-layout-shift",
  menuLinks: "menu-links",
  a11y: "a11y-axe",
};

/**
 * Probes that need their own browser, after the flows: every menu link opened and judged
 * (`menu-audit.ts`), drawers that shove the page sideways when they open (`probeOverlays`, real
 * scrollbars) and the accessibility pass. Appended to report.json so the trend, the board and the
 * sweeper see them like any other finding. The HTML report is already written and does not list
 * these. A probe that runs out its deadline, throws, or is skipped (the watchdog already cut the
 * run) is named in `probesUnfinished` (additive): readiness, the trend and the board's summary card
 * then read the sweep as unfinished, never as "nothing found". Returns that list.
 */
export async function addProbeFindings(
  url: string,
  runDir: string,
  reportJson: string,
  rc: ReturnType<typeof loadParityRc>,
  json?: boolean,
  specsRepo?: string,
  store = true,
  routes?: RoutesScope | null,
  deps: {
    probes?: SweepProbes;
    deadlines?: Partial<Record<keyof SweepProbes, number>>;
    /** The run was cut by its watchdog: its time is spent, so the probes are skipped (and said so). */
    skip?: boolean;
  } = {},
): Promise<ProbeUnfinished[]> {
  const run = deps.probes ?? REAL_PROBES;
  const ms = { ...PROBE_DEADLINE_MS, ...deps.deadlines };
  const unfinished: ProbeUnfinished[] = [];
  const bounded = async <T,>(name: keyof SweepProbes, start: () => Promise<T>, fallback: T): Promise<T> => {
    if (deps.skip) {
      unfinished.push({ probe: name, why: "skipped" });
      return fallback;
    }
    const r = await withDeadline(start(), ms[name], fallback);
    if (r.status !== "ok") {
      unfinished.push({ probe: name, why: r.status === "late" ? "timeout" : "error" });
      if (!json)
        console.log(
          chalk.yellow(
            r.status === "late"
              ? `  sonda ${name} não terminou em ${Math.round(ms[name] / 1000)}s: seguindo sem ela`
              : `  sonda ${name} falhou: sem resultado dela`,
          ),
        );
    }
    return r.value;
  };
  const probes = await bounded(
    "overlays",
    () =>
      run.overlays(url, [
        // A content site has no minicart: its trigger selectors would match a stray icon at best.
        ...(store ? [{ label: "minicart", selectors: selectorsFor("minicartTrigger", { rc }) }] : []),
        { label: "busca", selectors: selectorsFor("searchTrigger", { rc }) },
        { label: "menu", selectors: HAMBURGER_SELECTORS },
      ]),
    [],
  );
  const menu = await bounded("menuLinks", () => run.menuLinks(url, { screenshotsDir: join(runDir, "screenshots"), routes }), []);
  // The evidence the sweeper judges "is this the right page for its label" from.
  writeFileSync(join(runDir, "menu-links.json"), `${JSON.stringify(menu, null, 2)}\n`, "utf8");
  const listing = menu.find((v) => v.listingUi && v.products > 0);
  const a11y = await bounded("a11y", () => run.a11y(url, listing ? new URL(listing.link.href).pathname : undefined), []);
  const regression = specsRepo ? runRegressionSpecs(specsRepo, url) : null;
  const issues = [
    ...overlayIssues(probes),
    ...menuLinkIssues(menu, { store }),
    ...a11yIssues(a11y),
    // --specs given but no tests/qa: say so, a missing suite is not a passing one.
    ...(specsRepo ? regressionIssues(regression) : []),
  ];
  const report = readReport(reportJson);
  if (!report || (!issues.length && !unfinished.length)) return unfinished;
  report.allIssues = [...(report.allIssues ?? []), ...issues];
  if (unfinished.length) report.probesUnfinished = unfinished;
  const t = report.totals as Record<string, number> | undefined;
  if (t) {
    for (const i of issues.filter((x) => !x.inconclusive)) {
      t.issues = (t.issues ?? 0) + 1;
      t[i.severity] = (t[i.severity] ?? 0) + 1;
    }
  }
  writeFileSync(reportJson, `${JSON.stringify(report, null, 2)}\n`, "utf8");
  if (!json) {
    for (const i of issues) console.log(chalk[i.inconclusive ? "yellow" : "red"](`  ${i.summary}`));
  }
  return unfinished;
}

/**
 * What every sweep has to have reached, or it says so. A run whose cart never filled reports no
 * cart bugs — not because there are none, but because nothing was tried — and its summary looked
 * as clean as a store with a perfect cart. Each floor is a shopper milestone; one not reached in
 * any viewport is listed as "não alcançado" on the run and on the board's summary card
 * (Antithesis calls these "sometimes" properties: they fail when never true). Pure, exported for
 * the test.
 */
export function missedFloors(
  report: Pick<RawSweepReport, "flowCaptures" | "allIssues" | "flowsSkipped">,
): string[] {
  // A flow the site profile skipped is "skipped" (said on the run), not a milestone missed: the
  // floors below would otherwise list cart/checkout on every content-site sweep.
  const skipped = new Set((report.flowsSkipped ?? []).map((f) => f.flow));
  const caps = report.flowCaptures ?? [];
  const ok = (flow: string, step: string) =>
    caps.some(
      (f) => f.flow === flow && (f.steps ?? []).some((s) => s.name === step && s.status === "ok"),
    );
  const ran = (flow: string) => caps.some((f) => f.flow === flow);
  const searchEmpty = (report.allIssues ?? []).some(
    (i) => i.check === "search-results" && !i.inconclusive,
  );
  // [name, reached, owning flow]: the order is the board's reading order.
  const floors: [string, boolean, string][] = [
    [
      "adicionar ao carrinho",
      ok("purchase-journey", "add-to-cart") || ok("cart-interactions", "seed-cart"),
      "purchase-journey",
    ],
    ["escolher uma variante", ok("purchase-journey", "select-variant"), "purchase-journey"],
    ["busca com resultado", ok("search", "submit-results") && !searchEmpty, "search"],
    ["chegar ao checkout", ok("purchase-journey", "go-checkout"), "purchase-journey"],
  ];
  if (ran("checkout")) floors.push(["selecionar Pix", ok("checkout", "select-payment"), "checkout"]);
  if (ran("account-area")) floors.push(["área logada", ok("account-area", "verify-session"), "account-area"]);
  return floors.filter(([, reached, flow]) => !reached && !skipped.has(flow)).map(([name]) => name);
}

/** `flow/probe` names the sweep check reported as not verified. */
function readUnverified(reportJson: string): string[] {
  const report = readReport(reportJson);
  const sweep = report?.flowChecks?.find((c) => c.name === "sweep-flows");
  const m = sweep?.summary.match(/não verificada\(s\) — (.+)$/);
  return [
    // What the run did not finish is unverified too: the board's summary card must not read complete.
    ...(report?.interrupted ? [`run interrompido: ${report.interrupted}`] : []),
    ...(report?.probesUnfinished ?? []).map((u) => `sonda sem resultado: ${u.probe} (${u.why})`),
    ...(m
      ? m[1]!
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s && s !== "…")
      : []),
  ];
}

/* ───────────────────────────── file ───────────────────────────── */

export interface SweepFileOptions {
  /** Run id; default: the newest sweep run in `output`. */
  run?: string;
  output: string;
  board?: string;
  yes?: boolean;
  allowAutomation?: boolean;
  minSeverity?: string;
  repo?: string;
  artifactsUrl?: string;
  json?: boolean;
  /** `--profile commerce|content`: overrides the kind the run recorded (`filingSiteKind`). */
  profile?: string;
  /** The `.parity` dir holding `qa.json` / `migration.json`. Default `./.parity`. */
  dir?: string;
}

const SEVERITIES = ["critical", "high", "medium", "low"] as const;
const SWEEPER_ISSUES_FILE = "sweeper-issues.json";

/** Issues the `sweeper` agent wrote next to the report (confirmed, enriched, or newly found). */
function readSweeperIssues(runDir: string): { issues: Issue[]; dropped: Set<string> } {
  const path = join(runDir, SWEEPER_ISSUES_FILE);
  if (!existsSync(path)) return { issues: [], dropped: new Set() };
  const parsed = z
    .object({
      issues: agentIssues,
      /** Ids the agent reproduced and found NOT to be bugs — filtered out of the filing. */
      dropped: z.array(z.string()).default([]),
    })
    .safeParse(JSON.parse(readFileSync(path, "utf8")));
  if (!parsed.success) throw new Error(`${path}: ${parsed.error.message}`);
  return { issues: parsed.data.issues, dropped: new Set(parsed.data.dropped) };
}

const CARD_REVIEW_FILE = "card-review.json";

/**
 * Agents write the Issue shape loosely: the first real sweeper runs gave `evidence` as bare paths
 * and `reproduction` as an array of steps, and `sweep file` threw on the whole file — every
 * finding lost to one field's shape. Normalize the shapes an agent naturally produces; anything
 * else still fails loudly. Pure, exported for the test.
 */
export function normalizeAgentIssue(raw: unknown): unknown {
  if (!raw || typeof raw !== "object") return raw;
  const i = { ...(raw as Record<string, unknown>) };
  if (Array.isArray(i.reproduction))
    i.reproduction = i.reproduction
      .map((step, n) => `${n + 1}. ${String(step).replace(/^\d+[.)]\s*/, "")}`)
      .join("\n");
  if (Array.isArray(i.evidence))
    i.evidence = i.evidence.map((e) => {
      if (typeof e === "string") return { kind: kindOf(e), path: e };
      // A word of its own for the kind ("log", "report"): the path says what it is, and the word is kept as the label.
      if (typeof e?.path !== "string" || EvidenceRef.shape.kind.safeParse(e.kind).success) return e;
      return { ...e, kind: kindOf(e.path), label: e.label ?? (e.kind && String(e.kind)) };
    });
  return i;
}

const kindOf = (path: string): EvidenceRef["kind"] =>
  /\.spec\.[tj]s$/.test(path)
    ? "spec"
    : /\.webm$/.test(path)
      ? "video"
      : /\.(json|jsonl|log|txt|md)$/.test(path)
        ? "console"
        : "screenshot";

export const agentIssues = z.preprocess(
  (v) => (Array.isArray(v) ? v.map(normalizeAgentIssue) : v),
  z.array(Issue).default([]),
);

/**
 * The card-reviewer agent's verdict on a dry run: cards to hold back (with why) and rewrites.
 * Held cards stay off the board and are listed on the summary card — said out loud, not dropped.
 */
export function readCardReview(runDir: string): { issues: Issue[]; hold: Map<string, string> } {
  const path = join(runDir, CARD_REVIEW_FILE);
  if (!existsSync(path)) return { issues: [], hold: new Map() };
  const parsed = z
    .object({
      issues: agentIssues,
      hold: z.array(z.object({ id: z.string(), reason: z.string() })).default([]),
    })
    .safeParse(JSON.parse(readFileSync(path, "utf8")));
  if (!parsed.success) throw new Error(`${path}: ${parsed.error.message}`);
  return {
    issues: parsed.data.issues,
    hold: new Map(parsed.data.hold.map((h) => [h.id, h.reason])),
  };
}

/** Reviewer rewrites win on id; held ids leave the filing and become summary-card lines. Pure. */
export function applyCardReview(
  issues: Issue[],
  review: { issues: Issue[]; hold: Map<string, string> },
): { issues: Issue[]; held: string[] } {
  const held = issues
    .filter((i) => review.hold.has(i.id))
    .map((i) => `retido pela revisão: ${i.summary.slice(0, 80)} — ${review.hold.get(i.id)}`);
  // Held ids stay in the list: selectIssues drops their whole card (see its `hold`), and removing
  // them here would let their siblings rebuild it.
  return { issues: mergeIssues(issues, review.issues, new Set()), held };
}

/** Report issues + agent issues, agent version winning on id, agent-dropped ids removed. Pure. */
export function mergeIssues(report: Issue[], agent: Issue[], dropped: Set<string>): Issue[] {
  // The same page is captured by several flows and audited each time, so one id can appear five
  // times with different numbers ("18.9MB" on one capture, "31.9MB" on another). A Map kept the
  // last one, arbitrarily; keep the most severe, then the first seen.
  const rank = { critical: 0, high: 1, medium: 2, low: 3 } as const;
  const byId = new Map<string, Issue>();
  for (const i of report) {
    if (dropped.has(i.id)) continue;
    const prev = byId.get(i.id);
    if (!prev || rank[i.severity] < rank[prev.severity]) byId.set(i.id, i);
  }
  for (const i of agent) if (!dropped.has(i.id)) byId.set(i.id, { ...byId.get(i.id), ...i });
  return [...byId.values()];
}

export async function sweepFileCommand(opts: SweepFileOptions): Promise<number> {
  if ((opts.board ?? "studio") !== "studio") {
    console.error(chalk.red(`--board ${opts.board}: only "studio" is supported`));
    return 2;
  }
  const minSeverity = (opts.minSeverity ?? "medium") as (typeof SEVERITIES)[number];
  if (!SEVERITIES.includes(minSeverity)) {
    console.error(chalk.red(`--min-severity ${opts.minSeverity}: use ${SEVERITIES.join("|")}`));
    return 2;
  }
  const runId =
    opts.run ?? listRuns(opts.output).find((r) => readReport(r.reportPath)?.mode === "sweep")?.id;
  if (!runId) {
    console.error(chalk.red(`no sweep run in ${opts.output} — run \`parity sweep --url …\` first`));
    return 2;
  }
  const paths = getRunPaths(opts.output, runId);
  const report = readReport(paths.reportJson);
  if (!report || report.mode !== "sweep") {
    console.error(chalk.red(`${runId} is not a sweep run`));
    return 2;
  }
  const cfg = studioConfigFromEnv();
  if (!cfg) {
    console.error(
      chalk.red(
        `Studio not configured — ${STUDIO_LOGIN_HINT}; org via PARITY_STUDIO_ORG or PARITY_STUDIO_URL.`,
      ),
    );
    return 2;
  }

  const agent = readSweeperIssues(paths.runDir);
  // The agent writes evidence relative to the run dir ("screenshots/x.png"); upload and spec
  // reading resolve paths from the cwd, where those do not exist.
  for (const i of agent.issues)
    for (const e of i.evidence ?? [])
      if (!e.path.startsWith("/")) e.path = join(paths.runDir, e.path);
  const review = readCardReview(paths.runDir);
  // Same for the reviewer's rewrites: a relative spec path silently dropped the card's regression
  // test, and a relative screenshot its image — the first review had to fall back to absolute paths.
  for (const i of review.issues)
    for (const e of i.evidence ?? [])
      if (!e.path.startsWith("/")) e.path = join(paths.runDir, e.path);
  const reviewed = applyCardReview(
    mergeIssues(report.allIssues ?? [], agent.issues, agent.dropped),
    review,
  );
  const held = reviewed.held;
  // A content site gets no store cards. The kind is the one the run recorded unless an answer says
  // otherwise (`filingSiteKind`); each dropped finding is listed with its reason, never silent.
  const kind = filingSiteKind({
    flag: opts.profile,
    dir: opts.dir,
    rcProfile: loadParityRc().profile,
    recorded: report.siteKind ?? null,
  });
  if (!kind.ok) {
    console.error(chalk.red(`  ${kind.error}`));
    return 2;
  }
  const { keep: issues, skipped: storeSkipped, note: kindNote } = splitStoreFindings(
    reviewed.issues,
    kind.site,
    undefined,
    turnedOn(opts.dir ?? ".parity"),
  );
  const info: SweepRunInfo = {
    runId,
    url: report.url,
    timestamp: report.timestamp,
    reportHtml: paths.reportHtml,
    artifactsUrl: opts.artifactsUrl,
    totals: report.totals ?? countTotals(issues),
    crawl: report.crawl,
    unverified: [
      ...missedFloors(report).map((f) => `não alcançado: ${f}`),
      ...held,
      ...readUnverified(paths.reportJson),
    ],
    ...(storeSkipped.length ? { outOfScope: storeSkipped.map(outOfScopeLine) } : {}),
    trend: report.trend ?? null,
    flows: (report.flowCaptures ?? []).map((f) => ({
      flow: f.flow,
      viewport: f.viewport,
      failed: (f.steps ?? []).filter((s) => s.status === "failed").length,
      ok: (f.steps ?? []).filter((s) => s.status === "ok").length,
      skipped: (f.steps ?? []).filter((s) => s.status === "skipped").length,
    })),
  };

  let result: FileResult;
  try {
    result = await fileSweepCards(issues, info, cfg, {
      minSeverity,
      repo: opts.repo,
      dryRun: !opts.yes,
      hold: new Set(review.hold.keys()),
      allowAutomation: opts.allowAutomation,
    });
  } catch (err) {
    console.error(chalk.red(err instanceof Error ? err.message : String(err)));
    return 1;
  }

  if (opts.json) {
    console.log(
      JSON.stringify({
        runId,
        dryRun: !opts.yes,
        ...(kind.site ? { siteKind: kind.site } : {}),
        storeFindingsSkipped: storeSkipped,
        ...(kindNote ? { siteKindNote: kindNote } : {}),
        ...result,
        entries: result.entries.map((e) => ({
          action: e.action,
          id: e.issue?.id,
          title: e.title,
          ...(e.body ? { body: e.body } : {}),
        })),
      }),
    );
    return 0;
  }
  const head = opts.yes
    ? chalk.bold("  filed on the Studio board")
    : chalk.bold("  dry run — add --yes to file");
  console.log(
    `\n${head} (run ${runId}, ≥ ${minSeverity}${agent.issues.length ? `, +${agent.issues.length} from sweeper` : ""})`,
  );
  for (const e of result.entries) {
    const tag =
      e.action === "create"
        ? chalk.green("create ")
        : e.action === "update"
          ? chalk.yellow("update ")
          : e.action === "regression"
            ? chalk.red("regress")
            : chalk.dim("skip   ");
    console.log(`  ${tag} ${e.title}`);
  }
  printStoreSkipped(kind.site, storeSkipped, kindNote);
  console.log(
    chalk.dim(
      `  ${result.created} created · ${result.updated} updated · ${result.regressions} regressions · ${result.skipped} skipped${storeSkipped.length ? ` · ${storeSkipped.length} store finding(s) not filed` : ""}${result.summaryRef ? ` · summary ${result.summaryRef}` : ""}`,
    ),
  );
  return 0;
}

/** One line per store finding a content site does not file, for the summary card. */
export function outOfScopeLine(s: SkippedFinding): string {
  return `${s.id} (${s.check}) — ${s.reason}`;
}

/** The kind the filing acted on, and every store finding it left off the board. Shared with `qa file`. */
export function printStoreSkipped(site: SiteKind | null, skipped: SkippedFinding[], note?: string): void {
  if (site) console.log(chalk.dim(`  site kind: ${describeSiteKind(site)}`));
  for (const s of skipped) console.log(chalk.yellow(`  not filed  ${s.id} — ${s.reason}`));
  if (note) console.log(chalk.yellow(`  ${note}`));
}

export function countTotals(issues: Issue[]): SweepRunInfo["totals"] {
  return {
    pages: 0,
    issues: issues.length,
    critical: issues.filter((i) => i.severity === "critical").length,
    high: issues.filter((i) => i.severity === "high").length,
    medium: issues.filter((i) => i.severity === "medium").length,
    low: issues.filter((i) => i.severity === "low").length,
  };
}

/* ───────────────────────────── schedule ───────────────────────────── */

export interface SweepScheduleOptions {
  url: string;
  /** Registered control-plane site (derives the org) — or pass `org`. */
  site?: string;
  org?: string;
  cron: string;
  image: string;
  name?: string;
  maxPages?: number;
  minSeverity?: string;
  repo?: string;
  json?: boolean;
  /** `--profile commerce|content`, forwarded to the job's `parity sweep`. */
  profile?: string;
}

export const DEFAULT_SWEEP_IMAGE = "ghcr.io/decocms/parity";
export const DEFAULT_SWEEP_CRON = "0 6 1 * *"; // 06:00 UTC on the 1st

/**
 * The `JOB_CREATE` arguments for a monthly sweep. Pure, exported for the test and for the plugin
 * command, which passes exactly this object to the control-plane MCP tool.
 *
 * Secrets are NOT in here on purpose: a k8s job gets them from a cluster Secret (`secretRefs`,
 * super-admin only today) — the payload names the variables the container expects so whoever
 * creates that Secret knows what to put in it.
 */
export function buildScheduleJob(opts: SweepScheduleOptions): Record<string, unknown> {
  const host = hostOf(opts.url);
  const args = ["sweep", "--url", opts.url, "--board", "studio", "--yes", "--json"];
  if (opts.maxPages) args.push("--max-pages", String(opts.maxPages));
  if (opts.minSeverity) args.push("--min-severity", opts.minSeverity);
  if (opts.repo) args.push("--repo", opts.repo);
  // A cron job runs where no qa.json or .parityrc.json may exist: the owner pins the kind here.
  if (opts.profile) args.push("--profile", opts.profile);
  return {
    name: opts.name ?? `parity-sweep-${host.replace(/[^a-z0-9]+/gi, "-")}`,
    description: `Monthly QA sweep of ${opts.url}: crawl, flows, adversarial probes, checkout; files findings on the Studio board.`,
    kind: "cronjob",
    schedule: opts.cron,
    ...(opts.site ? { site: opts.site } : {}),
    ...(opts.org ? { org: opts.org } : {}),
    timeoutMs: 300_000,
    target: {
      kind: "k8s-job",
      image: opts.image,
      args,
      activeDeadlineSeconds: 5_400,
      backoffLimit: 0,
      resources: { cpuRequest: "1", cpuLimit: "2", memoryRequest: "2Gi", memoryLimit: "4Gi" },
      env: { PARITY_STUDIO_ORG: opts.org ?? "", CI: "1" },
      // Cluster Secret to mount; expected keys: PARITY_LOGIN_EMAIL, PARITY_LOGIN_PASSWORD,
      // PARITY_STUDIO_URL, PARITY_STUDIO_TOKEN, optional PARITY_CHECKOUT_NAME/DOCUMENT/PHONE.
      secretRefs: [`parity-sweep-${host.replace(/[^a-z0-9]+/gi, "-")}`],
    },
  };
}

export async function sweepScheduleCommand(opts: SweepScheduleOptions): Promise<number> {
  // Refused here, not a month from now when the cron job exits 2 on it.
  const kind = flagSiteKind(opts.profile);
  if (!kind.ok) {
    console.error(chalk.red(kind.error));
    return 2;
  }
  const job = buildScheduleJob(opts);
  if (opts.json) {
    console.log(JSON.stringify(job));
    return 0;
  }
  console.log(chalk.bold("\n  control-plane JOB_CREATE payload (monthly sweep)\n"));
  console.log(JSON.stringify(job, null, 2));
  console.log(
    chalk.dim(
      [
        "",
        "  How to create it:",
        "    • from Claude Code with the parity plugin: /parity:sweep schedule … (calls the deco-control-plane MCP `JOB_CREATE` with this payload)",
        "    • preview the cron first with `JOB_SCHEDULE_PREVIEW`",
        "  Requirements on the platform side (ask the control-plane team):",
        "    • the `jobs` feature enabled for the org",
        `    • image prefix \`${opts.image.split(":")[0]}\` allowed`,
        `    • a cluster Secret \`${(job.target as { secretRefs: string[] }).secretRefs[0]}\` with PARITY_LOGIN_EMAIL, PARITY_LOGIN_PASSWORD, PARITY_STUDIO_URL, PARITY_STUDIO_TOKEN`,
        "  Until then the same command runs anywhere with a browser: `parity sweep --url … --board studio --yes`.",
      ].join("\n"),
    ),
  );
  return 0;
}
