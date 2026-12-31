import chalk from "chalk";
import { prodVariesSummary } from "../migrate/prod-varies.ts";
import {
  diffOutcome,
  formatDiff,
  outcomeMatches,
  readExpected,
  writeExpected,
} from "../replay/outcome.ts";
import { replayRecording } from "../replay/replay.ts";

export interface ReplayOptions {
  json?: boolean;
  out?: string;
  expect?: boolean;
  updateExpected?: boolean;
}

/**
 * 0 = the replay ran (and matched, with --expect); 1 = differs from expected.json;
 * 2 = nothing could be judged. 2 is never folded into 0: a replay that compared nothing has not
 * passed.
 */
export async function replayCommand(dir: string, opts: ReplayOptions): Promise<number> {
  const say = (s: string) => (opts.json ? console.error(s) : console.log(s));
  if (opts.expect && opts.updateExpected) {
    console.error("replay: --expect and --update-expected are mutually exclusive");
    return 2;
  }
  let r: Awaited<ReturnType<typeof replayRecording>>;
  try {
    // Fail before running the checks, not after.
    if (opts.expect) readExpected(dir);
    r = await replayRecording(dir, { outDir: opts.out });
  } catch (err) {
    console.error(chalk.red(`replay: ${(err as Error).message}`));
    return 2;
  }

  // Before --update-expected / --expect, and exit 2 rather than 1: a check can swallow the failed
  // fetch and report `pass` on data it never got, so nothing here may be pinned or compared.
  if (r.incomplete) {
    if (opts.json) {
      console.log(
        JSON.stringify(
          { incomplete: true, unrecordedFetches: r.unrecordedFetches, meta: r.meta },
          null,
          2,
        ),
      );
    }
    console.error(
      chalk.red(
        "replay: INCOMPLETE - the recording predates a request the checks now make; re-record it. Requests not in the recording:",
      ),
    );
    for (const u of r.unrecordedFetches) console.error(chalk.red(`  ${u}`));
    return 2;
  }

  let diffLines: string[] | undefined;
  let code = 0;
  if (opts.updateExpected) {
    try {
      writeExpected(dir, r.outcome);
    } catch (err) {
      console.error(chalk.red(`replay: ${(err as Error).message}`));
      return 2;
    }
  } else if (opts.expect) {
    const d = diffOutcome(readExpected(dir), r.outcome);
    diffLines = formatDiff(d);
    if (!outcomeMatches(d)) code = 1;
  }

  if (opts.json) {
    console.log(
      JSON.stringify(
        {
          meta: r.meta,
          outcome: r.outcome,
          verdict: r.verdict,
          pagePairs: r.pagePairs,
          ...(r.prodVaries ? { prodVaries: r.prodVaries } : {}),
          missingFiles: r.missingFiles,
          ...(diffLines ? { matches: code === 0, diff: diffLines } : {}),
        },
        null,
        2,
      ),
    );
    return code;
  }

  const v = r.verdict;
  const mark =
    v.status === "inconclusive"
      ? chalk.dim("○")
      : v.status === "pass"
        ? chalk.green("✔")
        : v.status === "warn"
          ? chalk.yellow("⚠")
          : chalk.red("✖");
  const score = v.status === "inconclusive" ? "—" : v.score;
  say(
    `  ${mark}  parity ${v.status.toUpperCase()} · score ${score}/100 · ${r.pagePairs} page pairs`,
  );
  say(`     checks: ${v.checksPassed} pass · ${v.checksFailed} fail · ${v.checksSkipped} skipped`);
  if (v.notJudgedInScope?.length) {
    say(`     in scope but nothing compared: ${v.notJudgedInScope.join(", ")}`);
  }
  if (v.modulesNotMeasured?.length) {
    say(`     modules not measured (out of the score): ${v.modulesNotMeasured.join(", ")}`);
  }
  say(`     issues: ${v.critical} critical · ${v.high} high · ${v.medium} medium · ${v.low} low`);
  // Only for a recording of `run --golden`: one of a live run never read a golden, and saying "not checked" there
  // would be about a question it was never asked.
  if (r.prodVaries) say(`     ${prodVariesSummary(r.prodVaries)}`);
  say(
    chalk.dim(
      `     recorded ${r.meta.recordedAt} with parity ${r.meta.parityVersion ?? "(unknown version)"}`,
    ),
  );
  if (r.missingFiles.length > 0) {
    say(
      chalk.yellow(
        `     ${r.missingFiles.length} referenced file(s) were missing when this was recorded; checks that read them judged less than a full run`,
      ),
    );
  }
  if (opts.updateExpected) say(chalk.dim("     expected.json written"));
  if (diffLines) {
    if (code === 0) say(chalk.green("     matches expected.json"));
    else say(chalk.red("     differs from expected.json:"));
    for (const l of diffLines) say(`       ${l}`);
  }
  return code;
}
