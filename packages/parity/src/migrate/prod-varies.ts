/**
 * Where production differs from itself, per page (#908): an A/B test, a rotating banner, a shelf by
 * recommendation, stock, a countdown. Without this a fixer chases a difference production has with
 * itself, and a judge refuses a right component.
 *
 * Measured from what exists, never by a new load of production: the golden is `parity run --prod P
 * --cand P --record` (`hub/golden-step.ts`), so it already holds TWO loads of every page. Its visual
 * pass compared exactly those two, and its report was dropped as "no measurement". That comparison is
 * the measurement here: the same check (`visualRegressionKeyframes`) run again on the recording,
 * offline, so a region is named by the same engine and filters that name a finding in a gate run.
 *
 * Coordinates are the golden's own full-page screenshot's pixels. A `run --golden` compares the
 * candidate with that very image, so a region and a finding are in one coordinate system. A run
 * against live production is not: its prod screenshot is another load, and nothing here applies to it.
 *
 * Four answers, never folded together: `steady` (the two loads matched), `varies` (regions named),
 * `unsteady` (it varies, but no bounded region can say where: the regions would cover too much of
 * the page, or the two loads had different heights) and `unchecked` (not compared, with why). A page
 * with no entry at all was not measured either: the reader says `unchecked`, never `steady`.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CheckContext } from "../checks/index.ts";
import { type OnLoadEvent, steadyEvents } from "../checks/datalayer-on-load.ts";
import { pairCaptures } from "../checks/lib/pairing.ts";
import { TOLERANCES } from "../checks/tolerances.ts";
import { visualRegressionKeyframes } from "../checks/visual-regression.ts";
import type { ProdVariesOnPage, VaryingPage } from "../diff/expected-divergence.ts";
import { readPngSize } from "../diff/noise-mask.ts";
import { loadGolden } from "../engine/golden.ts";
import type { CheckResult, Run, VisualDiffPage } from "../types/schema.ts";
import type { GoldenPointer } from "./golden.ts";

/** Beside the recording's `context.json`: it is a fact about that recording, and is replaced with it. */
export const PROD_VARIES_FILE = "prod-varies.json";
export const MAX_VARYING_SHARE = TOLERANCES.visual.prodVariesMaxShare.value;

export type VariesState = "steady" | "varies" | "unsteady" | "unchecked";

export interface VaryingRegion {
  x: number;
  y: number;
  width: number;
  height: number;
  /** The visual pass's finding type for it (`unattributed`, `image-source`, `size`…). */
  type: string;
  summary: string;
}

/** One page × viewport (`key` = the visual pass's `path::viewport`). */
export interface PageVaries {
  key: string;
  page: string;
  viewport: string;
  state: VariesState;
  /** Set aside only when `state` is `varies`; kept for `unsteady` so a reader sees what was too much. */
  regions: VaryingRegion[];
  /** Areas of `regions` over the page's area, 0-1. Absent when the page's size could not be read. */
  share?: number;
  /** Why it is `unsteady` or `unchecked`. */
  reason?: string;
  /**
   * The `dataLayer` events the page pushes on load, for the brief of who ports it: those both loads have, names and
   * keys only. Absent = not recorded, or recorded with the tags on, when the container's pushes are among them.
   */
  events?: OnLoadEvent[];
}

export interface ProdVaries {
  version: 1;
  /** The recording measured: its `recordedAt`. */
  recordedAt: string;
  measuredAt: string;
  /** How it was seen, in words a report prints as is. */
  seen: string;
  /** Which variant the recording kept: the reference. */
  kept: string;
  maxShare: number;
  pages: PageVaries[];
}

const area = (r: { width: number; height: number }) => Math.max(0, r.width) * Math.max(0, r.height);

/** The page's area in screenshot px: the PNG's own size, else what the diff's own percentage implies. */
function pageArea(r: VisualDiffPage): number | null {
  const png = readPngSize(r.prodScreenshotPath);
  if (png) return png.width * png.height;
  if (r.diffPixels && r.pctDiff) return (r.diffPixels * 100) / r.pctDiff;
  return null;
}

/**
 * One entry per page × viewport the recording holds a pair of, from the visual check run on its two loads.
 * `keys` are the pairs the recording holds, so a pair the check skipped is `unchecked`, not missing.
 */
export function variesFromVisual(
  check: CheckResult | undefined,
  keys: string[],
  maxShare = MAX_VARYING_SHARE,
): PageVaries[] {
  const results =
    (check?.data?.visualDiff as { results?: VisualDiffPage[] } | undefined)?.results ?? [];
  const byKey = new Map(results.map((r) => [r.pageKey, r]));
  const all = [...new Set([...keys, ...byKey.keys()])];
  return all.map((key): PageVaries => {
    const [page = "/", viewport = ""] = key.split("::");
    const base = { key, page, viewport, regions: [] as VaryingRegion[] };
    const r = byKey.get(key);
    if (!r)
      return {
        ...base,
        state: "unchecked",
        reason:
          check?.status === "skipped"
            ? "the recording holds no visual pass"
            : "the visual pass did not compare this page's two loads",
      };
    if (r.verdict === "pass") return { ...base, state: "steady" };
    if (r.verdict === "failed")
      // Two loads of different heights: production varies, but by a shift the pixels cannot place.
      return r.notComparedKind === "height-differs"
        ? { ...base, state: "unsteady", reason: "its two loads had different heights" }
        : { ...base, state: "unchecked", reason: r.reason ?? "its two loads were not compared" };
    // A page-level finding (horizontal overflow) has no box to bound: it is not a region.
    const regions = (r.findings ?? [])
      .filter((f) => f.type !== "horizontal-overflow" && area(f.hotspot) > 0)
      .map((f) => ({
        x: f.hotspot.x,
        y: f.hotspot.y,
        width: f.hotspot.width,
        height: f.hotspot.height,
        type: f.type,
        summary: f.summary,
      }));
    const total = pageArea(r);
    const share = total ? regions.reduce((s, x) => s + area(x), 0) / total : undefined;
    if (!regions.length)
      return { ...base, state: "unsteady", reason: "its two loads differ with no region to name" };
    if (share === undefined)
      return {
        ...base,
        state: "unsteady",
        regions,
        reason: "the page's size could not be read, so no region is bounded",
      };
    if (share > maxShare)
      return {
        ...base,
        state: "unsteady",
        regions,
        share,
        reason: `its differing regions cover ${pct(share)} of the page, over the ${pct(maxShare)} a region may cover`,
      };
    return { ...base, state: "varies", regions, share };
  });
}

const pct = (n: number) => `${Math.round(n * 100)}%`;

/**
 * Which variant the recording kept, from what the hub read before it recorded (`state.golden.ab`). It goes into a
 * brief outside the untrusted frame, so the cookie is not named: its name is text the page chose.
 */
export function keptVariant(ab: GoldenPointer["ab"] | undefined): string {
  const first = "the recording's first load of each page (its prod half)";
  if (!ab) return `${first}; whether production runs an A/B test was not read`;
  if (ab.verdict === "pinned") return `${first}, pinned to one variant by .parityrc.json`;
  if (ab.cookie) return `${first}, pinned to one variant by the cookie that names it`;
  if (ab.verdict === "none") return `${first}; no A/B test was seen on ${ab.page}`;
  if (ab.verdict === "inconclusive")
    return `${first}; whether production runs an A/B test could not be read on ${ab.page}`;
  return `${first}; production runs an A/B test (${ab.verdict} on ${ab.page}) and no cookie names the variant, so pages may hold different ones`;
}

/** The recording's pairs of its visual pass: what a measurement has to answer for. */
function recordedKeys(ctx: Pick<CheckContext, "prodPages" | "candPages">): string[] {
  return pairCaptures(ctx.prodPages, ctx.candPages)
    .pairs.filter((p) => p.prod.pass === "visual")
    .map((p) => p.key);
}

function withEvents(pages: PageVaries[], ctx: CheckContext): PageVaries[] {
  if (!ctx.tagsBlocked) return pages;
  const pairs = new Map(pairCaptures(ctx.prodPages, ctx.candPages).pairs.map((p) => [p.key, p]));
  return pages.map((p) => {
    const pair = pairs.get(p.key);
    return pair?.prod.dataLayer && pair.cand.dataLayer
      ? { ...p, events: steadyEvents(pair.prod.dataLayer, pair.cand.dataLayer) }
      : p;
  });
}

/**
 * Measure a recording against itself and write `prod-varies.json` into it. `outDir` takes the diff images
 * the check draws; the caller drops it. Null when `dir` holds no readable recording.
 */
export async function measureProdVaries(
  dir: string,
  outDir: string,
  ab?: GoldenPointer["ab"],
  now = () => new Date(),
): Promise<ProdVaries | null> {
  const loaded = loadGolden(dir);
  if ("error" in loaded) return null;
  mkdirSync(outDir, { recursive: true });
  const ctx = { ...loaded.rec.ctx, outDir } as CheckContext;
  const check = await visualRegressionKeyframes(ctx);
  const out: ProdVaries = {
    version: 1,
    recordedAt: loaded.rec.meta.recordedAt,
    measuredAt: now().toISOString(),
    seen: `the two loads of production in the recording of ${loaded.rec.meta.recordedAt}, compared by the visual pass`,
    kept: keptVariant(ab),
    maxShare: MAX_VARYING_SHARE,
    pages: withEvents(variesFromVisual(check, recordedKeys(ctx)), ctx),
  };
  const file = join(dir, PROD_VARIES_FILE);
  writeFileSync(`${file}.tmp`, JSON.stringify(out, null, 2));
  renameSync(`${file}.tmp`, file);
  return out;
}

/** The recording's measurement, or null when it was never measured (or is unreadable): `unchecked`, never `steady`. */
export function readProdVaries(dir: string | undefined): ProdVaries | null {
  if (!dir) return null;
  const file = join(dir, PROD_VARIES_FILE);
  if (!existsSync(file)) return null;
  try {
    const v = JSON.parse(readFileSync(file, "utf8")) as ProdVaries;
    return v?.version === 1 && Array.isArray(v.pages) ? v : null;
  } catch {
    return null;
  }
}

const normalize = (p: string) => (p.length > 1 ? p.replace(/\/+$/, "") : p) || "/";

/** The entries of one page path (every viewport), in the file's order. */
export function variesOfPage(v: ProdVaries | null, page: string): PageVaries[] {
  return v ? v.pages.filter((p) => normalize(p.page) === normalize(page)) : [];
}

const box = (r: VaryingRegion) => `${r.x},${r.y} ${r.width}×${r.height} (${r.type})`;

/**
 * One line about one page, for a brief and a screen: what each viewport answered. Says `not checked`
 * when there is no measurement or no entry for the page, so it never reads as `steady`.
 */
export function variesLine(v: ProdVaries | null, page: string): string {
  if (!v) return "not checked: the recording was not measured against itself";
  const mine = variesOfPage(v, page);
  if (!mine.length) return `not checked: ${page} is not among the pages measured in the recording`;
  const each = mine.map((p) => {
    const vp = p.viewport || "page";
    if (p.state === "steady") return `${vp}: no difference between its two loads`;
    if (p.state === "unchecked") return `${vp}: not checked (${p.reason})`;
    if (p.state === "unsteady") return `${vp}: unsteady, ${p.reason}; no region is set aside`;
    return `${vp}: ${p.regions.length} region(s) vary, at ${p.regions.map(box).join("; ")}`;
  });
  return `${each.join(" · ")} — seen in ${v.seen}; reference: ${v.kept}; coordinates in px of the recording's full-page screenshot`;
}

/** The headline state of a page over its viewports: the worst news first, `unchecked` only when nothing else is known. */
export function pageVariesState(entries: PageVaries[]): VariesState {
  const s = new Set(entries.map((e) => e.state));
  if (s.has("unsteady")) return "unsteady";
  if (s.has("varies")) return "varies";
  if (s.has("unchecked") || !entries.length) return "unchecked";
  return "steady";
}

/** The gate's input: `path::viewport` → what the recording said. Empty for a recording never measured. */
export function variesMap(v: ProdVaries | null): Map<string, VaryingPage> {
  return new Map((v?.pages ?? []).map((p) => [p.key, p]));
}

/** `report.prodVaries`: what was measured, what the run set aside, and the counts a reader is shown. */
export function prodVariesReport(
  v: ProdVaries | null,
  pages: ProdVariesOnPage[],
): NonNullable<Run["prodVaries"]> {
  const n = (s: VariesState) => pages.filter((p) => p.state === s).length;
  return {
    measured: v !== null,
    ...(v
      ? {
          recordedAt: v.recordedAt,
          measuredAt: v.measuredAt,
          seen: v.seen,
          kept: v.kept,
          maxShare: v.maxShare,
        }
      : { reason: "the golden recording was not measured against itself" }),
    varying: n("varies"),
    regions: pages.reduce((s, p) => s + (p.state === "varies" ? p.regions : 0), 0),
    unsteady: n("unsteady"),
    unchecked: n("unchecked"),
    steady: n("steady"),
    setAside: pages.reduce((s, p) => s + p.setAside.length, 0),
    pages,
  };
}

/**
 * One line for the run's summary and its HTML report. `undefined` (no golden read) is said as not checked: the
 * absence of the field must not read as a page that does not vary.
 */
export function prodVariesSummary(r: Run["prodVaries"] | undefined): string {
  if (!r) return "production's own variation: not checked (this run read no golden recording)";
  if (!r.measured) return `production's own variation: not checked (${r.reason ?? "not measured"})`;
  if (!r.pages.length)
    return "production's own variation: not checked (no page was compared visually)";
  const parts = [
    `${r.varying} page view(s) vary in ${r.regions} region(s)`,
    `${r.setAside} finding(s) inside them set aside as inconclusive`,
    ...(r.unsteady ? [`${r.unsteady} unsteady (nothing set aside)`] : []),
    ...(r.unchecked ? [`${r.unchecked} not checked`] : []),
    `${r.steady} steady`,
  ];
  const which = r.pages
    .filter((p) => p.state === "varies" || p.state === "unsteady")
    .map(
      (p) =>
        `${p.page.replace("::", " · ")} ${p.state === "varies" ? `${p.regions} region(s)` : "unsteady"}`,
    );
  return `production's own variation: ${parts.join(", ")}${which.length ? ` — ${which.join("; ")}` : ""}`;
}
