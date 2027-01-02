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
import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ALL_CHECKS_BY_NAME, type Check, type CheckContext, runCheckTimed } from "../checks/index.ts";
import { type SteadyAction, steadyActions } from "../checks/datalayer-on-action.ts";
import { type OnLoadEvent, steadyEvents } from "../checks/datalayer-on-load.ts";
import { captureKey, pairCaptures } from "../checks/lib/pairing.ts";
import { CHECK_GROUP } from "../checks/modules.ts";
import { TOLERANCES } from "../checks/tolerances.ts";
import { visualRegressionKeyframes } from "../checks/visual-regression.ts";
import {
  type ProdFinding,
  type ProdFindingSetAside,
  type ProdVariesOnPage,
  type VaryingPage,
  findingPath,
} from "../diff/expected-divergence.ts";
import { readPngSize } from "../diff/noise-mask.ts";
import { loadGolden } from "../engine/golden.ts";
import { type FetchLog, UnrecordedFetchError, createReplayFetch } from "../storage/capture-store.ts";
import { copyPacked } from "../storage/packed-html.ts";
import type { CheckResult, Issue, PageCapture, Run, VisualDiffPage } from "../types/schema.ts";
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
  /** The same for what a visitor does on the page; only the actions that push something. */
  actions?: SteadyAction[];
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
  /**
   * What the other checks find on production's two loads (#1264). `[]` = measured, nothing found; absent = not
   * measured (a file from before it, or the measurement failed), and then nothing is set aside for it.
   */
  findings?: ProdFinding[];
  /** `<check> on <page>` that the recording could not answer offline: what production does there is not known. */
  findingsUnchecked?: string[];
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
    if (!pair?.prod.dataLayer || !pair.cand.dataLayer) return p;
    const actions = steadyActions({
      ...pair.prod,
      dataLayerAgain: pair.cand.dataLayer,
      dataLayerActionsAgain: pair.cand.dataLayerActions,
    }).filter((a) => a.events.length);
    return {
      ...p,
      events: steadyEvents(pair.prod.dataLayer, pair.cand.dataLayer),
      ...(actions.length ? { actions } : {}),
    };
  });
}

/** Set while a check of `findingsOfItself` runs: only its requests are answered from the recording. */
const offline = new AsyncLocalStorage<(...a: Parameters<typeof fetch>) => Promise<Response>>();

/**
 * Every check but the visual one over the recording's two loads, one page at a time as the page loop measures it, so a
 * finding says the same words here and there (a console error lists its pages, the sitemap its missing ones).
 *
 * Left out: a flow's findings (`candFlows` is empty, as in the page loop: production failing its own purchase once
 * must not excuse a candidate that always does), what a check already calls inconclusive except a console error, and
 * in the visual group what only the second load lacks: a section production has is still missing, varying or not.
 */
async function findingsOfItself(
  ctx: CheckContext,
  log: FetchLog,
  only?: string[],
): Promise<{ findings: ProdFinding[]; findingsUnchecked: string[] }> {
  // Both sides of `kind`'s second pass get one answer: the two a recording holds of an address are its two sides'.
  const seen = new Set<string>();
  const once: FetchLog = {
    ...log,
    entries: log.entries.filter((e) => {
      const k = `${e.method} ${e.url}`;
      return !seen.has(k) && seen.add(k);
    }),
  };
  const own = globalThis.fetch;
  // The hub measures in its own process, where other steps make requests meanwhile: theirs go through untouched.
  const routed = ((...a: Parameters<typeof fetch>) =>
    (offline.getStore() ?? own)(...a)) as typeof fetch;
  /** The check's live findings; null when it threw, or asked for what the recording does not hold. */
  const run = async (check: Check, c: CheckContext, entries: FetchLog): Promise<Issue[] | null> => {
    const replay = createReplayFetch(entries);
    let unrecorded = false;
    const answer = async (...a: Parameters<typeof fetch>) => {
      try {
        return await replay(...a);
      } catch (err) {
        // Caught here: a check that swallows it would file "the page does not answer" as production's own.
        unrecorded ||= err instanceof UnrecordedFetchError;
        throw err;
      }
    };
    // A check is synchronous work: without a turn of the loop between two, the hub answers nobody meanwhile.
    await new Promise((r) => setImmediate(r));
    const r = await offline.run(answer, () => runCheckTimed(check, c)).catch(() => null);
    return !r || unrecorded
      ? null
      : r.issues.filter((i) => !i.inconclusive || i.check === "console-errors-baseline");
  };
  const pathOf = (p: PageCapture) => captureKey(p).split("::")[0] ?? "/";
  const visual = (p: PageCapture) => p.pass === "visual";
  const findings: ProdFinding[] = [];
  const findingsUnchecked: string[] = [];
  globalThis.fetch = routed;
  try {
    for (const page of new Set(ctx.prodPages.filter(visual).map(pathOf))) {
      const of = (side: PageCapture[]) => side.filter((p) => visual(p) && pathOf(p) === page);
      const two = {
        ...{ ...ctx, prodPages: of(ctx.prodPages), candPages: of(ctx.candPages) },
        ...{ prodFlows: [], candFlows: [] },
      };
      const one = { ...two, candPages: two.prodPages.map((p) => copyPacked(p, { side: "cand" })) };
      for (const [name, check] of Object.entries(ALL_CHECKS_BY_NAME)) {
        if (name === "visual-regression-keyframes" || (only && !only.includes(name))) continue;
        const found = await run(check, two, log);
        if (!found) findingsUnchecked.push(`${name} on ${page}`);
        if (!found?.length) continue;
        const both = new Set((await run(check, one, once))?.map((i) => i.id));
        for (const i of found) {
          const kind = both.has(i.id) ? "both" : "differs";
          if (kind === "differs" && CHECK_GROUP[name] === "visual") continue;
          findings.push({
            ...{ check: i.check, id: i.id, page: findingPath(i) ?? page, severity: i.severity },
            ...{ summary: i.summary, ...(i.details ? { details: i.details } : {}), kind },
          });
        }
      }
    }
  } finally {
    if (globalThis.fetch === routed) globalThis.fetch = own;
  }
  return { findings, findingsUnchecked };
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
    ...(await findingsOfItself(ctx, loaded.rec.fetchLog, loaded.rec.meta.checkNames)),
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
  setAside?: ProdFindingSetAside[],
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
    ...(v?.findings && setAside ? { findings: { known: v.findings.length, setAside } } : {}),
  };
}

/**
 * One line for the run's summary and its HTML report. `undefined` (no golden read) is said as not checked: the
 * absence of the field must not read as a page that does not vary.
 */
export function prodVariesSummary(r: Run["prodVaries"] | undefined): string {
  if (!r) return "production's own variation: not checked (this run read no golden recording)";
  if (!r.measured) return `production's own variation: not checked (${r.reason ?? "not measured"})`;
  const own = r.findings?.setAside.length
    ? `; ${r.findings.setAside.length} finding(s) of other checks set aside, production has them against itself: ${r.findings.setAside.map((f) => f.id).join(", ")}`
    : "";
  if (!r.pages.length)
    return `production's own variation: not checked (no page was compared visually)${own}`;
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
  return `production's own variation: ${parts.join(", ")}${which.length ? ` — ${which.join("; ")}` : ""}${own}`;
}
