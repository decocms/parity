import { copyFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import chalk from "chalk";
import type { Browser } from "playwright";
import { buildMigrationPlan, loadPlan, mergePlanDecisions, savePlan } from "../migrate/plan.ts";
import { figma, isScreen } from "../migrate/sources/figma.ts";
import type { MigrationBundle } from "../types/migrate.ts";
import { type ApproveResult, approve } from "../design/approve.ts";
import { collectIcons } from "../design/assets/icons.ts";
import {
  bakeImage,
  collectImages,
  decodeImage,
  drawRect,
  encodePng,
} from "../design/assets/images.ts";
import { buildFont, listFonts } from "../design/assets/fonts.ts";
import { LocalDesign, openLocal } from "../design/local.ts";
import { type DesignProvider, type DesignSource, openDesign } from "../design/provider.ts";
import { flattenPng } from "../design/png.ts";
import { McpHttpClient, publishFig, remoteConfig } from "../design/remote.ts";
import { openFigBlob } from "../design/fig/zip.ts";
import { framesOf, gid, kidsOf, pagesOf, walk } from "../design/fig/scene.ts";

/** `parity design …` — see docs/design.md. Every handler returns the process exit code. */

export interface DesignSourceOptions {
  /** The `.parity` directory holding design/source.fig. Default `.parity`. */
  dir?: string;
  /** A .fig path (local) or a hosted file id (`--remote`). */
  file?: string;
  remote?: boolean;
  json?: boolean;
}

const figPath = (o: DesignSourceOptions) =>
  resolve(o.file ?? join(o.dir ?? ".parity", "design", "source.fig"));

/** `--remote` (or PARITY_DESIGN_REMOTE=1) reads the hosted file `--file` / PARITY_FIGMA_FILE names. */
function sourceOf(o: DesignSourceOptions): DesignSource {
  if (o.remote || process.env.PARITY_DESIGN_REMOTE === "1") {
    const fileId = o.file ?? process.env.PARITY_FIGMA_FILE;
    if (!fileId)
      throw new Error("--remote needs the hosted file id: --file <id> or PARITY_FIGMA_FILE");
    return { remote: { fileId } };
  }
  const path = figPath(o);
  if (!existsSync(path))
    throw new Error(
      `no design at ${path} — run \`parity design import <file.fig>\` or pass --file`,
    );
  return { local: path };
}

async function withProvider(
  o: DesignSourceOptions,
  run: (p: DesignProvider) => Promise<number>,
): Promise<number> {
  try {
    return await run(await openDesign(sourceOf(o)));
  } catch (e) {
    console.error(chalk.red((e as Error).message));
    return 1;
  }
}

const out = (o: DesignSourceOptions, data: unknown, text: () => string) =>
  console.log(o.json ? JSON.stringify(data, null, 2) : text());

export async function designImportCommand(
  file: string,
  opts: DesignSourceOptions & { remotePublish?: boolean },
): Promise<number> {
  try {
    const src = resolve(file);
    const design = await openLocal(src); // validates: throws on anything that is not a .fig
    const pages = await design.pages();
    const frames = pages.reduce((n, p) => n + p.frames.length, 0);
    // An empty file "imported" fine would read as a success and fail later, far from the cause.
    if (pages.length === 0 || frames === 0) {
      console.error(
        chalk.red(
          `${basename(src)} has ${pages.length} pages and ${frames} frames — nothing to import`,
        ),
      );
      return 1;
    }
    const dir = join(resolve(opts.dir ?? ".parity"), "design");
    mkdirSync(dir, { recursive: true });
    const dest = join(dir, "source.fig");
    if (resolve(dest) !== src) copyFileSync(src, dest);
    const byId = design.scene.byId;
    const components = [...byId.values()]
      .filter((n) => n.type === "SYMBOL" && n.name)
      .map((n) => {
        const parent = n.parentIndex?.guid ? byId.get(gid(n.parentIndex.guid)) : undefined;
        return {
          id: gid(n.guid),
          name: n.name as string,
          width: n.size?.x,
          height: n.size?.y,
          // A variant is named `Prop=Value, …` and lives under its component set: the set is
          // the unit a migration ports, the variants are its states.
          ...(parent?.name && String(n.name).includes("=") ? { set: parent.name as string } : {}),
        };
      });
    // What each frame is made of, by instance layer name: the adapter's page composition. Read
    // here, once, so the adapter stays a cheap sync read of index.json.
    const instances: Record<string, string[]> = {};
    for (const p of pagesOf(design.scene))
      for (const f of framesOf(design.scene, p))
        instances[gid(f.guid)] = [
          ...new Set(
            [...walk(design.scene, f)].filter((n) => n.type === "INSTANCE" && n.name).map((n) => n.name as string),
          ),
        ];
    const tokens = await design.tokens();
    const index = {
      source: "source.fig",
      importedAt: new Date().toISOString(),
      pages,
      components,
      instances,
      tokens: { styles: tokens.styles.length, variables: tokens.variables.length },
    };
    writeFileSync(join(dir, "index.json"), `${JSON.stringify(index, null, 2)}\n`);
    let published = "";
    if (opts.remotePublish) {
      const { url, token } = remoteConfig();
      const r = await publishFig(
        new McpHttpClient(url, token),
        await openFigBlob(dest),
        basename(src),
      );
      published = ` · published as ${r.fileId} (${r.images} images${r.skippedImages.length ? `, ${r.skippedImages.length} skipped as too large` : ""})`;
    }
    console.log(
      `${chalk.green("imported")} ${dest} — ${pages.length} pages, ${frames} frames, ${components.length} components${published}`,
    );
    return 0;
  } catch (e) {
    console.error(chalk.red((e as Error).message));
    return 1;
  }
}

export const designPagesCommand = (o: DesignSourceOptions) =>
  withProvider(o, async (p) => {
    const pages = await p.pages();
    out(o, pages, () =>
      pages
        .map(
          (pg) =>
            `${pg.id}  ${pg.name}\n${pg.frames
              .map(
                (f) =>
                  `  ${f.id}  ${f.type}  ${f.name}${f.width ? `  ${f.width}x${f.height}` : ""}`,
              )
              .join("\n")}`,
        )
        .join("\n"),
    );
    return 0;
  });

export const designInspectCommand = (node: string, o: DesignSourceOptions) =>
  withProvider(o, async (p) => {
    if (!p.inspect) {
      console.error(
        chalk.red("inspect needs a local .fig — the hosted server has no resolved-tree tool"),
      );
      return 1;
    }
    const text = await p.inspect(node);
    out(o, { node, lines: text.split("\n") }, () => text);
    return 0;
  });

export const designSearchCommand = (
  query: string,
  o: DesignSourceOptions & { type?: string; under?: string },
) =>
  withProvider(o, async (p) => {
    const hits = await p.search({ query, type: o.type, under: o.under });
    out(o, hits, () =>
      hits.length
        ? hits
            .map((h) => `${h.id}  ${h.type}  ${h.name ?? ""}${h.text ? `  "${h.text}"` : ""}`)
            .join("\n")
        : "no matches",
    );
    return 0;
  });

export const designTokensCommand = (o: DesignSourceOptions) =>
  withProvider(o, async (p) => {
    const t = await p.tokens();
    out(o, t, () =>
      [
        `${t.styles.length} styles`,
        ...t.styles.map((s) => `  ${s.styleType}  ${s.name}  ${JSON.stringify(s.value)}`),
        `${t.variables.length} variables`,
        ...t.variables.map((v) => `  ${v.type ?? ""}  ${v.name}  ${JSON.stringify(v.value)}`),
      ].join("\n"),
    );
    return 0;
  });

export const designRenderCommand = (
  node: string,
  o: DesignSourceOptions & { layer?: string; scale?: string; out?: string; area?: string },
) =>
  withProvider(o, async (p) => {
    const scale = o.scale ? Number(o.scale) : 2;
    if (!(scale > 0)) {
      console.error(chalk.red(`invalid --scale: ${o.scale}`));
      return 1;
    }
    const area = o.area === "box" ? "box" : "drawn";
    const r = await p.render(node, { scale, layer: o.layer, area });
    const dest = resolve(o.out ?? join("parity-output", "design", `${node.replace(":", "-")}.png`));
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, r.png);
    console.log(`${dest}  ${r.width}x${r.height}px @${r.scale}x`);
    return 0;
  });

export async function designAssetsCommand(
  o: DesignSourceOptions & { out?: string; node?: string; only?: string; scale?: string },
): Promise<number> {
  return withProvider(o, async (p) => {
    if (!(p instanceof LocalDesign)) {
      console.error(chalk.red("assets needs a local .fig (images are read from its zip)"));
      return 1;
    }
    const dir = resolve(o.out ?? join("parity-output", "design", "assets"));
    const only = new Set((o.only ?? "icons,images,fonts").split(",").map((s) => s.trim()));
    const scale = o.scale ? Number(o.scale) : 2;
    const roots = o.node
      ? [o.node]
      : pagesOf(p.scene).flatMap((pg) =>
          kidsOf(p.scene, pg).map((f) => `${f.guid.sessionID}:${f.guid.localID}`),
        );
    const counts = { icons: 0, images: 0, fonts: 0, skipped: [] as string[] };

    if (only.has("icons")) {
      mkdirSync(join(dir, "icons"), { recursive: true });
      const seen = new Set<string>();
      // Names are deduped against THIS run only, so a rerun overwrites `logo.svg` instead of
      // writing `logo-2.svg` next to it (the files on disk are the previous run's, not a clash).
      const used = new Set<string>();
      for (const id of roots)
        for (const icon of collectIcons(p.scene, id)) {
          if (seen.has(icon.svg)) continue; // the same glyph used on many frames
          seen.add(icon.svg);
          let name = icon.name;
          for (let i = 2; used.has(name); i++) name = `${icon.name}-${i}`;
          used.add(name);
          writeFileSync(join(dir, "icons", `${name}.svg`), icon.svg);
          counts.icons++;
        }
      // Only what parity wrote is ever deleted: `icons/manifest.json` records each run's names per
      // scope (`--node` id, or `*` for the whole file). An icon the PREVIOUS run of this scope wrote
      // and this run did not is stale (removed from the design, an old `-2`) unless another scope
      // still lists it. Anything else in the folder (`--out public`) is the site's, never touched.
      const manifestPath = join(dir, "icons", "manifest.json");
      let manifest: Record<string, string[]> = {};
      try {
        const prev = JSON.parse(readFileSync(manifestPath, "utf8"));
        manifest = Array.isArray(prev) ? { "*": prev } : prev;
      } catch {
        /* first run, or not ours: delete nothing */
      }
      const scope = o.node ?? "*";
      const elsewhere = new Set(Object.entries(manifest).flatMap(([k, v]) => (k === scope ? [] : v)));
      for (const name of manifest[scope] ?? [])
        if (!used.has(name) && !elsewhere.has(name) && existsSync(join(dir, "icons", `${name}.svg`)))
          unlinkSync(join(dir, "icons", `${name}.svg`));
      manifest[scope] = [...used].sort();
      writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
    }
    if (only.has("images")) {
      mkdirSync(join(dir, "img"), { recursive: true });
      const done = new Set<string>();
      for (const id of roots)
        for (const use of collectImages(p.scene, id)) {
          if (done.has(use.name)) continue;
          done.add(use.name);
          const bytes = await p.image(use.hash);
          try {
            if (!bytes) throw new Error("not in the .fig zip");
            const src = decodeImage(bytes);
            const draw = drawRect(use.paint, use.ew, use.eh, src.width, src.height);
            if (!draw) throw new Error("tiled or rotated fill");
            writeFileSync(
              join(dir, "img", `${use.name}.png`),
              encodePng(bakeImage(src, use.ew, use.eh, draw, scale).image),
            );
            counts.images++;
          } catch (e) {
            counts.skipped.push(`${use.name}: ${(e as Error).message}`);
          }
        }
    }
    if (only.has("fonts")) {
      mkdirSync(join(dir, "fonts"), { recursive: true });
      for (const f of listFonts(p.scene)) {
        try {
          const b = buildFont(p.scene, {
            postscript: f.postscript,
            family: f.family ?? f.postscript,
          });
          writeFileSync(join(dir, "fonts", `${f.postscript}.otf`), b.otf);
          counts.fonts++;
        } catch (e) {
          counts.skipped.push(`${f.postscript}: ${(e as Error).message}`);
        }
      }
    }
    out(o, { dir, ...counts }, () =>
      [
        `${dir}: ${counts.icons} icons, ${counts.images} images, ${counts.fonts} fonts`,
        ...counts.skipped.map((s) => chalk.yellow(`  skipped ${s}`)),
      ].join("\n"),
    );
    // Nothing exported is not a success: the caller asked for assets and got none.
    return counts.icons + counts.images + counts.fonts === 0 ? 2 : 0;
  });
}

export interface DesignDiffOptions extends DesignSourceOptions {
  frame: string;
  cand: string;
  selector?: string;
  /** `WxH` CSS px. Default: the frame's own size. */
  viewport?: string;
  scale?: string;
  wait?: string;
  outDir?: string;
}

export type CandidateCapture = (a: {
  url: string;
  width: number;
  height: number;
  scale: number;
  selector?: string;
  waitMs: number;
  outPath: string;
  /** A browser the caller keeps open across captures (`plan audit`); absent = launch and close one. */
  browser?: Browser;
  /** Without a selector: the area of the full-page screenshot kept (a frame taller than the viewport). Default the viewport. */
  clip?: { width: number; height: number };
  /** Filled by the capture: the colour behind the element (see `effectiveBackground`). */
  meta?: { background?: [number, number, number] };
}) => Promise<string | null>;

/**
 * The colour that shows through a transparent element: the first ancestor (the page for a whole-frame
 * capture) with a non-transparent `background-color`, white when none has one. Runs in the page.
 * ponytail: a background IMAGE or a translucent colour is read as its colour only; compose the
 * ancestors' paint if a gradient behind a transparent component bites.
 */
function effectiveBackground(selector: string | null): [number, number, number] {
  let el: Element | null = selector ? (document.querySelector(selector)?.parentElement ?? null) : document.body;
  for (; el; el = el.parentElement) {
    const m = /rgba?\(([^)]*)\)/.exec(getComputedStyle(el).backgroundColor);
    const [r = 0, g = 0, b = 0, a = 1] = (m?.[1] ?? "").split(/[\s,/]+/).filter(Boolean).map(Number);
    if (m && a > 0) return [r, g, b];
  }
  return [255, 255, 255];
}

/**
 * The device preset (UA, `isMobile`, touch) a candidate is opened with. A phone-width design must be
 * served the phone layout: a storefront that picks the device from the UA on the server would
 * otherwise send desktop markup into a 390px window, a render-strategy difference read as a defect.
 */
export const candidatePreset = (width: number): "mobile" | "desktop" => (width < 768 ? "mobile" : "desktop");

/**
 * The viewport the candidate PAGE opens at for a design node: the screen the node is drawn on, never
 * the node's own box. A 300x420 card opened in a 300x420 window gets the site's mobile layout and a
 * 420px `100vh` — a render-strategy difference reported as a defect. The width is the frame's when
 * the frame is screen-wide (the same widths the figma source reads as screens); a component on a
 * library page has no screen, so it is measured at desktop. The height is a screen's, not the
 * frame's: a full-page frame is thousands of px tall and would make `100vh` that tall too.
 * ponytail: phone-or-desktop heights only; read the frame's device preset if a tablet design bites.
 */
export function designViewport(frame: { width?: number } | null | undefined): { width: number; height: number } {
  const w = frame?.width;
  if (!isScreen(w)) return { width: 1440, height: 900 };
  return { width: Math.round(w as number), height: candidatePreset(w as number) === "mobile" ? 812 : 900 };
}

/** Playwright capture of the candidate at the frame's size and device pixel ratio. */
export const captureCandidate: CandidateCapture = async (a) => {
  const { launchBrowser, newContext } = await import("../engine/browser.ts");
  const { settlePage } = await import("../engine/collect.ts");
  const { captureSectionScreenshot } = await import("../engine/section-capture.ts");
  const browser = a.browser ?? (await launchBrowser({ headless: true }));
  // Closing the context is enough on a shared browser; an owned one is closed whole below.
  let ctx: Awaited<ReturnType<typeof newContext>> | undefined;
  try {
    ctx = await newContext(browser, {
      viewport: candidatePreset(a.width),
      viewportSize: { width: a.width, height: a.height },
      // The design renders at `scale`; the candidate must be rasterised at the same ratio or
      // every edge differs by construction.
      deviceScaleFactor: a.scale,
      hideScrollbars: true,
    });
    const page = await ctx.newPage();
    await page.goto(a.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
    await settlePage(page, { waitMs: a.waitMs, dismissCookies: true, scroll: true });
    if (a.meta)
      a.meta.background = await page
        .evaluate(effectiveBackground, a.selector ?? null)
        .catch((): [number, number, number] => [255, 255, 255]);
    if (a.selector) return await captureSectionScreenshot(page, a.selector, a.outPath);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({
      path: a.outPath,
      fullPage: true,
      clip: { x: 0, y: 0, width: a.clip?.width ?? a.width, height: a.clip?.height ?? a.height },
      animations: "disabled",
    });
    return null;
  } catch (e) {
    return (e as Error).message;
  } finally {
    await ctx?.close().catch(() => undefined);
    if (!a.browser) await browser.close().catch(() => undefined);
  }
};

const EXIT = { identical: 0, differs: 1, inconclusive: 2 } as const;

/** Judges two PNGs and writes the artifacts; the exit code is the verdict. */
export function judgeAndWrite(
  design: Uint8Array,
  cand: Uint8Array,
  outDir: string,
  json: boolean | undefined,
): number {
  mkdirSync(outDir, { recursive: true });
  writeFileSync(join(outDir, "design.png"), design);
  writeFileSync(join(outDir, "cand.png"), cand);
  const r: ApproveResult = approve(design, cand);
  if (r.heatmap) writeFileSync(join(outDir, "approve.png"), r.heatmap);
  const { heatmap: _h, ...summary } = r;
  writeFileSync(join(outDir, "result.json"), `${JSON.stringify(summary, null, 2)}\n`);
  if (json) console.log(JSON.stringify({ ...summary, outDir }));
  else {
    const colour =
      r.verdict === "identical" ? chalk.green : r.verdict === "differs" ? chalk.red : chalk.yellow;
    console.log(
      colour(
        r.verdict === "inconclusive"
          ? `inconclusive — ${r.reason}`
          : `${r.verdict} — ${r.real} real error px of ${r.compared} compared (${r.pct.toFixed(3)}%), ${r.edge} antialiasing edge px accepted`,
      ),
    );
    console.log(`artifacts: ${outDir}`);
  }
  return EXIT[r.verdict];
}

export async function designDiffCommand(
  o: DesignDiffOptions,
  deps: { capture?: CandidateCapture } = {},
): Promise<number> {
  try {
    const p = await openDesign(sourceOf(o));
    const scale = o.scale ? Number(o.scale) : 2;
    if (!(scale > 0)) throw new Error(`invalid --scale: ${o.scale}`);
    const design = await p.render(o.frame, { scale });
    const vp = o.viewport ? /^(\d+)x(\d+)$/.exec(o.viewport) : null;
    if (o.viewport && !vp)
      throw new Error(`invalid --viewport: ${o.viewport} (use <width>x<height>)`);
    // What the picture lacks is not the candidate's defect: say what, and judge nothing.
    if (design.missing?.length) {
      console.error(chalk.yellow(`inconclusive — the design render is incomplete: ${design.missing.join("; ")}`));
      return 2;
    }
    const frame = { width: Math.round(design.width / scale), height: Math.round(design.height / scale) };
    // A screen's viewport, not the frame's full height: a 1440x5000 frame opened in a 5000px window
    // makes every `100vh` 5000px. The full page is then cropped to the frame's size.
    const screen = designViewport(frame);
    const width = vp ? Number(vp[1]) : screen.width;
    const height = vp ? Number(vp[2]) : screen.height;
    const outDir = resolve(o.outDir ?? join("parity-output", "design", o.frame.replace(":", "-")));
    mkdirSync(outDir, { recursive: true });
    const candPath = join(outDir, "cand.png");
    const meta: { background?: [number, number, number] } = {};
    const err = await (deps.capture ?? captureCandidate)({
      url: o.cand,
      width,
      height,
      scale,
      selector: o.selector,
      waitMs: o.wait ? Number(o.wait) : 0,
      outPath: candPath,
      clip: frame,
      meta,
    });
    if (err || !existsSync(candPath)) {
      // No candidate picture means nothing was compared: say so, never "identical".
      console.error(
        chalk.yellow(`inconclusive — candidate capture failed: ${err ?? "no screenshot written"}`),
      );
      return 2;
    }
    return judgeAndWrite(flattenPng(design.png, meta.background ?? [255, 255, 255]), readFileSync(candPath), outDir, o.json);
  } catch (e) {
    console.error(chalk.red((e as Error).message));
    return 1;
  }
}

/**
 * `parity design plan` — the migration plan for a design source. `parity migrate` captures a live
 * URL, and a new site from a design has none: this builds the same `migration-plan.json` from the
 * `figma` source adapter (components, frames as pages with the components they instantiate), so
 * the rest of the pipeline (set-status, audit, triage) reads one contract. Decisions already in an
 * existing plan carry over, like `plan merge`.
 */
export function designPlanCommand(o: { dir?: string; target?: string }): number {
  try {
    const dir = resolve(o.dir ?? ".parity");
    if (!figma.detect(dir))
      throw new Error(`no design under ${dir} — run \`parity design import <file.fig>\` first`);
    const inventory = figma.inventory(dir);
    const project = (figma.readProject as NonNullable<typeof figma.readProject>)(dir, inventory.components);
    if (project.pages.length === 0)
      throw new Error("the design has no frames that read as pages — nothing to plan");
    const bundle = {
      url: "",
      timestamp: new Date().toISOString(),
      viewport: "",
      ...(o.target ? { target: o.target } : {}),
      pages: project.pages.map((p) => ({
        url: "",
        path: p.path,
        kind: p.path === "/" ? "home" : "other",
        components: p.sections.map((x) => ({ role: x.type, nameFrom: "manifest", scope: "page" })),
      })),
      components: [],
    } as unknown as MigrationBundle;
    const fresh = buildMigrationPlan({
      bundle,
      source: { kind: figma.kind, label: figma.label, dir: null },
      inventory,
    });
    const prev = loadPlan(dir);
    const plan = mergePlanDecisions(fresh, prev).plan;
    savePlan(dir, plan);
    writeFileSync(join(dir, "source-project.json"), `${JSON.stringify(project, null, 2)}\n`);
    console.log(
      `${chalk.green("planned")} ${plan.components.length} components, ${plan.pages.length} pages → ${join(dir, "migration-plan.json")}`,
    );
    return 0;
  } catch (e) {
    console.error(chalk.red((e as Error).message));
    return 1;
  }
}
