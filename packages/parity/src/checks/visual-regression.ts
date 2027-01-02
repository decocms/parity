import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";
import {
  type CaptureResult,
  type HeatmapSide,
  type HeatmapViewportResult,
  artifactPaths,
  explainHotspots,
  judgePair,
} from "../commands/heatmap.ts";
import { hashSelector } from "../commands/section.ts";
import { snapshotDom } from "../diff/dom.ts";
import { matchExpectedDivergence, partitionExpectedSections } from "../diff/expected-divergence.ts";
import { analyzeHeatmapRegions } from "../diff/heatmap-regions.ts";
import { catalogsDiverge } from "../diff/page-inventory.ts";
import { type HotspotFinding, isSubpixelGeometry } from "../diff/hotspot-findings.ts";
import type {
  CheckResult,
  Issue,
  Severity,
  VisualDiffPage,
  VisualDiffSummary,
  VisualFinding,
} from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { isUncaptured } from "./lib/captured.ts";
import { pairCaptures } from "./lib/pairing.ts";
import { unitCounts } from "./lib/counts.ts";
import { STACK_CAUSES, provesDecoTanstack } from "./lib/stack-causes.ts";
import { UNBOUNDED_NOTE, pairIsUnbounded } from "./lib/unbounded.ts";
import { TOLERANCES } from "./tolerances.ts";

/**
 * `run`'s visual module, on the `parity heatmap` engine.
 *
 * This used to hand each screenshot pair to a vision model and file whatever it
 * said as issues. On real runs it invented findings — a stat card that existed
 * on neither side, prod and cand swapped (an underline "missing in cand" that
 * only cand had), a "section empty" that was a lazy load mid-flight — and a
 * different set each run, so the score could not be reproduced. An issue nobody
 * can reproduce is not evidence; it is a second opinion that changes its mind.
 *
 * Now every issue comes from a measured region: a zero-tolerance pixel diff
 * with prod's own motion masked out (`judgePair`, the exact code
 * `parity heatmap` gates PRs with), named by the box-tree delta under it —
 * element, property, px. No model creates a finding here. Same pages in, same
 * findings out.
 *
 * The captures are the run's own visual pass (`run.ts` probes each page right
 * after photographing it, see `probeFullPage`), so this costs one extra
 * screenshot of prod per page, not a second navigation.
 */

/**
 * Severity from what the region is and how many differing pixels it holds.
 * The pixel diff has no notion of importance, so this is a deliberately plain
 * rule a reader can predict:
 *
 *  - `horizontal-overflow` is high: the page scrolls sideways, every position
 *    below it is wrong, and users feel it immediately.
 *  - `image-source` is low: the two sides serve images from different hosts and
 *    recompression alone moves pixels — not something CSS can fix, and usually
 *    an accepted part of the migration.
 *  - everything else by region size: ≥ 50,000 diff pixels (a block around
 *    250×200 — a banner, a shelf, a section pushed down) is high; ≥ 2,500
 *    (about a 50×50 button or line of text) is medium; smaller is low.
 */
const HIGH_REGION_PIXELS = TOLERANCES.visual.highRegionPixels.value;
const MEDIUM_REGION_PIXELS = TOLERANCES.visual.mediumRegionPixels.value;

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return "";
  }
}

export function findingSeverity(f: Pick<HotspotFinding, "type" | "hotspot">): Severity {
  if (f.type === "horizontal-overflow") return "high";
  if (f.type === "image-source") return "low";
  if (f.hotspot.pixelCount >= HIGH_REGION_PIXELS) return "high";
  if (f.hotspot.pixelCount >= MEDIUM_REGION_PIXELS) return "medium";
  return "low";
}

/**
 * Fewer differing pixels than a 3×3 block is not something a reader can find
 * on a full-page screenshot, let alone fix: on live runs these were 2-7px
 * anti-aliasing specks on a product thumbnail (`2×1 differs …`). `parity
 * heatmap` keeps them — it is a zero-tolerance gate by contract — but `run`
 * files issues people triage, and a speck is not one.
 */
export const MIN_REGION_PIXELS = TOLERANCES.visual.minRegionPixels.value;

/**
 * A region that cannot be a defect anyone would see: a speck, or an element
 * the box tree measured as moved or resized by less than a pixel (`920.02px →
 * 920px`, three findings per page on a site compared against itself).
 * Everything else stays, including small regions explained by something real.
 */
export function isImperceptible(f: HotspotFinding): boolean {
  if (f.type === "horizontal-overflow") return false; // page-level, carries no pixels
  if (f.hotspot.pixelCount < MIN_REGION_PIXELS) return true;
  return isSubpixelGeometry(f.because);
}

function everyRegionImperceptible(
  heatmapPath: string,
  prod: CaptureResult,
  cand: CaptureResult,
  diffDir: string,
  prefix: string,
  viewport: string,
): boolean {
  const all = analyzeHeatmapRegions(heatmapPath, {
    minComponentPixels: 1,
    maxHotspots: Number.POSITIVE_INFINITY,
  });
  return explainHotspots(
    all.hotspots,
    prod.side,
    cand.side,
    artifactPaths(diffDir, prefix, viewport),
    prod.boxTree,
    cand.boxTree,
  ).every(isImperceptible);
}

/**
 * Page-height difference (widths equal, heights not) — a measured geometric difference, so it is
 * filed as a finding, not as "could not tell". The pixel comparison still does not run for the
 * pair: it would only cover the intersection.
 *
 * The scale is by what the difference most plausibly IS, on the page's own height:
 *  - low: under 50 px AND under 2% — a margin, a line of text, a rounding difference.
 *  - high: 10% or more of prod's height — a whole block of content missing or extra (a shelf, a
 *    banner, several sections); on a long page that is thousands of px.
 *  - medium: everything between — a section's worth of drift.
 * No critical tier: a missing section is already `high` via `visual:sections`, and a critical
 * would cap the run's score for a measurement that cannot say which content is wrong.
 */
export function heightDiffSeverity(prodH: number, candH: number): Severity {
  const delta = Math.abs(candH - prodH);
  const pct = prodH > 0 ? (delta / prodH) * 100 : 100;
  if (pct >= TOLERANCES.visual.heightHighMinPct.value) return "high";
  if (
    delta < TOLERANCES.visual.heightLowMaxPx.value &&
    pct < TOLERANCES.visual.heightLowMaxPct.value
  ) {
    return "low";
  }
  return "medium";
}

/**
 * Sections (by `data-section` name) whose rendered height differs between the two box trees, in
 * prod's page order. Read from the probes the visual pass already took — no extra capture. Only
 * names the page's deco sections: every other labelled node (a wrapper with an id) differs by the
 * same total and would drown them.
 */
function sectionHeightDeltas(
  prod: CaptureResult["boxTree"],
  cand: CaptureResult["boxTree"],
  sections: ReadonlySet<string>,
  dpr: number,
): { name: string; prodH: number; candH: number }[] {
  if (!prod?.found || !cand?.found) return [];
  const first = (nodes: typeof prod.nodes) => {
    const m = new Map<string, (typeof nodes)[number]>();
    for (const n of nodes)
      if (n.label && sections.has(n.label) && !m.has(n.label)) m.set(n.label, n);
    return m;
  };
  const c = first(cand.nodes);
  const out: { name: string; prodH: number; candH: number; y: number }[] = [];
  for (const [name, p] of first(prod.nodes)) {
    const cn = c.get(name);
    if (!cn || Math.abs(cn.rect.height - p.rect.height) < 2) continue;
    out.push({
      name,
      prodH: Math.round(p.rect.height / dpr),
      candH: Math.round(cn.rect.height / dpr),
      y: p.rect.y,
    });
  }
  return out.sort((a, b) => a.y - b.y).map(({ y: _y, ...rest }) => rest);
}

const WHERE_RE = / ?at \d+,\d+ — \d+×\d+/;

function unionBox(a: HotspotFinding["hotspot"], b: HotspotFinding["hotspot"]) {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return {
    x,
    y,
    width: Math.max(a.x + a.width, b.x + b.width) - x,
    height: Math.max(a.y + a.height, b.y + b.height) - y,
    pixelCount: a.pixelCount + b.pixelCount,
  };
}

/**
 * One finding per claim, not per blob. A moved element leaves two regions —
 * where prod has it and where cand put it — and both now resolve to the same
 * sentence ("X sits 18px further down…"). Filed twice, one defect would count
 * twice in the score and send two cards for one fix. The location is the only
 * part that differs, so it is what the grouping ignores; the merged region is
 * the union of both.
 */
function mergeSameClaim(findings: readonly HotspotFinding[]): HotspotFinding[] {
  const byClaim = new Map<string, HotspotFinding>();
  for (const f of findings) {
    const claim = `${f.type}|${f.summary.replace(WHERE_RE, "")}`;
    const seen = byClaim.get(claim);
    if (!seen) {
      byClaim.set(claim, f);
      continue;
    }
    const hotspot = unionBox(seen.hotspot, f.hotspot);
    byClaim.set(claim, {
      ...seen,
      hotspot,
      summary: seen.summary.replace(
        WHERE_RE,
        ` at ${hotspot.x},${hotspot.y} — ${hotspot.width}×${hotspot.height}`,
      ),
    });
  }
  return [...byClaim.values()];
}

/**
 * Offset findings that are one carousel track sitting at a different scroll
 * position, not N defects.
 *
 * Seen on a live run comparing a site against an identical copy of itself:
 * every slide of one home-page shelf came back `rect.offsetX` 7.5px left, four
 * `high` findings for a slider whose track rested a few px apart on each side.
 * The noise mask cannot catch it — prod held still between its own two frames;
 * it is the two sides' settle that differs. The pattern is unambiguous though:
 * two or more items of the same list (`…ul[0]>li[N]…`) shifted horizontally by
 * the same amount. Kept and shown, downgraded to low — the same call the LLM
 * pass made for slide-framing diffs (#22), now on a measured rule — and filed
 * once per track, since one track position is one fact however many slides
 * show it.
 */
function carouselTrackShift(findings: readonly HotspotFinding[]): HotspotFinding[][] {
  const groups = new Map<string, HotspotFinding[]>();
  for (const f of findings) {
    if (f.type !== "offset") continue;
    const node = f.nodes.find((n) => n.deltas.some((d) => d.prop === "rect.offsetX"));
    const dx = node?.deltas.find((d) => d.prop === "rect.offsetX")?.deltaPx;
    const list = node ? /^(.*>(?:ul|ol)\[\d+\])>li\[\d+\]/.exec(node.key)?.[1] : undefined;
    if (dx == null || !list) continue;
    const key = `${list}|${dx}`;
    groups.set(key, [...(groups.get(key) ?? []), f]);
  }
  return [...groups.values()].filter((g) => g.length >= 2);
}

const VERDICT: Record<HeatmapViewportResult["verdict"], VisualDiffPage["verdict"]> = {
  identical: "pass",
  differs: "diffs",
  // `failed` already means "not compared" in report.json (#410), and old
  // readers render it as INCONCLUSIVE — reusing it keeps the schema additive.
  inconclusive: "failed",
};

function labelForKey(key: string): string {
  const [path = "/", viewport = ""] = key.split("::");
  const niceName = path === "/" || path === "" ? "Home" : path;
  return viewport ? `${niceName} · ${viewport}` : niceName;
}

/** A side the visual pass never probed — `judgePair` turns its error into `inconclusive`. */
function unprobed(name: "prod" | "cand"): CaptureResult {
  const side: HeatmapSide = {
    selector: null,
    matches: null,
    rect: null,
    screenshot: null,
    imageHosts: [],
    devicePixelRatio: 1,
    fontsStatus: "unknown",
    error: `${name} was not captured by the visual pass (single-page re-check: \`parity heatmap\`)`,
  };
  return { side, repeatScreenshot: null };
}

export async function visualRegressionKeyframes(ctx: CheckContext): Promise<CheckResult> {
  const start = Date.now();
  const probes = ctx.visualProbes;
  if (!probes) {
    // No visual pass at all (`--visual-pages 0`, `--no-visual-diff`, `parity
    // check`). `skipped`, not `pass`: nothing was looked at.
    return {
      name: "visual-regression-keyframes",
      status: "skipped",
      severity: "high",
      durationMs: Date.now() - start,
      summary: "visual pass did not run — no page was compared",
      issues: [],
    };
  }

  const { pairs } = pairCaptures(ctx.prodPages, ctx.candPages);
  const issues: Issue[] = [];
  const results: VisualDiffPage[] = [];
  const diffDir = join(ctx.outDir, "screenshots");
  if (!existsSync(diffDir)) mkdirSync(diffDir, { recursive: true });

  // Scoped entries (`check`/`id`) are user-accepted findings, applied to every check after the run
  // by `applyAcceptedFindings`. Only the unscoped ones are this check's to reclassify.
  const expectedDivergences = (ctx.ignore.expectedDivergences ?? []).filter(
    (e) => !e.check && !e.id,
  );

  for (const pair of pairs) {
    const prodProbe = probes.get(pair.prod.screenshotPath);
    const candProbe = probes.get(pair.cand.screenshotPath);
    // A page only the flows captured (cart, a search result…) was never part
    // of the visual sample. Judging it would only ever say "inconclusive".
    if (!prodProbe && !candProbe) continue;

    const prod = prodProbe ?? unprobed("prod");
    const cand = candProbe ?? unprobed("cand");
    const prefix = `heatmap-${hashSelector(pair.key)}`;
    const r = judgePair({
      spec: { label: pair.viewport, viewport: pair.viewport, size: null },
      paths: artifactPaths(diffDir, prefix, pair.viewport),
      prod: prod.side,
      cand: cand.side,
      prodRepeatScreenshot: prod.repeatScreenshot,
      prodRepeatError: prod.repeatError,
      prodBoxTree: prod.boxTree,
      candBoxTree: cand.boxTree,
    });

    // Same width, different height: a measured difference, not a failed read (see TOLERANCES.visual.height*).
    const [pw, ph] = r.size.prod ?? [];
    const [cw, ch] = r.size.cand ?? [];
    const heightDiffers =
      r.verdict === "inconclusive" &&
      !isUncaptured(pair.prod) &&
      !isUncaptured(pair.cand) &&
      pw != null &&
      cw != null &&
      ph != null &&
      ch != null &&
      pw === cw &&
      ph !== ch;
    const sideMissing =
      isUncaptured(pair.prod) ||
      isUncaptured(pair.cand) ||
      !prodProbe ||
      !candProbe ||
      !prod.side.screenshot ||
      !cand.side.screenshot;
    // A height that is the number of batches the scroll let land is not a measurement of the page.
    // Recorded as `other` (not `height-differs`, which counts as measured) with the reason below.
    // Pixel/box-tree comparison with EQUAL heights is still judged: that is a common region read.
    const appendsOnScroll = heightDiffers && pairIsUnbounded(pair);
    const notComparedKind: VisualDiffPage["notComparedKind"] | undefined =
      r.verdict !== "inconclusive"
        ? undefined
        : appendsOnScroll
          ? "other"
          : heightDiffers
            ? "height-differs"
            : sideMissing
              ? "not-captured"
              : "other";

    const prodSections = pair.prod.html ? snapshotDom(pair.prod.html).decoSectionsRendered : [];
    const candSections = pair.cand.html ? snapshotDom(pair.cand.html).decoSectionsRendered : [];
    const sectionsOnlyInProd = prodSections.filter((s) => !candSections.includes(s));
    const sectionsOnlyInCand = candSections.filter((s) => !prodSections.includes(s));

    // Two listings of different catalogs: the pixel diff is about different products, not layout
    // (#482). Home is excluded — its shelves differ too, but a home is mostly layout, and masking
    // the whole page behind "different catalogs" would hide real defects there. PLP only: a PDP
    // pair on different products already carries the `paths-differ` caveat.
    const catalog =
      r.verdict === "differs" && pair.key.split("::")[0] !== "/" && pair.prod.html && pair.cand.html
        ? catalogsDiverge(pair.prod.html, pair.cand.html, [
            hostOf(pair.prod.url),
            hostOf(pair.cand.url),
          ])
        : null;

    const noise = r.findings.filter(isImperceptible);
    const merged = mergeSameClaim(r.findings.filter((f) => !isImperceptible(f)));
    const tracks = carouselTrackShift(merged);
    const inTrack = new Set(tracks.flat());
    const findings: VisualFinding[] = [
      ...merged
        .filter((f) => !inTrack.has(f))
        .map((f) => ({
          type: f.type,
          severity: findingSeverity(f),
          summary: f.summary,
          hotspot: f.hotspot,
        })),
      ...tracks.map((g) => ({
        type: "offset",
        severity: "low" as const,
        summary: `${g[0]?.summary} [+${g.length - 1} more item(s) of the same list, same shift — a carousel/slider track resting at a different position, not a layout defect]`,
        hotspot: g.map((f) => f.hotspot).reduce(unionBox),
      })),
    ];
    // Every region dropped as imperceptible → the page passes, but only when
    // EVERY differing pixel was judged. The engine names the five largest
    // regions only, and a page of sub-pixel footer text leaves ~30; a sixth,
    // unnamed one could be a real defect, and a pass resting on "the ones we
    // looked at were noise" is a pass produced by not looking. So the rest are
    // named here, uncapped — only on this path, where nothing else is filed.
    const allNoise =
      r.verdict === "differs" &&
      findings.length === 0 &&
      noise.length > 0 &&
      r.heatmapPath != null &&
      everyRegionImperceptible(r.heatmapPath, prod, cand, diffDir, prefix, pair.viewport);
    // Not a pass and not a defect: the page was NOT compared, so it is `failed` (= could not tell)
    // like every other unread pair, and counts as inconclusive, never as clean.
    const verdict = catalog ? "failed" : allNoise ? "pass" : VERDICT[r.verdict];
    const reason = catalog
      ? `catalogs differ (${catalog.shared} product(s) in common of ${catalog.prodCards} prod / ${catalog.candCards} cand cards): the pixel diff is about different products, not layout — use \`parity inventory --kind plp\` for structure`
      : allNoise
      ? `${r.diffPixels} differing px, all imperceptible: sub-pixel offsets or regions under ${MIN_REGION_PIXELS}px`
      : appendsOnScroll
        ? `${r.reason ?? "heights differ"} — ${UNBOUNDED_NOTE}`
        : r.reason;

    results.push({
      pageKey: pair.key,
      pagePath: pair.key.split("::")[0] ?? "/",
      pageLabel: labelForKey(pair.key),
      viewport: pair.viewport,
      prodUrl: pair.prod.finalUrl || pair.prod.url,
      candUrl: pair.cand.finalUrl || pair.cand.url,
      prodScreenshotPath: pair.prod.screenshotPath,
      candScreenshotPath: pair.cand.screenshotPath,
      heatmapPath: r.heatmapPath ?? undefined,
      pctDiff: r.pctDiff ?? 0,
      verdict,
      prodSections,
      candSections,
      sectionsOnlyInProd,
      sectionsOnlyInCand,
      differences: [],
      llmCalled: false,
      engine: "heatmap",
      findings,
      ...(r.diffPixels != null ? { diffPixels: r.diffPixels } : {}),
      ...(r.noiseFloorPixels != null ? { noiseFloorPixels: r.noiseFloorPixels } : {}),
      ...(r.maskedCoverage != null ? { maskedCoverage: r.maskedCoverage } : {}),
      ...(reason ? { reason } : {}),
      ...(catalog ? { notComparedKind: "other" as const } : notComparedKind ? { notComparedKind } : {}),
    });

    const evidence: Issue["evidence"] = [
      { kind: "screenshot", path: pair.prod.screenshotPath, label: "prod" },
      { kind: "screenshot", path: pair.cand.screenshotPath, label: "cand" },
      ...(r.heatmapPath
        ? [{ kind: "screenshot" as const, path: r.heatmapPath, label: "diff" }]
        : []),
    ];

    if (heightDiffers && !appendsOnScroll && ph != null && ch != null) {
      const dpr = prod.side.devicePixelRatio || 1;
      const prodH = Math.round(ph / dpr);
      const candH = Math.round(ch / dpr);
      const delta = candH - prodH;
      const pct = prodH > 0 ? (delta / prodH) * 100 : 0;
      const signed = (n: number, d = 0) => `${n > 0 ? "+" : ""}${n.toFixed(d)}`;
      const named = sectionHeightDeltas(
        prod.boxTree,
        cand.boxTree,
        new Set([...prodSections, ...candSections]),
        dpr,
      ).slice(0, 3);
      issues.push({
        id: `visual:height:${pair.key}`,
        severity: heightDiffSeverity(ph, ch),
        category: "visual",
        page: pair.key,
        check: "visual-regression-keyframes",
        summary: `page height differs: prod ${prodH} px, cand ${candH} px (Δ ${signed(delta)} px, ${signed(pct, 1)}%)`,
        details: `Same width, different height — cand is ${delta < 0 ? "shorter" : "taller"} by ${Math.abs(delta)} px. The pixel diff is skipped for this page (it would only cover the intersection), so nothing below the first height difference has been compared.${
          named.length > 0
            ? `\n\nFirst section(s) whose height differs (prod → cand): ${named.map((n) => `${n.name} ${n.prodH} → ${n.candH} px`).join("; ")}.`
            : "\n\nNo section with a differing height could be named from the page's box trees."
        }`,
        suggestedFix:
          "Find the cause with `parity section --box-tree` on each section (start with the sections above), fix the first height delta, then re-run: the pixel comparison starts as soon as the heights match.",
        evidence,
      });
    } else if (r.verdict === "inconclusive") {
      issues.push({
        id: `visual:inconclusive:${pair.key}`,
        severity: "low",
        category: "visual",
        page: pair.key,
        check: "visual-regression-keyframes",
        inconclusive: true,
        summary: `Visual not compared on ${pair.key}: ${reason ?? "no reason given"}`,
        details:
          "The heatmap engine could not hold the two captures to a comparison, so this page has no visual verdict. That is not a pass — re-run, or check it alone with `parity heatmap`.",
        evidence,
      });
    }

    if (catalog) {
      issues.push({
        id: `visual:catalog-differs:${pair.key}`,
        severity: "low",
        category: "visual",
        page: pair.key,
        check: "visual-regression-keyframes",
        inconclusive: true,
        summary: `Visual not compared on ${pair.key}: the two sides list different products`,
        details: `${reason}.\n\nOnly ${catalog.shared} product(s) are common to both grids, so ${r.pctDiff ?? 0}% of pixels differ because of products, images and text. That is not a layout verdict either way. Compare the structure instead: \`parity inventory --kind plp\` (cards, facets, sort, pagination) and \`parity section --box-tree\` (spacing, grid, type).`,
        evidence,
      });
    }

    // The `:${i}` in the id is positional, so it is only a stable key if the order is. It is: hotspots
    // come from a row-major scan sorted by area with a stable sort (diff/heatmap-regions.ts), nodes
    // under each rank by (has deltas, area) and tie on DOM order (diff/hotspot-findings.ts), and
    // this loop is sequential. Identical input therefore yields identical ids; changing the id
    // format would break `.parityignore` accept rules and baselines keyed by it.
    // A catalog-differs page files the single note above, not its regions (they are products).
    for (const [i, f] of catalog ? [] : findings.entries()) {
      const accepted = matchExpectedDivergence([f.summary, f.type], expectedDivergences);
      issues.push({
        id: `visual:heatmap:${pair.key}:${i}`,
        severity: accepted ? "low" : f.severity,
        category: "visual",
        page: pair.key,
        check: "visual-regression-keyframes",
        ...(accepted ? { inconclusive: true } : {}),
        summary: `[${f.type}] ${f.summary}${accepted ? " (expected divergence)" : ""}`,
        details: `Region ${i + 1} of ${findings.length} on this page (${f.hotspot.pixelCount} differing px; ${r.diffPixels ?? 0} on the page). Deterministic: pixel diff + box-tree delta, no model involved.${
          accepted ? `\n\nRecorded decision: ${accepted.note}` : ""
        }`,
        evidence,
      });
    }

    // Sections the team already decided about stay visible but stop counting as defects (#296).
    const sectionSplit = partitionExpectedSections(sectionsOnlyInProd, expectedDivergences);
    if (sectionSplit.accepted.length > 0) {
      issues.push({
        id: `visual:sections-expected:${pair.key}`,
        severity: "low",
        category: "visual",
        page: pair.key,
        check: "visual-regression-keyframes",
        inconclusive: true,
        summary: `${sectionSplit.accepted.length} section(s) absent in cand by decision: ${sectionSplit.accepted
          .map((a) => a.section)
          .join(", ")}`,
        details: sectionSplit.accepted.map((a) => `- ${a.section}: ${a.note}`).join("\n"),
      });
    }
    if (sectionSplit.reportable.length > 0) {
      issues.push({
        id: `visual:sections:${pair.key}`,
        severity: "high",
        category: "visual",
        page: pair.key,
        check: "visual-regression-keyframes",
        summary: `${sectionSplit.reportable.length} section(s) missing in cand: ${sectionSplit.reportable.join(", ")}`,
        details: `Sections present in prod's DOM (data-section) but absent in cand:\n${sectionSplit.reportable.map((s) => `- ${s}`).join("\n")}${provesDecoTanstack(ctx.rc, [pair.cand]) ? `\n\n${STACK_CAUSES["visual:sections:"]}` : ""}`,
        evidence,
      });
    }
  }

  const pagesWithDiffs = results.filter((r) => r.verdict === "diffs").length;
  const pagesFailed = results.filter((r) => r.verdict === "failed").length;
  const pagesPassed = results.filter((r) => r.verdict === "pass").length;

  if (results.length === 0) {
    // The visual pass ran and produced nothing comparable. "No differences"
    // and "nothing compared" must not read the same.
    issues.push({
      id: "visual:nothing-compared",
      severity: "low",
      category: "visual",
      check: "visual-regression-keyframes",
      inconclusive: true,
      summary: "Visual pass ran but no page pair was captured on both sides — nothing was compared",
    });
  }

  // The module's judgement counts and the run's "N not compared (height differs: …)" line both
  // read `results`, so they must agree: a height-differs page was MEASURED (a finding, not a pixel
  // diff) and is compared-and-not-passed; every other `failed` page is inconclusive, and no live
  // issue on it may promote it to compared (a `visual:sections` finding on a page whose cand side
  // never loaded would otherwise count it compared while the split calls it "not captured").
  const measured = (r: VisualDiffPage) =>
    r.verdict !== "failed" || r.notComparedKind === "height-differs";
  const notMeasured = results.filter((r) => !measured(r)).map((r) => r.pageKey);
  const notMeasuredSet = new Set(notMeasured);

  const summary: VisualDiffSummary = {
    results,
    pagesChecked: results.length,
    pagesWithDiffs,
    pagesPassed,
    pagesFailed,
    llmCallsUsed: 0,
    // Floor: an empty comparison is not parity.
    parityOk: results.length > 0 && pagesWithDiffs === 0 && pagesFailed === 0,
    pagesFromCache: 0,
  };

  const unresolved = results.length === 0 || pagesWithDiffs > 0 || pagesFailed > 0;
  return {
    name: "visual-regression-keyframes",
    status: unresolved
      ? issues.some((i) => !i.inconclusive && (i.severity === "critical" || i.severity === "high"))
        ? "fail"
        : "warn"
      : "pass",
    severity: "high",
    durationMs: Date.now() - start,
    summary: `${results.length} page pair(s) compared (heatmap): ${pagesPassed} identical, ${pagesWithDiffs} differ, ${pagesFailed} inconclusive`,
    issues,
    // `failed` pages were not compared (#410), so they are inconclusive, not clean. The only path
    // HERE that sets `inconclusive` on a `visual:heatmap:` issue is an unscoped expected-divergence
    // rule matching the finding (`matchExpectedDivergence` above): a recorded decision on a page
    // the heatmap DID judge, so it keeps the page in `compared` and passed. (After the check,
    // `applyProdVariance` sets aside a finding inside production's own variation and recounts the
    // page itself: that region was not judged, so it is not a pass.) "Could not judge"
    // (noise, mask coverage, size mismatch) is `visual:inconclusive:`, which is NOT listed here
    // and lands the page in `inconclusive` via its `failed` verdict.
    ...unitCounts({
      unit: "page-pair",
      judged: results.filter(measured).map((r) => r.pageKey),
      unjudged: notMeasured,
      issues: issues.filter(
        (i) => i.inconclusive || i.accepted || !i.page || !notMeasuredSet.has(i.page),
      ),
      informational: (i) =>
        i.id.startsWith("visual:heatmap:") || i.id.startsWith("visual:sections-expected:"),
    }),
    data: { visualDiff: summary },
  };
}
