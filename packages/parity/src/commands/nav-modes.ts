import { resolve } from "node:path";
import chalk from "chalk";
import { launchBrowser } from "../engine/browser.ts";
import { type NavReading, fillByKind, measureNavigation } from "../engine/nav-modes.ts";
import { normPath } from "../migrate/coverage.ts";
import { loadPlan } from "../migrate/plan.ts";
import { filterInScope, loadRoutesScope } from "../scope/routes.ts";
import type { Viewport } from "../types/schema.ts";
import { parseViewport } from "./section.ts";

export interface NavModesOptions {
  url: string;
  dir: string;
  viewport?: string;
  /** Comma-separated plan paths; absent = every undecided one. */
  only?: string;
  json?: boolean;
}

/** `parity nav-modes`: exit 0 when at least one route was measured, 2 when none was or it could not run. */
export async function navModesCommand(o: NavModesOptions): Promise<number> {
  const fail = (error: string) => {
    if (o.json) console.log(JSON.stringify({ url: o.url, error }));
    else console.error(chalk.red(error));
    return 2;
  };
  let routes: NavReading[];
  try {
    const dir = resolve(o.dir);
    const viewport: Viewport | null = parseViewport(o.viewport ?? "desktop");
    if (!viewport) return fail(`invalid viewport: ${o.viewport} (use mobile|tablet|desktop)`);
    const only = o.only?.split(",").map((p) => normPath(p.trim()));
    const pages = filterInScope(
      // A row with a recorded `navigation` is decided: production is not clicked for it again.
      (loadPlan(dir)?.pages ?? [])
        .filter((p) => p.status !== "skipped" && !p.navigation)
        .filter((p) => !only || only.includes(normPath(p.path))),
      loadRoutesScope(dir),
      (p) => p.path,
    ).kept;
    if (!pages.length) return fail(`the plan in ${dir} has no undecided page in scope`);
    const browser = await launchBrowser({ headless: true });
    try {
      routes = fillByKind(await measureNavigation(browser, o.url, pages, viewport));
    } finally {
      await browser.close().catch(() => undefined);
    }
  } catch (e) {
    return fail((e as Error).message);
  }
  const known = routes.filter((r) => r.mode).length;
  if (o.json) console.log(JSON.stringify({ url: o.url, routes, known, of: routes.length }));
  else {
    for (const r of routes)
      console.log(`${(r.mode ?? "unmeasured").padEnd(11)} ${r.path}  ${chalk.dim(r.reason)}`);
    console.log(`${known} of ${routes.length} route(s) have a mode`);
  }
  return known ? 0 : 2;
}
