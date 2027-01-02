import { mkdirSync } from "node:fs";
import { resolve } from "node:path";
import chalk from "chalk";
import * as cheerio from "cheerio";
import * as diff from "diff";
import type { BrowserContext } from "playwright";
import prettier from "prettier";
import { analyzeHeatmapRegions } from "../diff/heatmap-regions.ts";
import { assembleSectionDiffBundle } from "../diff/section-bundle.ts";
import { diffScreenshots } from "../diff/visual.ts";
import { parseCookieFlags } from "../engine/ab-detect.ts";
import { type ContextOptions, launchBrowser, newContext } from "../engine/browser.ts";
import {
  BrowserPathError,
  type CaptureOptionSet,
  captureOptionsLines,
  captureOptionsRecord,
  captureRules,
  stoppedReadReason,
} from "../engine/capture-options.ts";

import { diffBoxTrees, formatBoxTreeDiff } from "../diff/box-tree.ts";
import { type BoxTreeNotFound, type BoxTreeResult, readBoxTree } from "../engine/box-tree.ts";
import { goldenNote, goldenPage, pathAndQuery } from "../engine/golden-read.ts";
import { loadGolden } from "../engine/golden.ts";
import { type LayoutSettle, formatSettleCaveat, settlePage } from "../engine/collect.ts";
import {
  type ComputedStylesNotFound,
  type ComputedStylesResult,
  SECTION_STYLE_KEYS,
} from "../engine/computed-styles.ts";
import type { CssSource } from "../engine/css-source-resolver.ts";
import { captureSectionArtifacts, captureSectionScreenshot } from "../engine/section-capture.ts";
import {
  invokeUnderstandingSummary,
  isUnderstandingAvailable,
} from "../llm/section-understanding.ts";
import { type LabelAliases, resolveAliases } from "../migrate/aliases.ts";
import type { Viewport } from "../types/schema.ts";

export interface SectionOptions {
  /** `--block-writes` / `--keep-consent` / `--browser-path` (#1242), on both sides. */
  capture?: CaptureOptionSet;
  /** Optional with `golden`: defaults to the recording's prod at --cand's path. */
  prod?: string;
  /**
   * A `--record` recording: prod's HTML facet is read from the recorded page, with no prod load.
   * Styles, screenshot and box tree are geometry, which a recording does not hold for an
   * arbitrary selector: asking for any of them reads prod live, with a note.
   */
  golden?: string;
  cand: string;
  selector: string;
  /**
   * Selector for the CANDIDATE side, when it differs from `selector`. A ported
   * component rarely keeps the source's selector — VTEX IO class names become
   * hashed CSS Modules, `data-fs-*` attributes replace utility classes — so
   * without this the cand side just reports "not found" and the comparison is
   * unusable exactly when it matters. Defaults to `selector`.
   */
  candSelector?: string;
  /** Playwright storageState file per side, for pages that need a login. */
  prodStorageState?: string;
  candStorageState?: string;
  /** `--prod-cookie name=value`, repeatable: pins prod to one A/B variant (#487). */
  prodCookies?: string[];
  outputHtml?: boolean;
  screenshot?: boolean;
  computedStyles?: boolean;
  /**
   * Walk the selector's whole subtree on both sides and report numeric box
   * deltas (`margin-top: 32 → 24`). Additive — never counts as a "facet asked",
   * so `--box-tree` alone still runs the default three facets.
   */
  boxTree?: boolean;
  /** Run pixelmatch + bounding-box analysis on the two screenshots. */
  heatmap?: boolean;
  /** For every divergent computed-style property, resolve which CSS rule produces it. */
  cssSource?: boolean;
  /** Emit a `<prefix>-bundle.json` + `<prefix>-prompt.md` LLM-ready bundle. */
  prompt?: boolean;
  /** Invoke Claude (Vision) with the bundle and print the 1-paragraph summary. */
  llmSummary?: boolean;
  viewport: string;
  /**
   * Exact frame size, over the preset's (the preset still picks UA/isMobile).
   * `--task` sets it to what the reviewer's pane measured: the note was made at
   * that size, and a preset height can put a 100vh hero on a different page.
   */
  viewportSize?: { width: number; height: number };
  wait: string;
  outDir: string;
  json?: boolean;
  /**
   * Run dir holding `migration-plan.json`. The plan's component rows name the
   * cand-side component and its source file, which is the only place the two
   * sides' spellings of one component are written down — so it turns
   * `only in prod` / `only in cand` pairs into paired nodes with deltas.
   */
  planDir?: string;
}

/**
 * `parity section` — focused prod×cand comparison of a single section
 * (issue #31, PR 3).
 *
 * Three optional facets, all opt-in via flags:
 *
 *   --output-html      Prettier-formatted HTML diff between prod and cand
 *                      (uses jsdiff createPatch + chalk like `parity html`).
 *
 *   --screenshot       Full-page screenshot on each side, cropped to the
 *                      selector's boundingBox AFTER stabilizeCarousels +
 *                      scrollFullPage + waitForSkeletonsToResolve. Preserves
 *                      Tailwind / @media / global CSS context that an
 *                      isolated `locator.screenshot()` would lose (issue #51).
 *                      Writes to <outDir>/<hash>-{prod,cand}.png.
 *
 *   --computed-styles  Reads SECTION_STYLE_KEYS via readComputedStyles()
 *                      on each side; prints a key-by-key diff with
 *                      hiddenByPlaywright + boundingClientRect for the
 *                      "in DOM but invisible" diagnostic the issue calls
 *                      out as the main motivator.
 *
 * If no facet flag is passed, all three are enabled — the typical "show
 * me everything about this section" invocation.
 */
export async function sectionCommand(input: SectionOptions): Promise<number> {
  const viewport = parseViewport(input.viewport);
  if (!viewport) {
    console.error(chalk.red(`viewport inválido: ${input.viewport} (use mobile|desktop|tablet)`));
    return 2;
  }
  const waitMs = Number.parseInt(input.wait, 10);
  if (!Number.isFinite(waitMs) || waitMs < 0) {
    console.error(chalk.red(`--wait inválido: ${input.wait}`));
    return 2;
  }
  if (!input.selector || input.selector.trim().length === 0) {
    console.error(chalk.red("--selector é obrigatório"));
    return 2;
  }
  let rec: ReturnType<typeof loadGolden> | undefined;
  if (input.golden) {
    rec = loadGolden(input.golden);
    if ("error" in rec) {
      console.error(chalk.red(rec.error));
      return 2;
    }
  }
  const loaded = rec && "rec" in rec ? rec.rec : undefined;
  const page = isValidUrl(input.cand) ? pathAndQuery(input.prod ?? input.cand) : "/";
  const prodUrl = input.prod ?? (loaded ? new URL(page, loaded.meta.prodUrl).toString() : "");
  if (!isValidUrl(prodUrl) || !isValidUrl(input.cand)) {
    console.error(chalk.red("--prod ou --cand inválido (--prod is optional only with --golden)"));
    return 2;
  }
  // The printers below read `input.prod`; with --golden it was not typed.
  const { capture, mismatch } = captureRules(input.capture, loaded?.meta.captureOptions, [
    prodUrl,
    input.cand,
  ]);
  const opts: SectionOptions & { prod: string } = { ...input, prod: prodUrl, capture };
  const candSelector = opts.candSelector?.trim() || opts.selector;
  // Default behaviour: if user passed NONE of the facet flags, enable all.
  // The bundle/heatmap/css-source/prompt/llm-summary flags are ADDITIVE — they
  // never count as "facets asked"; without them the command stays identical
  // to its pre-bundle behavior.
  const facetsAsked =
    Boolean(opts.outputHtml) || Boolean(opts.screenshot) || Boolean(opts.computedStyles);
  const want = {
    html: facetsAsked ? Boolean(opts.outputHtml) : true,
    screenshot: facetsAsked ? Boolean(opts.screenshot) : true,
    styles: facetsAsked ? Boolean(opts.computedStyles) : true,
    heatmap: Boolean(opts.heatmap),
    boxTree: Boolean(opts.boxTree),
    cssSource: Boolean(opts.cssSource),
    prompt: Boolean(opts.prompt) || Boolean(opts.llmSummary),
    llmSummary: Boolean(opts.llmSummary),
  };
  // Screenshots are a hard prerequisite for the heatmap; force them on
  // silently so `--heatmap` alone "just works".
  if (want.heatmap) want.screenshot = true;

  mkdirSync(opts.outDir, { recursive: true });
  const hash = hashSelector(opts.selector);
  const filePrefix = `section-${hash}-${viewport}`;
  const screenshotPaths = {
    prod: resolve(opts.outDir, `${filePrefix}-prod.png`),
    cand: resolve(opts.outDir, `${filePrefix}-cand.png`),
  };
  const heatmapPath = resolve(opts.outDir, `${filePrefix}-heatmap.png`);

  const { aliases, note: aliasNote } = resolveAliases(opts.planDir);
  if (aliasNote) console.log(chalk.dim(`  ${aliasNote}`));

  // Prod's recorded HTML answers the html facet and nothing else. A cookie / login pin means prod
  // is read as a visitor the recording was not, so that is live too.
  let prodFromGolden: SideData | null = null;
  if (loaded) {
    const hit = goldenPage(loaded, page, viewport)?.cap;
    const geometry = want.screenshot || want.styles || want.boxTree || want.cssSource || want.prompt;
    const readLive = geometry
      ? "styles / screenshot / box tree / css-source read geometry, which a recording does not hold"
      : opts.prodStorageState || opts.prodCookies?.length
        ? "prod is read as a logged-in / pinned visitor, which the recording was not"
        : !hit?.html
          ? `the recording has no capture of ${page} at ${viewport}`
          : null;
    const why = mismatch ?? readLive;
    if (why) console.error(chalk.dim(`  ${why}; reading prod live from ${prodUrl}`));
    else if (hit?.html) {
      console.error(chalk.dim(`  ${goldenNote(loaded)}`));
      // Same read as `captureSectionArtifacts` does on a live page's content.
      const match = cheerio.load(hit.html)(opts.selector).first();
      prodFromGolden = {
        html: match.length ? cheerio.load(hit.html).html(match) : null,
        ...(match.length ? {} : { htmlError: `seletor '${opts.selector}' não casou nenhum elemento` }),
        styles: null,
        screenshotTaken: false,
      };
    }
  }

  let browser: Awaited<ReturnType<typeof launchBrowser>>;
  try {
    browser = await launchBrowser({ headless: true, capture: opts.capture });
  } catch (err) {
    if (!(err instanceof BrowserPathError)) throw err;
    // Nothing was compared, and no other browser is tried in its place.
    if (opts.json)
      console.log(
        JSON.stringify({
          prod: prodUrl,
          cand: opts.cand,
          selector: opts.selector,
          error: err.message,
          captureOptions: captureOptionsRecord(opts.capture, null),
        }),
      );
    else console.error(chalk.red(`  ${err.message}`));
    return 2;
  }
  try {
    const [prodSide, candSide] = await Promise.all([
      prodFromGolden ??
        gatherSide(browser, {
        url: prodUrl,
        storageState: opts.prodStorageState,
        cookies: parseCookieFlags(opts.prodCookies, prodUrl),
        viewport,
        viewportSize: opts.viewportSize,
        waitMs,
        selector: opts.selector,
        wantScreenshot: want.screenshot,
        wantStyles: want.styles,
        wantHtml: want.html,
        wantCssSource: want.cssSource,
        wantBoxTree: want.boxTree,
        screenshotPath: screenshotPaths.prod,
      }),
      gatherSide(browser, {
        url: opts.cand,
        storageState: opts.candStorageState,
        viewport,
        viewportSize: opts.viewportSize,
        waitMs,
        selector: candSelector,
        wantScreenshot: want.screenshot,
        wantStyles: want.styles,
        wantHtml: want.html,
        wantCssSource: want.cssSource,
        wantBoxTree: want.boxTree,
        screenshotPath: screenshotPaths.cand,
      }),
    ]);

    const heatmap = want.heatmap
      ? computeHeatmap(prodSide, candSide, screenshotPaths, heatmapPath)
      : null;

    const boxTree = computeBoxTreeDiff(prodSide, candSide, aliases);

    const bundlePaths = want.prompt
      ? await buildPromptBundle({
          opts,
          viewport,
          candSelector,
          prodSide,
          candSide,
          screenshotPaths,
          heatmapPath: heatmap?.wrote ? heatmapPath : undefined,
          heatmap: heatmap?.analysis ?? undefined,
          filePrefix,
        })
      : null;

    let llmSummary: string | null = null;
    if (want.llmSummary && bundlePaths) {
      llmSummary = await maybeRunLlmSummary({
        markdownPath: bundlePaths.markdownPath,
        screenshotPaths,
        heatmapPath: heatmap?.wrote ? heatmapPath : undefined,
        parityDir: opts.planDir ? resolve(opts.planDir) : undefined,
      });
    }

    const captureRecord = captureOptionsRecord(opts.capture, browser);
    // A request stopped that may have been a read can leave both sides equally empty: never a match.
    const stoppedRead = verdict(prodSide, candSide) === 0 ? stoppedReadReason(captureRecord) : null;
    if (opts.json) {
      console.log(
        JSON.stringify({
          prod: prodUrl,
          prodFrom: prodFromGolden ? "golden" : "live",
          cand: opts.cand,
          selector: opts.selector,
          candSelector,
          viewport,
          prodSide,
          candSide,
          screenshotPaths: want.screenshot ? screenshotPaths : null,
          heatmap: heatmap?.analysis ?? null,
          heatmapPath: heatmap?.wrote ? heatmapPath : null,
          boxTree: boxTree ?? null,
          bundle: bundlePaths,
          llmSummary,
          ...(captureRecord ? { captureOptions: captureRecord } : {}),
          ...(stoppedRead ? { inconclusive: stoppedRead } : {}),
        }),
      );
      return stoppedRead ? 2 : verdict(prodSide, candSide);
    }
    await printResults({ opts, viewport, candSelector, prodSide, candSide, screenshotPaths, want });
    if (boxTree) printBoxTree(boxTree);
    // Next to the numbers, not in a log line above them: a large rect delta on
    // a page that never settled is a timing artifact until proven otherwise.
    for (const [side, data] of [
      ["prod", prodSide],
      ["cand", candSide],
    ] as const) {
      const caveat = data.settle && formatSettleCaveat(side, data.settle);
      if (caveat) console.log(chalk.yellow(`  ${caveat}`));
    }
    if (heatmap) printHeatmap(heatmap, heatmapPath);
    if (bundlePaths) printBundlePaths(bundlePaths);
    if (llmSummary) printLlmSummary(llmSummary);
    for (const l of captureOptionsLines(captureRecord)) console.log(chalk.dim(`  ${l}`));
    if (stoppedRead) console.log(chalk.yellow(`  inconclusive — ${stoppedRead}`));
    return stoppedRead ? 2 : verdict(prodSide, candSide);
  } finally {
    await browser.close().catch(() => undefined);
  }
}

export interface SideData {
  html: string | null;
  htmlError?: string;
  styles: ComputedStylesResult | ComputedStylesNotFound | null;
  screenshotTaken: boolean;
  screenshotError?: string;
  /** Map<property, CssSource | null> when --css-source was on. */
  cssSources?: Map<string, CssSource | null>;
  cssSourceError?: string;
  /** Subtree box snapshot when --box-tree was on. */
  boxTree?: BoxTreeResult | BoxTreeNotFound;
  /** Whether the page stopped growing before it was measured. */
  settle?: LayoutSettle;
}

/**
 * Diff the two subtree snapshots, or explain why there is nothing to diff.
 * Returns null when `--box-tree` was off; returns an `error` when one side's
 * read failed, because "no deltas" and "we never read the cand side" must not
 * print the same way.
 */
function computeBoxTreeDiff(
  prodSide: SideData,
  candSide: SideData,
  aliases?: LabelAliases,
): { error: string } | ReturnType<typeof diffBoxTrees> | null {
  const p = prodSide.boxTree;
  const c = candSide.boxTree;
  if (!p || !c) return null;
  if (!p.found) return { error: `prod: ${p.error}` };
  if (!c.found) return { error: `cand: ${c.error}` };
  return diffBoxTrees(p.nodes, c.nodes, { truncated: p.truncated || c.truncated, aliases });
}

function printBoxTree(result: NonNullable<ReturnType<typeof computeBoxTreeDiff>>): void {
  console.log("");
  console.log(chalk.bold("  Box tree"));
  if ("error" in result) {
    console.log(chalk.yellow(`  não foi possível comparar — ${result.error}`));
    return;
  }
  for (const line of formatBoxTreeDiff(result).split("\n")) {
    console.log(`  ${line}`);
  }
}

async function gatherSide(
  browser: Awaited<ReturnType<typeof launchBrowser>>,
  opts: {
    url: string;
    viewport: Viewport;
    viewportSize?: { width: number; height: number };
    storageState?: string;
    cookies?: ContextOptions["cookies"];
    waitMs: number;
    selector: string;
    wantHtml: boolean;
    wantScreenshot: boolean;
    wantStyles: boolean;
    wantCssSource: boolean;
    wantBoxTree: boolean;
    screenshotPath: string;
  },
): Promise<SideData> {
  const ctx: BrowserContext = await newContext(browser, {
    viewport: opts.viewport,
    ...(opts.viewportSize ? { viewportSize: opts.viewportSize } : {}),
    ...(opts.storageState ? { storageState: opts.storageState } : {}),
    cookies: opts.cookies,
    hideScrollbars: true,
  });
  const page = await ctx.newPage();
  const result: SideData = {
    html: null,
    styles: null,
    screenshotTaken: false,
  };
  try {
    await page.goto(opts.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
    // Budget: ~37s worst-case per side when a screenshot is wanted (30s scroll
    // + 5s skeleton + 2s race margin). `gatherSide` runs prod and cand in
    // parallel, so the wall-clock cost is ~37s, not 74s.
    const settled = await settlePage(page, {
      waitMs: opts.waitMs,
      dismissCookies: true,
      scroll: opts.wantScreenshot,
      scrollUntilPast: opts.selector,
    });
    result.settle = settled.settle;

    // Per-selector reads (HTML/computed-styles/CSS-source) live in the
    // shared `captureSectionArtifacts` primitive (M5 extraction) — this
    // function still owns navigation + carousel/scroll/skeleton
    // stabilization above, which is a page-level (not per-selector)
    // concern shared with `extract`'s per-page orchestration.
    const artifacts = await captureSectionArtifacts(page, {
      selector: opts.selector,
      wantHtml: opts.wantHtml,
      wantStyles: opts.wantStyles,
      wantCssSource: opts.wantCssSource,
      url: opts.url,
    });
    result.html = artifacts.html;
    result.htmlError = artifacts.htmlError;
    result.styles = artifacts.styles;
    result.cssSources = artifacts.cssSources;
    result.cssSourceError = artifacts.cssSourceError;

    if (opts.wantBoxTree) {
      result.boxTree = await readBoxTree(page, opts.selector);
    }

    if (opts.wantScreenshot) {
      await captureSectionScreenshot(page, opts.selector, opts.screenshotPath).then((err) => {
        if (err) result.screenshotError = err;
        else result.screenshotTaken = true;
      });
    }
  } finally {
    await page.close().catch(() => undefined);
    await ctx.close().catch(() => undefined);
  }
  return result;
}

function isValidUrl(s: string): boolean {
  try {
    new URL(s);
    return true;
  } catch {
    return false;
  }
}

export function parseViewport(raw: string): Viewport | null {
  if (raw === "mobile" || raw === "desktop" || raw === "tablet") return raw;
  return null;
}

/**
 * 8-char hex hash of a selector — used to name screenshot files so multiple
 * `parity section` runs in the same outDir don't clobber each other. Not a
 * cryptographic hash; just enough to dedupe.
 */
export function hashSelector(selector: string): string {
  let h = 0;
  for (let i = 0; i < selector.length; i++) {
    h = (h << 5) - h + selector.charCodeAt(i);
    h |= 0;
  }
  return (h >>> 0).toString(16).padStart(8, "0").slice(0, 8);
}

export function verdict(prod: SideData, cand: SideData): number {
  // Exit 1 when prod and cand disagree on ANYTHING the pretty output
  // surfaces — HTML, styles, hidden status, OR bounding rect. Cubic
  // flagged that the previous verdict missed boundingRect even though
  // `printStylesDiff` prints it as a row: a section that grew by 200px
  // would show in the human output but a CI script reading the exit
  // code would still see 0. Now consistent.
  if (prod.htmlError || cand.htmlError) return 1;
  if (prod.styles && "found" in prod.styles && cand.styles && "found" in cand.styles) {
    if (prod.styles.found && cand.styles.found) {
      for (const k of SECTION_STYLE_KEYS) {
        if (prod.styles.styles[k] !== cand.styles.styles[k]) return 1;
      }
      if (prod.styles.hiddenByPlaywright !== cand.styles.hiddenByPlaywright) return 1;
      // Bounding-rect dimensions: same predicate `printStylesDiff` uses
      // to decide whether to surface the (boundingRect) row.
      const pr = prod.styles.rect;
      const cr = cand.styles.rect;
      if (pr && cr && (pr.width !== cr.width || pr.height !== cr.height)) return 1;
    } else if (prod.styles.found !== cand.styles.found) {
      return 1;
    }
  }
  if (prod.html && cand.html) {
    // Quick equality first to skip the formatter cost when HTML matches.
    if (prod.html !== cand.html) return 1;
  }
  return 0;
}

async function printResults(args: {
  opts: SectionOptions & { prod: string };
  viewport: Viewport;
  candSelector: string;
  prodSide: SideData;
  candSide: SideData;
  screenshotPaths: { prod: string; cand: string };
  want: { html: boolean; screenshot: boolean; styles: boolean };
}): Promise<void> {
  const { opts, viewport, candSelector, prodSide, candSide, screenshotPaths, want } = args;
  const crossSelector = candSelector !== opts.selector;

  console.log(chalk.bold("\n  parity section"));
  if (crossSelector) {
    console.log(chalk.dim(`  selector: ${opts.selector} (prod)`));
    console.log(chalk.dim(`            ${candSelector} (cand)`));
  } else {
    console.log(chalk.dim(`  selector: ${opts.selector}`));
  }
  console.log(chalk.dim(`  viewport: ${viewport}`));
  console.log(chalk.dim(`  prod:     ${opts.prod}`));
  console.log(chalk.dim(`  cand:     ${opts.cand}`));
  console.log("");

  if (want.html) {
    await printHtmlDiff(
      prodSide,
      candSide,
      crossSelector ? `${opts.selector} → ${candSelector}` : opts.selector,
    );
  }
  if (want.styles) printStylesDiff(prodSide, candSide);
  if (want.screenshot) printScreenshotPaths(prodSide, candSide, screenshotPaths);
}

async function printHtmlDiff(prod: SideData, cand: SideData, selector: string): Promise<void> {
  console.log(chalk.bold("  HTML diff"));
  if (prod.htmlError) {
    console.log(chalk.red(`    prod: ${prod.htmlError}`));
    return;
  }
  if (cand.htmlError) {
    console.log(chalk.red(`    cand: ${cand.htmlError}`));
    return;
  }
  if (!prod.html || !cand.html) {
    console.log(chalk.dim("    (nenhum lado tem HTML disponível)"));
    return;
  }
  const [prodFmt, candFmt] = await Promise.all([formatHtml(prod.html), formatHtml(cand.html)]);
  if (prodFmt === candFmt) {
    console.log(chalk.green("    ✓ idêntico após pretty-print"));
    console.log("");
    return;
  }
  const patch = diff.createPatch(selector, prodFmt, candFmt, "prod", "cand");
  console.log(colorPatch(patch));
  console.log("");
}

function printStylesDiff(prod: SideData, cand: SideData): void {
  console.log(chalk.bold("  Computed styles diff"));
  if (!prod.styles || !cand.styles) {
    console.log(chalk.dim("    (styles não foram coletados)"));
    return;
  }
  if (!prod.styles.found) {
    console.log(chalk.red(`    prod: ${prod.styles.error}`));
    return;
  }
  if (!cand.styles.found) {
    console.log(chalk.red(`    cand: ${cand.styles.error}`));
    return;
  }
  const rows: Array<{ key: string; prod: string; cand: string }> = [];
  for (const k of SECTION_STYLE_KEYS) {
    const p = prod.styles.styles[k] ?? "";
    const c = cand.styles.styles[k] ?? "";
    if (p !== c) rows.push({ key: k, prod: p, cand: c });
  }
  if (prod.styles.hiddenByPlaywright !== cand.styles.hiddenByPlaywright) {
    rows.unshift({
      key: "(playwright isVisible)",
      prod: prod.styles.hiddenByPlaywright ? "hidden" : "visible",
      cand: cand.styles.hiddenByPlaywright ? "hidden" : "visible",
    });
  }
  const prodRect = prod.styles.rect;
  const candRect = cand.styles.rect;
  if (
    prodRect &&
    candRect &&
    (prodRect.width !== candRect.width || prodRect.height !== candRect.height)
  ) {
    rows.unshift({
      key: "(boundingRect)",
      prod: `${prodRect.width}×${prodRect.height} @ ${prodRect.x},${prodRect.y}`,
      cand: `${candRect.width}×${candRect.height} @ ${candRect.x},${candRect.y}`,
    });
  }
  if (rows.length === 0) {
    console.log(chalk.green("    ✓ todos os SECTION_STYLE_KEYS são iguais"));
    console.log("");
    return;
  }
  const keyWidth = Math.max(...rows.map((r) => r.key.length));
  for (const r of rows) {
    console.log(
      `    ${chalk.cyan(r.key.padEnd(keyWidth))}  ${chalk.red(`prod=${r.prod || "(vazio)"}`)}  ${chalk.green(`cand=${r.cand || "(vazio)"}`)}`,
    );
  }
  console.log("");
}

function printScreenshotPaths(
  prod: SideData,
  cand: SideData,
  paths: { prod: string; cand: string },
): void {
  console.log(chalk.bold("  Screenshots"));
  if (prod.screenshotError) {
    console.log(chalk.red(`    prod: ${prod.screenshotError}`));
  } else if (prod.screenshotTaken) {
    console.log(`    prod: ${chalk.dim(paths.prod)}`);
  }
  if (cand.screenshotError) {
    console.log(chalk.red(`    cand: ${cand.screenshotError}`));
  } else if (cand.screenshotTaken) {
    console.log(`    cand: ${chalk.dim(paths.cand)}`);
  }
  console.log("");
}

async function formatHtml(raw: string): Promise<string> {
  try {
    return await prettier.format(raw, {
      parser: "html",
      printWidth: 100,
      htmlWhitespaceSensitivity: "ignore",
    });
  } catch {
    return raw;
  }
}

/**
 * Color a unified diff patch: green for added lines, red for removed,
 * cyan for hunk headers, dim for the file header rows.
 */
function colorPatch(patch: string): string {
  const lines = patch.split("\n");
  const out: string[] = [];
  for (const line of lines) {
    if (line.startsWith("Index:") || line.startsWith("===")) continue;
    if (line.startsWith("---") || line.startsWith("+++")) out.push(chalk.dim(line));
    else if (line.startsWith("@@")) out.push(chalk.cyan(line));
    else if (line.startsWith("+")) out.push(chalk.green(line));
    else if (line.startsWith("-")) out.push(chalk.red(line));
    else out.push(line);
  }
  return out.join("\n");
}

interface HeatmapState {
  wrote: boolean;
  analysis: ReturnType<typeof analyzeHeatmapRegions> | null;
  error?: string;
}

function computeHeatmap(
  prod: SideData,
  cand: SideData,
  paths: { prod: string; cand: string },
  heatmapPath: string,
): HeatmapState {
  if (!prod.screenshotTaken || !cand.screenshotTaken) {
    return {
      wrote: false,
      analysis: null,
      error: "heatmap pulado: um dos screenshots falhou",
    };
  }
  try {
    diffScreenshots(paths.prod, paths.cand, heatmapPath, { maxPctDiff: 1 });
    const analysis = analyzeHeatmapRegions(heatmapPath);
    return { wrote: true, analysis };
  } catch (err) {
    return { wrote: false, analysis: null, error: (err as Error).message };
  }
}

async function buildPromptBundle(args: {
  opts: SectionOptions & { prod: string };
  viewport: Viewport;
  candSelector: string;
  prodSide: SideData;
  candSide: SideData;
  screenshotPaths: { prod: string; cand: string };
  heatmapPath?: string;
  heatmap?: ReturnType<typeof analyzeHeatmapRegions>;
  filePrefix: string;
}): Promise<{ jsonPath: string; markdownPath: string; summary: string }> {
  const {
    opts,
    viewport,
    candSelector,
    prodSide,
    candSide,
    screenshotPaths,
    heatmapPath,
    heatmap,
    filePrefix,
  } = args;

  let htmlBundle: { prod: string; cand: string; diffPatch: string } | undefined;
  if (prodSide.html && candSide.html) {
    const [pFmt, cFmt] = await Promise.all([formatHtml(prodSide.html), formatHtml(candSide.html)]);
    htmlBundle = {
      prod: pFmt,
      cand: cFmt,
      diffPatch: diff.createPatch(opts.selector, pFmt, cFmt, "prod", "cand"),
    };
  }

  const computedStyles =
    prodSide.styles && candSide.styles
      ? { prod: prodSide.styles, cand: candSide.styles }
      : undefined;

  const cssSources =
    prodSide.cssSources && candSide.cssSources
      ? { prod: prodSide.cssSources, cand: candSide.cssSources }
      : undefined;

  const screenshots =
    prodSide.screenshotTaken && candSide.screenshotTaken
      ? {
          prodPath: screenshotPaths.prod,
          candPath: screenshotPaths.cand,
          heatmapPath,
        }
      : undefined;

  return assembleSectionDiffBundle({
    selector: opts.selector,
    candSelector,
    pageKey: `${new URL(opts.prod).pathname}::${viewport}`,
    viewport,
    prodUrl: opts.prod,
    candUrl: opts.cand,
    html: htmlBundle,
    screenshots,
    heatmap,
    computedStyles,
    cssSources,
    outDir: opts.outDir,
    filePrefix,
  });
}

async function maybeRunLlmSummary(args: {
  markdownPath: string;
  screenshotPaths: { prod: string; cand: string };
  heatmapPath?: string;
  parityDir?: string;
}): Promise<string | null> {
  if (!isUnderstandingAvailable()) {
    console.warn(
      chalk.yellow(
        "  --llm-summary pulado: nenhum ANTHROPIC_API_KEY ou OPENROUTER_API_KEY configurado.",
      ),
    );
    return null;
  }
  const result = await invokeUnderstandingSummary({
    markdownPath: args.markdownPath,
    prodScreenshotPath: args.screenshotPaths.prod,
    candScreenshotPath: args.screenshotPaths.cand,
    heatmapPath: args.heatmapPath,
    parityDir: args.parityDir,
  });
  return result?.summary ?? null;
}

function printHeatmap(state: HeatmapState, heatmapPath: string): void {
  console.log(chalk.bold("  Heatmap"));
  if (state.error) {
    console.log(chalk.yellow(`    ${state.error}`));
    console.log("");
    return;
  }
  if (!state.analysis) {
    console.log(chalk.dim("    (sem dados de heatmap)"));
    console.log("");
    return;
  }
  const a = state.analysis;
  const pct = (a.pctDiff * 100).toFixed(2);
  console.log(`    ${chalk.cyan("diffPixels")}: ${a.diffPixels} (${pct}%)`);
  if (a.boundingBox) {
    const bb = a.boundingBox;
    console.log(
      `    ${chalk.cyan("boundingBox")}: x=${bb.x} y=${bb.y} w=${bb.width} h=${bb.height}`,
    );
  }
  if (a.hotspots.length > 0) {
    console.log(`    ${chalk.cyan("hotspots")}:`);
    for (const h of a.hotspots.slice(0, 5)) {
      console.log(`      (${h.x}, ${h.y}) ${h.width}×${h.height} — ${h.pixelCount} px`);
    }
  }
  console.log(`    ${chalk.dim(`heatmap: ${heatmapPath}`)}`);
  console.log("");
}

function printBundlePaths(b: { jsonPath: string; markdownPath: string; summary: string }): void {
  console.log(chalk.bold("  Bundle"));
  console.log(`    ${chalk.cyan("summary")}: ${b.summary}`);
  console.log(`    ${chalk.cyan("json")}:    ${chalk.dim(b.jsonPath)}`);
  console.log(`    ${chalk.cyan("prompt")}:  ${chalk.dim(b.markdownPath)}`);
  console.log("");
}

function printLlmSummary(summary: string): void {
  console.log(chalk.bold("  What the LLM understood"));
  console.log(`    ${summary.split("\n").join("\n    ")}`);
  console.log("");
}
