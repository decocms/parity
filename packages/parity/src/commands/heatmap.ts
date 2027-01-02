import { mkdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import chalk from "chalk";
import type { Browser, Page } from "playwright";
import { PNG } from "pngjs";
import { captureKey } from "../checks/lib/pairing.ts";
import { TOLERANCES } from "../checks/tolerances.ts";
import { diffBoxTrees } from "../diff/box-tree.ts";
import { type VaryingPage, varyingRegionOf } from "../diff/expected-divergence.ts";
import { type BBox, analyzeHeatmapRegions } from "../diff/heatmap-regions.ts";
import {
  type HotspotFinding,
  SUBPIXEL_PX,
  attributeHotspots,
  groupFindings,
} from "../diff/hotspot-findings.ts";
import {
  MAX_MASK_COVERAGE,
  applyMask,
  buildNoiseMask,
  maskRects,
  readPngSize,
} from "../diff/noise-mask.ts";
import { notHeldToProd, viewportDelta } from "../diff/pr-delta.ts";
import { diffScreenshots } from "../diff/visual.ts";
import { parseCookieFlags } from "../engine/ab-detect.ts";
import {
  type BoxTreeNotFound,
  type BoxTreeResult,
  NON_RENDERED,
  readBoxTree,
} from "../engine/box-tree.ts";
import { type ContextOptions, launchBrowser, newContext } from "../engine/browser.ts";
import {
  type CaptureOptionSet,
  type CaptureOptionsRecord,
  BrowserPathError,
  captureOptionsLines,
  captureOptionsRecord,
  captureRules,
  stoppedReadReason,
} from "../engine/capture-options.ts";
import { settlePage } from "../engine/collect.ts";
import { goldenNote, goldenPage, pathAndQuery, usableProbe } from "../engine/golden-read.ts";
import { type Covered, type Placement, goldenSection } from "../engine/golden-section.ts";
import { loadGolden } from "../engine/golden.ts";
import {
  CANDIDATE_TTL_MS,
  type MeasureCache,
  type Reused,
  mayReadCandidate,
  migrationDir,
  openMeasureCache,
  previewAt,
  recordingId,
  reusedLine,
  samePreview,
} from "../engine/measure-cache.ts";
import { captureSectionScreenshot } from "../engine/section-capture.ts";
import { readProdVaries, variesMap } from "../migrate/prod-varies.ts";
import { postQaComment } from "../report/qa-comment.ts";
import type { Viewport } from "../types/schema.ts";
import { hashSelector, parseViewport } from "./section.ts";
import {
  type Answer,
  SHORT_MAX,
  answerOf,
  bound,
  clip,
  fullLine,
  headline,
  writeFull,
} from "./short-output.ts";

/**
 * `parity heatmap` — is the candidate pixel-identical to prod, yes or no.
 *
 * This is deliberately NOT `parity section`. `section` explains a difference:
 * it hands an agent HTML, computed styles, box deltas and a heatmap so the
 * agent can reason about a delta someone already decided is real. This command
 * answers the prior question — is there a delta at all — and it has to answer
 * it the same way twice, because a gate that an agent can talk its way past is
 * not a gate.
 *
 * Hence three properties that separate it from every other comparison here:
 *
 *  1. **Zero tolerance, with no flag to loosen it.** `pixelmatch` runs at
 *     `threshold: 0` and one differing pixel is a failure. The visual-regression
 *     check inside `run` passes `maxPctDiff: 999` on purpose — its verdict comes
 *     from an LLM and the percentage is context. Here the number IS the verdict,
 *     so a knob that moves it is a knob that erases it.
 *  2. **Every viewport, not one.** A breakpoint that only breaks at 1024px is
 *     invisible to a mobile-only check, and "it looked fine on my screen" is how
 *     it ships.
 *  3. **`inconclusive` is a real answer.** Every way this command can fail to
 *     actually compare two things resolves to `inconclusive`, never to
 *     `identical`. An empty read that renders as a pass is the failure mode this
 *     whole file exists to prevent — the convergence loop upstream is waiting to
 *     hear "no differences", and it cannot tell that apart from "nothing was
 *     compared" unless this command says so.
 */

export interface HeatmapOptions {
  /** `--block-writes` / `--keep-consent` / `--browser-path` (#1242), on both sides. */
  capture?: CaptureOptionSet;
  /** Optional with `golden`: defaults to the recording's prod at --cand's path. */
  prod?: string;
  /**
   * A `--record` recording: prod's full-page frame, its repeat (the noise floor) and box tree come
   * from it, so only cand is loaded. With `selector`, prod's side is cut from that frame by the
   * element's box in the recorded page (`engine/golden-section.ts`). Preset viewports, no prod
   * login/cookies only: a viewport it cannot answer is read live from prod with a note, never
   * compared against nothing.
   */
  golden?: string;
  cand: string;
  selector?: string;
  candSelector?: string;
  /** Playwright storageState file per side, for pages that need a login. */
  prodStorageState?: string;
  candStorageState?: string;
  /** `--prod-cookie name=value`, repeatable: pins prod to one A/B variant (#487). */
  prodCookies?: string[];
  viewports: string;
  wait: string;
  outDir: string;
  json?: boolean;
  /** PR number to publish the verdict to (reporting only — never changes it). */
  pr?: string;
  /** Repo `owner/name` for `--pr`. Defaults to the one `gh` infers from cwd. */
  repo?: string;
  /**
   * The base branch's preview (#533). When set, the verdict judges only the delta the candidate
   * introduces over it; the verdict against prod stays on each viewport as `absolute`.
   */
  base?: string;
  /** Measure again even where `.parity/measure-cache/` holds this answer (the new answer replaces it). */
  fresh?: boolean;
}

export type HeatmapVerdict = "identical" | "differs" | "inconclusive";

export interface HeatmapSide {
  selector: string | null;
  /** How many elements the selector matched. `null` in page mode. */
  matches: number | null;
  rect: { x: number; y: number; width: number; height: number } | null;
  screenshot: string | null;
  /** Distinct hosts serving images inside the compared scope. */
  imageHosts: string[];
  devicePixelRatio: number;
  /** `document.fonts.status` at capture time — "loaded" or "loading". */
  fontsStatus: string;
  /**
   * Page-level horizontal overflow (`scrollWidth > clientWidth`). `null` when
   * the page fits; absent when it was not measured — those two must not be
   * confused, or a failed read would clear a candidate that overflows.
   */
  horizontalOverflow?: HorizontalOverflow | null;
  error?: string;
  /**
   * The page or the browser failed on this side: it did not load, or answered 5xx. Apart from `error`, which an
   * element that cannot be photographed has too. It makes the answer `error`, and no verdict `identical`. Additive.
   */
  failed?: string;
}

export interface HorizontalOverflow {
  /** `scrollWidth - clientWidth` of the document. */
  px: number;
  clientWidth: number;
  /** The element whose right edge passes `clientWidth` the most, when one was found. */
  widest: {
    selector: string;
    overflowPx: number;
    rect: { x: number; y: number; width: number; height: number };
  } | null;
}

/**
 * What a capture produces. The box tree is deliberately NOT part of
 * {@link HeatmapSide}: `--json` prints the whole report on one line, and a
 * storefront subtree is ~400 nodes x ~40 computed properties per side per
 * viewport — megabytes, on the one output path whose consumer is a subagent
 * with a context window. It is needed transiently, to name the element under
 * each hotspot, and then it is done.
 */
export interface CaptureResult {
  side: HeatmapSide;
  /** Second capture of the same page, for the noise floor. */
  repeatScreenshot: string | null;
  /** Why the repeat capture did not happen. Absent when it did, or was not asked for. */
  repeatError?: string;
  boxTree?: BoxTreeResult | BoxTreeNotFound;
  /** Section mode: where the element sits in the document, and the room to its neighbours. */
  placement?: Placement;
  /** Prod cut from a recording: what floated over the component there. Left out of the comparison. */
  covered?: Covered[];
}

export interface HeatmapViewportResult {
  label: string;
  width: number | null;
  height: number | null;
  verdict: HeatmapVerdict;
  reason?: string;
  /** The viewport crashed before it could say on which side. Additive. */
  failed?: string;
  prod: HeatmapSide;
  cand: HeatmapSide;
  size: { prod: [number, number] | null; cand: [number, number] | null; matched: boolean };
  diffPixels: number | null;
  pctDiff: number | null;
  /**
   * Diff pixels between two captures of PROD taken moments apart. This is the
   * page's own noise floor, and it is the reason the gate can demand zero: a
   * page that is not identical to itself cannot be held to being identical to
   * anything else, and the honest answer there is `inconclusive`, not a
   * candidate's failure.
   */
  noiseFloorPixels: number | null;
  /**
   * Fraction of the frame excluded because prod could not reproduce it. A
   * verdict is only as good as what it looked at, so this rides next to it.
   */
  maskedCoverage: number | null;
  /** Share of the frame something fixed covered in production's recording, by name: not compared. */
  covered?: { coverage: number; names: string[] };
  boundingBox: BBox | null;
  hotspots: BBox[];
  /**
   * What each hotspot actually is — the element under it, the property that
   * moved, and the number. A bounding box alone sends the fixer back to
   * eyeballing screenshots, which is the loop this whole command replaces.
   */
  findings: HotspotFinding[];
  heatmapPath: string | null;
  /**
   * With `--base`: the prod verdict this viewport had before the base was subtracted. `verdict`,
   * `reason` and `findings` then describe the delta only. Additive.
   */
  absolute?: {
    verdict: HeatmapVerdict;
    reason?: string;
    findings: HotspotFinding[];
    preExisting: number;
  };
  /**
   * Section mode: the component's box on the page against prod's. A crop of the element alone is the same picture
   * wherever the element sits, so a component pushed sideways would compare clean without this. Additive.
   */
  placement?: PlacementDelta;
  /**
   * Under `--golden` with prod from the recording: production's own variation on this page (#908) and the findings
   * set aside as lying wholly inside it (`varyingRegionOf`), moved out of `findings`. Absent when prod was read live:
   * another load of production, whose pixels the recording's regions do not name. Additive.
   */
  prodVaries?: {
    state: VaryingPage["state"];
    reason?: string;
    setAside: Array<HotspotFinding & { region: VaryingPage["regions"][number] }>;
  };
}

export interface PlacementDelta {
  prod: Placement;
  cand: Placement;
  /** One line each, phrased for whoever fixes it. `judged`: what made the verdict differ; `named`: left as not this component's. */
  judged: string[];
  named: string[];
}

export interface HeatmapReport {
  /** The verdict in the words every command answers with, with a page or tool that failed told apart (`heatmapAnswer`). */
  answer?: Answer;
  verdict: HeatmapVerdict;
  reason?: string;
  mode: "page" | "section";
  prodUrl: string;
  candUrl: string;
  /** Set with `--base`: `verdict` is then the delta against this URL. */
  baseUrl?: string;
  /** Under `--golden`: where each viewport's prod side came from. */
  prodFrom?: Record<string, "golden" | "live">;
  goldenRecordedAt?: string;
  /** Only when one of them was given (#1242): the options in force and the requests they stopped. */
  captureOptions?: CaptureOptionsRecord;
  viewports: HeatmapViewportResult[];
  /**
   * What was answered from `.parity/measure-cache/` instead of measured: production's cut of the component from the
   * recording (`prod`), or the whole viewport, the candidate at the hub preview's commit included (`viewport`).
   */
  reused?: Array<Reused & { viewport: string; what: "prod" | "viewport" }>;
}

/** One entry of `--viewports`: a named preset, optionally resized. */
export interface ViewportSpec {
  label: string;
  /** Which preset supplies the UA / isMobile / hasTouch. */
  viewport: Viewport;
  /** Explicit pixel size, when the entry was a `WxH` literal. */
  size: { width: number; height: number } | null;
}

/**
 * The full sweep: mobile through to a very large desktop, with the
 * intermediates where storefront breakpoints actually sit. Reached by the
 * literal `all`.
 */
export const ALL_VIEWPORTS = "mobile,tablet,1024x768,desktop,1920x1080,2560x1440";

/**
 * What a bare invocation runs.
 *
 * Two, not six. One screen size is how a broken breakpoint passes a gate — but
 * this command is dispatched in a LOOP (once per component in the page loop,
 * again per PR in the fix loop, up to three times with fix cycles), and each
 * viewport costs a full navigate-and-settle on both sides. Six of them is
 * two to three minutes per call, which on a fifty-component plan is hours per
 * round, and the honest consequence of that is people stop dispatching the
 * gate. A gate that gets switched off catches nothing.
 *
 * `--viewports all` when you want the sweep, and the phase that closes a page
 * should ask for it.
 */
export const DEFAULT_VIEWPORTS = "mobile,desktop";

/** Below this width a site is being served its mobile layout, so use the mobile UA. */
const MOBILE_UA_MAX_WIDTH = 767;

/** Turned down only for not having prod's size. */
const notProdsSize = (r: HeatmapViewportResult) =>
  r.verdict === "inconclusive" && !!r.size.prod && !!r.size.cand && !r.size.matched;

/**
 * Whether base and cand are pixel for pixel the same frame, when both were turned down only for not having prod's
 * size: `size` is filled in past every other guard (page loaded, no overflow, prod stable). False = they differ, or
 * nothing says so.
 */
export function samePicture(base: HeatmapViewportResult, cand: HeatmapViewportResult): boolean {
  if (!notProdsSize(base) || !notProdsSize(cand)) return false;
  return samePixels(base.cand.screenshot, cand.cand.screenshot);
}

/** The bytes, not pixelmatch: even at threshold 0 it forgives what it takes for smoothing, so an edge moved by half a pixel read as the same picture. */
function samePixels(one: string | null, other: string | null): boolean {
  if (!one || !other) return false;
  try {
    const a = PNG.sync.read(readFileSync(one));
    const b = PNG.sync.read(readFileSync(other));
    return (
      a.width === b.width &&
      a.height === b.height &&
      a.width * a.height >= MIN_COMPARABLE_PIXELS &&
      a.data.equals(b.data)
    );
  } catch {
    return false;
  }
}

/** Cand judged with the base in prod's place, and the files it left. */
export interface AgainstBase {
  r: HeatmapViewportResult;
  base: string[];
  cand: string;
  /** Both sides without the pixels that differ between the two captures of the base. */
  masked: [string, string];
}

/**
 * `samePicture`, for a page that is not twice the same picture. Chromium paints the same photo with a shade more or
 * less from one load to the next, and a video never stops. No tolerance: a colour changed by as little would pass.
 * More captures instead: one of the cand equal to one of the base, byte for byte, is no chance. Failing that, the two
 * are compared without what the base itself could not repeat. What still differs may be the fix, and is not `same`.
 */
export async function sameAsBase(
  base: HeatmapViewportResult,
  cand: HeatmapViewportResult,
  againstBase: () => Promise<AgainstBase>,
): Promise<{
  same: boolean;
  noise?: Pick<HeatmapViewportResult, "noiseFloorPixels" | "maskedCoverage">;
}> {
  if (samePicture(base, cand)) return { same: true };
  const [a, b] = [base.size.cand, cand.size.cand];
  if (!notProdsSize(base) || !notProdsSize(cand) || a?.[0] !== b?.[0] || a?.[1] !== b?.[1])
    return { same: false };
  const more = await againstBase();
  // As in `notProdsSize`: with no size, a side was stopped by a guard, and two error pages are equal too.
  if (!more.r.size.prod || !more.r.size.cand) return { same: false };
  const bases = [base.cand.screenshot, ...more.base];
  const cands = [cand.cand.screenshot, more.cand];
  if (cands.some((c) => bases.some((x) => samePixels(x, c)))) return { same: true };
  // With nothing left out no masked copy was written: the files at those paths are an earlier run's.
  if (more.r.verdict !== "identical" || !more.r.noiseFloorPixels || !samePixels(...more.masked))
    return { same: false };
  const { noiseFloorPixels, maskedCoverage } = more.r;
  return { same: true, noise: { noiseFloorPixels, maskedCoverage } };
}

/**
 * Parse `--viewports`. Returns a string on failure rather than throwing, and
 * NEVER silently drops an entry it could not read: a typo'd `1920X1O80` that
 * quietly shrinks the sweep turns a passing run into a claim about screen sizes
 * nobody looked at.
 */
export function parseViewports(raw: string): ViewportSpec[] | string {
  const entries = (raw.trim() === "all" ? ALL_VIEWPORTS : raw)
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
  if (entries.length === 0) return "--viewports is empty";

  const seen = new Set<string>();
  const specs: ViewportSpec[] = [];
  for (const entry of entries) {
    // Artifact paths are keyed on the label, so a repeated entry would have
    // the second run overwrite the first's images while the report still
    // points both verdicts at the same file.
    if (seen.has(entry)) return `viewport '${entry}' appears twice in --viewports`;
    seen.add(entry);
    const named = parseViewport(entry);
    if (named) {
      specs.push({ label: entry, viewport: named, size: null });
      continue;
    }
    const m = /^(\d{2,5})x(\d{2,5})$/.exec(entry);
    if (!m) {
      return `invalid viewport: '${entry}' (use mobile|tablet|desktop or <width>x<height>)`;
    }
    const width = Number(m[1]);
    const height = Number(m[2]);
    specs.push({
      label: entry,
      viewport: width <= MOBILE_UA_MAX_WIDTH ? "mobile" : "desktop",
      size: { width, height },
    });
  }
  return specs;
}

/**
 * Fold the per-viewport verdicts into one.
 *
 * Order matters and is not arbitrary. `differs` beats `inconclusive` because it
 * is a positive finding — we saw a real difference somewhere, and that is
 * actionable whether or not another size failed to read. `inconclusive` beats
 * `identical` for the opposite reason. And an empty list is `inconclusive`: a
 * sweep that ran nothing has not established anything, least of all parity.
 */
export function aggregateVerdict(results: readonly HeatmapViewportResult[]): {
  verdict: HeatmapVerdict;
  reason?: string;
} {
  if (results.length === 0) {
    return { verdict: "inconclusive", reason: "no viewport was compared" };
  }
  const differing = results.filter((r) => r.verdict === "differs");
  if (differing.length > 0) {
    const total = differing.reduce((sum, r) => sum + (r.diffPixels ?? 0), 0);
    // `differs (0 pixels in total)` is a count that argues with the verdict
    // beside it, and a reader believes whichever half suits them. Only print
    // the number when it supports the sentence.
    const count = total > 0 ? ` (${total} pixels in total)` : "";
    return {
      verdict: "differs",
      reason: `${differing.length}/${results.length} viewports differ${count}: ${differing
        .map((r) => r.label)
        .join(", ")}`,
    };
  }
  const unread = results.filter((r) => r.verdict === "inconclusive");
  if (unread.length > 0) {
    return {
      verdict: "inconclusive",
      reason: `${unread.length}/${results.length} viewports could not be compared: ${unread
        .map((r) => `${r.label} (${r.reason ?? "no reason given"})`)
        .join("; ")}`,
    };
  }
  // The last line and the JSON's top level are what gets read: without this they say a plain match with prod.
  const baseOnly = results.filter((r) => notHeldToProd(r) !== null);
  if (baseOnly.length > 0) {
    return {
      verdict: "identical",
      reason: `${baseOnly.length}/${results.length} viewports judged against the base only, not a match with prod: ${baseOnly
        .map((r) => r.label)
        .join(", ")}`,
    };
  }
  return { verdict: "identical" };
}

/**
 * Below this many pixels, "identical" is not a finding about the page.
 *
 * A selector that lands on a collapsed wrapper — an `sr-only` label, a zero-
 * height flex child, a `display: contents` node whose box is a sliver — gives
 * a crop of a handful of pixels that trivially match on both sides, and the
 * gate returns 0 and exit 0. That is a green verdict produced by comparing
 * almost nothing, which is the failure this whole command is built to refuse;
 * `isBoxTreeInconclusive` enforces the analogous floor for the box tree.
 *
 * 100px is about a 10x10 icon: small enough that no real section trips it,
 * large enough that no degenerate match passes.
 */
export const MIN_COMPARABLE_PIXELS = TOLERANCES.visual.minComparablePixels.value;

export const EXIT_IDENTICAL = 0;
export const EXIT_DIFFERS = 1;
export const EXIT_INCONCLUSIVE = 2;

export function exitCodeFor(verdict: HeatmapVerdict): number {
  if (verdict === "identical") return EXIT_IDENTICAL;
  if (verdict === "differs") return EXIT_DIFFERS;
  return EXIT_INCONCLUSIVE;
}

/** Why this viewport is a page or a tool that failed. */
function failureOf(v: HeatmapViewportResult): string | null {
  if (v.failed) return v.failed;
  for (const name of ["prod", "cand"] as const)
    if (v[name].failed) return `${name}: ${v[name].failed}`;
  return null;
}

/**
 * Two equal error pages are one picture, and say nothing about the page. So a viewport with a failed side is never
 * `identical`, for every caller that reads only the verdict or the exit. A difference it shows stands.
 */
const refuseFailed = (r: HeatmapViewportResult): HeatmapViewportResult => {
  const failed = failureOf(r);
  return failed && r.verdict === "identical"
    ? { ...r, verdict: "inconclusive", reason: failed }
    : r;
};

const ANSWER: Record<HeatmapVerdict, Answer> = {
  identical: "same",
  differs: "different",
  inconclusive: "could not judge",
};
const viewportAnswer = (v: HeatmapViewportResult): Answer =>
  failureOf(v) ? "error" : ANSWER[v.verdict];

export function heatmapAnswer(r: Pick<HeatmapReport, "verdict" | "viewports">): Answer {
  const answer = answerOf(r.viewports.map(viewportAnswer));
  // The whole run can be inconclusive over clean viewports: a request it stopped may have been a read.
  return answer === "same" ? ANSWER[r.verdict] : answer;
}

export async function heatmapCommand(opts: HeatmapOptions): Promise<number> {
  /** Nothing was measured. With --json it stays on stderr, where it was: stdout is the report's or empty. */
  const refuse = (why: string, exit = EXIT_INCONCLUSIVE): number => {
    (opts.json ? console.error : console.log)(headline("error", "heatmap", exit, why));
    return exit;
  };
  const specs = parseViewports(opts.viewports);
  if (typeof specs === "string") {
    return refuse(specs);
  }
  const waitMs = Number.parseInt(opts.wait, 10);
  if (!Number.isFinite(waitMs) || waitMs < 0) {
    return refuse(`--wait ${opts.wait} is not a number of milliseconds`);
  }
  let loaded: ReturnType<typeof loadGolden> | undefined;
  if (opts.golden) {
    loaded = loadGolden(opts.golden);
    if ("error" in loaded) {
      return refuse(loaded.error);
    }
  }
  const rec = loaded && "rec" in loaded ? loaded.rec : undefined;
  const page = isValidUrl(opts.cand) ? pathAndQuery(opts.prod ?? opts.cand) : "/";
  const prodUrl = opts.prod ?? (rec ? new URL(page, rec.meta.prodUrl).toString() : "");
  if (!isValidUrl(prodUrl) || !isValidUrl(opts.cand) || (opts.base && !isValidUrl(opts.base))) {
    return refuse("--prod, --cand or --base is not a URL (--prod is optional only with --golden)");
  }
  const { capture, mismatch } = captureRules(opts.capture, rec?.meta.captureOptions, [
    prodUrl,
    opts.cand,
    opts.base,
  ]);

  const selector = opts.selector?.trim() || null;
  const candSelector = opts.candSelector?.trim() || selector;
  const mode: "page" | "section" = selector ? "section" : "page";

  mkdirSync(opts.outDir, { recursive: true });
  const prefix = `heatmap-${hashSelector(`${prodUrl}|${opts.cand}|${selector ?? "page"}`)}`;
  const prodFrom: Record<string, "golden" | "live"> = {};
  // What did not change is answered from the migration's cache, keyed by the recording (see engine/measure-cache.ts).
  const parityDir = rec ? migrationDir([opts.golden, process.cwd()]) : null;
  const recording = opts.golden && parityDir ? recordingId(opts.golden) : null;
  // Nor under options that stop requests or keep the banner: the cache's key does not name them, and a stopped write
  // must be seen again to be reported. `--block-tags` and `--consent` only reach it as the recording's own, in the key.
  const cache =
    recording &&
    parityDir &&
    !(capture?.blockWrites || capture?.keepConsent || capture?.browserPath) &&
    process.env.PARITY_MEASURE_CACHE !== "off"
      ? openMeasureCache(parityDir)
      : null;
  const reused: NonNullable<HeatmapReport["reused"]> = [];
  // Imported here, not at the top: the hub's preview module at load time closes an import cycle through the checks.
  const previews = cache ? await import("../hub/preview-run.ts") : null;
  const previewOf: PreviewOf = (url) =>
    previews && parityDir
      ? previewAt(previews.readPreviews(parityDir), url, (p) => previews.isOurs(p))
      : null;
  const said = (what: "prod" | "viewport", label: string, r: Reused, line: string) => {
    reused.push({ ...r, viewport: label, what });
    console.error(chalk.dim(`  ${label}: ${reusedLine(line, r)}`));
  };
  let read: Map<string, VaryingPage> | undefined;
  const varies = () => {
    read ??= variesMap(readProdVaries(opts.golden));
    return read;
  };

  let browser: Browser;
  try {
    browser = await launchBrowser({ headless: true, capture });
  } catch (err) {
    // Uncaught it was a stack and exit 1. The same code, as an answer.
    if (!(err instanceof BrowserPathError)) return refuse((err as Error).message, 1);
    // Nothing was compared: said as such, never a fallback to another browser.
    const report: HeatmapReport = {
      answer: "error",
      verdict: "inconclusive",
      reason: err.message,
      mode,
      prodUrl,
      candUrl: opts.cand,
      captureOptions: captureOptionsRecord(capture, null),
      viewports: [],
    };
    console.log(opts.json ? JSON.stringify(report) : heatmapText(report));
    return EXIT_INCONCLUSIVE;
  }
  // Prod from a recording made under other options is not the side this run would have captured.
  const ruleGap = rec ? mismatch : null;
  const results: HeatmapViewportResult[] = [];
  let captureRecord: CaptureOptionsRecord | undefined;
  try {
    for (const spec of specs) {
      // stderr, so --json stays one parseable line on stdout.
      let why: string | null = null;
      let prodGolden: CaptureResult | undefined;
      let varying: { key: string; offset: { x: number; y: number } } | undefined;
      if (rec) {
        if (ruleGap) why = ruleGap;
        else if (spec.size) why = `${spec.label} is not a recorded viewport`;
        else if (opts.prodStorageState || opts.prodCookies?.length)
          why = "prod is read as a logged-in / pinned visitor, which the recording was not";
        else {
          const g = goldenPage(rec, page, spec.viewport);
          prodGolden = usableProbe(g);
          if (!prodGolden) why = `the recording has no complete frame of ${page} at ${spec.label}`;
          else if (selector && g) {
            // One element: cut from the recorded frame where the recorded page has it, or read live.
            const at = artifactPaths(opts.outDir, prefix, spec.label);
            const key = {
              kind: "heatmap-golden-cut",
              source: "the recording",
              recording,
              page,
              viewport: spec.label,
              selector,
            };
            const files = { "prod.png": at.prod, "prod-repeat.png": at.prodRepeat };
            const hit = cache && !opts.fresh ? cache.get<GoldenCut>(key, { files }) : null;
            if (hit) said("prod", spec.label, hit.reused, `prod's cut of ${selector}`);
            const cut = hit ? placedAt(hit.value, at) : goldenSection(g, prodGolden, selector, at);
            // Decoding the recorded page's frame twice was half of a component's heatmap (10 s of 20 on a long page).
            if (!hit && !("why" in cut)) cache?.put(key, cut, files);
            prodGolden = "why" in cut ? undefined : { ...cut.capture, placement: cut.placement };
            if ("why" in cut) why = `\`${selector}\` cannot be placed in the recording: ${cut.why}`;
          }
          if (g && prodGolden)
            varying = { key: captureKey(g.cap), offset: frameOffset(prodGolden) };
        }
        console.error(
          chalk.dim(
            prodGolden
              ? `  ${spec.label}: ${goldenNote(rec)}`
              : `  ${spec.label}: ${why}; reading prod live from ${prodUrl}`,
          ),
        );
      }
      prodFrom[spec.label] = prodGolden ? "golden" : "live";
      const args = {
        spec,
        prodGolden,
        prodUrl,
        candUrl: opts.cand,
        selector,
        candSelector,
        prodStorageState: opts.prodStorageState,
        candStorageState: opts.candStorageState,
        prodCookies: parseCookieFlags(opts.prodCookies, prodUrl),
        waitMs,
        outDir: opts.outDir,
        prefix,
      };
      const settle = (r: HeatmapViewportResult) =>
        varying ? setAsideProdVaries(r, varies().get(varying.key), varying.offset) : r;
      const whole =
        cache && prodGolden && !opts.base && !opts.candStorageState
          ? viewportKey(previewOf, opts.cand, {
              recording,
              page,
              spec,
              selector,
              candSelector,
              waitMs,
            })
          : null;
      if (whole && !opts.fresh && mayReadCandidate()) {
        const hit = reuseViewport(cache as MeasureCache, whole.key, opts.outDir);
        if (hit) {
          said("viewport", spec.label, hit.reused, "this viewport's verdict");
          results.push(hit.value);
          continue;
        }
      }
      const cand = await compareViewportSafely(browser, args);
      if (!opts.base) {
        const r = settle(cand);
        if (whole) keepViewport(cache as MeasureCache, whole, r, opts.outDir, previewOf, opts.cand);
        results.push(r);
        continue;
      }
      // The base goes through the same pair of captures (same prod, same viewport), so what it
      // differs on is what main already carries.
      const base = await compareViewportSafely(browser, {
        ...args,
        candUrl: opts.base,
        prefix: `${prefix}-base`,
      });
      const baseUrl = opts.base;
      const { same, noise } = await sameAsBase(base, cand, async () => {
        const own = `${prefix}-vs-base`;
        const r = await compareViewportSafely(browser, {
          ...args,
          prodGolden: undefined,
          prodUrl: baseUrl,
          selector: candSelector ?? selector,
          prodStorageState: opts.candStorageState,
          prodCookies: [],
          prefix: own,
        });
        const at = artifactPaths(opts.outDir, own, spec.label);
        return {
          r,
          base: [at.prod, at.prodRepeat],
          cand: at.cand,
          masked: [at.prodMasked, at.candMasked],
        };
      });
      // Both sides settled before the subtraction: a varying region's finding is neither the PR's nor the base's.
      const settled = settle(cand);
      const d = viewportDelta(settle(base), settled, same);
      // After the subtraction too: a base with the same error page carries every finding of it.
      results.push(
        refuseFailed({
          ...settled,
          ...noise,
          verdict: d.verdict,
          reason: d.reason,
          findings: d.introduced,
          absolute: {
            verdict: settled.verdict,
            reason: settled.reason,
            findings: settled.findings,
            preExisting: d.preExisting,
          },
        }),
      );
    }
  } finally {
    captureRecord = captureOptionsRecord(capture, browser);
    await browser.close().catch(() => undefined);
  }

  const aggregated = aggregateVerdict(results);
  // A request stopped that may have been a read can leave both sides equally empty: not identical.
  const stoppedRead = aggregated.verdict === "identical" ? stoppedReadReason(captureRecord) : null;
  const { verdict, reason } = stoppedRead
    ? { verdict: "inconclusive" as const, reason: stoppedRead }
    : aggregated;
  const report: HeatmapReport = {
    answer: heatmapAnswer({ verdict, viewports: results }),
    verdict,
    reason,
    mode,
    prodUrl,
    candUrl: opts.cand,
    ...(rec ? { prodFrom, goldenRecordedAt: rec.meta.recordedAt } : {}),
    ...(opts.base ? { baseUrl: opts.base } : {}),
    ...(captureRecord ? { captureOptions: captureRecord } : {}),
    viewports: results,
    ...(reused.length ? { reused } : {}),
  };

  if (opts.pr) {
    // Reporting, never the gate. A PR comment that fails to publish must not
    // turn a rejection into a pass, so its outcome is printed and discarded —
    // the exit code below still comes from the measurement alone.
    await postQaComment({ report, pr: opts.pr, repo: opts.repo }).catch((err: Error) => {
      console.error(chalk.yellow(`  aviso: não foi possível publicar no PR — ${err.message}`));
    });
  }

  console.log(opts.json ? JSON.stringify(report) : heatmapText(report));

  return exitCodeFor(verdict);
}

/**
 * Where a finding's px start in the recorded full-page frame, which is where production's varying regions are named:
 * the component's own box when prod is a crop of that frame (`goldenSection`: CSS px, cut at × dpr), else its origin.
 */
export function frameOffset(prod: Pick<CaptureResult, "side" | "placement">): {
  x: number;
  y: number;
} {
  const dpr = prod.side.devicePixelRatio || 1;
  const at = prod.placement;
  return at ? { x: at.x * dpr, y: at.y * dpr } : { x: 0, y: 0 };
}

/**
 * Production's own variation on one viewport compared with the recording (#908), by the rule `run --golden` sets
 * aside with (`varyingRegionOf`): a finding wholly inside a varying region leaves `findings` for `prodVaries.setAside`,
 * so an author is not sent to correct a banner that rotates. Every other finding stays. A viewport that differed
 * only by what was set aside is `inconclusive`, never `identical`: its pixels still differ, nothing showed they are
 * the candidate's. A placement judged against prod, or a hotspot no finding explains, keeps it `differs`.
 */
export function setAsideProdVaries(
  r: HeatmapViewportResult,
  page: VaryingPage | undefined,
  offset: { x: number; y: number },
): HeatmapViewportResult {
  const state = page?.state ?? "unchecked";
  const reason = page ? page.reason : "the recording was not measured against itself";
  const setAside: NonNullable<HeatmapViewportResult["prodVaries"]>["setAside"] = [];
  const findings = r.findings.filter((f) => {
    const region = varyingRegionOf(f, page, undefined, offset);
    if (region) setAside.push({ ...f, region });
    return !region;
  });
  const prodVaries = { state, ...(reason ? { reason } : {}), setAside };
  if (!setAside.length) return { ...r, prodVaries };
  const said = `${setAside.length} difference(s) lie wholly inside regions where production varies by itself, set aside`;
  const onlyThose =
    r.verdict === "differs" &&
    !findings.length &&
    !r.placement?.judged.length &&
    setAside.length >= r.hotspots.length;
  return {
    ...r,
    findings,
    prodVaries,
    ...(onlyThose
      ? { verdict: "inconclusive" as const, reason: `${said}; nothing else differs` }
      : r.verdict === "differs"
        ? { reason: `${r.reason ?? "differs"}; ${said}` }
        : {}),
  };
}

export interface CompareArgs {
  spec: ViewportSpec;
  /** Prod's recorded frames for this viewport; when set, prod is not loaded. */
  prodGolden?: CaptureResult;
  prodUrl: string;
  candUrl: string;
  selector: string | null;
  candSelector: string | null;
  prodStorageState?: string;
  candStorageState?: string;
  prodCookies?: ContextOptions["cookies"];
  waitMs: number;
  outDir: string;
  prefix: string;
}

async function compareViewport(
  browser: Browser,
  args: CompareArgs,
): Promise<HeatmapViewportResult> {
  const { spec } = args;
  const paths = artifactPaths(args.outDir, args.prefix, spec.label);

  const [prod, cand] = await Promise.all([
    args.prodGolden
      ? Promise.resolve<CaptureResult>({
          side: args.prodGolden.side,
          repeatScreenshot: args.prodGolden.repeatScreenshot,
          repeatError: args.prodGolden.repeatError,
          boxTree: args.prodGolden.boxTree,
          placement: args.prodGolden.placement,
          covered: args.prodGolden.covered,
        })
      : captureSide(browser, {
          spec,
          url: args.prodUrl,
          selector: args.selector,
          storageState: args.prodStorageState,
          cookies: args.prodCookies,
          waitMs: args.waitMs,
          outPath: paths.prod,
          repeatPath: paths.prodRepeat,
        }),
    captureSide(browser, {
      spec,
      url: args.candUrl,
      selector: args.candSelector,
      storageState: args.candStorageState,
      waitMs: args.waitMs,
      outPath: paths.cand,
      repeatPath: null,
      // An element's own screenshot draws fixed elements at another height than a full-page frame does.
      hideFixed: Boolean(args.prodGolden?.covered?.length),
    }),
  ]);

  const judged = judgePair({
    spec,
    paths,
    prod: prod.side,
    cand: cand.side,
    prodRepeatScreenshot: prod.repeatScreenshot,
    prodRepeatError: prod.repeatError,
    prodBoxTree: prod.boxTree,
    candBoxTree: cand.boxTree,
    covered: prod.covered,
  });
  return prod.placement && cand.placement
    ? withPlacement(judged, prod.placement, cand.placement)
    : judged;
}

/**
 * The component's box against prod's. Sideways (x) and width are the component's own: an offset there fails a
 * verdict that the crops alone would pass. A move down (y) and the gaps to its neighbours come from what sits
 * above it or beside it as often as from it, so they are named and left. A page of another width moves every
 * centred element: then x is named, not judged.
 */
export function withPlacement(
  r: HeatmapViewportResult,
  prod: Placement,
  cand: Placement,
): HeatmapViewportResult {
  const judged: string[] = [];
  const named: string[] = [];
  const px = (n: number) => `${Math.round(n * 10) / 10}px`;
  const dx = cand.x - prod.x;
  const dw = cand.width - prod.width;
  const dy = cand.y - prod.y;
  const sameWidthPage =
    prod.pageWidth == null ||
    cand.pageWidth == null ||
    Math.abs(prod.pageWidth - cand.pageWidth) <= 1;
  if (Math.abs(dx) > SUBPIXEL_PX) {
    const line = `it starts ${px(Math.abs(dx))} ${dx > 0 ? "right" : "left"} of prod's (x ${px(prod.x)} → ${px(cand.x)})`;
    if (sameWidthPage) judged.push(line);
    else
      named.push(
        `${line}, on a page ${px(cand.pageWidth as number)} wide against ${px(prod.pageWidth as number)}`,
      );
  }
  if (Math.abs(dw) > SUBPIXEL_PX)
    judged.push(
      `it is ${px(Math.abs(dw))} ${dw > 0 ? "wider" : "narrower"} than prod's (width ${px(prod.width)} → ${px(cand.width)})`,
    );
  if (Math.abs(dy) > SUBPIXEL_PX)
    named.push(
      `it sits ${px(Math.abs(dy))} ${dy > 0 ? "lower" : "higher"} on the page (y ${px(prod.y)} → ${px(cand.y)}): what is above it decides that, not this component`,
    );
  for (const [k, label] of [
    ["gapAbove", "above"],
    ["gapBelow", "below"],
  ] as const) {
    const [a, b] = [prod[k], cand[k]];
    if (a != null && b != null && Math.abs(b - a) > SUBPIXEL_PX)
      named.push(
        `the room ${label} it is ${px(b)} against prod's ${px(a)}: its own margin or its neighbour's`,
      );
  }
  const placement = { prod, cand, judged, named };
  if (!judged.length || r.verdict === "inconclusive") return { ...r, placement };
  return {
    ...r,
    placement,
    verdict: "differs",
    reason: r.verdict === "differs" ? r.reason : `placement: ${judged.join("; ")}`,
  };
}

/** The commit a hub preview serves at a URL, or null (`previewAt`). */
type PreviewOf = (url: string) => { sha: string; pid: number } | null;

type GoldenCut = Exclude<ReturnType<typeof goldenSection>, { why: string }>;

/** A stored cut, its two crops already copied to this run's paths (`MeasureCache.get`). */
const placedAt = (cut: GoldenCut, at: ArtifactPaths): GoldenCut => ({
  ...cut,
  capture: {
    ...cut.capture,
    side: { ...cut.capture.side, screenshot: at.prod },
    repeatScreenshot: at.prodRepeat,
  },
});

/**
 * The key of one viewport's whole answer, or null when the candidate has no commit to key by. Only a hub preview
 * has one (it serves exactly one commit, `previewAt`); an agent's own server or any other URL is measured every time.
 */
function viewportKey(
  previewOf: PreviewOf,
  cand: string,
  k: {
    recording: string | null;
    page: string;
    spec: ViewportSpec;
    selector: string | null;
    candSelector: string | null;
    waitMs: number;
  },
): { key: object; preview: { sha: string; pid: number } } | null {
  const preview = previewOf(cand);
  if (!preview) return null;
  const { spec, ...rest } = k;
  return {
    preview,
    key: {
      kind: "heatmap-viewport",
      source: `the candidate at commit ${preview.sha.slice(0, 7)}`,
      ...rest,
      commit: preview.sha,
      candPath: pathAndQuery(cand),
      viewport: spec.label,
      size: spec.size,
    },
  };
}

/** The artifacts a result names under `outDir` (the prod frame of a recording is not one of them: it stays there). */
function artifactsOf(r: HeatmapViewportResult, outDir: string): Record<string, string> {
  const root = `${resolve(outDir)}/`;
  const json = JSON.stringify(r);
  const files: Record<string, string> = {};
  for (const m of json.matchAll(/"([^"]+\.png)"/g)) {
    const path = m[1] as string;
    if (path.startsWith(root) && !path.slice(root.length).includes("/"))
      files[path.slice(root.length)] = path;
  }
  return files;
}

/** Stores a clean, whole answer measured on a preview that served one commit throughout; anything else is not kept. */
function keepViewport(
  cache: MeasureCache,
  at: { key: object; preview: { sha: string; pid: number } },
  r: HeatmapViewportResult,
  outDir: string,
  previewOf: PreviewOf,
  cand: string,
): void {
  if (r.verdict === "inconclusive" || r.prod.error || r.cand.error) return;
  if (!samePreview(at.preview, previewOf(cand))) return;
  cache.put(at.key, { outDir: resolve(outDir), result: r }, artifactsOf(r, outDir));
}

/** A kept answer, its files copied into this run's `outDir` and every path in it pointed there. */
function reuseViewport(
  cache: MeasureCache,
  key: object,
  outDir: string,
): { value: HeatmapViewportResult; reused: Reused } | null {
  type Kept = { outDir: string; result: HeatmapViewportResult };
  const to = `${resolve(outDir)}/`;
  const hit = cache.get<Kept>(key, {
    maxAgeMs: CANDIDATE_TTL_MS,
    files: (kept) =>
      Object.fromEntries(
        Object.keys(artifactsOf(kept.result, kept.outDir)).map((n) => [n, to + n]),
      ),
  });
  if (!hit) return null;
  const from = `${hit.value.outDir}/`;
  const value = JSON.parse(JSON.stringify(hit.value.result).split(from).join(to));
  return { value, reused: hit.reused };
}

/**
 * A viewport that throws must not take the sweep with it.
 *
 * `heatmapCommand` exits with `exitCodeFor(verdict)`, and an uncaught rejection
 * makes Node exit 1 — which this command defines as "the candidate differs".
 * So a Chromium OOM on viewport 5 of 6 would discard four good results and
 * report a defect nobody measured. Every failure has to arrive as a verdict.
 */
export async function compareViewportSafely(
  browser: Browser,
  args: CompareArgs,
): Promise<HeatmapViewportResult> {
  try {
    return refuseFailed(await compareViewport(browser, args));
  } catch (err) {
    const reason = `viewport failed to run: ${(err as Error).message}`;
    return { ...emptyResult(args.spec), verdict: "inconclusive", reason, failed: reason };
  }
}

/** The shape every verdict starts from, with nothing measured yet. */
function emptyResult(spec: ViewportSpec): Omit<HeatmapViewportResult, "verdict"> {
  const blank: HeatmapSide = {
    selector: null,
    matches: null,
    rect: null,
    screenshot: null,
    imageHosts: [],
    devicePixelRatio: 1,
    fontsStatus: "unknown",
  };
  return {
    label: spec.label,
    width: spec.size?.width ?? null,
    height: spec.size?.height ?? null,
    prod: blank,
    cand: blank,
    size: { prod: null, cand: null, matched: false },
    diffPixels: null,
    pctDiff: null,
    noiseFloorPixels: null,
    maskedCoverage: null,
    boundingBox: null,
    hotspots: [],
    findings: [],
    heatmapPath: null,
  };
}

export interface ArtifactPaths {
  prod: string;
  prodRepeat: string;
  cand: string;
  diff: string;
  noise: string;
  /** Copies with prod's unreproducible pixels struck out — what was compared. */
  prodMasked: string;
  candMasked: string;
}

export function artifactPaths(outDir: string, prefix: string, label: string): ArtifactPaths {
  const at = (suffix: string) => resolve(outDir, `${prefix}-${label}-${suffix}.png`);
  return {
    prod: at("prod"),
    prodRepeat: at("prod-repeat"),
    cand: at("cand"),
    diff: at("diff"),
    noise: at("noise"),
    prodMasked: at("prod-masked"),
    candMasked: at("cand-masked"),
  };
}

export interface JudgeArgs {
  spec: ViewportSpec;
  paths: ArtifactPaths;
  prod: HeatmapSide;
  cand: HeatmapSide;
  /**
   * Second capture of prod. REQUIRED: the noise floor is what licenses demanding
   * zero, so a run without one has not earned the demand. `null` is a verdict of
   * `inconclusive`, not a fast path — see {@link judgePair}.
   */
  prodRepeatScreenshot: string | null;
  /** Why the repeat is missing, when it is. Surfaced in the reason. */
  prodRepeatError?: string;
  prodBoxTree?: BoxTreeResult | BoxTreeNotFound;
  candBoxTree?: BoxTreeResult | BoxTreeNotFound;
  covered?: Covered[];
}

/**
 * Turn two captures into a verdict.
 *
 * Split out of `compareViewport` so the browser owns capture and this owns
 * judgement — the same division `diff/box-tree.ts` draws, and for the same
 * reason: every rule below is one a test has to be able to pin without driving
 * Chromium, because these rules ARE the gate.
 */
export function judgePair(args: JudgeArgs): HeatmapViewportResult {
  const { spec, paths, prod, cand } = args;
  const base = {
    label: spec.label,
    width: spec.size?.width ?? null,
    height: spec.size?.height ?? null,
    prod,
    cand,
    size: { prod: null, cand: null, matched: false },
    diffPixels: null,
    pctDiff: null,
    noiseFloorPixels: null,
    maskedCoverage: null,
    boundingBox: null,
    hotspots: [],
    findings: [],
    heatmapPath: null,
  } satisfies Omit<HeatmapViewportResult, "verdict">;

  const blocked = firstBlocker(prod, cand);
  if (blocked) return { ...base, verdict: "inconclusive", reason: blocked };

  // Before the pixels, because overflow moves every one of them: the page
  // widens, the full-page frame changes size, and the diff reports offset and
  // letter-spacing noise everywhere instead of the one element that is too wide.
  const overflow = judgeHorizontalOverflow(prod, cand);
  if (overflow?.verdict === "inconclusive") {
    return { ...base, verdict: "inconclusive", reason: overflow.reason };
  }
  if (overflow) {
    return {
      ...base,
      findings: [overflow.finding],
      verdict: "differs",
      reason: overflow.finding.summary,
    };
  }

  // The instrument's own reading, before the candidate's. Two captures of PROD
  // taken moments apart: whatever differs between them is this page moving on
  // its own, and no candidate can be held to reproducing it.
  //
  // Mandatory, not best-effort. This measurement is the entire licence for
  // demanding zero, so a run that skipped it has not earned the demand — and
  // `noiseFloorPixels: null` renders exactly like `0` everywhere downstream,
  // which is "we never checked" wearing the face of "we checked and it was
  // clean". That is the failure this command exists to refuse.
  if (!args.prodRepeatScreenshot) {
    return {
      ...base,
      verdict: "inconclusive",
      reason: `prod's second capture is missing, so its noise floor is unknown and zero cannot be demanded${
        args.prodRepeatError ? ` (${args.prodRepeatError})` : ""
      }`,
    };
  }

  let noiseFloorPixels: number;
  let maskedCoverage: number;
  let comparePaths: { prod: string; cand: string };
  let covered: HeatmapViewportResult["covered"];
  try {
    const mask = buildNoiseMask(prod.screenshot as string, args.prodRepeatScreenshot);
    if (!mask) {
      return {
        ...base,
        verdict: "inconclusive",
        reason: "prod is not a stable size across two captures — the page was still growing",
      };
    }
    noiseFloorPixels = mask.masked;
    maskedCoverage = mask.coverage;

    // Past the ceiling the remainder is not worth a verdict: "identical apart
    // from the fifth of the page we did not look at" is a pass produced by not
    // looking, which is the thing every other guard here exists to prevent.
    if (mask.coverage > MAX_MASK_COVERAGE) {
      return {
        ...base,
        noiseFloorPixels,
        maskedCoverage,
        verdict: "inconclusive",
        reason: `prod could not reproduce ${(mask.coverage * 100).toFixed(1)}% of the frame across two captures (${mask.masked} px) — too much of the page is in motion to hold the candidate to anything (noise heatmap: ${paths.noise})`,
      };
    }

    // Size check BEFORE masking, not after. The mask is built from prod's two
    // captures, so applying it to a candidate of a different size throws —
    // and that throw used to surface as "prod's self-check failed", blaming
    // the reference for the candidate's defect. Different dimensions is its
    // own verdict and it is the most important one this command gives.
    const candSize = readPngSize(cand.screenshot as string);
    if (!candSize) {
      return {
        ...base,
        noiseFloorPixels,
        maskedCoverage,
        verdict: "inconclusive",
        reason: "the candidate screenshot could not be read",
      };
    }
    if (candSize.width !== mask.width || candSize.height !== mask.height) {
      return {
        ...base,
        size: {
          prod: [mask.width, mask.height],
          cand: [candSize.width, candSize.height],
          matched: false,
        },
        noiseFloorPixels,
        maskedCoverage,
        verdict: "inconclusive",
        reason: `different dimensions (prod ${mask.width}×${mask.height}, cand ${candSize.width}×${candSize.height}) — the comparison would only look at the intersection`,
      };
    }

    if (args.covered?.length) {
      const added = maskRects(mask, args.covered);
      covered = {
        coverage: added / (mask.width * mask.height),
        names: args.covered.map((c) => c.name),
      };
    }

    if (mask.masked > 0 || covered) {
      // Strike the moving pixels out of BOTH sides and compare the copies. The
      // mask is derived from prod's own failure to reproduce itself, not chosen
      // by anyone — which is what keeps this from being the tolerance knob this
      // command deliberately does not have.
      applyMask(prod.screenshot as string, mask, paths.prodMasked);
      applyMask(cand.screenshot as string, mask, paths.candMasked);
      comparePaths = { prod: paths.prodMasked, cand: paths.candMasked };
    } else {
      comparePaths = { prod: prod.screenshot as string, cand: cand.screenshot as string };
    }
  } catch (err) {
    return {
      ...base,
      verdict: "inconclusive",
      reason: `prod's self-check failed: ${(err as Error).message}`,
    };
  }

  let diff: ReturnType<typeof diffScreenshots>;
  try {
    diff = diffScreenshots(comparePaths.prod, comparePaths.cand, paths.diff, {
      threshold: 0,
      maxPctDiff: 0,
    });
  } catch (err) {
    return {
      ...base,
      noiseFloorPixels,
      maskedCoverage,
      verdict: "inconclusive",
      reason: `could not compare the screenshots: ${(err as Error).message}`,
    };
  }

  const size = { prod: diff.prodSize, cand: diff.candSize, matched: !diff.cropped };

  if (diff.cropped) {
    // The crop is why a shorter cand can score zero. It is the largest
    // difference there is, and it is the one the number cannot show.
    return {
      ...base,
      size,
      noiseFloorPixels,
      maskedCoverage,
      heatmapPath: paths.diff,
      verdict: "inconclusive",
      reason: `different dimensions (prod ${fmtSize(diff.prodSize)}, cand ${fmtSize(diff.candSize)}) — the comparison would only look at the intersection`,
    };
  }

  const comparedPixels = diff.width * diff.height;
  if (comparedPixels < MIN_COMPARABLE_PIXELS) {
    return {
      ...base,
      size,
      noiseFloorPixels,
      maskedCoverage,
      verdict: "inconclusive",
      reason: `only ${comparedPixels} pixels were compared (${diff.width}×${diff.height}) — the selector resolves to something too small to be a verdict about the page`,
    };
  }

  // `minComponentPixels: 1` — the default 50px floor exists to keep
  // anti-aliasing specks out of an LLM's way. Here a speck is a failure, so a
  // hotspot list that hid it would disagree with the verdict beside it.
  // Nothing differs: decoding the diff again to find no region cost 4 s on a long page, on the answer every fix loop
  // is waiting for.
  const analysis =
    diff.diffPixels === 0
      ? { boundingBox: null, hotspots: [] }
      : analyzeHeatmapRegions(paths.diff, { minComponentPixels: 1 });

  // What floated over production hides the component there. The rest is judged to zero as always, and a difference in
  // it stands; a clean rest says "identical" only when little was hidden, by the same ceiling as prod's own motion.
  const hidden = covered
    ? `${(covered.coverage * 100).toFixed(1)}% of it is under what floated over production's page in the recording (${covered.names.join(", ")}) and was not compared`
    : undefined;
  const unseen = diff.diffPixels === 0 && (covered?.coverage ?? 0) > MAX_MASK_COVERAGE;

  return {
    ...base,
    ...(covered ? { covered } : {}),
    size,
    noiseFloorPixels,
    maskedCoverage,
    diffPixels: diff.diffPixels,
    pctDiff: diff.pctDiff,
    boundingBox: analysis.boundingBox,
    hotspots: analysis.hotspots,
    findings: explainHotspots(
      analysis.hotspots,
      prod,
      cand,
      paths,
      args.prodBoxTree,
      args.candBoxTree,
    ),
    heatmapPath: paths.diff,
    verdict: unseen ? "inconclusive" : diff.diffPixels === 0 ? "identical" : "differs",
    reason:
      diff.diffPixels === 0
        ? unseen
          ? `the rest is identical, but ${hidden}`
          : hidden
        : `${diff.diffPixels} differing pixels in ${analysis.hotspots.length} region(s)${hidden ? `; ${hidden}` : ""}`,
  };
}

/**
 * Does the candidate overflow sideways where prod does not?
 *
 * Only a candidate that overflows MORE than prod is its defect. Equal overflow
 * on both sides is prod's own layout, reproduced — not a diff, so the pixels
 * still decide (`null`). Prod-only overflow is not something the candidate can
 * be failed for either.
 *
 * An unmeasured side (`undefined`, the read threw) is the trap. An unmeasured
 * cand is `inconclusive`, never a fall-through: content sticking out past the
 * right edge can sit outside a full-page frame, so the pixels may come back
 * clean about exactly the defect nobody read. An unmeasured prod only matters
 * when cand overflows — then there is no baseline to call it a regression
 * against. A cand measured as fitting makes prod's reading irrelevant.
 */
export function judgeHorizontalOverflow(
  prod: Pick<HeatmapSide, "horizontalOverflow">,
  cand: Pick<HeatmapSide, "horizontalOverflow">,
):
  | { verdict: "differs"; finding: HotspotFinding }
  | { verdict: "inconclusive"; reason: string }
  | null {
  const c = cand.horizontalOverflow;
  if (c === undefined)
    return { verdict: "inconclusive", reason: "cand horizontal overflow not measured" };
  if (c === null) return null;
  if (prod.horizontalOverflow === undefined) {
    return {
      verdict: "inconclusive",
      reason: `prod horizontal overflow not measured, so cand's ${c.px}px overflow cannot be judged a regression`,
    };
  }
  const prodPx = prod.horizontalOverflow?.px ?? 0;
  if (c.px <= prodPx) return null;
  const culprit = c.widest
    ? `widest offender \`${c.widest.selector}\` ends ${c.widest.overflowPx}px past it`
    : "no single element was found past the edge";
  const baseline = prodPx > 0 ? `prod overflows ${prodPx}px` : "prod fits";
  return {
    verdict: "differs",
    finding: {
      type: "horizontal-overflow",
      // Not a diff region, so no diff pixels: the box is the offender, or the strip past the edge.
      hotspot: {
        ...(c.widest?.rect ?? { x: c.clientWidth, y: 0, width: c.px, height: 0 }),
        pixelCount: 0,
      },
      nodes: [],
      summary: `cand scrolls sideways: the page is ${c.px}px wider than its ${c.clientWidth}px viewport (${baseline}); ${culprit} — fix that before reading any pixel diff, every position is shifted by it`,
      truncated: false,
    },
  };
}

/**
 * Name what each hotspot is. Best-effort by design: the verdict is already
 * decided by the time this runs, so a box tree that failed to read downgrades
 * the explanation, never the finding. A red blob with no name is still a red
 * blob — it just costs the fixer more.
 */
export function explainHotspots(
  hotspots: readonly BBox[],
  prod: HeatmapSide,
  cand: HeatmapSide,
  paths: ArtifactPaths,
  prodBoxTree?: BoxTreeResult | BoxTreeNotFound,
  candBoxTree?: BoxTreeResult | BoxTreeNotFound,
): HotspotFinding[] {
  if (hotspots.length === 0) return [];

  const p = prodBoxTree;
  const c = candBoxTree;
  const paired =
    p?.found && c?.found
      ? diffBoxTrees(p.nodes, c.nodes, {
          truncated: p.truncated || c.truncated,
          // Zero, not the default 1px. This command fails a verdict on a single
          // differing pixel, so an explainer that discards sub-pixel deltas
          // would routinely report "no delta explains this" about exactly the
          // differences the verdict was rejecting for.
          tolerancePx: 0,
          // Uncapped. The default 200 is a reading-length limit for a printed
          // table; here the list is a lookup, and a full-page `body` tree
          // easily holds more. The cut is by weight, so a 4px carousel offset
          // (weight 4) falls below every 8-point value change on the page and
          // vanishes — leaving whatever delta survived on a container, on
          // live runs `body`'s background, to be blamed for the blob instead.
          maxDeltas: Number.POSITIVE_INFINITY,
        })
      : null;

  return attributeHotspots({
    hotspots,
    nodes: p?.found ? p.nodes : [],
    candNodes: c?.found ? c.nodes : [],
    deltas: paired?.deltas ?? [],
    truncated: paired?.truncated ?? true,
    imageHostDelta: hostsOnOneSideOnly(prod.imageHosts, cand.imageHosts),
  });
}

/**
 * Everything that means "we did not compare two comparable things". Returns the
 * first reason, or null when the pair is safe to diff.
 */
function firstBlocker(prod: HeatmapSide, cand: HeatmapSide): string | null {
  for (const [name, side] of [
    ["prod", prod],
    ["cand", cand],
  ] as const) {
    if (side.error) return `${name}: ${side.error}`;
    // Before "no screenshot", because the selector is usually WHY there is no
    // screenshot, and "no screenshot was produced" sends the reader
    // looking for a capture bug that is not there.
    //
    // Matching nothing is the obvious case; matching several is the quiet one.
    // `.first()` then picks whichever the DOM happens to order first, and the
    // two sides can silently land on different elements — a comparison of the
    // wrong pair reads exactly like a comparison of the right one.
    if (side.matches !== null && side.matches !== 1) {
      return `${name}: selector '${side.selector}' matched ${side.matches} elements (must match exactly 1) — \`parity locate\` resolves which node each side means`;
    }
    if (!side.screenshot) return `${name}: no screenshot was produced`;
  }
  if (prod.devicePixelRatio !== cand.devicePixelRatio) {
    return `different deviceScaleFactor (prod ${prod.devicePixelRatio}x, cand ${cand.devicePixelRatio}x) — the same screen rasterised at different densities never matches pixel for pixel`;
  }
  for (const [name, side] of [
    ["prod", prod],
    ["cand", cand],
  ] as const) {
    // A webfont that never arrived is the single most common source of text
    // diff nobody can fix by editing CSS, and it is invisible in the heatmap:
    // the fallback face renders, so the pixels differ and the styles agree.
    if (side.fontsStatus !== "loaded") {
      return `${name}: fonts were still loading (document.fonts.status = "${side.fontsStatus}")`;
    }
  }
  return null;
}

interface CaptureArgs {
  spec: ViewportSpec;
  url: string;
  selector: string | null;
  storageState?: string;
  cookies?: ContextOptions["cookies"];
  waitMs: number;
  outPath: string;
  /** When set, take a second screenshot here for the noise-floor read. */
  repeatPath: string | null;
  /** Photograph the component with nothing fixed over it (`CaptureResult.covered`). */
  hideFixed?: boolean;
}

/** Leaves what holds the component, or is it, in place. `opacity`, not `visibility`: a child can undo the latter. */
export async function hideFixedOver(page: Page, selector: string): Promise<() => Promise<void>> {
  await page.evaluate((sel) => {
    const root = document.querySelector(sel);
    for (const el of document.body.querySelectorAll("*"))
      if (!el.contains(root) && getComputedStyle(el).position === "fixed")
        el.setAttribute("data-parity-hidden", "");
    const style = document.createElement("style");
    style.id = "parity-hidden";
    style.textContent = "[data-parity-hidden]{opacity:0!important;transition:none!important}";
    document.head.append(style);
  }, selector);
  // The box tree is read after the picture, and must name the page's own styles.
  return () => page.evaluate(() => document.getElementById("parity-hidden")?.remove());
}

async function captureSide(browser: Browser, args: CaptureArgs): Promise<CaptureResult> {
  const side: HeatmapSide = {
    selector: args.selector,
    matches: null,
    rect: null,
    screenshot: null,
    imageHosts: [],
    devicePixelRatio: 1,
    fontsStatus: "unknown",
  };
  let repeatScreenshot: string | null = null;
  let repeatError: string | undefined;
  let boxTree: BoxTreeResult | BoxTreeNotFound | undefined;

  const ctx = await newContext(browser, {
    viewport: args.spec.viewport,
    viewportSize: args.spec.size ?? undefined,
    // Pin the device pixel ratio to 1 for this comparison specifically. The
    // mobile preset ships dsr 2.625 and the tablet one 2, which buys nothing
    // here and costs three ways: the box-tree rects that name each hotspot are
    // CSS pixels, so attribution would need a scale factor to stay honest; the
    // full-page buffer is 7x larger on mobile, against a repo history of
    // exit-137; and Chromium's ~16384px screenshot ceiling arrives at only
    // ~6200 CSS px of content, which a storefront home page passes — clipping
    // BOTH sides identically, which reads as parity over a page half of which
    // was never captured. This gate compares layout, not rasterisation quality.
    deviceScaleFactor: 1,
    hideScrollbars: true,
    ...(args.storageState ? { storageState: args.storageState } : {}),
    cookies: args.cookies,
  });
  const page = await ctx.newPage();
  try {
    const res = await page.goto(args.url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    const status = res?.status() ?? 0;
    if (status >= 500) side.failed = `the page answered HTTP ${status}`;
    await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
    // The full-page scroll owns a 30s budget and is the most expensive step in
    // a capture. A section already inside the first viewport has loaded
    // already, so scrolling the whole document to photograph a header is pure
    // cost, paid twice a viewport on every dispatch. Page mode always scrolls:
    // there the subject IS everything below the fold.
    await settlePage(page, {
      waitMs: args.waitMs,
      dismissCookies: true,
      scroll: !(await isAlreadyOnScreen(page, args.selector)),
      ...(args.selector ? { scrollUntilPast: args.selector } : {}),
    });

    if (!args.selector) {
      await page.screenshot({ path: args.outPath, fullPage: true, animations: "disabled" });
      const whole = await probeFullPage(page, args.outPath, args.repeatPath);
      if (side.failed) whole.side.failed = side.failed;
      return whole;
    }

    side.devicePixelRatio = await page.evaluate(() => window.devicePixelRatio);
    side.fontsStatus = await page.evaluate(() => document.fonts?.status ?? "unknown");
    side.horizontalOverflow = await readHorizontalOverflow(page);

    const loc = page.locator(args.selector);
    side.matches = await loc.count();
    if (side.matches !== 1) return { side, repeatScreenshot };
    side.rect = await loc.first().boundingBox({ timeout: 3_000 });
    const placement = await readPlacement(page, args.selector);
    const show = args.hideFixed ? await hideFixedOver(page, args.selector) : undefined;
    const err = await captureSectionScreenshot(page, args.selector, args.outPath);
    await show?.();
    if (err) side.error = err;
    else side.screenshot = args.outPath;

    // Read AFTER the screenshot, against the same root the crop used, so the
    // node rects and the hotspot coordinates share an origin. That shared
    // origin is the whole reason a hotspot can be resolved to an element.
    boxTree = await readBoxTree(page, args.selector).catch(() => undefined);

    side.imageHosts = await readImageHosts(page, args.selector);

    if (args.repeatPath && side.screenshot) {
      // See `probeFullPage` for why ~600ms and why one navigation.
      await page.waitForTimeout(600);
      const err = await captureSectionScreenshot(page, args.selector, args.repeatPath);
      // Record WHY, not just that it did not happen: `judgePair` turns a
      // missing repeat into `inconclusive`, and a verdict whose reason is
      // "the repeat is missing" with no cause sends the reader nowhere.
      if (err) repeatError = err;
      else repeatScreenshot = args.repeatPath;
    }
    return { side, repeatScreenshot, repeatError, boxTree, ...(placement ? { placement } : {}) };
  } catch (err) {
    side.error = (err as Error).message;
    side.failed = side.error;
    repeatError ??= (err as Error).message;
  } finally {
    await page.close().catch(() => undefined);
    await ctx.close().catch(() => undefined);
  }
  return { side, repeatScreenshot, repeatError, boxTree };
}

/**
 * The element's box in document coordinates and the room to its element siblings, counted as `readBoxTree` counts
 * them (the tags it skips are skipped here too), so a recorded prod and a live cand are measured alike.
 */
async function readPlacement(page: Page, selector: string): Promise<Placement | undefined> {
  return page
    .evaluate(
      ({ sel, skip }) => {
        const el = document.querySelector(sel);
        if (!el) return undefined;
        const doc = (e: Element) => {
          const r = e.getBoundingClientRect();
          return {
            x: r.x + window.scrollX,
            y: r.y + window.scrollY,
            width: r.width,
            height: r.height,
          };
        };
        const sib = (e: Element, dir: "previousElementSibling" | "nextElementSibling") => {
          let s = e[dir];
          while (s && skip.includes(s.tagName.toLowerCase())) s = s[dir];
          return s;
        };
        const r = doc(el);
        const prev = sib(el, "previousElementSibling");
        const next = sib(el, "nextElementSibling");
        const round = (n: number) => Math.round(n * 100) / 100;
        return {
          ...{ x: round(r.x), y: round(r.y), width: round(r.width), height: round(r.height) },
          gapAbove: prev ? round(r.y - (doc(prev).y + doc(prev).height)) : null,
          gapBelow: next ? round(doc(next).y - (r.y + r.height)) : null,
          pageWidth: document.documentElement.clientWidth,
        };
      },
      { sel: selector, skip: NON_RENDERED },
    )
    .catch(() => undefined);
}

/**
 * Everything `judgePair` needs about a page that was ALREADY photographed full
 * page at `screenshotPath`, read off the same still-open page.
 *
 * Split out so `parity run` can reuse its own capture instead of navigating a
 * second time: the run's visual pass already loads, scrolls, settles and
 * photographs each sampled page, and paying for another navigation per side per
 * viewport just to feed this engine would double the visual phase. The heatmap
 * command calls it too, so the two can never drift into judging different reads.
 *
 * `repeatPath` is prod's second capture — the noise floor. Pass `null` on cand.
 */
export async function probeFullPage(
  page: Page,
  screenshotPath: string,
  repeatPath: string | null,
): Promise<CaptureResult> {
  const side: HeatmapSide = {
    selector: null,
    matches: null,
    rect: null,
    screenshot: null,
    imageHosts: [],
    devicePixelRatio: 1,
    fontsStatus: "unknown",
  };
  let repeatScreenshot: string | null = null;
  let repeatError: string | undefined;
  let boxTree: BoxTreeResult | BoxTreeNotFound | undefined;
  try {
    side.devicePixelRatio = await page.evaluate(() => window.devicePixelRatio);
    side.fontsStatus = await page.evaluate(() => document.fonts?.status ?? "unknown");
    side.horizontalOverflow = await readHorizontalOverflow(page);
    const clipped = await wasClipped(page, screenshotPath);
    if (clipped) {
      side.error = clipped;
      return { side, repeatScreenshot, repeatError: clipped };
    }
    side.screenshot = screenshotPath;

    // `<body>` blows the 400-node / depth-12 defaults on any storefront —
    // leaving only the top of the page nameable and every hotspot below it
    // "unattributed". Raised here specifically: the tree is transient (it never
    // reaches the JSON, see CaptureResult) and an unattributed hotspot costs the
    // fixer a whole investigation round, which is worth more than the nodes cost.
    boxTree = await readBoxTree(page, "body", { maxNodes: 4_000, maxDepth: 25 }).catch(
      () => undefined,
    );
    side.imageHosts = await readImageHosts(page, null);

    if (repeatPath) {
      // Same page, ~600ms later. This catches what actually moves between two
      // reads of one URL — a carousel that advanced, a lazy image that landed,
      // a marquee — which is the noise a zero-tolerance gate trips over. It
      // does NOT catch server-side variance (a different banner on a fresh
      // request); that needs a second navigation, and paying for one per
      // viewport is not worth it until a real run shows the miss.
      await page.waitForTimeout(600);
      await page.screenshot({ path: repeatPath, fullPage: true, animations: "disabled" });
      repeatScreenshot = repeatPath;
    }
  } catch (err) {
    side.error = (err as Error).message;
    repeatError ??= (err as Error).message;
  }
  return { side, repeatScreenshot, repeatError, boxTree };
}

/**
 * Did the full-page capture reach the bottom of the document?
 *
 * Chromium's screenshot surface tops out near 16384px, and it clips silently.
 * Pinning `deviceScaleFactor: 1` moved that ceiling a long way out, but a tall
 * storefront home page can still pass it — and BOTH sides clip identically, so
 * the comparison comes back clean about a page whose lower half was never
 * photographed. Nothing in the pixel count can show that; only this can.
 *
 * Returns the reason when the capture fell short, `null` when it did not.
 */
async function wasClipped(page: Page, pngPath: string): Promise<string | null> {
  try {
    const expected = await page.evaluate(
      () => document.documentElement.scrollHeight * window.devicePixelRatio,
    );
    const actual = readPngSize(pngPath)?.height;
    if (!actual || !expected) return null;
    // A few pixels of rounding is normal; a shortfall past that is the ceiling.
    if (actual >= expected - 4) return null;
    return `the full-page capture stopped at ${actual}px of ${Math.round(expected)}px — the page is taller than the screenshot surface, so its lower part was never compared`;
  } catch {
    return null;
  }
}

/**
 * Is the comparison's subject wholly inside the first viewport already?
 *
 * Only ever true in section mode, and only for an element that resolves to
 * exactly one node with a box above the fold. Anything uncertain — no
 * selector, no match, several matches, no box, an evaluate that throws —
 * answers `false` and pays for the scroll, because the cost of scrolling when
 * you did not need to is seconds and the cost of not scrolling when you did is
 * a screenshot of a skeleton.
 */
async function isAlreadyOnScreen(page: Page, selector: string | null): Promise<boolean> {
  if (!selector) return false;
  try {
    const loc = page.locator(selector);
    if ((await loc.count()) !== 1) return false;
    const box = await loc.first().boundingBox({ timeout: 2_000 });
    if (!box) return false;
    const viewport = page.viewportSize();
    if (!viewport) return false;
    return box.y >= 0 && box.y + box.height <= viewport.height;
  } catch {
    return false;
  }
}

/**
 * Page-level horizontal overflow and the element most responsible for it.
 *
 * `scrollWidth > clientWidth` stays meaningful under the hidden scrollbars of
 * `hideScrollbars`: `scrollbar-width: none` removes the bar, not the scroll
 * range, so a too-wide element still makes the document wider than its viewport.
 *
 * The culprit search skips elements clipped by an ancestor whose `overflow-x`
 * is not `visible`, and fixed ones: a carousel track 4000px wide inside an
 * `overflow: hidden` frame passes the edge on every storefront and overflows
 * nothing, so the naive "rightmost edge wins" names the slider every time.
 * Returns `undefined` when the read throws, never `null` — see HeatmapSide.
 */
async function readHorizontalOverflow(page: Page): Promise<HorizontalOverflow | null | undefined> {
  return page
    .evaluate(() => {
      const root = document.documentElement;
      const clientWidth = root.clientWidth;
      const px = root.scrollWidth - clientWidth;
      if (px <= 0) return null;
      const clipped = (el: Element): boolean => {
        for (
          let a = el.parentElement;
          a && a !== document.body && a !== root;
          a = a.parentElement
        ) {
          if (getComputedStyle(a).overflowX !== "visible") return true;
        }
        return false;
      };
      let widest: {
        selector: string;
        overflowPx: number;
        rect: { x: number; y: number; width: number; height: number };
      } | null = null;
      for (const el of Array.from(document.body?.querySelectorAll("*") ?? [])) {
        const r = el.getBoundingClientRect();
        const right = r.right + window.scrollX;
        const over = Math.round(right - clientWidth);
        if (over <= 0 || (widest && over <= widest.overflowPx)) continue;
        if (getComputedStyle(el).position === "fixed" || clipped(el)) continue;
        const cls = Array.from(el.classList)
          .slice(0, 2)
          .map((c) => `.${CSS.escape(c)}`)
          .join("");
        widest = {
          selector: `${el.tagName.toLowerCase()}${el.id ? `#${CSS.escape(el.id)}` : ""}${cls}`,
          overflowPx: over,
          rect: {
            x: Math.round(r.left + window.scrollX),
            y: Math.round(r.top + window.scrollY),
            width: Math.round(r.width),
            height: Math.round(r.height),
          },
        };
      }
      return { px, clientWidth, widest };
    })
    .catch(() => undefined);
}

/**
 * Distinct hosts serving images inside the compared scope. A candidate pulling
 * its images through a different CDN will never reach zero no matter how the
 * CSS is fixed — the recompression alone moves pixels — so the agent reading
 * this needs the fact stated rather than inferred from a stubborn diff.
 */
async function readImageHosts(page: Page, selector: string | null): Promise<string[]> {
  return page
    .evaluate((sel) => {
      const root = sel ? document.querySelector(sel) : document.body;
      if (!root) return [];
      const hosts = new Set<string>();
      for (const img of Array.from(root.querySelectorAll("img"))) {
        const urls = [img.getAttribute("src"), ...(img.getAttribute("srcset") ?? "").split(",")];
        for (const raw of urls) {
          const url = raw?.trim().split(/\s+/)[0];
          if (!url) continue;
          try {
            hosts.add(new URL(url, document.baseURI).host);
          } catch {
            /* data: URIs and the like carry no host */
          }
        }
      }
      return Array.from(hosts).sort();
    }, selector)
    .catch(() => []);
}

/** Flat list of the one-sided hosts, for the finding classifier. */
function hostsOnOneSideOnly(prod: readonly string[], cand: readonly string[]): string[] {
  const d = imageHostDelta(prod, cand);
  return [...d.onlyProd, ...d.onlyCand];
}

function fmtSize(size: [number, number]): string {
  return `${size[0]}×${size[1]}`;
}

function isValidUrl(s: string): boolean {
  try {
    new URL(s);
    return true;
  } catch {
    return false;
  }
}

const headOf = (r: HeatmapReport): string => {
  const answer = r.answer ?? heatmapAnswer(r);
  const failed = r.viewports.flatMap((v) => {
    const why = failureOf(v);
    return why ? [`${v.label} ${why}`] : [];
  });
  const why =
    answer === "error" && failed.length
      ? failed.join("; ")
      : (r.reason ?? `0 pixels differ in ${r.viewports.length} viewport(s)`);
  return headline(answer, `heatmap ${r.mode}`, exitCodeFor(r.verdict), why);
};

/**
 * The text report. The answer and what differs in every viewport come first; what only explains it (files, hosts,
 * URLs) follows, per viewport, and is the first to go when the text is too long. `tail` is always kept: what was left
 * out of the comparison, and the answer again, because a caller that cuts the text with `tail` must still read it.
 */
export function reportLines(report: HeatmapReport): { lines: string[]; tail: string[] } {
  const head = headOf(report);
  const lines = [head];
  const notes: string[] = [];
  const tail: string[] = [];
  for (const v of report.viewports) {
    const detail =
      failureOf(v) ??
      notHeldToProd(v) ??
      (v.verdict === "identical" ? "0 pixels" : (v.reason ?? "no detail"));
    lines.push(`  ${v.label} ${viewportAnswer(v)}: ${detail.replace(/\s+/g, " ")}`);
    const causes = groupFindings(v.findings);
    for (const f of causes.slice(0, 5)) lines.push(`      [${f.type}] ${f.summary}`);
    if (causes.length > 5) lines.push(`      … ${causes.length - 5} more finding(s)`);
    for (const line of v.placement?.judged ?? []) lines.push(`      [placement] ${line}`);

    const out: string[] = [];
    if (v.maskedCoverage != null && v.maskedCoverage > 0)
      out.push(
        `${(v.maskedCoverage * 100).toFixed(1)}% of the frame excluded (prod does not reproduce those pixels)`,
      );
    if (v.prodVaries?.setAside.length)
      out.push(
        `${v.prodVaries.setAside.length} finding(s) set aside where production varies by itself (prodVaries in the full result)`,
      );
    if (v.absolute?.preExisting)
      out.push(`${v.absolute.preExisting} difference(s) from prod the base already has`);
    for (const line of v.placement?.named ?? []) out.push(`[placement, not judged] ${line}`);
    if (out.length) tail.push(clip(`  ${v.label} left out: ${out.join("; ")}`, TEXT_LINE));

    const about: string[] = [];
    // Overflow that is not a cand finding (prod-only, or equal on both) still
    // explains offset noise in the diff above, so say it is there.
    if (!v.findings.some((f) => f.type === "horizontal-overflow")) {
      for (const name of ["prod", "cand"] as const) {
        const o = v[name].horizontalOverflow;
        if (o)
          about.push(
            `      ${name} overflows sideways by ${o.px}px${o.widest ? ` (\`${o.widest.selector}\`)` : ""}`,
          );
      }
    }
    if (
      v.prodVaries &&
      !v.prodVaries.setAside.length &&
      v.prodVaries.state !== "varies" &&
      v.prodVaries.state !== "steady"
    )
      about.push(
        `      production's own variation: ${v.prodVaries.state}${v.prodVaries.reason ? ` (${v.prodVaries.reason})` : ""}; nothing set aside`,
      );
    if (v.heatmapPath && v.verdict === "differs") about.push(`      ${v.heatmapPath}`);
    const hosts = imageHostDelta(v.prod.imageHosts, v.cand.imageHosts);
    if (hosts.onlyProd.length > 0 || hosts.onlyCand.length > 0)
      about.push(`      image hosts diverge — ${formatHostDelta(hosts)}`);
    if (about.length) notes.push(`  ${v.label}:`, ...about);
  }
  lines.push(...notes, `  prod: ${report.prodUrl}`, `  cand: ${report.candUrl}`);
  if (report.baseUrl)
    lines.push(`  base: ${report.baseUrl} (answer = what cand introduces over base)`);
  for (const l of captureOptionsLines(report.captureOptions)) lines.push(`  ${l}`);
  return { lines, tail: [...tail, clip(head, TEXT_LINE)] };
}

/** A finding names several properties with both values: cut at the usual length it would lose what to fix. */
const TEXT_LINE = 400;

function heatmapText(report: HeatmapReport): string {
  const { lines, tail } = reportLines(report);
  const full = fullLine(writeFull("heatmap", report), "--json");
  return bound(lines, [...tail, full], SHORT_MAX, TEXT_LINE);
}

/**
 * Which image hosts are on one side only, and WHICH side.
 *
 * A flat symmetric difference names the hosts and hides the direction, and the
 * direction is the actionable half: a host only prod has is content the
 * candidate did not bring across, while a host only cand has is usually a
 * placeholder still in place. Told as one list, whoever reads it has to go look
 * both up.
 */
export function imageHostDelta(
  prod: readonly string[],
  cand: readonly string[],
): { onlyProd: string[]; onlyCand: string[] } {
  const inProd = new Set(prod);
  const inCand = new Set(cand);
  return {
    onlyProd: prod.filter((h) => !inCand.has(h)).sort(),
    onlyCand: cand.filter((h) => !inProd.has(h)).sort(),
  };
}

export function formatHostDelta(d: { onlyProd: string[]; onlyCand: string[] }): string {
  const parts: string[] = [];
  if (d.onlyProd.length) parts.push(`prod only: ${d.onlyProd.join(", ")}`);
  if (d.onlyCand.length) parts.push(`cand only: ${d.onlyCand.join(", ")}`);
  return parts.join(" · ");
}
