import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { buildReport, formatReport } from "../eval/report.ts";
import { RunMetrics, appendResult, readResults } from "../eval/results.ts";
import { runTask } from "../eval/run.ts";
import { scoreCommit } from "../eval/score.ts";
import { type LoadedTask, Sha, loadTask } from "../eval/task.ts";

interface EvalScoreOptions {
  task: string;
  commit: string;
  side: string;
  repo?: string;
  metrics?: string;
  results: string;
  json?: boolean;
}

/** `parity eval score`: exit 0 pass, 1 fail, 2 inconclusive or bad input. */
export async function evalScoreCommand(o: EvalScoreOptions): Promise<number> {
  let loaded: LoadedTask;
  let metrics: RunMetrics | undefined;
  try {
    loaded = loadTask(o.task);
    if (!Sha.safeParse(o.commit).success)
      throw new Error(`--commit must be a full 40-character SHA, got ${o.commit}`);
    if (o.metrics) metrics = RunMetrics.parse(JSON.parse(readFileSync(o.metrics, "utf8")));
  } catch (err) {
    console.error(`eval score: ${(err as Error).message}`);
    return 2;
  }
  const r = await scoreCommit({
    loaded,
    commit: o.commit,
    side: o.side,
    repo: o.repo,
    metrics,
    outDir: join(dirname(o.results), "scores"),
    cli: [process.execPath, process.argv[1] as string],
    log: (l) => console.error(`  ${l}`),
  });
  appendResult(o.results, r);
  if (o.json) {
    console.log(JSON.stringify(r));
  } else {
    const target = r.targetScore === undefined ? "" : ` (target ${r.targetScore})`;
    console.log(
      `${r.outcome}: ${r.task} ${r.commit.slice(0, 8)}, score ${r.score ?? "none"}${target}`,
    );
    for (const why of [...r.reasons, ...(r.authenticity?.notes ?? [])]) console.log(`  - ${why}`);
    if (r.retry)
      console.log(
        `  - scored twice: ${r.retry.reason} (first score ${r.retry.first.score ?? "none"})`,
      );
    if (r.dir) console.log(`  evidence: ${r.dir}`);
  }
  return r.outcome === "pass" ? 0 : r.outcome === "fail" ? 1 : 2;
}

/** `parity eval report`: exit 0 when the rule could decide, 2 when it could not (or no data). */
export function evalReportCommand(o: {
  results: string;
  baseline: string;
  challenger: string;
  json?: boolean;
}): number {
  const report = buildReport(readResults(o.results), o);
  console.log(o.json ? JSON.stringify(report) : formatReport(report, o));
  return report.decision.result === "inconclusive" ? 2 : 0;
}

/**
 * `parity eval run`: exit 0 pass, 1 fail, 2 inconclusive, or a run that could not start. One that
 * could not start writes no result line (no agent ran, nothing was spent); one that started always
 * does, with its cost, however it ended.
 */
export async function evalRunCommand(o: {
  task: string;
  side: string;
  plugin?: string;
  pluginCommit?: string;
  build?: boolean;
  results: string;
  json?: boolean;
}): Promise<number> {
  let loaded: LoadedTask;
  try {
    loaded = loadTask(o.task);
    if (o.pluginCommit && !Sha.safeParse(o.pluginCommit).success)
      throw new Error(`--plugin-commit must be a full 40-character SHA, got ${o.pluginCommit}`);
  } catch (err) {
    console.error(`eval run: ${(err as Error).message}`);
    return 2;
  }
  const end = await runTask({
    loaded,
    side: o.side,
    ...(o.plugin && o.pluginCommit
      ? { plugin: { dir: o.plugin, commit: o.pluginCommit, build: o.build } }
      : {}),
    outDir: join(dirname(o.results), "runs"),
    resultsDir: dirname(o.results),
    cli: [process.execPath, process.argv[1] as string],
    log: (l) => console.error(`  ${l}`),
  });
  if (end.kind === "could-not-run") {
    console.log(o.json ? JSON.stringify(end) : `could not run: ${end.why}`);
    return 2;
  }
  const r = end.result;
  appendResult(o.results, r);
  if (o.json) console.log(JSON.stringify(r));
  else {
    const m = r.metrics;
    const cost =
      m.costUsd !== undefined
        ? `$${m.costUsd.toFixed(2)}`
        : m.costFloorUsd !== undefined
          ? `at least $${m.costFloorUsd.toFixed(2)}`
          : "cost unknown";
    console.log(
      `${r.outcome}: ${r.task} ${r.side} ${r.commit.slice(0, 12)}, score ${r.score ?? "none"}, ${cost}, ${m.wallSeconds}s, exit ${m.exit}`,
    );
    for (const why of r.reasons) console.log(`  - ${why}`);
    console.log(`  record: ${end.record}`);
  }
  return r.outcome === "pass" ? 0 : r.outcome === "fail" ? 1 : 2;
}
