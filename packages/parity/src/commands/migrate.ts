import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { filterInScope, scopeOrExit } from "../scope/routes.ts";
import chalk from "chalk";
import open from "open";
import type { Page } from "playwright";
import { pickPlpFromHomeHtml } from "../checks/plp-pagination.ts";
import { parseSitemap } from "../diff/sitemap.ts";
import { stepProgress } from "../step-progress.ts";
import { launchBrowser, newContext } from "../engine/browser.ts";
import { settlePage } from "../engine/collect.ts";
import { firstProductHref } from "../migrate/pdp-discovery.ts";
import { readSectionRendering } from "../engine/section-rendering.ts";
import { type PageKind, classifyPath } from "../engine/sitemap-discover.ts";
import { detectComponents } from "../extract/detect-components.ts";
import { extractComponent } from "../extract/extract-component.ts";
import { componentDirName } from "../extract/naming.ts";
import { type Platform, type SiteProfile, detectPlatform, recordedProfile, siteProfileWithEvidence } from "../learned/platform.ts";
import {
  type FetchBytesOrReason,
  browserFetchBytes,
  collectSiteAssets,
  cssUrls,
  downloadComponentImages,
  downloadSiteAssets,
  newComponentImageBudget,
  nodeFetchBytes,
  pickLargestImage,
} from "../migrate/assets.ts";
import { browserFetchText } from "../migrate/browser-fetch.ts";
import {
  type DeferralReport,
  resolveDeferredContent,
  trackDeferredFromStart,
} from "../migrate/deferred.ts";
import {
  type PlanDiscovery,
  autoUrlRejection,
  decidePageKind,
  discoverRoutesFromLinks,
  fetchRobotsViaPage,
} from "../migrate/routes.ts";
import {
  isGlobalRole,
  planComponentDedup,
  structuralSignatures,
  toMigratedComponent,
  type ViewportCapture,
  viewportDeltas,
} from "../migrate/bundle.ts";
import { captureSectionArtifacts, captureSectionScreenshot } from "../engine/section-capture.ts";
import { jsonExporter } from "../migrate/exporters/json.ts";
import { markdownExporter } from "../migrate/exporters/markdown.ts";
import { htmlExporter } from "../migrate/exporters/html.ts";
import { classifyLiveStack, describeStack, type StackSignals } from "../migrate/sources/classify.ts";
import { buildMigrationPrompt } from "../migrate/prompt.ts";
import {
  buildMigrationPlan,
  loadPlan,
  mergePlanDecisions,
  savePlan,
  syntheticSourceComponents,
} from "../migrate/plan.ts";

import { getTargetPlaybook, getTargetTheme, TARGET_NAMES } from "../migrate/targets/index.ts";
import {
  defaultSearchRoots,
  detectSource,
  getSource,
  type FindSourceResult,
  type SourceProject,
  readSourceProject,
  type SourceCandidate,
  findSourceCandidates,
  formatSourceHunt,
  liveOnly,
  SOURCE_KINDS,
  type Source,
  type SourceInventory,
} from "../migrate/sources/index.ts";
import { aggregateTheme, mergeRawThemeSamples, scrapeThemeSamples } from "../migrate/theme.ts";
import {
  collectImageRefs,
  countContentImages,
  downloadContentImages,
  rewriteBlockUrls,
} from "../migrate/vtex/content-assets.ts";
import { mapVtexBlocksToFastStore } from "../migrate/vtex/faststore-map.ts";
import {
  type VtexBlock,
  dedupeVtexBlocks,
  readPageHead,
  readVtexBlockTree,
  readVtexStateImages,
} from "../migrate/vtex/runtime.ts";
import { rootOf } from "../migrate/vtex/decofile.ts";
import { captureInteractions } from "../migrate/interactions.ts";
import { declaredOnPage } from "../migrate/declared-live.ts";
import type {
  ComponentViewportVariant,
  MigratedComponent,
  MigratedPage,
  MigrationBundle,
  SiteAssets,
  ThemeBundle,
} from "../types/migrate.ts";
import type { Viewport } from "../types/schema.ts";
import { PLP_PDP_AUTO_TOKENS, parsePageList } from "../util/pages.ts";
import { parseViewport } from "./section.ts";

/**
 * `parity migrate` — phased, single-site migration capture.
 *
 * Orchestrates three resumable phases (theme → sitemap → components) reusing
 * the `extract` capture primitives. Output is a target-agnostic, token-lean
 * bundle + prompt for a migration agent. Not a prod×cand command — it looks
 * at ONE live site (works whether or not the source code exists).
 *
 * Resume: the out dir is stable per host (no timestamp), so a re-run skips a
 * phase whose artifact already exists unless `--refresh` is passed.
 */
export interface MigrateOptions {
  /** routes.json (or its directory); default ./.parity/routes.json when present. */
  routes?: string;
  url: string;
  pages?: string;
  components?: string;
  viewport: string;
  /** Comma-separated viewports for theme + site screenshots (default: --viewport). */
  viewports?: string;
  /** Also capture each component at the non-primary --viewports, keeping only what differs. */
  componentViewports?: boolean;
  /** Save each component's images into its capture dir (`imageFiles`), so a vanished component can be rebuilt. */
  downloadComponentAssets?: boolean;
  /** Extra pages to sample from the sitemap by kind, e.g. "plp=2,pdp=2,other=3,search=1". */
  sample?: string;
  /**
   * Playwright storageState file. Capture reads one site, so one file — the
   * per-side split of `section`/`heatmap` has no second side here.
   */
  storageState?: string;
  format: string;
  outDir: string;
  target?: string;
  /** Path to the source repo. When set, the inventory is read from CODE and the source is detected on disk. */
  source?: string;
  /** Override source detection, e.g. "vtex-io" | "deco-fresh" | "live-only". */
  sourceKind?: string;
  /**
   * Skip the on-disk hunt for a source repo. For scripted runs that already
   * know there is no source (and for the finder's own tests).
   */
  noSourceHunt?: boolean;
  refresh?: boolean;
  /** Open the generated index.html in the browser when done. */
  open?: boolean;
  noLlm?: boolean;
  json?: boolean;
}

interface ResolvedPage {
  path: string;
  url: string;
  kind: PageKind;
  /** Why this kind; see `decidePageKind`. */
  kindEvidence?: string;
  /** Link-discovery template this page represents. */
  template?: string;
}

export async function migrateCommand(opts: MigrateOptions): Promise<number> {
  const routesScope = scopeOrExit({ routes: opts.routes });
  const viewport = parseViewport(opts.viewport);
  if (!viewport) {
    console.error(chalk.red(`viewport inválido: ${opts.viewport} (use mobile|desktop|tablet)`));
    return 2;
  }
  // Multi-viewport for theme + site screenshots. Defaults to --viewport; the
  // primary (first) viewport is used for component capture (Phase 3), and the
  // rest only with --component-viewports — N× the browser time per page.
  const viewports = (opts.viewports ? opts.viewports.split(",") : [opts.viewport])
    .map((v) => parseViewport(v.trim()))
    .filter((v): v is Viewport => Boolean(v));
  if (viewports.length === 0) {
    console.error(chalk.red(`--viewports inválido: ${opts.viewports}`));
    return 2;
  }
  const primaryViewport = viewports[0]!;
  if (opts.componentViewports && viewports.length < 2) {
    console.warn(
      chalk.yellow("  ! --component-viewports needs a second viewport in --viewports; ignored."),
    );
  }
  if (!isValidUrl(opts.url)) {
    console.error(chalk.red(`--url inválido: ${opts.url}`));
    return 2;
  }
  const format = normalizeFormat(opts.format);
  if (!format) {
    console.error(chalk.red(`--format inválido: ${opts.format} (use md|json|both)`));
    return 2;
  }
  let pageTokens: string[];
  try {
    pageTokens = parsePageList(opts.pages, {
      tokens: PLP_PDP_AUTO_TOKENS,
      fallback: ["/", "category-auto", "pdp-auto"],
    });
  } catch (err) {
    console.error(chalk.red((err as Error).message));
    return 2;
  }
  if (routesScope) {
    // `category-auto`/`pdp-auto` walk the storefront's own PLP/PDP links; the allow-list says that
    // is not the migration. Explicit paths and the allow-list's literal entries are what remain.
    const auto: string[] = pageTokens.filter((t) => t === "category-auto" || t === "pdp-auto");
    if (auto.length) console.log(chalk.dim(`  routes scope: ${auto.join(", ")} dropped (they discover storefront pages)`));
    pageTokens = pageTokens.filter((t) => !auto.includes(t));
    if (!opts.pages) pageTokens = routesScope.allow.filter((a) => !a.includes("*"));
  }
  let playbook: string | undefined;
  if (opts.target) {
    playbook = getTargetPlaybook(opts.target);
    if (!playbook) {
      console.error(
        chalk.red(`--target inválido: ${opts.target} (disponíveis: ${TARGET_NAMES.join(", ")})`),
      );
      return 2;
    }
  }
  const allowlist = parseAllowlist(opts.components);

  // Resolve the SOURCE (input) — the mirror of --target (output). With --source
  // pointing at the repo, the component inventory comes from the code and the
  // VTEX-IO runtime scrape is gated on the source actually being VTEX IO;
  // without it, everything stays live-only (the original behaviour).
  let source: Source = liveOnly;
  let sourceInventory: SourceInventory = liveOnly.inventory("");
  if (opts.sourceKind) {
    const s = getSource(opts.sourceKind);
    if (!s) {
      console.error(
        chalk.red(`--source-kind inválido: ${opts.sourceKind} (disponíveis: ${SOURCE_KINDS.join(", ")})`),
      );
      return 2;
    }
    source = s;
  }
  // When no --source was given, LOOK before falling back. `live-only` used to
  // be a silent success: a plan reading "Live site only (no source code)" while
  // the original repo sat one directory away. Recorded on the plan either way,
  // so a claim of "no source" can show that it looked.
  let sourceHunt: FindSourceResult | null = null;
  let sourceProject: SourceProject | null = null;
  if (opts.source) {
    if (!existsSync(opts.source)) {
      console.error(chalk.red(`--source não encontrado: ${opts.source}`));
      return 2;
    }
    if (!opts.sourceKind) source = detectSource(opts.source);
    sourceInventory = source.inventory(opts.source);
    console.log(
      chalk.dim(
        `  source: ${source.label} — ${sourceInventory.components.length} component(s) from code`,
      ),
    );
    // Names alone were all a source repo ever contributed. Read the detail too:
    // which file defines each component, what it imports, the verbatim `Props`
    // block (which on deco IS the CMS schema), where the real token config
    // lives, and what the CMS has published per page.
    sourceProject = (source.readProject ?? readSourceProject)(opts.source, sourceInventory.components);
    for (const note of sourceProject.notes) console.log(chalk.dim(`  ${note}`));
  } else if (!opts.noSourceHunt) {
    sourceHunt = findSourceCandidates({
      url: opts.url,
      roots: defaultSearchRoots(),
    });
    const message = formatSourceHunt(sourceHunt);
    // A found candidate is a warning, not dim chrome — the whole point is that
    // it should be hard to walk past.
    console.log(sourceHunt.candidates.length > 0 ? chalk.yellow(message) : chalk.dim(message));
  }

  const host = safeHost(opts.url);
  const runDir = resolve(opts.outDir, host);
  mkdirSync(runDir, { recursive: true });

  const auth = opts.storageState ? { storageState: opts.storageState } : {};
  const browser = await launchBrowser({ headless: true });
  try {
    // ── Phase 1: THEME + ASSETS ─────────────────────────────────────
    const themePath = resolve(runDir, "theme.json");
    const assetsPath = resolve(runDir, "assets.json");
    type Phase1Meta = {
      platform: Platform;
      stack: StackSignals | null;
      assets: SiteAssets;
      screenshots: { viewport: string; path: string }[];
    };
    const blocksPath = resolve(runDir, "blocks.json");
    let theme: ThemeBundle;
    let platform: Platform;
    let stack: StackSignals | null = null;
    let assets: SiteAssets;
    let screenshots: { viewport: string; path: string }[];
    // VTEX blocks + content are produced in Phase 3 (read per captured page).
    let vtexBlocks: VtexBlock[] | null = null;
    let contentMap: Record<string, string> = {};
    if (!opts.refresh && existsSync(themePath) && existsSync(assetsPath)) {
      theme = readJson<ThemeBundle>(themePath)!;
      const meta = readJson<Phase1Meta>(assetsPath)!;
      platform = meta.platform;
      stack = meta.stack ?? null;
      assets = meta.assets;
      screenshots = meta.screenshots ?? [];
      console.log(chalk.dim("  phase 1 theme+assets: cached"));
    } else {
      console.log(chalk.dim(`  phase 1 theme+assets: scraping (${viewports.join(", ")})…`));
      mkdirSync(resolve(runDir, "screenshots"), { recursive: true });
      const samples: Awaited<ReturnType<typeof scrapeThemeSamples>>[] = [];
      screenshots = [];
      let platformSeen: Platform | null = null;
      let assetsResolved: SiteAssets | null = null;
      // Theme aggregates across all viewports; assets/platform captured once.
      for (const vp of viewports) {
        stepProgress({ what: "theme", label: vp });
        const ctx = await newContext(browser, { viewport: vp, keepMotion: true, ...auth });
        const page = await ctx.newPage();
        try {
          await page.goto(opts.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
          await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
          // Scroll to trigger lazy sections (footer etc.) BEFORE the screenshot
          // + theme scrape, so below-the-fold content isn't blank.
          // `fonts`/`layoutStable` off to preserve what this path has always
          // done — it predates both. Turning them on is a behaviour change
          // that belongs with someone measuring capture stability, not with
          // the extraction that moved this code.
          await settlePage(page, { fonts: false, layoutStable: false });
          samples.push(await scrapeThemeSamples(page));
          const shot = resolve(runDir, "screenshots", `${vp}.png`);
          await page
            .screenshot({ path: shot, fullPage: true, animations: "disabled", timeout: 15_000 })
            .then(() => screenshots.push({ viewport: vp, path: `screenshots/${vp}.png` }))
            .catch(() => undefined);
          if (!assetsResolved) {
            const pageHtml = await page.content().catch(() => "");
            platformSeen = detectPlatform({ url: opts.url, html: pageHtml });
            // Sharp stack verdict (frontend + htmx + commerce) — drives the
            // orchestrator's path. Custom-domain deco sites are caught here.
            const cookieNames = await ctx
              .cookies()
              .then((cs) => cs.map((c) => c.name).join("; "))
              .catch(() => "");
            stack = classifyLiveStack(pageHtml, cookieNames);
            console.log(chalk.dim(`  stack: ${describeStack(stack)}`));
            // A framework fingerprint is proof a source repo exists. Capturing
            // without --source then reconstructs from screenshots what the repo
            // states outright — say so loudly instead of silently degrading.
            if (!opts.source && stack.frontend !== "unknown") {
              console.warn(
                chalk.red(
                  `  ! live-only capture, but the live HTML is ${stack.frontend} (${stack.evidence.join(", ")}) — a source repo exists.
    Re-run with --source <repo> for structural porting (real class strings, not measured pixels).`,
                ),
              );
            }
            const rawAssets = await collectSiteAssets(page);
            const fetchBytes = async (url: string) =>
              (await browserFetchBytes(page, url)) ?? (await nodeFetchBytes(url));
            assetsResolved = await downloadSiteAssets(rawAssets, runDir, fetchBytes);
            // Logo: for a real <img> logo the DOWNLOADED file is the source of
            // truth (downloadSiteAssets already saved it). Only screenshot the
            // rendered element for sprite `<use>`/inline SVG logos, which save
            // blank as markup. Avoids a mis-tagged element leaking a wrong
            // screenshot over a perfectly good <img> logo.
            if (rawAssets.logo?.type === "svg" || (rawAssets.logo && !assetsResolved.logo)) {
              const logoPng = resolve(runDir, "assets", "logo.png");
              const ok = await page
                .locator("[data-parity-logo]")
                .first()
                .screenshot({ path: logoPng, timeout: 8_000 })
                .then(() => true)
                .catch(() => false);
              if (ok) {
                assetsResolved.logo = "assets/logo.png";
                assetsResolved.logoSource = assetsResolved.logoSource ?? "screenshot";
              }
            }
            // (VTEX block tree + content are now read PER PAGE in Phase 3.)
          }
        } finally {
          await page.close().catch(() => undefined);
          await ctx.close().catch(() => undefined);
        }
      }
      theme = aggregateTheme(mergeRawThemeSamples(samples));
      platform = platformSeen ?? "custom";
      assets = assetsResolved!;
      writeFileSync(themePath, `${JSON.stringify(theme, null, 2)}\n`, "utf8");
      writeFileSync(
        assetsPath,
        `${JSON.stringify({ platform, stack, assets, screenshots } satisfies Phase1Meta, null, 2)}\n`,
        "utf8",
      );
    }

    // ── Phase 2: SITEMAP ────────────────────────────────────────────
    const sitemapPath = resolve(runDir, "sitemap.json");
    let resolvedPages: ResolvedPage[];
    let discovery: PlanDiscovery | undefined;
    const cached =
      !opts.refresh && existsSync(sitemapPath)
        ? readJson<{ pages: ResolvedPage[]; discovery?: PlanDiscovery }>(sitemapPath)!
        : null;
    // A cut that lacks a page asked for by path answers another question: resolved again.
    if (cached && holdsPages(cached.pages, opts.pages ? pageTokens.filter((t) => t.startsWith("/")) : [])) {
      resolvedPages = cached.pages;
      discovery = cached.discovery;
      console.log(chalk.dim(`  phase 2 sitemap: cached (${resolvedPages.length} page(s))`));
    } else {
      console.log(chalk.dim("  phase 2 sitemap: resolving pages…"));
      stepProgress({ what: "sitemap" });
      // Discover through the BROWSER (bypasses bot 403s that would degrade a
      // bare node fetch to home-only).
      const ctx = await newContext(browser, { viewport: primaryViewport, ...auth });
      const page = await ctx.newPage();
      let sitemapUrls: string[] = [];
      let linkDiscovery: Awaited<ReturnType<typeof discoverRoutesFromLinks>> | null = null;
      let profile: SiteProfile = "commerce";
      let profileEvidence = "";
      let autoPages: NonNullable<PlanDiscovery["autoPages"]> = {};
      try {
        await page.goto(opts.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
        await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
        const homeHtml = await page.content().catch(() => "");
        const recorded = recordedProfile(resolve(".parity"));
        ({ profile, evidence: profileEvidence } = recorded
          ? { profile: recorded, evidence: `recorded in .parity/migration.json siteProfile (${recorded})` }
          : siteProfileWithEvidence({ url: opts.url, html: homeHtml }));
        ({ pages: resolvedPages, auto: autoPages } = await resolvePages(
          page,
          opts.url,
          pageTokens,
          homeHtml,
          platform,
          profile,
          profileEvidence,
        ));
        sitemapUrls = filterInScope(await discoverSitemapUrls(page, opts.url), routesScope, (u) => u).kept;
        // No sitemap and no pinned page list: the site's own navigation is the
        // next best map. Read AFTER lazy content resolved — a deferred header
        // or footer is exactly where the links are.
        if (sitemapUrls.length === 0 && !opts.pages) {
          await resolveDeferredContent(page, () =>
            settlePage(page, { fonts: false, layoutStable: false }),
          );
          const renderedHtml = await page.content().catch(() => homeHtml);
          const robots = await fetchRobotsViaPage(page, new URL(opts.url).origin);
          linkDiscovery = await discoverRoutesFromLinks(page, opts.url, renderedHtml, robots, undefined, routesScope);
        }
      } finally {
        await page.close().catch(() => undefined);
        await ctx.close().catch(() => undefined);
      }
      const classified = sitemapUrls.slice(0, 500).map((u) => ({ url: u, kind: kindOf(u) }));
      // Sample extra pages per kind (incl. institutional) from the sitemap. The
      // sampling BUCKETS stay URL-shape based (that is what picks a variety of
      // pages); the kind the plan records is decided afterwards, with evidence.
      const sampled = sampleFromSitemap(classified, parseSample(opts.sample), resolvedPages).map(
        (p) => ({ ...p, ...decidePageKind(pathOf(p.url), profile, profileEvidence) }),
      );
      resolvedPages = [...resolvedPages, ...sampled];
      if (linkDiscovery) {
        const have = new Set(resolvedPages.map((p) => pathOf(p.url)));
        for (const r of linkDiscovery.representatives) {
          if (have.has(r.path)) continue;
          have.add(r.path);
          resolvedPages.push({
            path: r.path,
            url: r.url,
            template: r.template,
            ...(() => {
              const d = decidePageKind(r.path, profile, profileEvidence);
              return { kind: d.kind, kindEvidence: d.evidence };
            })(),
          });
        }
        console.log(
          chalk.dim(
            `  phase 2 links: no sitemap — ${linkDiscovery.discovery.discovered} same-origin path(s) in ${linkDiscovery.discovery.templates.length} template(s), ${linkDiscovery.representatives.length} sampled${linkDiscovery.discovery.cap.templatesDropped ? ` (${linkDiscovery.discovery.cap.templatesDropped} template(s) over the cap of ${linkDiscovery.discovery.cap.limit} NOT captured)` : ""}`,
          ),
        );
      }
      // The cap bounds the sampling, never the list the caller asked for: a page cut there was dropped in silence.
      resolvedPages = resolvedPages.slice(0, Math.max(MAX_PAGES, opts.pages ? pageTokens.length : 0));
      discovery = {
        pages: sitemapUrls.length ? "sitemap" : linkDiscovery ? "links" : "explicit",
        siteProfile: profile,
        profileEvidence,
        ...(Object.keys(autoPages).length ? { autoPages } : {}),
        ...(linkDiscovery ? { links: linkDiscovery.discovery } : {}),
      };
      if (sampled.length) {
        const byKind = sampled.reduce<Record<string, number>>((a, p) => {
          a[p.kind] = (a[p.kind] ?? 0) + 1;
          return a;
        }, {});
        console.log(
          chalk.dim(`  phase 2 sitemap: +${sampled.length} sampled (${Object.entries(byKind).map(([k, n]) => `${n} ${k}`).join(", ")})`),
        );
      }
      writeFileSync(
        sitemapPath,
        `${JSON.stringify({ pages: resolvedPages, sitemapUrls: classified, discovery }, null, 2)}\n`,
        "utf8",
      );
    }
    // Applied after the cache read too: a sitemap.json cut before routes.json existed must not
    // smuggle storefront pages back into the plan. Pinned pages and `category-auto`/`pdp-auto`
    // resolutions go through the same gate as the sitemap sample.
    if (routesScope) {
      const gate = filterInScope(resolvedPages, routesScope, (p) => pathOf(p.url));
      if (gate.dropped.length) {
        console.log(
          chalk.yellow(
            `  routes scope: ${gate.dropped.length} page(s) outside routes.json left out of the plan: ${gate.dropped.map((p) => pathOf(p.url)).join(", ")}`,
          ),
        );
      }
      resolvedPages = gate.kept;
      if (resolvedPages.length === 0) {
        console.error(chalk.red("  ✖ every resolved page is outside routes.json: nothing to capture (this is not a pass). Pass --url on an allowed path or --pages with allowed paths."));
        return 2;
      }
    }
    if (resolvedPages.length === 0) {
      console.error(chalk.red("nenhuma página resolvida a partir de --pages"));
      return 1;
    }

    // ── Phase 3: COMPONENTS ─────────────────────────────────────────
    const capturePath = resolve(runDir, "capture.json");
    let pages: MigratedPage[];
    let components: MigratedComponent[];
    type CaptureCache = {
      pages: MigratedPage[];
      components: MigratedComponent[];
      vtexBlocks: VtexBlock[] | null;
      contentMap: Record<string, string>;
    };
    const captured =
      !opts.refresh && existsSync(capturePath) ? readJson<CaptureCache>(capturePath)! : null;
    // Lacking a page of the list, it was cut from another list or that page did not load: captured again.
    if (captured && holdsPages(captured.pages, resolvedPages.map((p) => p.path))) {
      const cached = captured;
      pages = cached.pages;
      components = cached.components;
      vtexBlocks = cached.vtexBlocks ?? null;
      contentMap = cached.contentMap ?? {};
      console.log(chalk.dim(`  phase 3 components: cached (${components.length})`));
    } else {
      console.log(chalk.dim("  phase 3 components: capturing…"));
      ({ pages, components, vtexBlocks, contentMap } = await capturePages(
        browser,
        primaryViewport,
        resolvedPages,
        theme,
        {
          allowlist,
          llm: !opts.noLlm,
          runDir,
          baseUrl: opts.url,
          // The VTEX-IO runtime scrape is meaningful only for a VTEX-IO source.
          // With an explicit non-VTEX source we skip it; otherwise (live-only or
          // no --source) we keep the self-gating scrape (`readVtexBlockTree`
          // returns null off VTEX IO), preserving the original behaviour.
          vtexScrape: opts.source ? source.kind === "vtex-io" : true,
          auth,
          extraViewports: opts.componentViewports ? viewports.slice(1) : [],
          downloadComponentAssets: opts.downloadComponentAssets ?? false,
          partial: {
            path: resolve(runDir, "capture.partial.json"),
            // What the cut pages were cut with; a capture asked another way starts over.
            key: JSON.stringify([resolvedPages.map((p) => p.url), viewports, opts.componentViewports ?? false, opts.downloadComponentAssets ?? false, opts.noLlm ?? false, [...(allowlist ?? [])]]),
            resume: !opts.refresh,
          },
        },
      ));
      writeFileSync(
        capturePath,
        `${JSON.stringify({ pages, components, vtexBlocks, contentMap } satisfies CaptureCache, null, 2)}\n`,
        "utf8",
      );
      rmSync(resolve(runDir, "capture.partial.json"), { force: true });
    }
    // Persist the VTEX artifacts (block tree + content map) after capture.
    if (vtexBlocks) writeFileSync(blocksPath, `${JSON.stringify(vtexBlocks, null, 2)}\n`, "utf8");
    if (Object.keys(contentMap).length)
      writeFileSync(
        resolve(runDir, "content-assets.json"),
        `${JSON.stringify(contentMap, null, 2)}\n`,
        "utf8",
      );

    const bundle: MigrationBundle = {
      url: opts.url,
      timestamp: new Date().toISOString(),
      viewport: primaryViewport,
      viewports,
      screenshots,
      platform,
      stack,
      source: { kind: source.kind, label: source.label, dir: opts.source ?? null },
      target: opts.target,
      theme,
      assets,
      vtex: vtexBlocks ? { blocks: vtexBlocks, map: mapVtexBlocksToFastStore(vtexBlocks) } : undefined,
      ...(discovery ? { discovery } : {}),
      pages,
      components,
    };

    // migration-plan.json — the contract the orchestration phases read (source
    // + target + reconciled component list). Always emitted, regardless of
    // --format, since it's machine input, not a human report.
    // Re-capturing must not revert what a human decided. The fresh capture owns the row set;
    // ported/accepted/upgraded/verified state carries over from whatever plan is already here.
    const merged = mergePlanDecisions(
      buildMigrationPlan({
        bundle,
        source: { kind: source.kind, label: source.label, dir: opts.source ?? null },
        inventory: sourceInventory,
        ...(sourceHunt
          ? {
              searched: {
                roots: sourceHunt.roots,
                candidates: sourceHunt.candidates.map((c: SourceCandidate) => ({
                  dir: c.dir,
                  kind: c.kind,
                  why: c.why,
                })),
              },
            }
          : {}),
        ...(sourceProject
          ? {
              project: {
                file: "source-project.json",
                components: sourceProject.totals.components,
                pages: sourceProject.totals.pages,
                tokenFiles: sourceProject.tokenFiles,
                withPropsSchema: Object.values(sourceProject.components).filter(
                  (d) => d.propsBlock,
                ).length,
              },
            }
          : {}),
      }),
      loadPlan(runDir),
    );
    const plan = merged.plan;
    savePlan(runDir, plan);

    // The project detail is a separate artifact on purpose. The plan is
    // committed and has to stay small (a real 20-component plan is ~8 KB); a
    // repo's Props blocks and page compositions are orders of magnitude bigger
    // and are regenerable from the source repo. The plan carries the summary
    // and the path.
    if (sourceProject) {
      const projectPath = resolve(runDir, "source-project.json");
      writeFileSync(projectPath, `${JSON.stringify(sourceProject, null, 2)}\n`, "utf8");
      console.log(
        chalk.dim(
          `  source-project.json — ${sourceProject.totals.components} component detail(s), ${sourceProject.totals.pages} CMS page(s), ${sourceProject.tokenFiles.length} token file(s)`,
        ),
      );
    }
    if (merged.carried.length) {
      console.log(
        chalk.gray(`  plan: carried ${merged.carried.length} recorded decision(s) forward`),
      );
    }
    if (merged.folded.length) {
      console.log(
        chalk.yellow(
          `  plan: folded ${merged.folded.length} duplicate row(s) — a source section and its DOM-named twin were one component (${merged.folded.join(", ")}).`,
        ),
      );
    }
    if (merged.keptUncaptured.length) {
      console.log(
        chalk.yellow(
          `  plan: ${merged.keptUncaptured.length} row(s) kept although this capture no longer sees them — ${merged.keptUncaptured.join(", ")}. They carry a decision or were added by hand; the capture owns the captured row set, not rows it cannot see.`,
        ),
      );
    }
    // Source-only components (in code, never seen live) join the bundle as
    // synthetic rows so the exporters + MIGRATION_PROMPT list them for porting.
    bundle.components.push(...syntheticSourceComponents(plan));

    // ── Emit ────────────────────────────────────────────────────────
    if (format === "json" || format === "both") await jsonExporter.export(bundle, runDir);
    if (format === "md" || format === "both") {
      await markdownExporter.export(bundle, runDir);
      await htmlExporter.export(bundle, runDir); // human-friendly visual view
      writeFileSync(
        resolve(runDir, "MIGRATION_PROMPT.md"),
        buildMigrationPrompt(bundle, playbook, {
          playbook: source.playbook,
          notes: sourceInventory.notes,
        }),
        "utf8",
      );
    }
    // Starter theme, declared by the target rather than hardcoded here — that hardcoding is why
    // faststore-next and tanstack-deco silently produced no theme at all (#309).
    const targetTheme = opts.target ? getTargetTheme(opts.target) : null;
    if (targetTheme) {
      writeFileSync(resolve(runDir, targetTheme.filename), targetTheme.build(theme), "utf8");
    }
    // VTEX IO → FastStore component map (when the block tree was read).
    if (bundle.vtex) {
      writeFileSync(
        resolve(runDir, "component-map.json"),
        `${JSON.stringify(bundle.vtex.map, null, 2)}\n`,
        "utf8",
      );
    }

    if (opts.json) {
      console.log(JSON.stringify({ outDir: runDir, componentCount: components.length, bundle }));
      return 0;
    }
    printResults(runDir, bundle);
    if (opts.open && format !== "json") {
      // report.html is fully self-contained (images inlined) — always renders.
      await open(resolve(runDir, "report.html")).catch(() => undefined);
    }
    return 0;
  } finally {
    await browser.close().catch(() => undefined);
  }
}

/** Global cap on content images downloaded across all captured pages. */
const CONTENT_IMAGE_BUDGET = 200;

/**
 * Pages open at once, the one being cut included. On a real store a page took 35 s, 30 of them waiting for it to
 * load and settle, so three are enough to keep the cut busy.
 * ponytail: a constant; size it by `parity capacity` if three tabs are ever too many for a machine.
 */
const PAGES_AHEAD = 3;

interface PartialCapture {
  key: string;
  pages: MigratedPage[];
  components: MigratedComponent[];
  globalRoles: string[];
  blocks: VtexBlock[];
  contentMap: Record<string, string>;
}

/**
 * The menus that sit inside a header, nav or footer already captured on an earlier page. They come in that one's
 * HTML, and every page has them: cut per page they were a new row of the plan on each of 40 templates. Only menus:
 * a "header" detected too wide may hold a page's own sections, and those are never dropped.
 */
export async function menusInChrome(
  page: Page,
  detected: Array<{ role: string; selector: string }>,
  seen: Set<string>,
): Promise<Set<string>> {
  const chrome = detected.filter((c) => isGlobalRole(c.role) && seen.has(c.role)).map((c) => c.selector);
  const menus = detected.filter((c) => !isGlobalRole(c.role) && /menu|nav/i.test(c.role)).map((c) => c.selector);
  if (!chrome.length || !menus.length) return new Set();
  const inside = await page
    .evaluate(
      ([outer, inner]) => {
        const q = (s: string) => {
          try {
            return document.querySelector(s);
          } catch {
            return null;
          }
        };
        const roots = (outer ?? []).map(q);
        return (inner ?? []).filter((s) => {
          const el = q(s);
          return el !== null && roots.some((r) => r !== null && r !== el && r.contains(el));
        });
      },
      [chrome, menus],
    )
    .catch(() => [] as string[]);
  return new Set(inside);
}

async function capturePages(
  browser: Awaited<ReturnType<typeof launchBrowser>>,
  viewport: Viewport,
  resolvedPages: ResolvedPage[],
  theme: ThemeBundle,
  cfg: {
    allowlist: Set<string> | null;
    llm: boolean;
    runDir: string;
    baseUrl: string;
    /** Read the VTEX-IO `window.__RUNTIME__` block tree. Default true (self-gates off VTEX). */
    vtexScrape: boolean;
    auth: { storageState?: string };
    /** Non-primary viewports to re-capture each component at (`--component-viewports`). */
    extraViewports: Viewport[];
    /** Save each component's images next to it (`imageFiles`). */
    downloadComponentAssets: boolean;
    /** The checkpoint after every page: a store of 40 templates takes most of an hour, and a cut lost all of it. */
    partial: { path: string; key: string; resume: boolean };
  },
): Promise<{
  pages: MigratedPage[];
  components: MigratedComponent[];
  vtexBlocks: VtexBlock[] | null;
  contentMap: Record<string, string>;
}> {
  const pages: MigratedPage[] = [];
  const components: MigratedComponent[] = [];
  const seenGlobalRoles = new Set<string>();
  // VTEX block tree + content, merged across ALL captured pages (dedupe by
  // treePath) — so institutional/PLP/PDP content is captured, not just home's.
  const blocksByPath = new Map<string, VtexBlock>();
  const contentMap: Record<string, string> = {};
  const imageBudget = cfg.downloadComponentAssets ? newComponentImageBudget() : null;
  let imageMs = 0;
  let lastFailure: string | undefined;

  const before = cfg.partial.resume ? readJson<PartialCapture>(cfg.partial.path) : null;
  if (before?.key === cfg.partial.key) {
    pages.push(...before.pages);
    components.push(...before.components);
    for (const r of before.globalRoles) seenGlobalRoles.add(r);
    for (const b of before.blocks) blocksByPath.set(b.treePath, b);
    Object.assign(contentMap, before.contentMap);
    console.log(chalk.dim(`  phase 3 components: resuming, ${pages.length} page(s) already captured`));
  }
  const held = new Set(pages.map((p) => p.path));

  /** Open the page, wait for it and name its sections: nine tenths of a page's time, nearly all of it waiting. */
  const prepare = async (target: ResolvedPage) => {
    const ctx = await newContext(browser, { viewport, keepMotion: true, ...cfg.auth });
    const page = await ctx.newPage();
    const fetchImage: FetchBytesOrReason = async (url) => {
      const viaPage = await browserFetchBytes(page, url);
      if (viaPage) return viaPage;
      // CDN images are usually cross-origin without CORS, so the in-page fetch
      // cannot read them. The context's request client has no CORS and sends
      // the same cookies (--storage-state), unlike a bare node fetch.
      try {
        const res = await ctx.request.get(url, { timeout: 15_000 });
        if (!res.ok()) return { error: `HTTP ${res.status()}` };
        return { buf: await res.body(), contentType: res.headers()["content-type"] ?? null };
      } catch (e) {
        return { error: String((e as Error).message ?? e).split("\n")[0]! };
      }
    };
    const close = async () => {
      await page.close().catch(() => undefined);
      await ctx.close().catch(() => undefined);
    };
    let deferral: DeferralReport | undefined;
    try {
      // Before the first byte, so sections the page's own loader swaps in early are labelled too.
      await trackDeferredFromStart(page);
      let response: Awaited<ReturnType<Page["goto"]>>;
      try {
        response = await page.goto(target.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      } catch (e) {
        // One page of the list that does not load must not cost the others; it is said, and is no row of the plan.
        lastFailure = (e as Error).message.split("\n")[0];
        console.warn(chalk.yellow(`  ⚠ ${target.path}: did not load, NOT captured (${lastFailure})`));
        await close();
        return null;
      }
      await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
      // Deferred sections are resolved BEFORE anything is inventoried: an
      // inventory of the first paint lists placeholders and calls it a page.
      deferral = await resolveDeferredContent(page, () =>
        settlePage(page, { fonts: false, layoutStable: false }),
      );
      if (deferral.found > 0) {
        console.log(
          chalk.dim(
            `  ${target.path}: ${deferral.found} deferred placeholder(s) — ${deferral.resolvedByScroll} by scroll, ${deferral.resolvedByFetch} fetched, ${deferral.unresolved.length} unresolved`,
          ),
        );
      }
      if (deferral.unresolved.length > 0) {
        console.warn(
          chalk.yellow(
            `  ⚠ ${target.path}: ${deferral.unresolved.length} deferred section(s) could NOT be resolved — this page's inventory is PARTIAL (${deferral.unresolved.map((u) => `${u.selector}: ${u.reason}`).join("; ")})`,
          ),
        );
      }

      // A page whose platform declares its sections is made of them, each at its own element: the detector guesses
      // components from the HTML and, on a real store, named one header menu nine ways while the product page's
      // gallery and buy button got no row (`declared-plan.ts`). Sections with no element are kept on the page, not
      // captured: there is nothing to cut.
      const declared = await declaredOnPage(page, viewport);
      const visual = declared?.sections.filter(
        (s) => s.selector && !s.kind && (s.box === undefined ? !s.empty : !!s.box),
      );
      const detected = visual?.length
        ? visual.map((s) => ({
            role: s.slot ?? s.name,
            selector: s.selector as string,
            boundingBox: s.box ?? null,
            liveType: s.id,
            nameFrom: "manifest" as const,
          }))
        : await detectComponents(page, { llm: cfg.llm });
      return { page, close, fetchImage, response, deferral, detected, declared: visual?.length ? declared : null };
    } catch (e) {
      await close();
      throw e;
    }
  };

  // The next pages are prepared while this one is cut. The cut itself stays one page at a time and in the list's
  // order: a component's folder is its position, and a global is taken from the first page that has it.
  const todo = resolvedPages.filter((p) => !held.has(p.path));
  const ready: Array<Promise<{ of: Awaited<ReturnType<typeof prepare>> } | { error: unknown }>> = [];
  for (const [i, target] of todo.entries()) {
    while (ready.length < Math.min(i + PAGES_AHEAD, todo.length))
      ready.push(
        prepare(todo[ready.length]!).then(
          (of) => ({ of }),
          (error) => ({ error }),
        ),
      );
    stepProgress({ what: "page", label: target.path, done: resolvedPages.indexOf(target) + 1, total: resolvedPages.length });
    const got = await ready[i]!;
    if ("error" in got) throw got.error;
    if (!got.of) continue;
    const { page, close, fetchImage, response, deferral, declared } = got.of;
    let detected = got.of.detected;
    const pageComponents: MigratedComponent[] = [];
    // Everything captured on THIS page, globals included (they are captured on
    // the first page they appear on, so that is where their variants come from).
    const capturedHere: { migrated: MigratedComponent; componentDir: string }[] = [];
    try {
      const inChrome = await menusInChrome(page, detected, seenGlobalRoles);
      detected = detected.filter((c) => !inChrome.has(c.selector));
      if (cfg.allowlist) detected = detected.filter((c) => matchesAllowlist(c.role, cfg.allowlist!));

      // Collapse structurally-identical repeated components (e.g. a row of
      // shelves) BEFORE the expensive per-component extraction/screenshot.
      const signatures = await structuralSignatures(page, detected.map((d) => d.selector));
      const plan = planComponentDedup(
        detected.map((d, i) => ({ role: d.role, signature: signatures[i] ?? "" })),
      );

      const pageScreenshot = await page
        .screenshot({ fullPage: true, animations: "disabled", timeout: 15_000 })
        .catch(() => undefined);

      // Before the per-component work: capturing interactions opens menus and moves carousels.
      const rendering = await readSectionRendering(page, response, detected.map((d) => d.selector));

      for (const { index, repeated } of plan) {
        const component = detected[index]!;
        const global = isGlobalRole(component.role);
        // Capture each global role once (first page it appears on).
        if (global && seenGlobalRoles.has(component.role)) continue;
        if (global) seenGlobalRoles.add(component.role);

        const idx = components.length + 1; // matches exporter's componentDirName(role, i+1)
        const componentDir = resolve(cfg.runDir, "components", componentDirName(component.role, idx));
        const extracted = await extractComponent(page, component, {
          outDir: componentDir,
          index: idx,
          pageScreenshot,
        });
        const interactions = await captureInteractions(page, component.selector);
        const migrated = toMigratedComponent(
          extracted,
          interactions,
          global ? "global" : "page",
          theme.tokens,
          repeated,
        );
        migrated.rendering = rendering[index];
        if (imageBudget) {
          const t0 = Date.now();
          // `assets.images` flattens every srcset width; re-read per <img> so
          // only the largest width of each picture is fetched.
          const imgs = await page
            .evaluate((sel: string) => {
              const root = document.querySelector(sel);
              return Array.from(root?.querySelectorAll("img") ?? []).map((img) => ({
                src: img.getAttribute("src"),
                srcset: img.getAttribute("srcset"),
              }));
            }, component.selector)
            .catch(() => null);
          const picks = imgs?.map((i) => pickLargestImage(i.src, i.srcset));
          const keep = picks
            ? picks.flatMap((p) => (p.keep ? [p.keep] : []))
            : extracted.assets.images;
          migrated.imageFiles = await downloadComponentImages(
            [...keep, ...extracted.assets.backgroundImages.flatMap(cssUrls)],
            page.url(),
            componentDir,
            cfg.runDir,
            fetchImage,
            imageBudget,
            picks?.flatMap((p) => p.smaller) ?? [],
          );
          imageMs += Date.now() - t0;
        }
        components.push(migrated);
        capturedHere.push({ migrated, componentDir });
        if (!global) pageComponents.push(migrated);
      }
      const captured: MigratedPage = {
        url: target.url,
        path: target.path,
        kind: target.kind,
        components: pageComponents,
        ...(target.kindEvidence ? { kindEvidence: target.kindEvidence } : {}),
        ...(target.template ? { template: target.template } : {}),
        ...(deferral ? { deferral } : {}),
        ...(declared ? { declared: [declared] } : {}),
      };
      pages.push(captured);

      // VTEX IO block tree + content for THIS page (merged across pages).
      const pageBlocks = cfg.vtexScrape ? await readVtexBlockTree(page) : null;
      if (pageBlocks) {
        // The merged tree loses which page a block came from; its root says it (`migrate/vtex/decofile.ts`).
        captured.vtexRoots = [...new Set(pageBlocks.map((b) => rootOf(b.treePath)))];
        const head = await readPageHead(page);
        if (head) captured.head = head;
        const refMap = collectImageRefs(pageBlocks, cfg.baseUrl);
        for (const b of rewriteBlockUrls(pageBlocks, refMap)) {
          if (!blocksByPath.has(b.treePath)) blocksByPath.set(b.treePath, b);
        }
        if (Object.keys(contentMap).length < CONTENT_IMAGE_BUDGET) {
          const stateImages = await readVtexStateImages(page);
          const fetchBytes = async (url: string) =>
            (await browserFetchBytes(page, url)) ?? (await nodeFetchBytes(url));
          const remaining = CONTENT_IMAGE_BUDGET - Object.keys(contentMap).length;
          const absUrls = [...new Set([...Object.values(refMap), ...stateImages])]
            .filter((u) => !(u in contentMap))
            .slice(0, remaining);
          const { map } = await downloadContentImages(absUrls, cfg.runDir, fetchBytes);
          Object.assign(contentMap, map);
        }
      }
    } finally {
      await close();
    }
    if (cfg.extraViewports.length && capturedHere.length) {
      await captureViewportVariants(
        browser,
        target.url,
        cfg.extraViewports,
        capturedHere,
        cfg.runDir,
        cfg.auth,
      );
    }
    const now: PartialCapture = {
      key: cfg.partial.key,
      pages,
      components,
      globalRoles: [...seenGlobalRoles],
      blocks: [...blocksByPath.values()],
      contentMap,
    };
    // Renamed into place: a cut in the middle of the write must leave the checkpoint before it.
    writeFileSync(`${cfg.partial.path}.tmp`, JSON.stringify(now), "utf8");
    renameSync(`${cfg.partial.path}.tmp`, cfg.partial.path);
  }
  if (!pages.length) throw new Error(`no page could be loaded: ${lastFailure}`);
  if (imageBudget) {
    const unsaved = [...imageBudget.byUrl.values()].filter((f) => !f.path).length;
    const failed = unsaved - imageBudget.capped;
    console.log(
      chalk.dim(
        `  phase 3 components: ${imageBudget.files} component image(s) saved (${(imageBudget.bytes / 1024 / 1024).toFixed(1)} MB, ${failed} failed) in ${(imageMs / 1000).toFixed(1)}s`,
      ),
    );
    if (imageBudget.capped)
      console.log(
        chalk.yellow(
          `  ⚠ component images: per-run cap hit (${imageBudget.maxFiles} files / ${Math.round(imageBudget.maxBytes / 1024 / 1024)} MB) — ${imageBudget.capped} URL(s) NOT saved, listed per component in imageFiles[].error`,
        ),
      );
  }
  return {
    pages,
    components,
    // Collapse exact-duplicate blocks (product-summary per product, repeated
    // layout wrappers) — keeps distinct-content blocks, shrinks blocks.json.
    vtexBlocks: blocksByPath.size ? dedupeVtexBlocks([...blocksByPath.values()]) : null,
    contentMap,
  };
}

/**
 * `--component-viewports`: re-open the page at each extra viewport and read
 * every component captured at the primary through the SAME selector — no
 * re-detection, so a variant is always "this component, at that width", never
 * whatever the detector happens to call it there. Only deltas are kept
 * (`viewportDeltas`), so identical HTML costs nothing in the bundle.
 */
export async function captureViewportVariants(
  browser: Awaited<ReturnType<typeof launchBrowser>>,
  url: string,
  extraViewports: Viewport[],
  captured: { migrated: MigratedComponent; componentDir: string }[],
  runDir: string,
  auth: { storageState?: string } = {},
): Promise<void> {
  const perComponent = captured.map(() => [] as ViewportCapture[]);
  for (const vp of extraViewports) {
    let ctx: Awaited<ReturnType<typeof newContext>> | undefined;
    let page: Page | undefined;
    let done = 0;
    try {
      ctx = await newContext(browser, { viewport: vp, ...auth });
      page = await ctx.newPage();
      await trackDeferredFromStart(page);
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
      // Same resolution as the primary pass: the selectors being re-read point
      // into deferred content, which does not exist here until it is resolved.
      const vpPage = page;
      await resolveDeferredContent(vpPage, () =>
        settlePage(vpPage, { fonts: false, layoutStable: false }),
      );
      const pageScreenshot = await page
        .screenshot({ fullPage: true, animations: "disabled", timeout: 15_000 })
        .catch(() => undefined);
      for (const [i, { migrated, componentDir }] of captured.entries()) {
        const art = await captureSectionArtifacts(page, {
          selector: migrated.selector,
          wantHtml: true,
          wantStyles: false,
          wantCssSource: false,
        });
        if (art.html === null) {
          // Only a selector that matched nothing means "not rendered here".
          // Any other null is a read that failed, and calling it absent would
          // turn a capture failure into a fact about the design.
          perComponent[i]!.push(
            art.htmlNoMatch
              ? { viewport: vp, status: "absent" }
              : { viewport: vp, status: "failed", reason: art.htmlError ?? "HTML read failed" },
          );
          done++;
          continue;
        }
        const shot = resolve(componentDir, vp, "screenshot.png");
        mkdirSync(resolve(componentDir, vp), { recursive: true });
        const err = await captureSectionScreenshot(page, migrated.selector, shot, pageScreenshot);
        perComponent[i]!.push({
          viewport: vp,
          status: "ok",
          html: art.html,
          screenshot: !err && existsSync(shot) ? readFileSync(shot) : null,
        });
        done++;
      }
    } catch (err) {
      // One viewport that will not load (timeout, crashed context) must not
      // abort a capture whose primary pass already succeeded. Every component
      // not yet read at this viewport is recorded as failed, never as absent.
      const reason = `${vp} load failed: ${(err as Error).message.split("\n")[0]}`;
      console.warn(chalk.yellow(`  ! --component-viewports: ${url} — ${reason}; skipped`));
      for (let i = done; i < captured.length; i++) {
        perComponent[i]!.push({ viewport: vp, status: "failed", reason });
      }
    } finally {
      await page?.close().catch(() => undefined);
      await ctx?.close().catch(() => undefined);
    }
  }
  for (const [i, { migrated, componentDir }] of captured.entries()) {
    const primaryShot = existsSync(migrated.screenshotPath)
      ? readFileSync(migrated.screenshotPath)
      : null;
    const deltas = viewportDeltas({ html: migrated.html, screenshot: primaryShot }, perComponent[i]!);
    const variants: ComponentViewportVariant[] = [];
    for (const vp of extraViewports) {
      const dir = resolve(componentDir, vp);
      const d = deltas.find((x) => x.viewport === vp);
      // Nothing differs, or nothing was read: no files to keep.
      if (!d || d.absent || d.failed) rmSync(dir, { recursive: true, force: true });
      if (!d) continue;
      if (d.html !== undefined) writeFileSync(resolve(dir, "component.html"), d.html, "utf8");
      if (!d.keepScreenshot) rmSync(resolve(dir, "screenshot.png"), { force: true });
      variants.push({
        viewport: vp,
        ...(d.absent ? { absent: true as const } : {}),
        ...(d.failed ? { failed: d.failed } : {}),
        ...(d.html !== undefined ? { html: d.html } : {}),
        ...(d.keepScreenshot
          ? { screenshotPath: relative(runDir, resolve(dir, "screenshot.png")) }
          : {}),
      });
    }
    if (variants.length) migrated.viewportVariants = variants;
  }
}

export async function resolvePages(
  page: Page,
  baseUrl: string,
  tokens: string[],
  homeHtml: string,
  platform: Platform,
  profile: SiteProfile,
  profileEvidence: string,
): Promise<{ pages: ResolvedPage[]; auto: NonNullable<PlanDiscovery["autoPages"]> }> {
  const out: ResolvedPage[] = [];
  const auto: NonNullable<PlanDiscovery["autoPages"]> = {};
  const origin = new URL(baseUrl).origin;
  const notFound = (token: string, tried: string[], reason: string) => {
    auto.notFound = [...(auto.notFound ?? []), { token, tried, reason }];
    console.warn(
      chalk.yellow(`  ⚠ ${token}: ${reason}${tried.length ? ` (tried ${tried.join(", ")})` : ""}`),
    );
  };
  // An auto-detected URL becomes a page row only if it is a real, same-origin path that answers
  // 2xx. `browserFetchText` returns null for non-2xx.
  const usable = async (url: string): Promise<string | null> =>
    autoUrlRejection(url, origin) ??
    ((await browserFetchText(page, url)) === null ? "did not answer 2xx" : null);
  const withKind = (path: string, url: string): ResolvedPage => {
    const d = decidePageKind(pathOf(url), profile, profileEvidence);
    return { path, url, kind: d.kind, kindEvidence: d.evidence };
  };
  // On a content site there is no category or product page to detect: skip both, and say so.
  const autoTokens = tokens.filter((t) => t === "category-auto" || t === "pdp-auto");
  const skipAuto = profile === "content" && autoTokens.length > 0;
  if (skipAuto) {
    auto.skipped = {
      tokens: [...new Set(autoTokens)],
      reason: `site profile is content (${profileEvidence}); there is no category or product page to auto-detect`,
    };
    console.log(chalk.dim(`  ${auto.skipped.tokens.join(", ")}: skipped — ${auto.skipped.reason}`));
  }

  // PLP comes from the home HTML we already loaded via the browser — no fetch.
  const plpCandidate = skipAuto ? null : pickPlpFromHomeHtml(homeHtml, baseUrl);
  let plp: string | null = null;
  let plpTried: string[] = [];
  if (plpCandidate) {
    plpTried = [plpCandidate];
    const why = await usable(plpCandidate);
    if (why === null) plp = plpCandidate;
    else plpTried = [`${plpCandidate} (${why})`];
  }

  for (const token of tokens) {
    if (token === "category-auto") {
      if (skipAuto) continue;
      // Hard-coded "plp" here used to label whatever the home linked to as a
      // storefront category, on a blog as much as on a store.
      if (plp) out.push(withKind(token, plp));
      else notFound(token, plpTried, "no valid category page found on the home page");
      continue;
    }
    if (token === "pdp-auto") {
      if (skipAuto) continue;
      if (!plp) {
        notFound(token, [], "no category page to derive a product page from");
        continue;
      }
      // Navigate + read the RENDERED PLP DOM (client-rendered product grids
      // aren't in the raw HTML), then pick the first product link.
      let html: string | null = null;
      try {
        await page.goto(plp, { waitUntil: "domcontentloaded", timeout: 30_000 });
        await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
        html = await page.content();
      } catch {
        html = await browserFetchText(page, plp);
      }
      const pdp = html ? firstProductHref(html, plp, platform) : null;
      const why = pdp ? await usable(pdp) : "no product link on the category page";
      if (pdp && why === null)
        out.push({
          path: token,
          url: pdp,
          kind: "pdp",
          kindEvidence: "first product link on the PLP found by pdp-auto",
        });
      else notFound(token, pdp ? [`${pdp} (${why})`] : [plp], why ?? "no product found");
      continue;
    }
    try {
      const url = new URL(token, baseUrl).toString();
      out.push(withKind(token, url));
    } catch {
      /* skip unparseable literal */
    }
  }
  return { pages: out, auto };
}

/** Whether a cached cut holds every page asked for. */
function holdsPages(cut: Array<{ path: string }>, asked: string[]): boolean {
  const have = new Set(cut.map((p) => p.path));
  return asked.every((p) => have.has(p));
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname.replace(/\/+$/, "") || "/";
  } catch {
    return url;
  }
}

/** Fetch + parse sitemap.xml through the browser (follows one index level). */
async function discoverSitemapUrls(page: Page, baseUrl: string): Promise<string[]> {
  try {
    const origin = new URL(baseUrl).origin;
    const rootXml = await browserFetchText(page, `${origin}/sitemap.xml`);
    if (!rootXml) return [];
    const root = parseSitemap(rootXml);
    if (!root.isIndex) return root.urls;
    // Sitemap index — fetch a few children and flatten.
    const urls: string[] = [];
    for (const child of root.childSitemaps.slice(0, 5)) {
      const xml = await browserFetchText(page, child);
      if (xml) urls.push(...parseSitemap(xml).urls);
      if (urls.length >= 500) break;
    }
    return urls;
  } catch {
    return [];
  }
}

/** Default extra pages sampled from the sitemap (incl. institutional = "other"). */
const DEFAULT_SAMPLE = "plp=2,pdp=2,other=3,search=1";
/** Hard cap on total captured pages, to keep runs bounded. */
const MAX_PAGES = 15;
/** URL patterns for real institutional pages (vs deep categories that also → "other"). */
const INSTITUTIONAL_URL =
  /(sobre|about|institucional|quem-somos|contato|contact|ajuda|help|faq|blog|trabalhe|careers|carreiras|politica|policy|privacidade|privacy|termos|terms|troca|devolu|garantia|warranty|lojas|stores|imprensa|press|sustentab|acessibilidade|cookies)/i;

/** Parse a `--sample` spec ("plp=2,other=3") into a per-kind count map. */
export function parseSample(spec: string | undefined): Partial<Record<PageKind, number>> {
  const out: Partial<Record<PageKind, number>> = {};
  for (const part of (spec ?? DEFAULT_SAMPLE).split(",")) {
    const [k, n] = part.split("=").map((s) => s.trim());
    const count = Number.parseInt(n ?? "", 10);
    if (k && Number.isFinite(count) && count > 0) out[k as PageKind] = count;
  }
  return out;
}

/** Pick `count` items spread evenly across the list (variety, not first-N cluster). */
export function pickSpread<T>(items: T[], count: number): T[] {
  if (items.length <= count) return items;
  const step = items.length / count;
  const out: T[] = [];
  for (let i = 0; i < count; i++) out.push(items[Math.floor(i * step)]!);
  return out;
}

/**
 * Sample additional pages per kind from the classified sitemap — home + a few
 * PLPs/PDPs + a search page + institutional ("other") pages — skipping any URL
 * already resolved. This is what captures the institutional pages you'll need
 * to rebuild.
 */
export function sampleFromSitemap(
  classified: { url: string; kind: PageKind }[],
  spec: Partial<Record<PageKind, number>>,
  existing: ResolvedPage[],
): ResolvedPage[] {
  const seen = new Set(existing.map((p) => p.url));
  const byKind = new Map<PageKind, string[]>();
  for (const c of classified) {
    if (c.kind === "home" || seen.has(c.url)) continue;
    const list = byKind.get(c.kind) ?? [];
    list.push(c.url);
    byKind.set(c.kind, list);
  }
  // Within "other", prefer real institutional pages (about/contact/policies/…)
  // over deep-category pages that also fall through to "other".
  const other = byKind.get("other");
  if (other) {
    const inst = other.filter((u) => INSTITUTIONAL_URL.test(u));
    byKind.set("other", [...inst, ...other.filter((u) => !INSTITUTIONAL_URL.test(u))]);
  }

  const out: ResolvedPage[] = [];
  for (const [kind, count] of Object.entries(spec) as [PageKind, number][]) {
    // "other" is ordered institutional-first — take the head, don't spread.
    const source = byKind.get(kind) ?? [];
    const chosen = kind === "other" ? source.slice(0, count) : pickSpread(source, count);
    for (const url of chosen) {
      if (seen.has(url)) continue;
      seen.add(url);
      let path = url;
      try {
        path = new URL(url).pathname;
      } catch {
        /* keep url */
      }
      out.push({ path, url, kind });
    }
  }
  return out;
}

function kindOf(url: string): PageKind {
  try {
    return classifyPath(new URL(url).pathname);
  } catch {
    return "other";
  }
}

function printResults(runDir: string, bundle: MigrationBundle): void {
  console.log(chalk.bold("\n  parity migrate"));
  console.log(chalk.dim(`  url:      ${bundle.url}`));
  console.log(chalk.dim(`  platform: ${bundle.platform}${bundle.target ? ` → ${bundle.target}` : ""}`));
  console.log(chalk.dim(`  viewports:${(bundle.viewports ?? [bundle.viewport]).join(", ")}`));
  console.log(chalk.dim(`  theme:    primary=${bundle.theme.colors.primary ?? "—"} text=${bundle.theme.colors.text ?? "—"}`));
  console.log(chalk.dim(`  assets:   logo=${bundle.assets.logo ? "✓" : "✗"} favicon=${bundle.assets.favicon ? "✓" : "✗"} icons=${bundle.assets.icons.length} fonts=${bundle.assets.fontFiles.length}`));
  if (bundle.vtex) {
    const mapped = bundle.vtex.map.filter((m) => m.strategy === "mapped").length;
    const withContent = bundle.vtex.blocks.filter((x) => x.props).length;
    const contentImgs = countContentImages(bundle.vtex.blocks);
    console.log(
      chalk.dim(`  vtex io:  ${bundle.vtex.blocks.length} blocks (${withContent} with CMS content, ${contentImgs} content images local) · ${mapped}/${bundle.vtex.map.length} mapped`),
    );
  }
  console.log(chalk.dim(`  pages:    ${bundle.pages.map((p) => p.kind).join(", ") || "—"}`));
  if (bundle.discovery)
    console.log(
      chalk.dim(
        `  found by: ${bundle.discovery.pages}${bundle.discovery.siteProfile ? ` · profile ${bundle.discovery.siteProfile}` : ""}`,
      ),
    );
  const partial = bundle.pages.filter((p) => p.deferral && !p.deferral.complete);
  if (partial.length)
    console.log(
      chalk.yellow(
        `  ⚠ PARTIAL inventory on ${partial.length} page(s): ${partial.map((p) => `${p.path} (${p.deferral!.unresolved.length} unresolved)`).join(", ")} — see migration-plan.json pages[].deferral`,
      ),
    );
  console.log(chalk.dim(`  out:      ${runDir}`));
  console.log("");
  console.log(chalk.bold(`  ${bundle.components.length} component(s):`));
  for (const c of bundle.components) {
    console.log(`    ${chalk.cyan(`${c.scope}/${c.role}`.padEnd(28))} ${chalk.dim(`${c.tailwind.length} tw · ${c.interactions.length} interactions`)}`);
  }
  console.log("");
}

function readJson<T>(path: string): T | null {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as T;
  } catch {
    return null;
  }
}

function parseAllowlist(spec?: string): Set<string> | null {
  if (!spec || spec.trim().length === 0) return null;
  const set = new Set(
    spec
      .split(",")
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
  );
  return set.size > 0 ? set : null;
}

function matchesAllowlist(role: string, allowlist: Set<string>): boolean {
  const lower = role.toLowerCase();
  if (allowlist.has(lower)) return true;
  for (const name of allowlist) {
    if (lower.startsWith(`${name}-`)) return true;
  }
  return false;
}

function normalizeFormat(raw: string): "md" | "json" | "both" | null {
  if (raw === "md" || raw === "json" || raw === "both") return raw;
  return null;
}

function safeHost(url: string): string {
  try {
    return new URL(url).host || "site";
  } catch {
    return "site";
  }
}

function isValidUrl(s: string): boolean {
  try {
    new URL(s);
    return true;
  } catch {
    return false;
  }
}

