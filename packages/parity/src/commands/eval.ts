import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { RunMetrics, appendResult } from "../eval/results.ts";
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
    if (r.dir) console.log(`  evidence: ${r.dir}`);
  }
  return r.outcome === "pass" ? 0 : r.outcome === "fail" ? 1 : 2;
}
