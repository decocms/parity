import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import chalk from "chalk";
import { goldenPages } from "../migrate/golden.ts";
import { applyOpenStates } from "../migrate/open-states-plan.ts";
import {
  type OpenStatesRecord,
  openStatesSummary,
  pagesToVisit,
  recordOpenStates,
} from "../migrate/open-states.ts";
import { loadPlan } from "../migrate/plan.ts";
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
