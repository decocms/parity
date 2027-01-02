import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import chalk from "chalk";
import { goldenPages } from "../migrate/golden.ts";
import { compareExit, compareOpenStates, saveComparison } from "../migrate/open-states-compare.ts";
import { applyOpenStates } from "../migrate/open-states-plan.ts";
import { showOpening } from "../migrate/open-states-show.ts";
import {
  type OpenStatesRecord,
  openStatesSummary,
  pagesToVisit,
  recordOpenStates,
} from "../migrate/open-states.ts";
import { key, loadPlan } from "../migrate/plan.ts";
import { CONTEXT_FILE } from "../storage/capture-store.ts";
import type { Viewport } from "../types/schema.ts";

/**
 * `parity open-states record` — open production's side menus, minicart, search panel, mega menus, filters and
 * modals, and write them into a recording it already has. Only that file: the recording's pages are not recorded
 * again, so a running migration whose recording predates openings gets them in a minute, not an hour.
 */
export interface OpenStatesRecordOptions {
  /** The recording (`.parity/golden`, or a fresh `--record` dir before it is adopted). */
  recording: string;
  /** `.parity/`: its plan says the kinds of page, so each kind is visited once. */
  planDir?: string;
  pages?: string;
  viewports?: string;
  perPage?: string;
  budget?: string;
  json?: boolean;
}

export async function openStatesRecordCommand(o: OpenStatesRecordOptions): Promise<number> {
  const dir = resolve(o.recording);
  let ctx: {
    prodUrl?: string;
    viewports?: string[];
    prodPages?: Parameters<typeof goldenPages>[0]["prodPages"];
  };
  try {
    ctx = JSON.parse(readFileSync(join(dir, CONTEXT_FILE), "utf8"));
  } catch {
    console.error(chalk.red(`${o.recording} holds no recording (${CONTEXT_FILE} not found)`));
    return 2;
  }
  if (!ctx.prodUrl) {
    console.error(chalk.red(`${o.recording}: the recording names no production URL`));
    return 2;
  }
  const viewports = (o.viewports?.split(",") ?? ctx.viewports ?? ["mobile", "desktop"]).filter(
    (v): v is Viewport => v === "mobile" || v === "desktop" || v === "tablet",
  );
  if (!viewports.length) {
    console.error(chalk.red("no viewport to record (mobile, desktop, tablet)"));
    return 2;
  }
  const plan = o.planDir ? loadPlan(o.planDir) : null;
  const pages = o.pages
    ? o.pages.split(",").map((path) => ({ path: path.trim() }))
    : pagesToVisit(plan, goldenPages(ctx), 4);
  const record: OpenStatesRecord = await recordOpenStates({
    recordingDir: dir,
    prodUrl: ctx.prodUrl,
    viewports,
    pages,
    ...(o.perPage ? { perPage: Number(o.perPage) } : {}),
    ...(o.budget ? { budgetMs: Number(o.budget) * 1000 } : {}),
    log: o.json ? undefined : (l) => console.error(chalk.dim(l)),
  });
  const sum = openStatesSummary(record);
  // Into the plan: each opening on the row it belongs to, and open in that row's capture for the porter.
  const placed = o.planDir ? applyOpenStates(resolve(o.planDir), dir) : null;
  if (o.json)
    console.log(
      JSON.stringify({
        ...sum,
        file: join(dir, "open-states.json"),
        ...(placed
          ? { placed: placed.placed, added: placed.added, closedEmpty: placed.closedEmpty }
          : {}),
      }),
    );
  else {
    console.log(
      `${sum.openings} opening(s) found on ${pages.length} page(s) × ${viewports.join(", ")}: ${sum.opened} opened${sum.notOpened ? `, ${sum.notOpened} did not open` : ""}${sum.truncated ? " (a bound cut the rest: not all were recorded)" : ""}`,
    );
    for (const s of record.states) {
      const vs = Object.entries(s.views)
        .map(([vp, v]) => `${vp} ${v?.status === "open" ? `${v.links.length} link(s)` : v?.status}`)
        .join(" · ");
      console.log(`  ${s.kind} "${s.label}" (${s.global ? "global" : s.pages.join(", ")}): ${vs}`);
    }
    if (placed) {
      for (const p of placed.placed) console.log(`  plan: ${p}`);
      if (placed.added.length) console.log(`  plan: new row(s) ${placed.added.join(", ")}`);
    }
  }
  // Nothing found is not a pass: it is said, and exit 2 lets a caller tell it from "recorded".
  return record.states.length ? 0 : 2;
}

export interface OpenStatesCompareOptions {
  /** `<target>/.parity`: its recording, its plan (row names for `--only`), and where the result is kept. */
  dir?: string;
  /** A recording elsewhere (default `<dir>/golden`). */
  recording?: string;
  cand: string;
  /** Opening ids or plan rows, comma-separated. */
  only?: string;
  viewports?: string;
  json?: boolean;
}

/**
 * `parity open-states compare` — open each recorded opening on the candidate and compare it with production's.
 * Exit 0 every one the same, 1 one differs, 2 nothing compared or one could not be judged (it does not open on
 * one side, which is named): never a pass by default.
 */
export async function openStatesCompareCommand(o: OpenStatesCompareOptions): Promise<number> {
  const dir = o.dir ? resolve(o.dir) : null;
  const recording = resolve(o.recording ?? (dir ? join(dir, "golden") : "golden"));
  try {
    new URL(o.cand);
  } catch {
    console.error(chalk.red(`--cand "${o.cand}" is not a URL`));
    return 2;
  }
  const plan = dir ? loadPlan(dir) : null;
  const ids = o.only
    ? [
        ...new Set(
          o.only.split(",").flatMap((w) => {
            const row = plan?.components.find((c) => key(c.name) === key(w.trim()));
            return row ? (row.opens ?? []).map((x) => x.id) : [w.trim()];
          }),
        ),
      ]
    : undefined;
  if (ids && !ids.length) {
    const msg = `nothing compared: ${o.only} has no recorded opening`;
    if (o.json) console.log(JSON.stringify({ exit: 2, nothing: msg }));
    else console.error(chalk.yellow(msg));
    return 2;
  }
  const viewports = o.viewports
    ?.split(",")
    .filter((v): v is Viewport => ["mobile", "desktop", "tablet"].includes(v));
  const report = await compareOpenStates({
    recordingDir: recording,
    cand: o.cand,
    ...(ids ? { ids } : {}),
    ...(viewports?.length ? { viewports } : {}),
    ...(dir ? { shotDir: join(dir, "open-states", "cand") } : {}),
  });
  const exit = compareExit(report);
  const file = dir && report.results.length ? saveComparison(dir, report) : null;
  if (o.json) {
    console.log(JSON.stringify({ exit, ...report, ...(file ? { file } : {}) }));
    return exit;
  }
  if (report.nothing) console.log(chalk.yellow(`nothing compared: ${report.nothing}`));
  for (const r of report.results) {
    const tone =
      r.verdict === "same" ? chalk.green : r.verdict === "differs" ? chalk.red : chalk.yellow;
    console.log(tone(`${r.verdict.padEnd(12)} ${r.kind} "${r.label}" ${r.viewport} (${r.page})`));
    if (r.reason) console.log(`    ${r.side ? `[${r.side}] ` : ""}${r.reason}`);
    for (const d of r.differences) console.log(`    - ${d}`);
  }
  console.log(
    `${report.counts.same} same, ${report.counts.differs} differ, ${report.counts.inconclusive} inconclusive${file ? ` → ${file}` : ""}`,
  );
  return exit;
}

export interface OpenStatesShowOptions {
  /** `<target>/.parity`: its golden/ is the recording, its briefs/facts/cache the stylesheets already read. */
  dir?: string;
  recording?: string;
  viewport?: string;
  within?: string;
  json?: boolean;
}

/**
 * `parity open-states show` — one recorded opening as a porter builds from it, read from the recording only (no
 * browser, no network). An id that is not recorded, or a viewport where it did not open, is exit 2 with the recorded
 * ids: never an empty success a porter would build nothing from.
 */
export function openStatesShowCommand(id: string, o: OpenStatesShowOptions): number {
  const dir = o.dir ? resolve(o.dir) : null;
  const recording = resolve(o.recording ?? (dir ? join(dir, "golden") : "golden"));
  if (o.viewport && !["mobile", "desktop", "tablet"].includes(o.viewport)) {
    console.error(chalk.red(`--viewport "${o.viewport}": mobile, desktop or tablet`));
    return 2;
  }
  const got = showOpening({
    recordingDir: recording,
    ...(dir ? { parityDir: dir } : {}),
    id,
    ...(o.viewport ? { viewport: o.viewport as Viewport } : {}),
    ...(o.within ? { within: o.within } : {}),
  });
  if (!got.ok) {
    if (o.json) console.log(JSON.stringify({ exit: 2, error: got.error, recorded: got.recorded }));
    else {
      console.error(chalk.red(got.error));
      if (got.recorded.length) console.error(`recorded:\n  ${got.recorded.join("\n  ")}`);
    }
    return 2;
  }
  console.log(o.json ? JSON.stringify(got.data) : got.text);
  return 0;
}
