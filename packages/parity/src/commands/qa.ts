import { existsSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import chalk from "chalk";
import { STUDIO_LOGIN_HINT, studioConfigFromEnv } from "../board/studio.ts";
import { type SweepRunInfo, fileSweepCards } from "../board/sweep-cards.ts";
import { agentIssues, applyCardReview, countTotals, readCardReview } from "./sweep.ts";

/**
 * `parity qa file` — put any list of findings on the Studio board through the one QA core.
 *
 * The monthly sweep and a migration used to be two QAs: the sweep confirmed, reviewed and filed
 * cards with evidence and a regression test; a migration's triager went straight to
 * `gh issue create`. This verb is the shared filing step for whatever wrote the findings — the
 * triager's survey, the pixel gate's failures, the sweeper — with the same grouping, card-reviewer
 * holds/rewrites (`card-review.json` next to the file), Library evidence, regression-spec section,
 * and update-instead-of-duplicate against the live board. No summary card: these are not a sweep.
 */

export interface QaFileOptions {
  /** JSON file: `Issue[]` or `{ issues: Issue[] }`, as agents write it. */
  issues: string;
  /** The site the findings are about (card links, Library paths). */
  url: string;
  board?: string;
  yes?: boolean;
  allowAutomation?: boolean;
  minSeverity?: string;
  repo?: string;
  json?: boolean;
}

const SEVERITIES = ["critical", "high", "medium", "low"] as const;

export async function qaFileCommand(opts: QaFileOptions): Promise<number> {
  if ((opts.board ?? "studio") !== "studio") {
    console.error(chalk.red(`--board ${opts.board}: only "studio" is supported`));
    return 2;
  }
  const minSeverity = (opts.minSeverity ?? "medium") as (typeof SEVERITIES)[number];
  if (!SEVERITIES.includes(minSeverity)) {
    console.error(chalk.red(`--min-severity ${opts.minSeverity}: use ${SEVERITIES.join("|")}`));
    return 2;
  }
  if (!existsSync(opts.issues)) {
    console.error(chalk.red(`${opts.issues}: not found`));
    return 2;
  }
  const raw = JSON.parse(readFileSync(opts.issues, "utf8"));
  const parsed = agentIssues.safeParse(Array.isArray(raw) ? raw : raw?.issues);
  if (!parsed.success) {
    console.error(chalk.red(`${opts.issues}: ${parsed.error.message}`));
    return 2;
  }
  const dir = dirname(opts.issues);
  const review = readCardReview(dir);
  for (const i of [...parsed.data, ...review.issues])
    for (const e of i.evidence ?? []) if (!e.path.startsWith("/")) e.path = join(dir, e.path);
  const { issues, held } = applyCardReview(parsed.data, review);

  const cfg = studioConfigFromEnv();
  if (!cfg) {
    console.error(chalk.red(`Studio not configured — ${STUDIO_LOGIN_HINT}`));
    return 2;
  }
  const info: SweepRunInfo = {
    runId: basename(opts.issues).replace(/\.json$/, ""),
    source: "parity qa",
    url: opts.url,
    timestamp: new Date().toISOString(),
    totals: countTotals(issues),
    unverified: held,
    trend: null,
    flows: [],
  };
  try {
    const result = await fileSweepCards(issues, info, cfg, {
      minSeverity,
      repo: opts.repo,
      dryRun: !opts.yes,
      allowAutomation: opts.allowAutomation,
      hold: new Set(review.hold.keys()),
      summary: false,
    });
    if (opts.json) {
      console.log(
        JSON.stringify({
          dryRun: !opts.yes,
          held,
          ...result,
          entries: result.entries.map((e) => ({
            action: e.action,
            id: e.issue?.id,
            title: e.title,
            ...(e.body ? { body: e.body } : {}),
            ...(e.warnings ? { warnings: e.warnings } : {}),
          })),
        }),
      );
      return 0;
    }
    console.log(
      chalk.bold(`\n  ${opts.yes ? "filed on the Studio board" : "dry run — add --yes to file"}`),
    );
    for (const e of result.entries) {
      console.log(`  ${e.action.padEnd(10)} ${e.title}`);
      for (const w of e.warnings ?? []) console.log(chalk.yellow(`             warning: ${w}`));
    }
    for (const h of held) console.log(chalk.dim(`  ${h}`));
    console.log(
      chalk.dim(
        `  ${result.created} created · ${result.updated} updated · ${result.regressions} regressions`,
      ),
    );
    return 0;
  } catch (err) {
    console.error(chalk.red(err instanceof Error ? err.message : String(err)));
    return 1;
  }
}
