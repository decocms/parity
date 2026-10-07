import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import chalk from "chalk";
import type { BrowserContext } from "playwright";
import {
  diffBoxTrees,
  formatBoxTreeDiff,
  isBoxTreeInconclusive,
  isGeometryClean,
} from "../diff/box-tree.ts";
import { diffMotion, formatMotionDiff } from "../diff/motion.ts";
import { resolveAliases } from "../migrate/aliases.ts";
import { readBoxTree } from "../engine/box-tree.ts";
import { launchBrowser, newContext } from "../engine/browser.ts";
import {
  formatSettleCaveat,
  type LayoutSettle,
  reloadIfOptionalFonts,
  waitForLayoutStable,
} from "../engine/collect.ts";
import { readMotion } from "../engine/motion.ts";
import { parseViewport } from "./section.ts";

/**
 * `parity bench` — compare ONE component in isolation.
 *
 * Every other comparison happens on a whole loaded page, so a component is
 * only measurable where the site puts it, in whatever state the page happens to
 * be in. That makes a difference expensive to attribute: a shifted card might be
 * the card, or a lazy image above it that had not loaded, or the carousel being
 * on slide 2, or the cookie banner. Each round of "is it the component or the
 * page?" costs a full capture and a human looking at two screenshots.
 *
 * A bench run removes the page as a confounder. Both sides mount the same
 * component with the same props at a harness route, and the diff is the
 * component's. It is seconds rather than a full-page capture, so many components
 * can converge concurrently.
 *
 * The harness is one route, not a Storybook: `/__parity/bench?component=<name>`
 * plus optional `&props=<base64 json>`. A target adds that route once; there is
 * no per-component registration to keep in sync, which is the part of a
 * component explorer that rots.
 */

export interface BenchOptions {
  component: string;
  /** Base URL of the CANDIDATE harness, e.g. http://localhost:3000 */
  cand: string;
  /**
   * Base URL of the REFERENCE. Either a second harness (when the source repo's
   * dev server is running — the two-sided comparison) or a live page, in which
   * case `--prod-selector` says where the component sits on it.
   */
  prod: string;
  /** JSON file of props to mount with. Real content beats invented content. */
  props?: string;
  /**
   * Selector for the component's root INSIDE the harness. Defaults to
   * `[data-parity-bench]`, which the harness route is expected to put on its
   * wrapper.
   */
  selector?: string;
  /** When `--prod` is a live page rather than a harness, where the component sits on it. */
  prodSelector?: string;
  candSelector?: string;
  /**
   * Run dir holding `migration-plan.json` — its component rows are the only
   * place the prod-side and cand-side spellings of one component are written
   * down, so they let the label pass pair nodes whose markup does not agree.
   */
  planDir?: string;

  viewport: string;
  wait: string;
  outDir: string;
  /** Fail the process when the geometry is not clean. For a convergence loop. */
  failOnDiff?: boolean;
  json?: boolean;
}

export const BENCH_ROUTE = "/__parity/bench";
export const BENCH_SELECTOR = "[data-parity-bench]";

/**
 * Build the harness URL for a component.
 *
 * Props are base64'd rather than passed as raw JSON because they routinely
 * contain `&`, `#` and `+` (URLs, query strings, hex colors), all of which a
 * query string eats. Silently losing half a prop object would show up as a
 * component that "renders wrong in the bench only".
 */
export function benchUrl(base: string, component: string, props?: unknown): string {
  const u = new URL(BENCH_ROUTE, base);
  u.searchParams.set("component", component);
  if (props !== undefined) {
    u.searchParams.set("props", Buffer.from(JSON.stringify(props), "utf8").toString("base64"));
  }
  return u.toString();
}

/**
 * A side is a HARNESS when no explicit selector was given for it, and a real
 * page when one was. Passing a selector is the signal "this URL is a page and
 * the component is at this selector on it" — which is also what makes the
 * one-sided mode work before a source dev server exists.
 */
export function isHarnessSide(explicitSelector?: string): boolean {
  return !explicitSelector;
}

interface BenchSide {
  url: string;
  selector: string;
  boxNodes: Awaited<ReturnType<typeof readBoxTree>>;
  motion: Awaited<ReturnType<typeof readMotion>>;
  screenshotPath?: string;
  error?: string;
  /** Whether the component stopped growing before it was measured. */
  settle?: LayoutSettle;
}

async function gatherBenchSide(
  browser: Awaited<ReturnType<typeof launchBrowser>>,
  opts: {
    url: string;
    selector: string;
    viewport: Parameters<typeof newContext>[1] extends { viewport: infer V } ? V : never;
    waitMs: number;
    screenshotPath?: string;
  },
): Promise<BenchSide> {
  const ctx: BrowserContext = await newContext(browser, {
    viewport: opts.viewport,
    keepMotion: true,
  });
  const page = await ctx.newPage();
  const side: BenchSide = {
    url: opts.url,
    selector: opts.selector,
    boxNodes: { found: false, error: "not read" },
    motion: { found: false, error: "not read" },
  };
  try {
    const res = await page.goto(opts.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    if (res && res.status() >= 400) {
      side.error = `HTTP ${res.status()} — is the harness route mounted at ${BENCH_ROUTE}?`;
      return side;
    }
    await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
    if (opts.waitMs > 0) await page.waitForTimeout(opts.waitMs);
    await reloadIfOptionalFonts(page, opts.waitMs);
    side.settle = await waitForLayoutStable(page);

    side.boxNodes = await readBoxTree(page, opts.selector);
    side.motion = await readMotion(page, opts.selector);

    if (opts.screenshotPath && side.boxNodes.found) {
      const loc = page.locator(opts.selector).first();
      await loc
        .screenshot({ path: opts.screenshotPath, animations: "disabled", timeout: 10_000 })
        .then(() => {
          side.screenshotPath = opts.screenshotPath;
        })
        .catch(() => undefined);
    }
  } catch (err) {
    side.error = (err as Error).message;
  } finally {
    await page.close().catch(() => undefined);
    await ctx.close().catch(() => undefined);
  }
  return side;
}

export async function benchCommand(opts: BenchOptions): Promise<number> {
  const viewport = parseViewport(opts.viewport);
  if (!viewport) {
    console.error(chalk.red(`--viewport inválido: ${opts.viewport}`));
    return 2;
  }
  const waitMs = Number.parseInt(opts.wait, 10) || 0;

  let props: unknown;
  if (opts.props) {
    if (!existsSync(opts.props)) {
      console.error(chalk.red(`--props não encontrado: ${opts.props}`));
      return 2;
    }
    try {
      props = JSON.parse(readFileSync(opts.props, "utf8"));
    } catch (err) {
      console.error(chalk.red(`--props não é JSON válido: ${(err as Error).message}`));
      return 2;
    }
  }

  // A side with an explicit selector is a real page; without one it is a
  // harness and gets the bench route plus the bench wrapper selector.
  const prodIsHarness = isHarnessSide(opts.prodSelector);
  const candIsHarness = isHarnessSide(opts.candSelector);
  const prodUrl = prodIsHarness ? benchUrl(opts.prod, opts.component, props) : opts.prod;
  const candUrl = candIsHarness ? benchUrl(opts.cand, opts.component, props) : opts.cand;
  const prodSelector = opts.prodSelector ?? opts.selector ?? BENCH_SELECTOR;
  const candSelector = opts.candSelector ?? opts.selector ?? BENCH_SELECTOR;

  mkdirSync(opts.outDir, { recursive: true });
  const slug = opts.component.replace(/[^a-zA-Z0-9]+/g, "-").toLowerCase();
  const prefix = `bench-${slug}-${viewport}`;

  const { aliases, note: aliasNote } = resolveAliases(opts.planDir);
  if (aliasNote) console.log(chalk.dim(`  ${aliasNote}`));

  const browser = await launchBrowser({ headless: true });
  try {
    const [prodSide, candSide] = await Promise.all([
      gatherBenchSide(browser, {
        url: prodUrl,
        selector: prodSelector,
        viewport,
        waitMs,
        screenshotPath: resolve(opts.outDir, `${prefix}-prod.png`),
      }),
      gatherBenchSide(browser, {
        url: candUrl,
        selector: candSelector,
        viewport,
        waitMs,
        screenshotPath: resolve(opts.outDir, `${prefix}-cand.png`),
      }),
    ]);

    const readErr =
      prodSide.error ??
      candSide.error ??
      (!prodSide.boxNodes.found ? `prod: ${prodSide.boxNodes.error}` : undefined) ??
      (!candSide.boxNodes.found ? `cand: ${candSide.boxNodes.error}` : undefined);

    if (readErr || !prodSide.boxNodes.found || !candSide.boxNodes.found) {
      const payload = { component: opts.component, prodUrl, candUrl, error: readErr };
      if (opts.json) console.log(JSON.stringify(payload));
      else console.error(chalk.red(`  bench falhou — ${readErr}`));
      return 2;
    }

    const geometry = diffBoxTrees(prodSide.boxNodes.nodes, candSide.boxNodes.nodes, {
      truncated: prodSide.boxNodes.truncated || candSide.boxNodes.truncated,
      aliases,
    });
    const motion =
      prodSide.motion.found && candSide.motion.found
        ? diffMotion(prodSide.motion, candSide.motion, { aliases })
        : null;

    // `--fail-on-diff` is what a porter loops on, so "the harness mounted
    // nothing" must not read as convergence: an inconclusive geometry read is
    // not clean.
    const clean = isGeometryClean(geometry) && (motion?.findings.length ?? 0) === 0;
    const inconclusive = isBoxTreeInconclusive(geometry);
    const result = {
      component: opts.component,
      viewport,
      prodUrl,
      candUrl,
      propsFile: opts.props ?? null,
      clean,
      inconclusive,
      geometry,
      motion,
      screenshots: { prod: prodSide.screenshotPath ?? null, cand: candSide.screenshotPath ?? null },
      settle: { prod: prodSide.settle ?? null, cand: candSide.settle ?? null },
    };

    const resultPath = resolve(opts.outDir, `${prefix}.json`);
    writeFileSync(resultPath, `${JSON.stringify(result, null, 2)}\n`, "utf8");

    if (opts.json) {
      console.log(JSON.stringify(result));
    } else {
      console.log("");
      console.log(chalk.bold(`  ${opts.component} — isolated (${viewport})`));
      console.log(chalk.dim(`  prod ${prodUrl}`));
      console.log(chalk.dim(`  cand ${candUrl}`));
      console.log("");
      for (const line of formatBoxTreeDiff(geometry).split("\n")) console.log(`  ${line}`);
      for (const [name, data] of [
        ["prod", prodSide],
        ["cand", candSide],
      ] as const) {
        const caveat = data.settle && formatSettleCaveat(name, data.settle);
        if (caveat) console.log(chalk.yellow(`  ${caveat}`));
      }
      if (motion) {
        console.log("");
        for (const line of formatMotionDiff(motion).split("\n")) console.log(`  ${line}`);
      }
      console.log("");
      console.log(chalk.dim(`  ${resultPath}`));
    }

    return clean || !opts.failOnDiff ? 0 : 1;
  } finally {
    await browser.close().catch(() => undefined);
  }
}
