import { chmodSync, copyFileSync, existsSync, mkdirSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import { ALL_CHECKS_BY_NAME } from "../checks/index.ts";
import { captureKey } from "../checks/lib/pairing.ts";
import type { CaptureResult } from "../commands/heatmap.ts";
import { type Platform, detectPlatform } from "../learned/platform.ts";
import { type CapabilitiesOff, offOwner } from "../scope/capabilities.ts";
import {
  type LoadedRecording,
  UnrecordedFetchError,
  createReplayFetch,
  loadCheckContext,
} from "../storage/capture-store.ts";
import { copyPacked } from "../storage/packed-html.ts";
import type { FlowCapture, PageCapture, Run, StepCapture, Viewport } from "../types/schema.ts";

/**
 * `parity run --golden <dir>`: the PROD half of a `--record` recording stands in for a live prod
 * capture, so a port → measure → fix loop captures only cand. Everything here is pure (or touches
 * only `globalThis.fetch` / files under a directory the caller names) so `run.ts` keeps just the
 * seams. The golden is read-only: nothing in this module writes into it.
 */

/**
 * Past this age the summary line turns into a warning. A GUESS, not a measured threshold: the
 * point is that prod's content (catalog, banners, prices) drifts under a long migration loop, and
 * a week is roughly the cadence at which a storefront's home and shelves are rewritten. Tune it
 * with real recordings; it is deliberately a warning and never a refusal, because an old golden of
 * a rarely-edited site is still a fine reference.
 */
export const GOLDEN_STALE_AFTER_DAYS = 7;

export interface GoldenPagePair {
  prod: string;
  cand: string;
}

const isVisualPage = (p: PageCapture) => p.pass === "visual";
const isExtraPage = (p: PageCapture) => p.pass === "extra";

function pathname(url: string): string {
  try {
    return new URL(url).pathname || "/";
  } catch {
    return url;
  }
}

/** What the visual pass requested: path + query, since `?page=2` is a different page. */
function pathAndQuery(url: string): string {
  try {
    const u = new URL(url);
    return (u.pathname || "/") + u.search;
  } catch {
    return url;
  }
}

/** Same identity `captureKey` pairs on: the explicit pairKey, else the path. */
const pairKeyOf = (p: PageCapture) => p.pairKey ?? pathAndQuery(p.url);

function originOf(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

export function loadGolden(dir: string): { rec: LoadedRecording } | { error: string } {
  try {
    return { rec: loadCheckContext(dir) };
  } catch (err) {
    return { error: `--golden ${dir}: ${(err as Error).message}` };
  }
}

export interface GoldenPlanInput {
  /** The `--prod` the user typed, if any. Absent is fine: it defaults to the golden's. */
  prod?: string;
  viewports: Viewport[];
  /** Checks this run will execute (`--only`/`--skip`); undefined = all of them. */
  checkNames?: ReadonlySet<string>;
  /** Capabilities this run leaves out: their checks need nothing from the golden. */
  capabilitiesOff?: CapabilitiesOff;
  flows: string[];
  /** `--pages` / `--pages-file`, already parsed; null when not given. */
  explicitPages: GoldenPagePair[] | null;
  /** Effective visual-pass size; 0 = pass off. */
  visualPagesLimit: number;
  /** Effective extra-vitals-pass size; 0 = pass off. */
  vitalsPagesLimit: number;
}

export interface GoldenPlan {
  /** Each one is an exit 2, reported before any browser work. */
  errors: string[];
  /** Printed, never fatal: the run is valid but narrower than it looks. */
  warnings: string[];
  /** Cand is captured at exactly these — prod's side of each is already in the golden. */
  visualPaths: GoldenPagePair[];
  /** `pairKey`s of the golden's visual pages this run keeps. */
  visualKeys: Set<string>;
  /** Pathnames for the extra-vitals pass, from the golden rather than prod's sitemap. */
  extraPaths: string[];
  viewports: ReadonlySet<Viewport>;
  flows: ReadonlySet<string>;
}

export function planGoldenRun(rec: LoadedRecording, input: GoldenPlanInput): GoldenPlan {
  const errors: string[] = [];
  const warnings: string[] = [];
  const plan: GoldenPlan = {
    errors,
    warnings,
    visualPaths: [],
    visualKeys: new Set(),
    extraPaths: [],
    viewports: new Set(input.viewports),
    flows: new Set(input.flows),
  };
  const { prodPages, candPages, prodFlows, viewports: goldenViewports } = rec.ctx;

  if (input.prod !== undefined) {
    const asked = originOf(input.prod);
    const held = originOf(rec.meta.prodUrl);
    if (asked !== held) {
      errors.push(
        `--prod ${input.prod} is not the golden's prod (${rec.meta.prodUrl}): the recording is a capture of a different site. Drop --prod, or record a golden of that site.`,
      );
    }
  }

  const missingViewports = input.viewports.filter((v) => !goldenViewports.includes(v));
  if (missingViewports.length > 0) {
    errors.push(
      `the golden holds viewport(s) ${goldenViewports.join(", ") || "(none)"} but this run asks for ${missingViewports.join(", ")}`,
    );
  }

  // fetch.json only holds the requests of the checks that ran at recording time, and a golden run
  // serves prod-origin requests ONLY from it: a wider selection would turn every uncovered check
  // into a "stale" one.
  const recordedOff = rec.ctx.capabilitiesOff ?? {};
  if (rec.meta.checkNames || Object.keys(recordedOff).length > 0) {
    const all = Object.keys(ALL_CHECKS_BY_NAME);
    const recorded = new Set(
      (rec.meta.checkNames ?? all).filter((n) => !offOwner(recordedOff, "checks", n)),
    );
    const wanted = input.checkNames ?? new Set(all);
    const uncovered = [...wanted]
      .filter((n) => !recorded.has(n) && !offOwner(input.capabilitiesOff, "checks", n))
      .sort();
    if (uncovered.length > 0) {
      errors.push(
        `the golden was recorded with a check selection that does not cover ${uncovered.length} check(s) this run executes (${uncovered.join(", ")}); narrow --only/--skip or record a new golden`,
      );
    }
  }

  // Nothing to compare against must never read as a pass.
  if (prodPages.length === 0 && prodFlows.length === 0) {
    errors.push(
      "the golden holds no prod pages and no prod flows: there is nothing to compare against",
    );
    return plan;
  }

  // No fallback for a recording made before `PageCapture.pass` existed: guessing would treat its
  // visual and extra pages as flow pages, and the run would compare the wrong pages without
  // saying so. Detectable because a page of a pass sits in no flow (the extra pass also wraps
  // each page in a synthetic one-page flow, so it alone cannot be told apart — but then only
  // flow-shaped pages exist and the plan is the same as with the field).
  const inFlow = new Set(
    prodFlows.flatMap((f) => f.pages.map((p) => `${p.viewport} ${p.url} ${p.screenshotPath}`)),
  );
  const outsideFlows = prodPages.filter(
    (p) => !inFlow.has(`${p.viewport} ${p.url} ${p.screenshotPath}`),
  );
  if (outsideFlows.length > 0 && !prodPages.some((p) => p.pass !== undefined)) {
    errors.push(
      "the golden was recorded before the capture pass was stored on each page; record it again",
    );
    return plan;
  }

  const inRun = (p: PageCapture) => plan.viewports.has(p.viewport);

  if (input.visualPagesLimit > 0) {
    const goldenVisual = prodPages.filter((p) => isVisualPage(p) && inRun(p));
    const candPathByKey = new Map<string, string>();
    for (const c of candPages) {
      if (isVisualPage(c) && !candPathByKey.has(pairKeyOf(c))) {
        candPathByKey.set(pairKeyOf(c), pathAndQuery(c.url));
      }
    }
    const keys = [...new Set(goldenVisual.map(pairKeyOf))];
    if (input.explicitPages) {
      const held = new Set(keys);
      const missing = input.explicitPages.filter((e) => !held.has(e.prod)).map((e) => e.prod);
      if (missing.length > 0) {
        errors.push(
          `the golden holds no prod capture for --pages path(s): ${missing.join(", ")} (it holds: ${keys.join(", ") || "none"}). Record a new golden that includes them.`,
        );
      } else {
        plan.visualPaths = input.explicitPages;
      }
    } else {
      // The recorded cand path wins over the prod path so a pinned pair (`/a->/b`) keeps its pin.
      plan.visualPaths = keys
        .slice(0, input.visualPagesLimit)
        .map((k) => ({ prod: k, cand: candPathByKey.get(k) ?? k }));
    }
    plan.visualKeys = new Set(plan.visualPaths.map((p) => p.prod));
    if (plan.visualKeys.size === 0 && errors.length === 0) {
      warnings.push(
        "the golden holds no visual-pass pages (recorded with --no-visual-diff?): the visual check will be inconclusive",
      );
    }
  }

  if (input.vitalsPagesLimit > 0) {
    const paths = prodPages.filter((p) => isExtraPage(p) && inRun(p)).map((p) => pathname(p.url));
    plan.extraPaths = [...new Set(paths)].slice(0, input.vitalsPagesLimit);
  }

  const heldFlows = new Set<string>(prodFlows.map((f) => f.flow));
  const noProdFlow = input.flows.filter((f) => !heldFlows.has(f));
  if (noProdFlow.length > 0) {
    warnings.push(
      `the golden has no prod capture of flow(s) ${noProdFlow.join(", ")}: the cand side of each is reported as unpaired`,
    );
  }
  return plan;
}

// --- merge ---------------------------------------------------------------------------------------

/**
 * Copies a golden file into the run dir and returns the new path (memoised: one source, one
 * destination, so a page screenshot and its visualProbes key still agree). Two reasons not to use
 * the golden's files in place: `run.ts` deletes every prod `-repeat.png` after the checks (in
 * place, that would eat the golden's noise floor on the first run), and report evidence links are
 * `relative(runDir, path)`, which would dangle the moment the report or the golden moved. A file
 * the golden never had (a recorded `missingFiles` entry) keeps its path unchanged.
 */
export function makeRelocator(destDir: string): (path: string) => string {
  const done = new Map<string, string>();
  const taken = new Set<string>();
  return (p) => {
    if (p === "") return p;
    const hit = done.get(p);
    if (hit !== undefined) return hit;
    let out = p;
    if (existsSync(p)) {
      mkdirSync(destDir, { recursive: true });
      // Keep the original name for readability; the recording's `NNNN-` counter is dropped. A
      // clash (two source dirs, one basename) gets a numeric suffix.
      const name = basename(p).replace(/^\d{4}-/, "");
      const dot = name.lastIndexOf(".");
      const stem = dot > 0 ? name.slice(0, dot) : name;
      const ext = dot > 0 ? name.slice(dot) : "";
      let candidate = name;
      for (let n = 2; taken.has(candidate); n++) candidate = `${stem}-${n}${ext}`;
      taken.add(candidate);
      out = join(destDir, candidate);
      copyFileSync(p, out);
      // A copy keeps its source's mode, and a joined worker's recording is read-only (`golden-copy.ts`): the run's
      // own file is its to change and delete.
      chmodSync(out, statSync(out).mode | 0o200);
    }
    done.set(p, out);
    return out;
  };
}

export interface GoldenMerge {
  pages: PageCapture[];
  flows: FlowCapture[];
  visualProbes: Map<string, CaptureResult> | undefined;
}

/**
 * Golden prod captures first, then the live (cand) ones. `run.ts` splits these by side before the
 * checks, so what matters is the per-side order a normal run produces: prod's is the golden's
 * recording order, cand's is untouched. Pairing is last-wins per key, which is why the golden's
 * prod entries keep their original relative order.
 *
 * Drops what this run does not reproduce (other viewports, flows this run did not ask for, passes
 * that are off or narrower): a prod capture with no cand counterpart would be reported as an
 * orphan for a page nobody asked about.
 */
export function mergeGoldenContext(
  rec: LoadedRecording,
  plan: GoldenPlan,
  live: {
    pages: PageCapture[];
    flows: FlowCapture[];
    /** Undefined when the visual pass is off; kept undefined (the check reads that as "not asked"). */
    visualProbes: Map<string, CaptureResult> | undefined;
  },
  relocate: (path: string) => string,
): GoldenMerge {
  const extraKept = (p: PageCapture) => plan.extraPaths.includes(pathname(p.url));
  // The extra-vitals pass also wraps each page in a one-page synthetic "homepage" flow.
  const keepFlow = (f: FlowCapture): boolean => {
    if (!plan.viewports.has(f.viewport)) return false;
    const only = f.pages.length === 1 ? f.pages[0] : undefined;
    if (only && isExtraPage(only)) return extraKept(only);
    return plan.flows.has(f.flow);
  };
  // A flow's pages are also in `prodPages`. When the flow is not reproduced (`--flows none`,
  // `--flows plp` against a recording with a journey) its pages must go with it: cand never visits
  // them, so each stays as an orphan and is filed as "present in prod, not captured in cand" for a
  // page nobody asked about.
  const pageId = (p: PageCapture) => `${p.viewport} ${p.url} ${p.screenshotPath}`;
  const inKeptFlow = new Set(
    rec.ctx.prodFlows.filter(keepFlow).flatMap((f) => f.pages.map(pageId)),
  );
  const inDroppedFlow = new Set(
    rec.ctx.prodFlows.filter((f) => !keepFlow(f)).flatMap((f) => f.pages.map(pageId)),
  );
  const keepPage = (p: PageCapture): boolean => {
    if (!plan.viewports.has(p.viewport)) return false;
    if (isExtraPage(p)) return extraKept(p);
    if (isVisualPage(p)) return plan.visualKeys.has(pairKeyOf(p));
    return !inDroppedFlow.has(pageId(p)) || inKeptFlow.has(pageId(p));
  };
  // Recorded against itself (`hub/golden-step.ts`), the "candidate" half is production's second load of each page.
  const again = new Map(
    originOf(rec.meta.prodUrl) === originOf(rec.meta.candUrl)
      ? rec.ctx.candPages.map((c) => [`${c.pass} ${captureKey(c)}`, c])
      : [],
  );
  const page = (p: PageCapture): PageCapture => {
    const second = again.get(`${p.pass} ${captureKey(p)}`);
    return copyPacked(p, {
      screenshotPath: relocate(p.screenshotPath),
      ...(second?.dataLayer ? { dataLayerAgain: second.dataLayer } : {}),
      ...(second?.dataLayerActions ? { dataLayerActionsAgain: second.dataLayerActions } : {}),
    });
  };
  const step = (s: StepCapture): StepCapture => ({
    ...s,
    screenshotPath: relocate(s.screenshotPath),
    ...(s.screenshotBeforePath !== undefined
      ? { screenshotBeforePath: relocate(s.screenshotBeforePath) }
      : {}),
  });

  const keptPages = rec.ctx.prodPages.filter(keepPage);
  const pages = [...keptPages.map(page), ...live.pages];
  const flows = [
    ...rec.ctx.prodFlows.filter(keepFlow).map(
      (f): FlowCapture => ({
        ...f,
        pages: f.pages.map(page),
        ...(f.steps ? { steps: f.steps.map(step) } : {}),
      }),
    ),
    ...live.flows,
  ];

  let visualProbes: Map<string, CaptureResult> | undefined;
  if (live.visualProbes) {
    visualProbes = new Map();
    const keptShots = new Set(keptPages.filter(isVisualPage).map((p) => p.screenshotPath));
    for (const [k, v] of rec.ctx.visualProbes ?? []) {
      if (!keptShots.has(k)) continue;
      visualProbes.set(
        relocate(k),
        copyPacked(v, {
          side: { ...v.side, screenshot: v.side.screenshot ? relocate(v.side.screenshot) : null },
          repeatScreenshot: v.repeatScreenshot ? relocate(v.repeatScreenshot) : null,
        }),
      );
    }
    for (const [k, v] of live.visualProbes) visualProbes.set(k, v);
  }
  return { pages, flows, visualProbes };
}

/** What cand's flows need that prod's discovery produced in a normal run: its platform. */
export function goldenPlatform(rec: LoadedRecording): Platform {
  if (rec.meta.platform) return rec.meta.platform as Platform;
  const home = rec.ctx.prodPages.find((p) => p.html && pathname(p.url) === "/");
  return home?.html ? detectPlatform({ url: rec.meta.prodUrl, html: home.html }) : "custom";
}

// --- fetch ---------------------------------------------------------------------------------------

/**
 * Installs a `fetch` that answers prod-origin requests ONLY from the golden's fetch log and sends
 * every other origin to the network. A prod-origin request the golden never saw is neither made
 * live (that would compare today's prod against a reference from last week and call it a result)
 * nor answered empty: it throws, as a replay does, and is listed by `stale()` so the caller can
 * say the golden is out of date for it — a check that swallows the error cannot hide it.
 * `restore()` is idempotent and puts back whatever fetch was installed before.
 */
export function installGoldenFetch(
  log: LoadedRecording["fetchLog"],
  prodOrigin: string,
): { stale: () => string[]; restore: () => void } {
  const orig = globalThis.fetch;
  const replay = createReplayFetch(log);
  const stale = new Set<string>();
  const mine = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    // `reload`: the caller asks for production as it is now, having found no answer in the recording, and only for
    // what does not compare one day with another (`checks/link-destination.ts`: where an address redirects).
    if (originOf(raw) !== prodOrigin || init?.cache === "reload") return orig(input, init);
    try {
      return await replay(input, init);
    } catch (err) {
      // `force-cache`: the caller takes the recording's answer when there is one and can do without it.
      if (err instanceof UnrecordedFetchError && init?.cache !== "force-cache") {
        stale.add(
          err.message
            .replace(/^replay: /, "")
            .replace(/ was not made during the recorded run$/, ""),
        );
      }
      throw err;
    }
  }) as typeof fetch;
  globalThis.fetch = mine;
  return {
    stale: () => [...stale].sort(),
    restore: () => {
      if (globalThis.fetch === mine) globalThis.fetch = orig;
    },
  };
}

/** Callback form of {@link installGoldenFetch}. */
export async function withGoldenFetch<T>(
  log: LoadedRecording["fetchLog"],
  prodOrigin: string,
  fn: () => Promise<T>,
): Promise<{ result: T; stale: string[] }> {
  const g = installGoldenFetch(log, prodOrigin);
  try {
    const result = await fn();
    return { result, stale: g.stale() };
  } finally {
    g.restore();
  }
}

// --- report --------------------------------------------------------------------------------------

export function goldenAge(recordedAt: string, now = Date.now()): { text: string; warn: boolean } {
  const ms = now - Date.parse(recordedAt);
  if (!Number.isFinite(ms)) return { text: "age unknown", warn: true };
  const hours = Math.max(0, ms) / 3_600_000;
  const text = hours < 48 ? `${Math.round(hours)}h old` : `${Math.round(hours / 24)} days old`;
  return { text, warn: hours / 24 > GOLDEN_STALE_AFTER_DAYS };
}

export function goldenReportField(
  dir: string,
  meta: LoadedRecording["meta"],
  stale: string[],
): NonNullable<Run["golden"]> {
  return {
    dir,
    recordedAt: meta.recordedAt,
    ...(meta.parityVersion ? { parityVersion: meta.parityVersion } : {}),
    ...(stale.length > 0 ? { staleRequests: stale } : {}),
  };
}
