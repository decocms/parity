import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { FlowCapture } from "../types/schema.ts";
import { Run } from "../types/schema.ts";

export interface RunPaths {
  runDir: string;
  reportJson: string;
  reportHtml: string;
  screenshotsDir: string;
  harDir: string;
  tracesDir: string;
  runLog: string;
}

export function newRunId(): string {
  return new Date().toISOString().replace(/[:.]/g, "-").replace("T", "T");
}

export function createRunDir(outputDir: string, runId: string): RunPaths {
  const runDir = join(outputDir, "runs", runId);
  const paths: RunPaths = {
    runDir,
    reportJson: join(runDir, "report.json"),
    reportHtml: join(runDir, "report.html"),
    screenshotsDir: join(runDir, "screenshots"),
    harDir: join(runDir, "har"),
    tracesDir: join(runDir, "traces"),
    runLog: join(runDir, "run.log"),
  };
  for (const dir of [paths.runDir, paths.screenshotsDir, paths.harDir, paths.tracesDir]) {
    mkdirSync(dir, { recursive: true });
  }
  return paths;
}

export function getRunPaths(outputDir: string, runId: string): RunPaths {
  return runPathsFor(join(outputDir, "runs", runId));
}

export function runPathsFor(runDir: string): RunPaths {
  return {
    runDir,
    reportJson: join(runDir, "report.json"),
    reportHtml: join(runDir, "report.html"),
    screenshotsDir: join(runDir, "screenshots"),
    harDir: join(runDir, "har"),
    tracesDir: join(runDir, "traces"),
    runLog: join(runDir, "run.log"),
  };
}

/**
 * Drops `pages[].html` before serialization. The raw HTML is only needed
 * while checks run against the in-memory report object (html-structural,
 * meta-seo, image-health, …); nothing reads it back from report.json
 * afterwards, and it was ~88 MB / 95% of a full run's file (issue #411).
 * Returns a shallow copy — the caller's in-memory object (and its later
 * checks) keep `html`. Generic over anything shaped like `{ flowCaptures }`
 * so both `parity run`'s `Run` and `parity e2e`'s ad-hoc report object go
 * through the same strip.
 */
function stripCaptureHtml<T extends { flowCaptures?: FlowCapture[] }>(run: T): T {
  if (!run.flowCaptures) return run;
  return {
    ...run,
    flowCaptures: run.flowCaptures.map((flow) => ({
      ...flow,
      pages: flow.pages.map(({ html: _html, ...page }) => page),
    })),
  };
}

export function writeRunReportJson<T extends { flowCaptures?: FlowCapture[] }>(
  runDir: string,
  run: T,
): string {
  const path = join(runDir, "report.json");
  writeFileSync(path, `${JSON.stringify(stripCaptureHtml(run), null, 2)}\n`, "utf8");
  return path;
}

export function writeRunReportHtml(runDir: string, html: string): string {
  const path = join(runDir, "report.html");
  writeFileSync(path, html, "utf8");
  return path;
}

export function loadRun(outputDir: string, runId: string): Run {
  return loadRunDir(join(outputDir, "runs", runId), runId);
}

export function loadRunDir(runDir: string, label = runDir): Run {
  const reportJson = join(runDir, "report.json");
  if (!existsSync(reportJson)) {
    throw new Error(`Run not found: ${label}`);
  }
  const raw = JSON.parse(readFileSync(reportJson, "utf8"));
  return Run.parse(raw);
}

/**
 * Most recent completed run against the same prod/cand host pair — used
 * to show the score trend ("score 64 (+23 vs previous run)").
 *
 * Reads report.json raw (NOT `Run.parse`) so reports written by older
 * CLI versions never throw here. Skips partial runs (their verdict is
 * not authoritative) and runs whose `verdict.scoreVersion` differs from
 * the requested one, so the first run after a formula upgrade shows "no
 * comparable previous run" instead of a bogus delta against the old scale.
 */
/** Sorted-array set equality — order-independent, dedup-independent. */
function sameModuleSet(a: string[], b: string[]): boolean {
  const setA = new Set(a);
  const setB = new Set(b);
  if (setA.size !== setB.size) return false;
  for (const m of setA) if (!setB.has(m)) return false;
  return true;
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return url;
  }
}

export function findPreviousRun(
  outputDir: string,
  opts: {
    prodUrl: string;
    candUrl: string;
    excludeRunId?: string;
    scoreVersion?: number;
    /**
     * Module names (M3 module scoring) the CURRENT run scored. When
     * provided, a candidate previous run is only considered comparable if
     * its own module set matches exactly — a run scored on `--only e2e`
     * alone isn't apples-to-apples with a full run's composite score.
     * When omitted (legacy/no-module runs), no module filtering happens —
     * today's host+scoreVersion behavior is preserved.
     */
    modulesRun?: string[];
  },
): { id: string; timestamp: string; score: number } | null {
  return findComparableRuns(outputDir, opts, 1)[0] ?? null;
}

/**
 * The most recent comparable runs, newest first.
 *
 * Same comparability rules as {@link findPreviousRun} — same host pair, same
 * score version, same module set — because a spread computed across runs that
 * measured different things is a number that means nothing while looking
 * authoritative.
 *
 * Exists so a run can publish the BAND its score sits in. A bare integer that
 * moves nine points on a CSS corner radius trains people to ignore the tool; the
 * same integer with a visible spread beside it is honest and still steerable.
 */
export function findComparableRuns(
  outputDir: string,
  opts: {
    prodUrl: string;
    candUrl: string;
    excludeRunId?: string;
    scoreVersion?: number;
    modulesRun?: string[];
  },
  limit: number,
): Array<{ id: string; timestamp: string; score: number; reportPath: string }> {
  const prodHost = hostOf(opts.prodUrl);
  const candHost = hostOf(opts.candUrl);
  const out: Array<{ id: string; timestamp: string; score: number; reportPath: string }> = [];
  for (const entry of listRuns(outputDir)) {
    if (out.length >= limit) break;
    if (entry.id === opts.excludeRunId) continue;
    try {
      const raw = JSON.parse(readFileSync(entry.reportPath, "utf8")) as {
        id?: string;
        timestamp?: string;
        prodUrl?: string;
        candUrl?: string;
        partial?: boolean;
        verdict?: { score?: number; scoreVersion?: number; modulesRun?: string[] };
      };
      if (raw.partial) continue;
      if (typeof raw.verdict?.score !== "number") continue;
      if (opts.scoreVersion !== undefined && raw.verdict.scoreVersion !== opts.scoreVersion)
        continue;
      if (hostOf(raw.prodUrl ?? "") !== prodHost || hostOf(raw.candUrl ?? "") !== candHost)
        continue;
      if (opts.modulesRun && opts.modulesRun.length > 0) {
        const candidateModules = raw.verdict?.modulesRun ?? [];
        if (!sameModuleSet(candidateModules, opts.modulesRun)) continue;
      }
      out.push({
        id: raw.id ?? entry.id,
        timestamp: raw.timestamp ?? entry.timestamp,
        score: raw.verdict.score,
        reportPath: entry.reportPath,
      });
    } catch {
      /* unreadable report — skip */
    }
  }
  return out;
}

export function listRuns(
  outputDir: string,
): { id: string; timestamp: string; reportPath: string }[] {
  const runsDir = join(outputDir, "runs");
  if (!existsSync(runsDir)) return [];
  const entries = readdirSync(runsDir, { withFileTypes: true })
    .filter((e) => e.isDirectory())
    .map((e) => {
      const reportPath = join(runsDir, e.name, "report.json");
      let timestamp = e.name;
      try {
        if (existsSync(reportPath)) {
          const r = JSON.parse(readFileSync(reportPath, "utf8")) as { timestamp?: string };
          if (r.timestamp) timestamp = r.timestamp;
        }
      } catch {
        /* ignore parse errors */
      }
      return { id: e.name, timestamp, reportPath };
    })
    .sort((a, b) => b.id.localeCompare(a.id));
  return entries;
}

/**
 * `parity run --keep-runs <n>`: delete all but the `keep` newest runs of this prod/cand host pair.
 * A full run is ~250 MB of screenshots and nothing ever cleaned them up.
 *
 * Scoped to the host pair because `runs/` is shared with other migrations and with single-site
 * commands (`audit`, `e2e`), and `--keep-runs 10` on one store should not reach into another's
 * history. Any command that compared the same two hosts (`journey`, `vitals`) counts toward the
 * pair. A dir without a readable report.json is left alone — it may be a run still in progress.
 * `protect` (the current run, runs a baseline was cut from) survives regardless of age. Returns the
 * pruned ids so the caller can say what it did.
 */
export function pruneRuns(
  outputDir: string,
  opts: { prodUrl: string; candUrl: string; keep: number; protect: Set<string> },
): string[] {
  const prodHost = hostOf(opts.prodUrl);
  const candHost = hostOf(opts.candUrl);
  const samePair = listRuns(outputDir).filter((entry) => {
    try {
      const raw = JSON.parse(readFileSync(entry.reportPath, "utf8")) as {
        prodUrl?: string;
        candUrl?: string;
      };
      return hostOf(raw.prodUrl ?? "") === prodHost && hostOf(raw.candUrl ?? "") === candHost;
    } catch {
      return false;
    }
  });
  const pruned: string[] = [];
  for (const entry of samePair.slice(opts.keep)) {
    if (opts.protect.has(entry.id)) continue;
    rmSync(dirname(entry.reportPath), { recursive: true, force: true });
    pruned.push(entry.id);
  }
  return pruned;
}
