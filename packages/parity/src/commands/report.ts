import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import chalk from "chalk";
import open from "open";
import { type MigrationPlan, loadPlan } from "../migrate/plan.ts";
import { resolveBrand } from "../report/brand.ts";
import { renderDeckHtml } from "../report/deck-html.ts";
import { buildDeckModel } from "../report/deck-model.ts";
import {
  ALL_REPORT_SECTIONS,
  type ReportSection,
  extractReportSection,
} from "../report/extract-section.ts";
import { renderHtmlReport } from "../report/render.ts";
import {
  type RunPaths,
  getRunPaths,
  loadRunDir,
  runPathsFor,
  writeRunReportHtml,
} from "../storage/fs.ts";

export interface ReportCommandOptions {
  /** Output directory containing runs/. */
  output: string;
  /** Extract a specific section instead of opening the report. Issue #74. */
  section?: ReportSection;
  /** Pair with --section to emit JSON instead of HTML. */
  json?: boolean;
  /** Render the presentation deck instead of opening the dashboard. Issue #290. */
  deck?: boolean;
  /** Where to write the deck. Defaults to `deck.html` inside the run dir. */
  out?: string;
  /** Initial deck language; the in-page toggle still switches live. */
  lang?: "pt" | "en";
  /** Open the rendered deck in the browser. */
  open?: boolean;
  /** Dir holding migration-plan.json; adds the heat map + block table to the deck. Issue #291. */
  planDir?: string;
  /** Brand file overriding/seeding the resolved brand (`.parity/report-brand.json` format). */
  brand?: string;
  /** Skip the live fetch of prod's home; use only the capture + the file. */
  noLiveBrand?: boolean;
}

const REMOVED_SECTIONS: Record<string, string> = {
  // The cockpit does prod × cand live now.
  sidebyside: "use `parity cockpit --prod <url> --cand <url>` for the live prod × cand view.",
  // The tab only rendered `buildLlmPrompt` into the page; the command emits the same Markdown.
  prompt: "use `parity prompt <runId>` for the LLM-ready Markdown.",
};

/**
 * `parity report` takes a run id (what `parity run` prints) or the run directory itself (what a
 * CI artifact or a teammate hands you, often outside `--output`).
 */
function resolveRunPaths(output: string, runIdOrDir: string): RunPaths {
  if (existsSync(join(runIdOrDir, "report.json"))) return runPathsFor(resolve(runIdOrDir));
  return getRunPaths(output, runIdOrDir);
}

/**
 * `parity run` no longer writes report.html by default: agents read report.json, and the HTML was
 * 17 MB per run for a page nobody opened. Render it here, from report.json alone, the first time a
 * human asks. An existing file is kept as is: `benchmark`, `vitals`, `cache` and `audit` write
 * their own report.html into the same layout from other renderers, and re-rendering those with the
 * run dashboard would replace a page with a different one.
 */
export function ensureReportHtml(
  paths: RunPaths,
  parityDir?: string,
): { path: string; rendered: boolean } {
  if (existsSync(paths.reportHtml)) return { path: paths.reportHtml, rendered: false };
  const run = loadRunDir(paths.runDir);
  writeRunReportHtml(paths.runDir, renderHtmlReport(run, paths.runDir, parityDir));
  return { path: paths.reportHtml, rendered: true };
}

/**
 * Open or extract from a saved run's report. Default action: render
 * `report.html` if the run has none yet, then open it in the system browser.
 * With `--section <name>`, prints the
 * HTML of that one tab to stdout. Add `--json` to print a JSON projection
 * of the same section pulled from `report.json` instead. Issue #74.
 */
export async function reportCommand(runId: string, opts: ReportCommandOptions): Promise<number> {
  const paths = resolveRunPaths(opts.output, runId);

  if (opts.deck) {
    let run: ReturnType<typeof loadRunDir>;
    try {
      run = loadRunDir(paths.runDir, runId);
    } catch (err) {
      console.error(chalk.red(`failed to load run: ${(err as Error).message}`));
      return 1;
    }
    // A --plan-dir that holds no plan is an error, not a deck without the blocks pages: the user
    // asked for coverage, and a deck that quietly leaves it out looks like a complete one.
    let plan: MigrationPlan | null = null;
    if (opts.planDir) {
      try {
        plan = loadPlan(opts.planDir);
      } catch (err) {
        console.error(chalk.red(`failed to read migration-plan.json: ${(err as Error).message}`));
        return 1;
      }
      if (!plan) {
        console.error(chalk.red(`no migration-plan.json in ${opts.planDir}`));
        return 1;
      }
    }
    // `--brand` wins; else a previous resolution cached in .parity/. Gaps are filled and re-cached.
    const cachePath = join(".parity", "report-brand.json");
    // The capture (theme + assets) sits next to the plan; without --plan-dir the brand comes from
    // the cached/--brand file and the live home fetch only.
    const capPath = opts.planDir ? join(opts.planDir, "capture.json") : "";
    const capture =
      capPath && existsSync(capPath) ? JSON.parse(readFileSync(capPath, "utf8")) : null;
    const readJson = (f: string): Record<string, unknown> | null => {
      try {
        return existsSync(f) ? JSON.parse(readFileSync(f, "utf8")) : null;
      } catch {
        return null; // a name hint that will not parse only means the next source answers
      }
    };
    const mig = readJson(join(opts.planDir ?? ".parity", "migration.json"));
    const nameHints = {
      intake: (readJson(join(".parity", "intake.json"))?.site as { brand?: string } | undefined)
        ?.brand,
      migration: (mig?.brand ??
        mig?.client ??
        (mig?.source as { brand?: string } | undefined)?.brand) as string | undefined,
    };
    let brand: Awaited<ReturnType<typeof resolveBrand>>;
    try {
      brand = await resolveBrand({
        capture,
        prodUrl: run.prodUrl,
        file: opts.brand ?? (existsSync(cachePath) ? cachePath : null),
        cachePath,
        live: !opts.noLiveBrand,
        nameHints,
      });
    } catch (err) {
      console.error(chalk.red(`brand: ${(err as Error).message}`));
      return 1;
    }
    for (const f of brand.flags) console.error(chalk.yellow(`⚠ brand: ${f}`));
    const html = renderDeckHtml(buildDeckModel(run, plan), opts.lang ?? "en", brand);
    const dest = opts.out ?? join(paths.runDir, "deck.html");
    writeFileSync(dest, html, "utf8");
    console.log(`${chalk.green("✓")} deck → ${dest}`);
    if (opts.open) {
      await open(dest).catch((err) => {
        console.error(chalk.red(`failed to open: ${(err as Error).message}`));
      });
    }
    return 0;
  }

  if (opts.section) {
    // Removed tabs whose names scripts still pass. Say where each went instead of "unknown
    // section", and exit non-zero: an empty stdout with exit 0 reads as "extracted, nothing in it".
    const movedTo = REMOVED_SECTIONS[opts.section as string];
    if (movedTo) {
      console.error(
        chalk.yellow(`⚠ section \`${opts.section}\` was removed from the report — ${movedTo}`),
      );
      return 1;
    }
    // Validate the NAME before asking the extractor. Without this an unknown name fell through to
    // `section "x" not present in this report`, which reads as "missing from this run" rather than
    // "no such section" — a typo looked like a broken report. `ALL_REPORT_SECTIONS` existed for
    // exactly this and was never used.
    if (!ALL_REPORT_SECTIONS.includes(opts.section)) {
      console.error(chalk.red(`unknown section "${opts.section}"`));
      console.error(chalk.gray(`  valid: ${ALL_REPORT_SECTIONS.join(", ")}`));
      return 1;
    }
    if (opts.json) {
      try {
        const run = loadRunDir(paths.runDir, runId);
        const payload = extractReportSection({ kind: "json", section: opts.section, run });
        if (payload === null) {
          console.error(chalk.red(`section "${opts.section}" not present in this run`));
          return 1;
        }
        process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
        return 0;
      } catch (err) {
        console.error(chalk.red(`failed to load run: ${(err as Error).message}`));
        return 1;
      }
    }
    try {
      ensureReportHtml(paths, opts.planDir ? resolve(opts.planDir) : undefined);
    } catch (err) {
      console.error(chalk.red(`failed to render report.html: ${(err as Error).message}`));
      return 1;
    }
    const html = readFileSync(paths.reportHtml, "utf8");
    const slice = extractReportSection({ kind: "html", section: opts.section, html }) as
      | string
      | null;
    if (slice === null) {
      console.error(chalk.red(`section "${opts.section}" not present in this report`));
      return 1;
    }
    process.stdout.write(slice);
    return 0;
  }

  try {
    const { rendered } = ensureReportHtml(paths, opts.planDir ? resolve(opts.planDir) : undefined);
    console.log(`${rendered ? `${chalk.green("✓")} rendered` : "→"} ${paths.reportHtml}`);
  } catch (err) {
    console.error(chalk.red(`failed to render report.html: ${(err as Error).message}`));
    return 1;
  }
  await open(paths.reportHtml).catch((err) => {
    console.error(chalk.red(`failed to open: ${(err as Error).message}`));
  });
  return 0;
}
