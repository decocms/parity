import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type CheckContext, runAllChecks } from "../checks/index.ts";
import { pairCaptures } from "../checks/lib/pairing.ts";
import { scoreChecks } from "../engine/score-run.ts";
import { prodVariesReport, variesMap } from "../migrate/prod-varies.ts";
import {
  type LoadedRecording,
  UnrecordedFetchError,
  loadCheckContext,
  replayFetch,
} from "../storage/capture-store.ts";
import type { CheckResult, Issue, Run, Verdict } from "../types/schema.ts";
import { getPackageVersion } from "../util/version.ts";
import { type ReplayOutcome, buildOutcome } from "./outcome.ts";

/** The replay could not judge anything. The CLI maps it to exit 2, never to a pass. */
export class NothingToJudgeError extends Error {
  override name = "NothingToJudgeError";
}

export interface ReplayResult {
  checks: CheckResult[];
  issues: Issue[];
  verdict: Verdict;
  meta: LoadedRecording["meta"];
  missingFiles: LoadedRecording["missingFiles"];
  /** `METHOD url` of every request a check made that the recording never saw (deduped). */
  unrecordedFetches: string[];
  /** A check made a request the recording lacks: its result rests on data it never got. */
  incomplete: boolean;
  pagePairs: number;
  outcome: ReplayOutcome;
  /** What the recorded `run --golden` set aside as production's own variation, set aside again. Absent: no golden. */
  prodVaries?: NonNullable<Run["prodVaries"]>;
}

/**
 * Re-runs the recorded checks on a recording, with no browser: the capture arrays come from
 * context.json and every live `fetch` a check makes is served from fetch.json.
 *
 * Only `meta.checkNames` may run — fetch.json holds the fetches of exactly those, so a wider set
 * would "fail" on requests the recorded run never made, which reads as a regression of parity.
 */
export async function replayRecording(
  dir: string,
  opts: { outDir?: string } = {},
): Promise<ReplayResult> {
  const rec = loadCheckContext(dir);
  const pagePairs = pairCaptures(rec.ctx.prodPages, rec.ctx.candPages).pairs.length;
  const flows = rec.ctx.prodFlows.length + rec.ctx.candFlows.length;
  // An empty capture makes most checks vacuously pass; "no differences" must not be what a
  // recording with nothing in it reports.
  if (pagePairs === 0 && flows === 0) {
    throw new NothingToJudgeError(`nothing was compared: ${dir} holds no page pairs and no flows`);
  }

  const ownsOutDir = opts.outDir === undefined;
  const outDir = opts.outDir ?? mkdtempSync(join(tmpdir(), "parity-replay-"));
  mkdirSync(outDir, { recursive: true });
  const ctx: CheckContext = { ...rec.ctx, outDir };

  const unrecorded = new Set<string>();
  const restore = replayFetch(rec.fetchLog);
  const replayed = globalThis.fetch;
  // A check can catch the error it gets and carry on, so the throw alone proves nothing: log every
  // unrecorded request here, where no check can swallow it.
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    try {
      return await replayed(input, init);
    } catch (err) {
      if (err instanceof UnrecordedFetchError) unrecorded.add(err.message.replace(/^replay: /, ""));
      throw err;
    }
  }) as typeof fetch;

  let checks: CheckResult[];
  try {
    checks = await runAllChecks(
      ctx,
      undefined,
      rec.meta.checkNames ? new Set(rec.meta.checkNames) : undefined,
    );
  } finally {
    // `restore` puts back the fetch that was installed before replayFetch, wrapper included.
    restore();
    if (ownsOutDir) rmSync(outDir, { recursive: true, force: true });
  }
  if (checks.length === 0) {
    throw new NothingToJudgeError(
      `nothing was compared: no check ran (recorded selection: ${rec.meta.checkNames?.join(", ") ?? "all"})`,
    );
  }

  // All-skipped is the zero-pairs case in another form: every check declined, none judged. Not
  // when a request was unrecorded: a check skipping because its fetch failed is the incomplete
  // recording, and the caller reports that, which is the actionable cause.
  if (unrecorded.size === 0 && checks.every((c) => c.status === "skipped")) {
    throw new NothingToJudgeError(
      `nothing was compared: every check was skipped (${checks.length} checks)`,
    );
  }

  // Same assembly as `parity run`; see scoreChecks for what is left to run.ts.
  // A recording of `run --golden` keeps the golden's reading of production's own variation: the same
  // `applyProdVariance` over the same frames, or the replay counts what the run set aside (#908).
  const varies = rec.meta.prodVaries;
  const scored = scoreChecks(checks, ctx.ignore, {
    ...ctx,
    ...(varies !== undefined ? { prodVaries: variesMap(varies), prodFindings: varies?.findings } : {}),
  });
  return {
    checks,
    issues: scored.allIssues,
    verdict: scored.verdict,
    meta: rec.meta,
    missingFiles: rec.missingFiles,
    unrecordedFetches: [...unrecorded].sort(),
    incomplete: unrecorded.size > 0,
    pagePairs,
    ...(varies !== undefined && scored.prodVaries
      ? { prodVaries: prodVariesReport(varies, scored.prodVaries, scored.prodFindings) }
      : {}),
    outcome: buildOutcome(checks, scored.allIssues, scored.verdict, getPackageVersion()),
  };
}
