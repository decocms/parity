import chalk from "chalk";
import { type SessionRead, groupVariants, readAbSession } from "../engine/ab-detect.ts";
import { launchBrowser } from "../engine/browser.ts";
import type { Viewport } from "../types/schema.ts";

export interface AbDetectOptions {
  url: string;
  sessions: string;
  selector?: string;
  viewport: Viewport;
  wait: string;
  json?: boolean;
}

/**
 * `parity ab-detect` — does prod render the same thing to every fresh visitor?
 * Exit 0 = no A/B seen, 1 = A/B detected or possible (same structure, differing
 * experiment signals), 2 = inconclusive (fewer than two sessions rendered the
 * target, so nothing was compared).
 */
export async function abDetectCommand(opts: AbDetectOptions): Promise<number> {
  const n = Math.max(2, Number.parseInt(opts.sessions, 10) || 3);
  const waitMs = Number.parseInt(opts.wait, 10) || 0;
  const selector = opts.selector ?? null;
  const browser = await launchBrowser({ headless: true });
  const sessions: SessionRead[] = [];
  try {
    // Sequential, each in its own context: a bucket is usually assigned per
    // cookie jar, and parallel loads add timing noise without adding evidence.
    for (let i = 1; i <= n; i++) {
      sessions.push(
        await readAbSession(browser, i, {
          url: opts.url,
          selector,
          viewport: opts.viewport,
          waitMs,
        }),
      );
    }
  } finally {
    await browser.close().catch(() => undefined);
  }
  const report = groupVariants(opts.url, selector, sessions);
  if (opts.json) console.log(JSON.stringify(report));
  else {
    const color =
      report.verdict === "ab-detected" || report.verdict === "possible"
        ? chalk.yellow
        : report.verdict === "none"
          ? chalk.green
          : chalk.red;
    console.log(color(`  ${report.message}`));
    for (const s of sessions) {
      if (s.signature === null)
        console.log(chalk.dim(`  session ${s.index}: not read — ${s.error ?? "unknown"}`));
    }
    if (report.verdict === "ab-detected" || report.verdict === "possible") {
      console.log(
        chalk.dim(
          "  Pin one variant with --prod-cookie name=value (or --prod-storage-state) on section/heatmap.",
        ),
      );
    }
  }
  return report.verdict === "none" ? 0 : report.verdict === "inconclusive" ? 2 : 1;
}
