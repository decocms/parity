import { z } from "zod";

export const Severity = z.enum(["critical", "high", "medium", "low"]);
export type Severity = z.infer<typeof Severity>;

export const Category = z.enum([
  "functional",
  "visual",
  "performance",
  "a11y",
  "seo",
  "console",
  "network",
]);
export type Category = z.infer<typeof Category>;

export const Viewport = z.enum(["mobile", "tablet", "desktop"]);
export type Viewport = z.infer<typeof Viewport>;

export const FlowName = z.enum([
  "homepage",
  "plp",
  "pdp",
  "purchase-journey",
  "search",
  "cart-interactions",
  "login",
  "spa-navigation",
  // `parity sweep` flows. They run AFTER `login` in the same browser context, so the account
  // area and the checkout see the session the login flow opened — no storage-state plumbing.
  "account-area",
  "adversarial",
  "checkout",
]);
export type FlowName = z.infer<typeof FlowName>;

export const Side = z.enum(["prod", "cand"]);
export type Side = z.infer<typeof Side>;

export const PsiField = z.object({
  lcp: z.number().nullable(),
  cls: z.number().nullable(),
  fcp: z.number().nullable(),
  ttfb: z.number().nullable(),
  inp: z.number().nullable(),
  category: z.string().optional(),
});
export type PsiField = z.infer<typeof PsiField>;

export const WebVitals = z.object({
  lcp: z.number().nullable(),
  cls: z.number().nullable(),
  fcp: z.number().nullable(),
  ttfb: z.number().nullable(),
  /** The document came from the browser HTTP cache, so `ttfb` is not a server time (#190). */
  ttfbCached: z.boolean().optional(),
  inp: z.number().nullable(),
  /** Total Blocking Time — Lighthouse-only (the Playwright collector can't measure it). */
  tbt: z.number().nullable().optional(),
  /** Speed Index — PageSpeed-only. */
  si: z.number().nullable().optional(),
  /** Where the numbers came from when not the local collector/Lighthouse: `psi` = PageSpeed Insights (`parity vitals --psi`). */
  source: z.literal("psi").optional(),
  /** CrUX field data (p75 over real users) PSI returned next to the lab run; absent when the origin has too little traffic. */
  field: PsiField.optional(),
});
export type WebVitals = z.infer<typeof WebVitals>;

/** Lighthouse category scores (0..100), null when the category didn't run. Owned here so it can be persisted on a PageCapture; `engine/lighthouse.ts` imports the type. */
export const LhScores = z.object({
  performance: z.number().nullable(),
  accessibility: z.number().nullable(),
  bestPractices: z.number().nullable(),
  seo: z.number().nullable(),
});
export type LhScores = z.infer<typeof LhScores>;

/** A median over repeated readings and their spread (max − min): a difference inside the spread is noise. */
export const MemoryStat = z.object({ median: z.number(), spread: z.number() });
export type MemoryStat = z.infer<typeof MemoryStat>;
const MemoryStats = z.object({ heap: MemoryStat, nodes: MemoryStat, listeners: MemoryStat });

/**
 * Browser memory of one page (`parity vitals --memory`, `engine/memory.ts`), #1069. `settled`: the JS heap in bytes
 * after a forced garbage collection, DOM nodes and event listeners, once the page settled. `growth`: how much each
 * rose after leaving and coming back `cycles` times in the same document (a likely leak). Each is null with fewer than
 * two readings, and `reason` says why: one reading has no spread, so it can never tell a change from noise.
 */
export const MemoryReading = z.object({
  readings: z.number(),
  cycles: z.number(),
  settled: MemoryStats.nullable(),
  growth: MemoryStats.nullable(),
  reason: z.string().optional(),
});
export type MemoryReading = z.infer<typeof MemoryReading>;

/**
 * One Lighthouse accessibility-tree audit relevant to AI agents (button-name,
 * link-name, label, image-alt, aria-*). `score` is 1 (pass) / 0 (fail) / null
 * (n/a). `elements` samples the failing nodes (selector + snippet). Feeds the
 * "Navegação agêntica" composite. #264.
 */
export const AgentA11yAudit = z.object({
  id: z.string(),
  title: z.string(),
  score: z.number().nullable(),
  elements: z.array(z.object({ selector: z.string(), snippet: z.string() })),
});
export type AgentA11yAudit = z.infer<typeof AgentA11yAudit>;

/** One actionable Lighthouse audit (opportunity or failing diagnostic). Owned here so it can be persisted on a PageCapture; `engine/lighthouse.ts` imports the type. */
export const LhOpportunity = z.object({
  id: z.string(),
  title: z.string(),
  savingsMs: z.number(),
  savingsBytes: z.number(),
  displayValue: z.string().optional(),
  score: z.number().nullable(),
});
export type LhOpportunity = z.infer<typeof LhOpportunity>;

export const WebVitalStat = z.object({
  median: z.number(),
  p75: z.number(),
  min: z.number(),
  max: z.number(),
  /** Raw per-run values, in capture order (not sorted) — for debugging jitter. */
  samples: z.array(z.number()),
});
export type WebVitalStat = z.infer<typeof WebVitalStat>;

/**
 * Per-metric aggregate across repeated navigations (`--runs`, issue #179).
 * `null` when a metric never resolved on any run (e.g. INP with no
 * interaction). Only populated when the capture opted into `runs > 1`.
 */
export const WebVitalsStats = z.object({
  lcp: WebVitalStat.nullable(),
  cls: WebVitalStat.nullable(),
  fcp: WebVitalStat.nullable(),
  ttfb: WebVitalStat.nullable(),
  inp: WebVitalStat.nullable(),
});
export type WebVitalsStats = z.infer<typeof WebVitalsStats>;

export const ConsoleEntry = z.object({
  type: z.enum(["error", "warning", "log", "info", "debug"]),
  text: z.string(),
  location: z.string().optional(),
});
export type ConsoleEntry = z.infer<typeof ConsoleEntry>;

export const NetworkEntry = z.object({
  url: z.string(),
  method: z.string(),
  status: z.number(),
  resourceType: z.string(),
  fromCache: z.boolean(),
  bytes: z.number().nullable(),
  durationMs: z.number().nullable(),
  /**
   * Request start time in ms relative to the page's navigation start.
   * Lets the report render a real waterfall. Optional for back-compat with
   * older report.json files that pre-date this field. Issue #78.
   */
  startMs: z.number().nullable().optional(),
  /** Request end time, paired with `startMs`. Optional for back-compat. Issue #78. */
  endMs: z.number().nullable().optional(),
  cacheControl: z.string().nullable(),
  serverTiming: z.string().nullable(),
  decoSection: z.string().nullable(),
  /**
   * A 2xx JSON response from an invoke/loader/api-like same-origin call whose body says "error":
   * the scrubbed, truncated message (never the body). Absent = no error seen OR body not read.
   */
  bodyError: z.string().optional(),
  /** Which call `bodyError` belongs to (invoke key, else pathname), so prod and cand pair up. */
  invokeKey: z.string().optional(),
});
export type NetworkEntry = z.infer<typeof NetworkEntry>;

export const ServingStack = z.enum(["fresh", "tanstack", "unknown"]);
export type ServingStack = z.infer<typeof ServingStack>;

export const VariantFingerprint = z.object({
  stack: ServingStack,
  /** The markers behind `stack`: `x-powered-by=…`, `fresh:__FRSH_STATE`, `cookie:_deco_bucket` (names, never values). */
  signals: z.array(z.string()),
});
export type VariantFingerprint = z.infer<typeof VariantFingerprint>;

/**
 * One sampled viewport point of the click probe (see `engine/click-probe.ts`). Everything a check
 * needs to judge "would a click here reach the page?" without a browser, so `replay` and
 * `--golden` can re-judge it.
 */
export const ClickProbePoint = z.object({
  /** Viewport px the point was sampled at. Both sides sample the same fractions of their viewport. */
  x: z.number(),
  y: z.number(),
  /** Description of `document.elementFromPoint` (tag#id.class), null when nothing was hit. */
  hit: z.string().nullable(),
  /** Computed `pointer-events` of the hit element. */
  pointerEvents: z.string(),
  /**
   * The hit element's overlay chain (hit up to the overlay root) paints something at this point:
   * a non-transparent background, border, text, image/media, or a modal dialog's `::backdrop`.
   * False is "the click lands on something the user cannot see".
   */
  paints: z.boolean(),
  /** Nearest overlay ancestor of the hit, or null when the hit is ordinary page content. */
  overlay: z
    .object({
      /** Stable selector-ish description (tag#id.class1.class2[role]), never a full path. */
      selector: z.string(),
      kind: z.enum(["fixed", "dialog", "top-layer", "absolute-cover"]),
      /** Share (0-1) of the viewport the overlay's box covers; 1 for a modal dialog (page inert). */
      coverage: z.number(),
    })
    .nullable(),
  /** First page element stacked beneath the overlay at this point, null when only html/body is. */
  under: z.string().nullable(),
  /** First interactive element (link, button, input...) stacked beneath the overlay, if any. */
  underInteractive: z.string().nullable(),
});
export type ClickProbePoint = z.infer<typeof ClickProbePoint>;

export const ClickProbe = z.object({
  viewportWidth: z.number(),
  viewportHeight: z.number(),
  points: z.array(ClickProbePoint),
});
export type ClickProbe = z.infer<typeof ClickProbe>;

/**
 * The font face a heading / paragraph / button renders with (see `engine/font-faces-probe.ts`):
 * the computed stack resolved to the first family the browser could really use. `declared` is the
 * stack as written; `face` is what it came to.
 */
export const FontFacesProbe = z.object({
  elements: z.array(
    z.object({
      role: z.enum(["heading", "body", "button"]),
      tag: z.string(),
      text: z.string(),
      declared: z.string(),
      weight: z.string(),
      style: z.string(),
      face: z.object({ family: z.string(), kind: z.enum(["web", "system", "generic"]) }),
    }),
  ),
  loadedFamilies: z.array(z.string()),
});
export type FontFacesProbe = z.infer<typeof FontFacesProbe>;

/**
 * One `position: fixed|sticky` element at first-visit state (see `engine/fixed-elements-probe.ts`).
 * Raw computed-style strings are recorded as the browser serialised them; the check parses them,
 * so a recording keeps what was there and a parser fix applies to old recordings.
 */
export const FixedElement = z.object({
  position: z.enum(["fixed", "sticky"]),
  rect: z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }),
  top: z.string(),
  bottom: z.string(),
  zIndex: z.string(),
  opacity: z.number(),
  visibility: z.string(),
  pointerEvents: z.string(),
  backgroundColor: z.string(),
  /** A background-image (gradient, url) is set; its value is not compared. */
  hasBackgroundImage: z.boolean(),
  /** `backdrop-filter` (or `-webkit-`) as serialised; `none` when absent. */
  backdropFilter: z.string(),
  hasBoxShadow: z.boolean(),
  borderBottomWidth: z.number(),
  borderBottomColor: z.string(),
  /** Pairing and message only: tag, role attribute, aria-label, first visible text (trimmed). */
  landmark: z.object({ tag: z.string(), role: z.string(), label: z.string() }),
});
export type FixedElement = z.infer<typeof FixedElement>;

export const FixedElementsProbe = z.object({
  viewportWidth: z.number(),
  viewportHeight: z.number(),
  elements: z.array(FixedElement),
  /** More qualifying elements than the cap, or the DOM scan stopped early: absence is not evidence. */
  truncated: z.boolean(),
});
export type FixedElementsProbe = z.infer<typeof FixedElementsProbe>;

/**
 * What a section holds, counted the same way on the server HTML and on the final DOM (see
 * `engine/first-viewport-probe.ts`): visible text characters (script/style/noscript/template
 * excluded, so a serialized payload never counts), links, images, form fields.
 */
export const SectionContent = z.object({
  text: z.number(),
  links: z.number(),
  images: z.number(),
  inputs: z.number(),
});
export type SectionContent = z.infer<typeof SectionContent>;

export const FirstViewportSection = z.object({
  /** Display name: the section's manifest key basename, else its landmark, else its tag. */
  name: z.string(),
  /** Stable identity for pairing across sides: manifest keys inside the section (wrapper's own key dropped). */
  keys: z.array(z.string()),
  /** `header` | `main` | `footer` | `nav` when the section is or contains one, else null. */
  landmark: z.string().nullable(),
  /** Share (0-1) of the viewport area the section covers in the final render; 0 below the fold. */
  share: z.number(),
  /** The section in the final DOM, at first-visit state. */
  final: SectionContent,
  /** The same section in the navigation response's raw HTML; null when the server HTML has no counterpart. */
  server: SectionContent.nullable(),
});
export type FirstViewportSection = z.infer<typeof FirstViewportSection>;

export const FirstViewportProbe = z.object({
  viewportWidth: z.number(),
  viewportHeight: z.number(),
  /** Length of the raw navigation response the server side was measured on. 0 = nothing to compare with. */
  serverChars: z.number(),
  sections: z.array(FirstViewportSection),
});
export type FirstViewportProbe = z.infer<typeof FirstViewportProbe>;

/**
 * What the autoscroll saw of a page that may append content as it is scrolled (infinite scroll,
 * load-more-on-scroll). `grew`: the height kept rising at the bottom, repeatedly and by whole rows
 * (not a settle, not one late section). `stoppedBy`: `cap` = the growth-event budget ended the
 * scroll, `depth` = the gate's fixed scroll depth was reached (a bounded read, independent of how much the page would append), `end` = height stopped rising, `budget` = time ran out. Absent = the page was not
 * scrolled or the recording predates it; never read as "bounded".
 */
export const ScrollGrowth = z.object({
  grew: z.boolean(),
  initialHeight: z.number(),
  finalHeight: z.number(),
  steps: z.number(),
  growthEvents: z.number(),
  /** Interactive elements (`INTERACTIVE_SELECTOR`) at the moment the scroll stopped, before any in-flight batch landed. */
  interactiveAtStop: z.number().optional(),
  stoppedBy: z.enum(["end", "cap", "depth", "budget"]),
  /** Viewport heights the scroll was limited to (the gate). Absent = walked to the end of the page. */
  depthViewports: z.number().optional(),
});
export type ScrollGrowth = z.infer<typeof ScrollGrowth>;

/**
 * Where one capture's wall-clock went (`parity run --timings`; always recorded, it is a handful of
 * numbers). Additive: absent on recordings made before it existed, and on captures that did not go
 * through `capturePage`. Nothing judges on it.
 */
export const CaptureTimings = z.object({
  /** Milliseconds per capture stage (goto, load, networkidle, settle, probes, scroll, postScroll, carousel, skeletonWait, screenshot, html, flush). */
  stages: z.record(z.string(), z.number()),
  /** The autoscroll's own account of itself; absent when the page was not scrolled. */
  scroll: z
    .object({
      steps: z.number(),
      durationMs: z.number(),
      /** Total time the loop waited for skeleton placeholders between steps. */
      skeletonWaitMs: z.number(),
      /** Steps that waited at all / steps that waited the whole cap and still saw a placeholder. */
      skeletonWaitSteps: z.number(),
      skeletonCapHits: z.number(),
      /** Placeholder kinds (tag + class) the step wait gave up on: used the whole cap repeatedly and never net-cleared. */
      skeletonGaveUp: z.number().optional(),
    })
    .optional(),
  /** Captures in flight (this one included) when it started: the concurrency actually achieved. */
  concurrentAtStart: z.number().optional(),
});
export type CaptureTimings = z.infer<typeof CaptureTimings>;

export const DataLayerEvent = z.object({
  event: z.string(),
  /** Top-level payload keys except `event`, sorted. */
  keys: z.array(z.string()),
  ecommerce: z
    .object({
      keys: z.array(z.string()),
      itemCount: z.number(),
      itemKeys: z.array(z.string()),
      currency: z.boolean(),
      value: z.boolean(),
    })
    .optional(),
});
export type DataLayerEvent = z.infer<typeof DataLayerEvent>;

export const DataLayerAction = z.enum(["product-click", "variant", "buy", "cart"]);
export type DataLayerAction = z.infer<typeof DataLayerAction>;

/** One action made on a page and what it pushed (`engine/datalayer-actions.ts`). */
export const ActionEvents = z.object({
  action: DataLayerAction,
  /** False: it could not be made, and `reason` says why. Never the same as made with nothing pushed. */
  done: z.boolean(),
  reason: z.string().optional(),
  dataLayer: z.array(DataLayerEvent),
});
export type ActionEvents = z.infer<typeof ActionEvents>;

export const PageCapture = z.object({
  url: z.string(),
  finalUrl: z.string(),
  status: z.number(),
  viewport: Viewport,
  side: Side,
  durationMs: z.number(),
  /**
   * Raw page HTML, used by checks (html-structural, meta-seo, image-health,
   * etc.) while the run is in progress. NOT persisted to report.json —
   * `writeRunReportJson` strips it before serializing, since 96 pages'
   * worth was ~88 MB (95% of the file) and nothing reads it back after the
   * checks that consume it have run. Capture it standalone via
   * `parity html --url`. Optional here only so `Run.parse` still accepts
   * report.json files written after that strip. Issue #411.
   */
  html: z.string().optional(),
  /**
   * The page answered (status > 0) but its HTML could not be read — `page.content()` threw or
   * outlived its cap, even after one retry. `html` is then "", which is NOT an empty page: HTML
   * checks must treat this side as unread (inconclusive), never as a page with no links/meta.
   */
  htmlSnapshotFailed: z.boolean().optional(),
  /** Representative value per metric — the median across runs when captured with `runs > 1`, else the single sample. */
  vitals: WebVitals,
  /** Full per-metric stats (median/p75/min/max + raw samples), present only when captured with `runs > 1`. Issue #179. */
  vitalsStats: WebVitalsStats.optional(),
  /**
   * Second read taken after `scrollFullPage()` finishes, when the capture
   * actually scrolled (i.e. `scrollToLoad !== false`). Includes LCP/CLS
   * contamination from scroll-triggered lazy content — a legitimate
   * "full page including scroll" number, but NOT the one to diff against
   * Lighthouse. Absent when the page wasn't scrolled (fast/vitals-only
   * captures, or `scrollToLoad: false`). Issue #185.
   */
  vitalsFullPage: WebVitals.optional(),
  /** Lighthouse actionable audits (render-block, unused JS, oversized images…), biggest savings first. Present only when captured via Lighthouse (`parity vitals` default). #264. */
  lhOpportunities: z.array(LhOpportunity).optional(),
  /** Lighthouse category scores (performance/accessibility/best-practices/seo, 0..100). Present only when captured via Lighthouse. #264. */
  lhScores: LhScores.optional(),
  /** Agent-relevant accessibility-tree audits (for "Navegação agêntica"). Present only when captured via Lighthouse. #264. */
  agentA11y: z.array(AgentA11yAudit).optional(),
  /** Browser memory, median and spread over repeated readings. Present only with `parity vitals --memory`. #1069. */
  memory: MemoryReading.optional(),
  console: z.array(ConsoleEntry),
  network: z.array(NetworkEntry),
  screenshotPath: z.string(),
  harPath: z.string().optional(),
  tracePath: z.string().optional(),
  xRobotsTag: z.string().nullable().optional(),
  /**
   * The HTTP hops the navigation followed before the final page, in order (`[]` = it answered in
   * place). Absent when the capture never read it: a run from before this field, or a side that never
   * answered. Absent is "unknown", never "no redirect" — `redirects-parity` judges a hop status only
   * when both sides have a non-empty chain.
   */
  redirectChain: z.array(z.object({ url: z.string(), status: z.number() })).optional(),
  /**
   * Logical pairing key, used instead of the URL pathname when prod and cand
   * live at DIFFERENT paths. A partial migration routinely has no path parity
   * — the reference PDP is a product the candidate hasn't ported yet — and
   * without this every check that calls `pairCaptures` reports two orphans
   * instead of one comparison. Set by an explicit page pair; absent otherwise.
   */
  pairKey: z.string().optional(),
  /**
   * Environment scenario this capture ran under (`engine/scenarios.ts`: `slow-3g`,
   * `inapp-instagram`…). Unset = the default run, and then the pairing key is exactly what it
   * was before scenarios existed. Part of `captureKey`, so the same page under two scenarios
   * never pairs across them.
   */
  scenario: z.string().optional(),
  /**
   * What the scenario pass read beyond the capture itself (`engine/scenario-pass.ts`). Only the
   * field the scenario is about is set: arrival params for in-app, running animations for a
   * reduced-motion scenario, storage keys across two visits for `returning`, page errors after
   * the network was cut for `offline-after-load`. `error` = the probe could not read, which a
   * check treats as inconclusive, never as "nothing found".
   */
  scenarioProbe: z
    .object({
      requestedUrl: z.string().optional(),
      keptParams: z.array(z.string()).optional(),
      droppedParams: z.array(z.string()).optional(),
      motion: z
        .object({ running: z.number(), infinite: z.number(), samples: z.array(z.string()) })
        .optional(),
      storage: z
        .object({ firstVisit: z.array(z.string()), returning: z.array(z.string()) })
        .optional(),
      offlineErrors: z.array(z.string()).optional(),
      error: z.string().optional(),
    })
    .optional(),
  /**
   * Which capture pass of `parity run` produced this page: `extra` (the extra-vitals pass, which
   * captures with `skipScreenshot`, so `screenshotPath` names a file that was never written) or
   * `visual` (the visual-diff pass). Absent = captured by a flow. `--golden` reads it to know
   * which prod pages belong to which pass, and `--record` reads it to know an `extra` page's
   * missing screenshot is expected.
   */
  pass: z.enum(["extra", "visual"]).optional(),
  /** Which build served this page (see `engine/variant.ts`). Absent when the page never answered. */
  variant: VariantFingerprint.optional(),
  /**
   * True when a local dev candidate's first attempt at this page never answered (status 0) and this
   * capture is the one retry (engine/cand-prime.ts). A `status: 0` with `retried` is a page that
   * failed twice, not one that was never tried.
   */
  retried: z.boolean().optional(),
  /**
   * The local candidate was found DEGRADED during the run and this capture carries its own evidence
   * of it (document collapsed against the priming baseline, no answer after a good prime…): the
   * text says what was seen. Every check that judges content withholds the pair as inconclusive
   * (`withHealthyCand`). Absent = no evidence; older recordings simply lack it. See engine/cand-health.ts.
   */
  candDegraded: z.string().optional(),
  /**
   * Click probe taken at first-visit state (after load + settle, before the autoscroll and before
   * any consent dismissal). Absent on recordings made before it existed, when the probe threw, or
   * when the page never answered: `click-blocker-parity` reads absence as "cannot judge", never as
   * "nothing blocks".
   */
  clickProbe: ClickProbe.optional(),
  /**
   * Fixed/sticky elements and their computed styles at first-visit state (scrollY 0, settled,
   * before the autoscroll). Absent on recordings made before it existed, when the probe threw, or
   * when the page never answered: `fixed-style-parity` reads absence as "cannot judge", never as
   * "no fixed elements".
   */
  fixedElements: FixedElementsProbe.optional(),
  /**
   * The cookie banner, accepted after the probes above and before the screenshot (`CaptureOptions.dismissCookies`).
   * `clicked: false` = none was found; absent = never looked for, as in every older recording. `fixedElements`: what
   * was still fixed to the screen after the click, which is what the screenshot shows.
   */
  consent: z
    .object({ clicked: z.boolean(), fixedElements: FixedElementsProbe.optional() })
    .optional(),
  /**
   * Resolved font faces at first-visit state. Absent on recordings made before it existed, when the
   * probe threw, or when the page never answered: `font-parity` reads absence as "cannot judge",
   * never as "same face".
   */
  fontFaces: FontFacesProbe.optional(),
  /**
   * Per-section "server HTML vs final DOM" summary for the sections of this page (see
   * `engine/first-viewport-probe.ts`). Absent on recordings made before it existed, when the
   * navigation response body was unreadable or belonged to another document, and when the probe
   * threw: `first-viewport-ssr` reads absence as "cannot judge", never as "server-rendered".
   */
  firstViewport: FirstViewportProbe.optional(),
  /**
   * The navigation response's own body: the HTML the server sent, before any script ran (`html` is the DOM after
   * it). In memory and in recordings only, like `html`: `report.json` never carries it. Absent when the body was
   * unreadable, too large or another document's: `server-html-parity` reads absence as "nothing compared".
   */
  serverHtml: z.string().optional(),
  /**
   * Layout facts only `parity gate` reads (`capturePage` with `lean: true`): the document's scroll
   * height after the standard autoscroll, and how many interactive elements the page holds
   * (`INTERACTIVE_SELECTOR`). Absent on every other capture; absence is "not measured".
   */
  gateProbe: z
    .object({
      pageHeight: z.number(),
      interactive: z.number(),
      /** Rendered (not `display: none`) interactive elements inside the first viewport, read at the top after the scroll. */
      viewportInteractive: z.number().optional(),
    })
    .optional(),
  /** See `ScrollGrowth`. Absent on recordings made before it existed and when the page was not scrolled. */
  scrollGrowth: ScrollGrowth.optional(),
  /**
   * `dataLayer` pushes from the navigation to the end of the capture (the autoscroll included), as SHAPES, in order.
   * `[]` = recorded and nothing was pushed. Absent = not recorded (an older recording, a context without the recorder,
   * a page that never answered): `datalayer-on-load` reads absence as "cannot judge", never as "no events".
   */
  dataLayer: z.array(DataLayerEvent).optional(),
  /**
   * Production's own second load of this page, when it came from a recording of production against itself
   * (`mergeGoldenContext`): an event in only one of the two loads is not held against the candidate.
   */
  dataLayerAgain: z.array(DataLayerEvent).optional(),
  /**
   * What the page pushes when a visitor acts on it, after the capture. Absent = not asked for (an older recording, a
   * run with the tags on, a page whose recording has no such event).
   */
  dataLayerActions: z.array(ActionEvents).optional(),
  /** Production's second load of `dataLayerActions`, as `dataLayerAgain` is of `dataLayer`. */
  dataLayerActionsAgain: z.array(ActionEvents).optional(),
  /** See `CaptureTimings`. */
  timings: CaptureTimings.optional(),
});
export type PageCapture = z.infer<typeof PageCapture>;

export const StepCapture = z.object({
  step: z.number(),
  name: z.string(),
  side: Side,
  viewport: Viewport,
  /** Scenario the step ran under; never folded into `name`, which is what checks pair steps by. */
  scenario: z.string().optional(),
  status: z.enum(["ok", "skipped", "failed"]),
  durationMs: z.number(),
  url: z.string().optional(),
  screenshotPath: z.string(),
  note: z.string().optional(),
  detail: z.record(z.string(), z.unknown()).optional(),
  /**
   * `dataLayer.push()` calls observed while this step ran, as SHAPES (event name, payload keys,
   * ecommerce item count/keys, currency/value presence) — never values, so nothing a store
   * considers private lands in the report. Absent = nothing observed (no dataLayer, or an older
   * recording); `datalayer-diff` reads it.
   */
  dataLayer: z.array(DataLayerEvent).optional(),
  /** Selector key that this step used, if applicable (for learned-selectors promotion) */
  selectorKey: z.string().optional(),
  /** The actual selector string that worked for this step */
  usedSelector: z.string().optional(),
  /** True when the selector came from LLM recovery (so it gets promoted explicitly) */
  recoveredByLlm: z.boolean().optional(),
  /** Human-readable description of what was executed (for trace display) */
  actionDescription: z.string().optional(),
  /** URL the page was on BEFORE this step ran */
  beforeUrl: z.string().optional(),
  /** Screenshot taken BEFORE the action (only for interactive steps) */
  screenshotBeforePath: z.string().optional(),
  /** Path to the Playwright trace .zip for this flow */
  tracePath: z.string().optional(),
  /** For cart/checkout validation steps: did we find the expected product? */
  cartValidation: z
    .object({
      expectedTitle: z.string(),
      found: z.boolean(),
      method: z.enum(["selector", "llm", "none"]).optional(),
      observedTitles: z.array(z.string()).optional(),
      reason: z.string().optional(),
    })
    .optional(),
  /** For step 6 (open-minicart): how was the cart UI revealed? */
  cartOpenMethod: z.enum(["click", "click-navigate", "hover", "already-open", "failed"]).optional(),
  /**
   * Intent of the minicart-trigger markup, captured BEFORE we attempt to
   * interact (issue #12). Lets a downstream check compare prod vs cand
   * and surface markup divergence (e.g. cand turned a hover-drawer
   * trigger into a click-navigate link) — a real UX regression that's
   * separate from "which interaction strategy our harness happened to
   * use".
   *  - hover-drawer:          trigger reveals an inline drawer on hover (no click handler / no nav href)
   *  - click-drawer:          trigger has a click handler that opens an inline drawer
   *  - click-navigate-checkout: trigger is an <a href="/checkout..."> (or has onclick that navs there)
   *  - click-navigate-cart:    trigger is an <a href="/cart..."> (or similar)
   *  - inline-notification:    add-to-cart already opened a drawer/notification; the trigger is dormant
   *  - unknown:                we couldn't classify (no trigger found, or page closed before probe)
   */
  cartRevealMode: z
    .enum([
      "hover-drawer",
      "click-drawer",
      "click-navigate-checkout",
      "click-navigate-cart",
      "inline-notification",
      "unknown",
    ])
    .optional(),
  /** For search flow steps: captures term, mode, and result/suggestion counts. */
  searchValidation: z
    .object({
      term: z.string(),
      mode: z.enum(["empty", "autocomplete", "results", "no-results"]),
      resultCount: z.number().optional(),
      suggestionCount: z.number().optional(),
      /** Panel item texts on focus, before typing (capped). Absent on old recordings. */
      panelBefore: z.array(z.string()).optional(),
      /** Panel item texts after typing the term (capped). */
      panelAfter: z.array(z.string()).optional(),
      /** Whether the after-set differs from the before-set — i.e. the panel reacted to the query. */
      panelReacted: z.boolean().optional(),
      /** Whether any after-item contains the typed term. */
      panelMatchesTerm: z.boolean().optional(),
      hasEmptyState: z.boolean().optional(),
    })
    .optional(),
  /** For cart-interactions flow: before/after snapshot of qty + price for the action. */
  cartItemValidation: z
    .object({
      action: z.enum([
        "increment",
        "decrement",
        "remove",
        "apply-coupon",
        "apply-valid-coupon",
        "add-second-item",
        "validate-multi-item",
        "verify-persistence",
      ]),
      before: z
        .object({
          qty: z.number().optional(),
          price: z.string().optional(),
          items: z.number().optional(),
          totalQty: z.number().optional(),
        })
        .optional(),
      after: z
        .object({
          qty: z.number().optional(),
          price: z.string().optional(),
          items: z.number().optional(),
          totalQty: z.number().optional(),
        })
        .optional(),
      succeeded: z.boolean(),
    })
    .optional(),
  /** For login flow: stage in the form lifecycle + optional error message captured. */
  loginValidation: z
    .object({
      stage: z.enum(["form-loaded", "submitted", "succeeded", "error-shown"]),
      errorMessage: z.string().optional(),
      /** Which login this side has (see engine/login/mode.ts). Set on `open-login`. */
      mode: z.enum(["platform", "site-code", "none", "unknown", "broken-proxy"]).optional(),
      /** `/api/sessions` showed a profile after login. A boolean only: never the email. */
      sessionValid: z.boolean().optional(),
      /** Where the account came from. Never the account itself. */
      accountSource: z.enum(["env", "cache", "created"]).optional(),
      /** Which way the valid login went. */
      method: z.enum(["password", "access-code"]).optional(),
    })
    .optional(),
  /**
   * Structured "why" data for steps that poll for an async UI change (cart
   * reveal, add-to-cart confirmation) instead of failing on the first check.
   * Surfaced in the report AND fed to LLM recovery as concrete evidence —
   * e.g. "selector X is present but stayed hidden for 4000ms" points at a
   * slow animation/data-gated render, not a wrong/missing selector, which a
   * human or LLM debugging a false failure needs to know.
   */
  diagnostics: z
    .object({
      timedOut: z.boolean().optional(),
      budgetMs: z.number().optional(),
      elapsedMs: z.number().optional(),
      pollCount: z.number().optional(),
      /** Per-selector snapshot taken when the wait gave up: exists in the DOM vs actually visible. */
      probes: z
        .array(
          z.object({
            selector: z.string(),
            present: z.boolean(),
            visible: z.boolean(),
          }),
        )
        .optional(),
      toastText: z.string().optional(),
    })
    .optional(),
});
export type StepCapture = z.infer<typeof StepCapture>;

export const FlowCapture = z.object({
  flow: FlowName,
  side: Side,
  viewport: Viewport,
  /** Scenario the flow ran under (`engine/scenarios.ts`); unset = the default run. */
  scenario: z.string().optional(),
  pages: z.array(PageCapture),
  steps: z.array(StepCapture).optional(),
  totalDurationMs: z.number(),
  /** `parity sweep`: one .webm per page the flow opened, renamed `<flow>-<viewport>-<n>.webm`. */
  videoPaths: z.array(z.string()).optional(),
  /** dataLayer attribution: `true` = step events were emitted and pushes are attributed per step; `false` = the flow returned steps but emitted none; unset on a flow with steps = a deadline cut it short, coverage unknown. Both non-true are inconclusive for `datalayer-diff`. */
  dataLayerCovered: z.boolean().optional(),
});
export type FlowCapture = z.infer<typeof FlowCapture>;

export const EvidenceRef = z.object({
  // `spec`: a Playwright regression test the sweeper wrote for a confirmed bug (fails today).
  kind: z.enum(["screenshot", "har", "trace", "console", "network", "html", "video", "spec"]),
  path: z.string(),
  label: z.string().optional(),
});
export type EvidenceRef = z.infer<typeof EvidenceRef>;

export const Issue = z.object({
  id: z.string(),
  severity: Severity,
  category: Category,
  page: z.string().optional(),
  /**
   * The page (`path::viewport`) that has the link, when `page` is the one it leads to. The finding is in the score
   * of both: the destination is the one that is broken, and this one has a link to it.
   */
  linkedFrom: z.string().optional(),
  /**
   * A link that fails or opens empty: the path it leads to. While the migration plan has that page `pending` the
   * finding is out of the score of the page that has the link (`migrate/page-score.ts`). Never set on a link that
   * leads to the wrong place: that is a defect whatever the state of either page.
   */
  waitsFor: z.string().optional(),
  check: z.string(),
  summary: z.string(),
  details: z.string().optional(),
  evidence: z.array(EvidenceRef).optional(),
  reproduction: z.string().optional(),
  suggestedFix: z.string().optional(),
  /**
   * Marks issues where the check could not produce a confident verdict —
   * e.g. one side's heuristic classifier fell back to "unknown" so we
   * can't tell if the divergence is real or just an unclassified prod
   * markup. Renderers should de-emphasize these (badge "inconclusive")
   * and CI gates should treat them as informational. Issue #47.
   */
  inconclusive: z.boolean().optional(),
  /**
   * Cross-check root cause: issues from DIFFERENT checks that name the same defect carry the same
   * value and fold into one group in `topIssues` / the report (display only: ids, scoring and
   * baselines are untouched, and neither issue is suppressed). Example: a sort that does nothing is
   * seen by `plp-controls` (browser) and by `plp-sorting` (server HTML).
   */
  rootCause: z.string().optional(),
  /**
   * Set when a scoped `.parityignore` `expectedDivergences` entry matched: the user accepted this
   * difference as-is (#481). Still reported; left out of the headline score, kept in `rawScore`.
   */
  accepted: z.object({ note: z.string() }).optional(),
  /**
   * `parity sweep`: the same issue (by id) was already in the previous sweep of this host. A
   * finding that survives a month is a different conversation from a new one — the board card
   * says so instead of reading like a fresh discovery.
   */
  recurring: z.boolean().optional(),
  /** One measurable line: what should happen. Written by the sweeper / card-reviewer. */
  expected: z.string().optional(),
  /** Paste-ready verification (command + expected output); replaces the card's generic one. */
  verify: z.string().optional(),
});
export type Issue = z.infer<typeof Issue>;

export const CheckResult = z.object({
  name: z.string(),
  status: z.enum(["pass", "fail", "warn", "skipped"]),
  severity: Severity,
  durationMs: z.number(),
  /**
   * Time spent inside the check's synchronous part (it blocks the event loop for every other
   * check). Additive and informational: what `parity run --timings` ranks the checks by. Absent on
   * reports from before it existed and on results a check built after the fact.
   */
  syncMs: z.number().optional(),
  summary: z.string(),
  data: z.record(z.string(), z.unknown()).optional(),
  issues: z.array(Issue),
  /**
   * Audit counts — what the check actually judged, so a report can say "142 of 147 page pairs
   * passed" instead of only listing failures. All four are optional and travel together: a check
   * with no natural unit (one-shot site checks, link health) sets none, and an old report.json
   * has none. ABSENT means "this check does not count" and renders as `—`; `compared: 0` means it
   * counted and found nothing to compare, which renders as "nothing compared" and is never a pass.
   * Rules and the invariants (`passed <= compared`, `compared + inconclusive <=` units given)
   * live in `src/checks/lib/counts.ts`.
   */
  /** Units the check judged. */
  compared: z.number().int().nonnegative().optional(),
  /** Of `compared`, units with no live (non-inconclusive, non-accepted) issue. */
  passed: z.number().int().nonnegative().optional(),
  /** Units withheld or unjudgeable — NOT in `compared`, NOT passed. */
  inconclusive: z.number().int().nonnegative().optional(),
  /** What one unit is: `page-pair` | `flow-step` | ... A free string so a newer unit still parses here. */
  unit: z.string().optional(),
  /**
   * Left out because the migration turned `capability` off (`.parity/capabilities.json`). The check
   * did not run: `status` is `skipped`, and it counts in no verdict, score or total. With `part`, the
   * check ran and only that part was left out, so the rest of the result counts as usual.
   */
  excluded: z.object({ capability: z.string(), reason: z.string(), part: z.string().optional() }).optional(),
});
export type CheckResult = z.infer<typeof CheckResult>;

/**
 * Legacy: what the LLM vision pass wrote before the run adopted the heatmap
 * engine. Nothing produces these any more; they stay so an old report.json
 * still parses and renders (`differences`).
 */
const VisualDifferenceType = z.enum([
  "missing-component",
  "different-component",
  "extra-component",
  "layout-shift",
  "text-changed",
  "color-style-diff",
  "image-diff",
  "cosmetic",
]);

const VisualRegion = z.enum([
  "header",
  "hero",
  "navigation",
  "main",
  "shelf",
  "footer",
  "sidebar",
  "modal",
  "minicart",
  "other",
]);

const VisualDifference = z.object({
  type: VisualDifferenceType,
  region: VisualRegion,
  severity: Severity,
  description: z.string(),
});

/**
 * One region of the heatmap diff, named. Deterministic: it comes from the pixel
 * diff plus the box-tree delta under it (`diff/hotspot-findings.ts`), never from
 * a model looking at screenshots — that is what makes two runs over the same
 * pages report the same thing.
 */
export const VisualFinding = z.object({
  /** `HotspotFinding["type"]`: offset, size, typography, color, spacing, image-source, unattributed, horizontal-overflow… */
  type: z.string(),
  severity: Severity,
  /** Element + property + px, e.g. `button "Buy" sits 18px further down than prod (rect.offsetY: 572 → 590)`. */
  summary: z.string(),
  hotspot: z.object({
    x: z.number(),
    y: z.number(),
    width: z.number(),
    height: z.number(),
    pixelCount: z.number(),
  }),
});
export type VisualFinding = z.infer<typeof VisualFinding>;

export const VisualDiffPage = z.object({
  pageKey: z.string(),
  pagePath: z.string(),
  pageLabel: z.string(),
  viewport: Viewport,
  prodUrl: z.string(),
  candUrl: z.string(),
  prodScreenshotPath: z.string(),
  candScreenshotPath: z.string(),
  heatmapPath: z.string().optional(),
  pctDiff: z.number(),
  verdict: z.enum(["pass", "diffs", "failed"]),
  prodSections: z.array(z.string()),
  candSections: z.array(z.string()),
  sectionsOnlyInProd: z.array(z.string()),
  sectionsOnlyInCand: z.array(z.string()),
  differences: z.array(VisualDifference),
  llmCalled: z.boolean(),
  llmError: z.string().optional(),
  /** ISO timestamp when this verdict came from the cross-run cache instead of a fresh LLM call. */
  cachedAt: z.string().optional(),
  /**
   * Which engine produced this page. Absent on reports written before the run
   * adopted the heatmap engine — those carry LLM `differences` instead of
   * `findings`, and the report still renders them.
   */
  engine: z.literal("heatmap").optional(),
  /** Heatmap findings, largest region first. `differences` stays empty on heatmap pages. */
  findings: z.array(VisualFinding).optional(),
  /** Zero-tolerance pixel count after masking prod's own motion. Absent when not compared. */
  diffPixels: z.number().optional(),
  /** Pixels prod could not reproduce across two captures (masked out of the comparison). */
  noiseFloorPixels: z.number().optional(),
  /** Fraction of the frame that mask covers, 0–1. */
  maskedCoverage: z.number().optional(),
  /** Why the page differs, or — for `failed` — why it could not be compared. */
  reason: z.string().optional(),
  /**
   * For `failed` pages: the class of reason, so the summary can split "not compared" instead of
   * lumping a measured height difference with a page that never loaded. Absent on older reports
   * (read those as `other`).
   */
  notComparedKind: z.enum(["height-differs", "not-captured", "other"]).optional(),
});
export type VisualDiffPage = z.infer<typeof VisualDiffPage>;

export const VisualDiffSummary = z.object({
  results: z.array(VisualDiffPage),
  pagesChecked: z.number(),
  pagesWithDiffs: z.number(),
  pagesPassed: z.number(),
  pagesFailed: z.number(),
  llmCallsUsed: z.number(),
  /**
   * Single binary signal for automation/agent loops. `true` iff every page in
   * `results` has verdict === "pass". `false` if any page has "diffs" or
   * "failed". Read this from report.json as the canonical "is parity OK?" flag.
   */
  parityOk: z.boolean(),
  /** How many of the results came straight from the cross-run cache (no LLM hit). */
  pagesFromCache: z.number(),
});
export type VisualDiffSummary = z.infer<typeof VisualDiffSummary>;

/** SEO check — structured result so the report can render a dedicated tab. */
export const SeoPageMeta = z.object({
  pageKey: z.string(),
  pageLabel: z.string(),
  prodTitle: z.string().nullable(),
  candTitle: z.string().nullable(),
  prodDescription: z.string().nullable(),
  candDescription: z.string().nullable(),
  prodCanonical: z.string().nullable(),
  candCanonical: z.string().nullable(),
  prodRobots: z.string().nullable(),
  candRobots: z.string().nullable(),
  prodXRobotsTag: z.string().nullable(),
  candXRobotsTag: z.string().nullable(),
  prodJsonLdTypes: z.array(z.string()),
  candJsonLdTypes: z.array(z.string()),
  /** Aggregated severity for this page (max of all its issues). null = no issues. */
  maxSeverity: Severity.nullable(),
  issueCount: z.number(),
});
export type SeoPageMeta = z.infer<typeof SeoPageMeta>;

export const SeoRobotsTxt = z.object({
  prodPresent: z.boolean(),
  candPresent: z.boolean(),
  prodSitemaps: z.array(z.string()),
  candSitemaps: z.array(z.string()),
  uaDiffCount: z.number(),
  /** Additive: robots.txt sits outside routes.json, so it was not compared (not "absent"). */
  notCompared: z.boolean().optional(),
  raw: z
    .object({
      prod: z.string().nullable(),
      cand: z.string().nullable(),
    })
    .optional(),
});
export type SeoRobotsTxt = z.infer<typeof SeoRobotsTxt>;

export const SeoSitemap = z.object({
  prodPresent: z.boolean(),
  candPresent: z.boolean(),
  prodCount: z.number(),
  candCount: z.number(),
  countDelta: z.number(),
  countPct: z.number(),
  onlyProdSample: z.array(z.string()),
  onlyCandSample: z.array(z.string()),
  /**
   * Addresses missing on cand that were not counted, by the plan page they wait for (`pending` when the run
   * measured). The final review counts them (`hub/round-verify.ts`). Absent = none waited.
   */
  waiting: z.array(z.object({ page: z.string(), urls: z.number() })).optional(),
});
export type SeoSitemap = z.infer<typeof SeoSitemap>;

export const SeoSummary = z.object({
  pages: z.array(SeoPageMeta),
  robotsTxt: SeoRobotsTxt,
  sitemap: SeoSitemap,
  /** Issues raised by the SEO check (mirror of CheckResult.issues, kept here for self-contained tab rendering). */
  issues: z.array(Issue),
  /** Count of pages with at least one SEO regression. */
  pagesWithIssues: z.number(),
});
export type SeoSummary = z.infer<typeof SeoSummary>;

export const Verdict = z.object({
  /**
   * `inconclusive` means the run measured too little to say pass: zero checks executed, too few
   * judged, or an in-scope check compared nothing (`notJudgedInScope`). Zero checks is what a
   * partial/timed-out run produces. It is deliberately neither `pass` (the old behaviour: an empty
   * issue list scored 100, so a run that collapsed in the launch phase reported a perfect result)
   * nor `fail` (which claims divergences were found). `score` is 0 in that state and carries no
   * meaning — read `status` first, and see `computeVerdict` in src/engine/verdict.ts.
   */
  status: z.enum(["pass", "warn", "fail", "inconclusive"]),
  score: z.number().min(0).max(100),
  /**
   * Formula version that produced `score`. Absent/1 = legacy linear
   * formula (saturated at 0 on real runs); 2 = per-page normalization +
   * exponential decay; later ones: see `SCORE_VERSION`. Deltas are only shown between same-version runs.
   */
  scoreVersion: z.number().optional(),
  /** Page-pair count the score was normalized over (score v2). */
  pagesAnalyzed: z.number().optional(),
  critical: z.number(),
  high: z.number(),
  medium: z.number(),
  low: z.number(),
  checksRun: z.number(),
  checksPassed: z.number(),
  checksFailed: z.number(),
  checksSkipped: z.number(),
  /** Checks that actually judged something (pass/warn/fail with units compared). Additive. */
  checksJudged: z.number().optional(),
  /**
   * In-scope checks that compared nothing ("nothing compared": a side unjudgeable, no comparable
   * pair). Not the same as a skip for a flow/module nobody asked for. Any entry here, or fewer
   * than `MIN_JUDGED` judged checks, keeps a run from reading `pass` (it is `inconclusive`).
   */
  notJudgedInScope: z.array(z.string()).optional(),
  /**
   * Module names (M3 module selection) that contributed to this verdict's
   * score — populated when the verdict came from `computeCompositeVerdict`
   * (i.e. per-module scoring was available). Absent for legacy/no-module
   * verdicts.
   */
  modulesRun: z.array(z.string()).optional(),
  /**
   * Modules whose checks ran but measured nothing (all skipped, or nothing compared): no entry in
   * `moduleVerdicts`, no weight in `score` (since score v4; before, each one entered as a 100).
   * Listed here so the absence is said, never read as a pass. Absent when there is none.
   */
  modulesNotMeasured: z.array(z.string()).optional(),
  /**
   * Modules an automatic decision (not the user, not `--skip`) dropped from
   * this run — e.g. `e2e` dropped because the site auto-detected as
   * `content` profile. Distinct from a module that ran and found nothing:
   * this is "not measured", not "measured, no issues" (#409, #417).
   */
  modulesSkipped: z.array(z.object({ module: z.string(), reason: z.string() })).optional(),
  /**
   * The score with user-accepted (as-is) findings counted, i.e. what `score` would be without
   * `.parityignore` acceptances. Present only when at least one finding was accepted (#481).
   */
  rawScore: z.number().optional(),
});
export type Verdict = z.infer<typeof Verdict>;

/**
 * Per-module verdict (M3 phase B — adaptive scoring). Mirrors `Verdict`'s
 * shape but scoped to one module's checks/issues; see
 * `computeModuleVerdicts` in src/engine/verdict.ts.
 *
 * Deliberately has no `inconclusive`, unlike `Verdict`: a module that measured nothing is absent
 * from the list and named in `verdict.modulesNotMeasured`. Widening this enum instead would make
 * every older CLI throw on the whole report (`Run.parse`).
 */
export const ModuleVerdict = z.object({
  module: z.string(),
  score: z.number().min(0).max(100),
  status: z.enum(["pass", "warn", "fail"]),
  critical: z.number(),
  high: z.number(),
  medium: z.number(),
  low: z.number(),
  checksRun: z.number(),
  pagesAnalyzed: z.number(),
  /** `score` before the cap at 79 (`capTriggers`). Optional: absent on reports written before it existed. */
  uncappedScore: z.number().optional(),
  /**
   * Audit counts of this module's checks that report them, ONE ROW PER UNIT: page pairs and flow
   * steps are not the same thing and are never added together. Each row is JUDGEMENTS summed over
   * checks, not distinct units: 3 checks over the same 5 page pairs sum to 15. Never present it as
   * a page count. Absent when no check in the module counts (and on old reports) — render `—`,
   * not `0/0`.
   */
  counts: z
    .array(
      z.object({
        unit: z.string(),
        compared: z.number(),
        passed: z.number(),
        inconclusive: z.number(),
        /** How many of the module's checks contributed to this row. */
        checks: z.number(),
      }),
    )
    .optional(),
  /**
   * How many of `checksRun` report counts at all; the rest (`checksRun - checksCounting`) are not
   * covered by `counts`, so a module total is never read as covering them. Absent = none do.
   */
  checksCounting: z.number().optional(),
});
export type ModuleVerdict = z.infer<typeof ModuleVerdict>;

/**
 * A condition that makes this run's numbers less comparable than they look — a dev-server
 * candidate, two sides on different paths, modules skipped for want of an LLM. Rendered as a
 * banner rather than left for the reader to infer. Issue #292.
 */
export const RunCaveat = z.object({
  id: z.string(),
  level: z.enum(["warn", "info"]),
  summary: z.string(),
  detail: z.string(),
});
export type RunCaveat = z.infer<typeof RunCaveat>;

/**
 * The band this run's score sits in, from the last few comparable runs.
 *
 * Published so a reader sees the number and its stability together. A score
 * that moves nine points on a CSS corner radius is not a useful steering
 * signal, and the fix is not to hide the movement — it is to name the check
 * that caused it. Optional: absent on the first run against a host pair, and on
 * runs written before it existed.
 */
export const ScoreBand = z.object({
  scores: z.array(z.number()),
  spread: z.number(),
  priorRuns: z.number(),
  flipping: z.array(z.object({ name: z.string(), statuses: z.array(z.string()) })),
  worthShowing: z.boolean(),
});
export type ScoreBand = z.infer<typeof ScoreBand>;

/**
 * One requested `--pages` pair on one viewport, and the URL each side actually
 * ended up on. `measured` is the capture's final URL (after redirects), null
 * when no capture landed for that side. `match` is false when a side was not
 * measured or ended on a different path/query than requested — the run is then
 * `inconclusive` (no score, no `rawScore`) and exits 1, instead of reporting on
 * pages nobody asked for (#480).
 */
export const PagePairMeasurement = z.object({
  viewport: Viewport,
  requested: z.object({ prod: z.string(), cand: z.string() }),
  measured: z.object({ prod: z.string().nullable(), cand: z.string().nullable() }),
  match: z.boolean(),
});
export type PagePairMeasurement = z.infer<typeof PagePairMeasurement>;

/**
 * A divergence the team has already decided about: the candidate is deliberately different, often
 * because a better component was brought in from elsewhere, so prod is no longer the reference for
 * it. Issue #296.
 *
 * This does NOT suppress the finding. Suppression would blind the diff to that region, so a real
 * regression inside an improved component would stop being reported too. The finding is still
 * produced and still shown - it is marked `inconclusive`, which keeps it out of the score and off
 * the blocking path while staying visible with its reason attached.
 */
export const ExpectedDivergence = z
  .object({
    /**
     * Case-insensitive substring. Unscoped (no `check`/`id`): matched by the visual check against
     * the section name and the difference description. Scoped: matched against the issue summary
     * and details, narrowing the scope further.
     */
    match: z.string().optional(),
    /**
     * Scopes the entry to every finding of one check (`meta-seo-parity`) or one module (`network`)
     * — a user-accepted as-is finding (#481). Scoped entries apply to ALL checks after they run,
     * stay in the report, and are left out of the headline score but kept in `verdict.rawScore`.
     */
    check: z.string().optional(),
    /** Scopes to exactly one issue id. Only useful for ids that are stable across runs. */
    id: z.string().optional(),
    /** Scopes to one page key (`/::desktop`). Absent = every page, deliberately. */
    page: z.string().optional(),
    /** Why it diverges. Required: an accepted divergence with no reason is a forgotten gap. */
    note: z.string(),
  })
  .refine((e) => Boolean(e.match?.trim() || e.check || e.id), {
    message:
      "an expected divergence needs `match`, `check` or `id` — an empty rule matches nothing",
  });
export type ExpectedDivergence = z.infer<typeof ExpectedDivergence>;

/**
 * Where a run's store-versus-content answer came from (`src/qa/site-kind.ts` `resolveSiteKind`),
 * in the order they are consulted. The first four are somebody's answer; `golden`, `detected` and
 * `default` are readings, and a reading never overrides an answer.
 */
export const SITE_KIND_SOURCES = [
  "flag",
  "qa.json",
  "migration.json",
  "parityrc",
  "golden",
  "detected",
  "default",
] as const;

/** `--consent` (`ConsentEntry` in engine/capture-options.ts). */
export const ConsentEntrySchema = z.object({
  where: z.enum(["cookie", "storage"]),
  name: z.string(),
  value: z.string(),
});

/** The store-versus-content decision a run was measured under, with who decided it. Additive. */
export const SiteKindRecord = z.object({
  kind: z.enum(["commerce", "content"]),
  source: z.enum(SITE_KIND_SOURCES),
  evidence: z.string(),
});
export type SiteKindRecord = z.infer<typeof SiteKindRecord>;

export const Run = z.object({
  schemaVersion: z.literal("0.1"),
  id: z.string(),
  timestamp: z.string(),
  prodUrl: z.string(),
  candUrl: z.string(),
  flows: z.array(FlowName),
  viewports: z.array(Viewport),
  cep: z.string(),
  durationMs: z.number(),
  verdict: Verdict,
  /**
   * Most recent non-partial prior run against the same prod/cand host
   * pair (and same scoreVersion), so every surface can show the score
   * trend without re-scanning the runs directory.
   */
  /** See {@link ScoreBand}. */
  scoreBand: ScoreBand.optional(),
  previousRun: z
    .object({
      id: z.string(),
      timestamp: z.string(),
      score: z.number(),
      scoreDelta: z.number(),
    })
    .optional(),
  topIssues: z.array(Issue),
  issues: z.array(Issue),
  checks: z.array(CheckResult),
  /**
   * `--scenario`: which environment scenarios this run captured and one row per capture
   * (scenario × page × viewport × side). Additive; absent on a run with no scenario. What the
   * cockpit's scenario matrix reads; the findings themselves are in `issues`.
   */
  scenarioRun: z
    .object({
      requested: z.array(z.string()),
      captures: z.array(
        z.object({
          scenario: z.string(),
          key: z.string(),
          viewport: Viewport,
          side: Side,
          status: z.number(),
          finalUrl: z.string(),
          screenshotPath: z.string(),
          error: z.string().optional(),
        }),
      ),
      skippedReason: z.string().optional(),
    })
    .optional(),
  flowCaptures: z.array(FlowCapture),
  visualDiff: VisualDiffSummary.optional(),
  seo: SeoSummary.optional(),
  baseline: z
    .object({
      name: z.string(),
      delta: z.object({
        resolved: z.array(Issue),
        new: z.array(Issue),
        regressions: z.array(Issue),
      }),
    })
    .optional(),
  /**
   * True when the run was interrupted (SIGINT, --timeout) and the report
   * was written before reaching the natural end of the pipeline. Renderers
   * should show a banner so the user knows the verdict is partial. Issue #56.
   */
  partial: z.boolean().optional(),
  /** Phase where partial=true was set. Useful for triage. */
  partialReason: z.string().optional(),
  /**
   * Conditions that limit how far this run's numbers can be trusted. Empty/absent means the run
   * had none worth stating. See `detectRunCaveats`. Issue #292.
   */
  caveats: z.array(RunCaveat).optional(),
  /**
   * What the run's watch on a LOCAL candidate saw: the priming baselines, the re-request after the
   * passes, and how many captures were withheld because of it. Absent for a remote candidate or
   * `--no-prime-cand` (nothing was watched), which is not the same as "healthy". See engine/cand-health.ts.
   */
  candHealth: z
    .object({
      degraded: z.boolean(),
      baselined: z.number(),
      captures: z.number(),
      evidence: z.array(
        z.object({
          url: z.string(),
          kind: z.enum(["no-answer", "server-error", "bytes-collapsed", "slow"]),
          before: z.object({ status: z.number(), bytes: z.number().nullable(), ms: z.number() }),
          after: z.object({ status: z.number(), bytes: z.number().nullable(), ms: z.number() }),
        }),
      ),
    })
    .optional(),
  /**
   * What `--prod-cookie/--prod-header` (and the cand twins, or `.parityrc.json`
   * `pin`) pinned on each side — NAMES only. The values are often a bypass
   * token; the report is shared, so it says what was pinned, never to what.
   */
  pinned: z
    .object({
      prod: z.object({ cookies: z.array(z.string()), headers: z.array(z.string()) }),
      cand: z.object({ cookies: z.array(z.string()), headers: z.array(z.string()) }),
    })
    .optional(),
  /** Requested vs measured URL per explicit `--pages` pair; absent without `--pages`. See {@link PagePairMeasurement}. */
  pagePairs: z.array(PagePairMeasurement).optional(),
  /**
   * `parity run --golden`: prod was not captured by this run, it came from a recording. `staleRequests`
   * lists the `METHOD url` of prod-origin requests a check made that the recording never saw — a
   * check that rests on one of them judged without data, so automation should treat the run as
   * incomplete when it is present. Absent on a normal run.
   */
  golden: z
    .object({
      dir: z.string(),
      recordedAt: z.string(),
      parityVersion: z.string().optional(),
      staleRequests: z.array(z.string()).optional(),
    })
    .optional(),
  /**
   * Per-phase wall-clock timing for the run. Lets users see where the
   * time actually went (e.g. checks took 60% of the run vs LLM 20%) so
   * optimization is data-driven. Surfaced in the report header + CLI
   * summary at end-of-run.
   */
  timings: z
    .object({
      totalMs: z.number(),
      phases: z.array(z.object({ phase: z.string(), durationMs: z.number() })),
      /**
       * One row per page capture of the run (flows, extra-vitals and visual passes, both sides that
       * were captured live), with its stage timings: what `parity run --timings` prints, kept for
       * whoever reads the report later. Absent on reports from before it existed.
       */
      captures: z
        .array(
          z.object({
            pass: z.string(),
            side: Side,
            viewport: Viewport,
            path: z.string(),
            durationMs: z.number(),
            timings: CaptureTimings.optional(),
          }),
        )
        .optional(),
    })
    .optional(),
  /**
   * Whether vitals/CLS were measured warm: each side's URL loaded in a throwaway
   * page before every
   * measured navigation so a cold first hit on one side isn't read as a
   * regression (engine/vitals-warm.ts). `enabled: false` with
   * `skippedReason` means the numbers include cold first hits. Absent on
   * reports written before warming existed — those were not warmed.
   */
  vitalsWarmup: z
    .object({
      enabled: z.boolean(),
      skippedReason: z.enum(["bypass-cache", "no-warm"]).optional(),
      loadsPerPage: z.number().optional(),
      pages: z.number().optional(),
      loads: z.number().optional(),
      failed: z.number().optional(),
      /** Summed across captures, which overlap — not wall-clock. */
      totalMs: z.number().optional(),
    })
    .optional(),
  /**
   * Priming of a local dev candidate before the capture passes (engine/cand-prime.ts). Absent when
   * the candidate is not local or `--no-prime-cand` was given. `failedUrls` are the URLs that never
   * answered while priming; `retried`/`recovered` count candidate captures re-attempted after a
   * navigation timeout and how many of those then answered.
   */
  candPrime: z
    .object({
      attempted: z.number(),
      failedUrls: z.array(z.string()),
      totalMs: z.number(),
      retried: z.number(),
      recovered: z.number(),
    })
    .optional(),
  /**
   * Free-text reason for this run's module scope, passed via `--why`
   * (M3 module selection). Purely informational — not parsed or used in
   * scoring. Optional so older reports still validate.
   */
  selectionReason: z.string().optional(),
  /** Store versus content, and which source decided it (`resolveSiteKind`). Absent on older reports. */
  siteKind: SiteKindRecord.optional(),
  /**
   * `--block-writes` / `--keep-consent` / `--browser-path` (#1242), `--block-tags` / `--consent`: the options in force and, with
   * `--block-writes`, the requests stopped by host and path (never a query string or a body). ABSENT
   * when none was given, so a run without them writes the report it always wrote.
   */
  captureOptions: z
    .object({
      blockWrites: z.boolean(),
      keepConsent: z.boolean(),
      browserPath: z.string().nullable(),
      blockTags: z.boolean().optional(),
      consent: ConsentEntrySchema.optional(),
      stopped: z
        .array(
          z.object({
            method: z.string(),
            host: z.string(),
            path: z.string(),
            kind: z.enum(["write", "unknown"]),
            why: z.string(),
            count: z.number(),
          }),
        )
        .optional(),
    })
    .optional(),
  /**
   * Per-module score breakdown (M3 phase B — adaptive scoring), populated
   * whenever at least one check mapped to a module. Absent on legacy
   * report.json files. See `computeModuleVerdicts`/`computeCompositeVerdict`
   * in src/engine/verdict.ts.
   */
  moduleVerdicts: z.array(ModuleVerdict).optional(),
  /**
   * User-accepted findings (#481). `stale` lists acceptances whose scope ran but matched nothing —
   * the difference is gone, so the entry should be removed rather than silently kept.
   */
  acceptedFindings: z
    .object({
      count: z.number(),
      /** Accepted findings per severity, so a total never hides what was accepted. */
      bySeverity: z
        .object({ critical: z.number(), high: z.number(), medium: z.number(), low: z.number() })
        .optional(),
      stale: z.array(ExpectedDivergence),
    })
    .optional(),
  /**
   * Sections the score does not cover because the owner left their app out (#1067): findings naming them
   * are accepted (out of the headline, in `rawScore`). Said here so the number never reads as the whole page.
   */
  notCovered: z
    .array(z.object({ section: z.string(), app: z.string(), why: z.string() }))
    .optional(),
  /**
   * Pages whose two sides show different products (#1067): by what (`declared` = `--different-product`), which
   * product each side shows, and the findings set aside as the product's values (`PRODUCT_VALUES`: inconclusive,
   * outside the score). `comparable: false` = nothing comparable was left, the page is not judged. Absent = none.
   */
  products: z
    .array(
      z.object({
        page: z.string(),
        by: z.enum(["declared", "id", "name"]),
        prod: z.string().optional(),
        cand: z.string().optional(),
        notCompared: z.array(z.object({ what: z.string(), id: z.string() })),
        comparable: z.boolean(),
      }),
    )
    .optional(),
  /**
   * Production's own variation (#908), on a `--golden` run: regions where the recording's two loads of production
   * differed (`migrate/prod-varies.ts`), and the pixel findings set aside as lying wholly inside one (inconclusive,
   * outside the score). `measured: false` = the recording was never measured, so every page is `unchecked`. Absent =
   * the run read no golden: not checked either, never "does not vary".
   */
  prodVaries: z
    .object({
      measured: z.boolean(),
      recordedAt: z.string().optional(),
      measuredAt: z.string().optional(),
      seen: z.string().optional(),
      kept: z.string().optional(),
      maxShare: z.number().optional(),
      reason: z.string().optional(),
      /** Page × viewport counts by state, and the regions of the `varies` ones. */
      varying: z.number(),
      regions: z.number(),
      unsteady: z.number(),
      unchecked: z.number(),
      steady: z.number(),
      setAside: z.number(),
      pages: z.array(
        z.object({
          page: z.string(),
          state: z.enum(["steady", "varies", "unsteady", "unchecked"]),
          regions: z.number(),
          setAside: z.array(z.string()),
          reason: z.string().optional(),
        }),
      ),
      /**
       * The other checks (#1264): how many findings the recording has of production against itself, and the run's own
       * that were set aside for being one of them. Absent = the recording was not measured for them.
       */
      findings: z
        .object({
          known: z.number(),
          setAside: z.array(
            z.object({
              id: z.string(),
              check: z.string(),
              page: z.string().optional(),
              kind: z.enum(["both", "differs"]),
              summary: z.string(),
              reason: z.string(),
            }),
          ),
        })
        .optional(),
    })
    .optional(),
  /**
   * Links to pages the plan had as `pending` when this run ended, by the page that has them. For showing only: a
   * page's score reads the plan as it is NOW (`migrate/page-score.ts`), so this list never excuses anything.
   */
  waitingLinks: z
    .array(z.object({ id: z.string(), page: z.string(), waitsFor: z.string() }))
    .optional(),
});
export type Run = z.infer<typeof Run>;

export const Baseline = z.object({
  name: z.string(),
  createdAt: z.string(),
  fromRunId: z.string(),
  prodUrl: z.string(),
  candUrl: z.string(),
  verdict: Verdict,
  issues: z.array(Issue),
});
export type Baseline = z.infer<typeof Baseline>;

export const ParityRc = z.object({
  cep: z.string().default("01310-100"),
  /**
   * Site profile — scopes modules/flows/CEP. `commerce` runs everything
   * (purchase journey, PLP/PDP, CEP); `content` (blog/custom, no storefront)
   * drops the e2e commerce journey, scopes flows to the homepage, and skips
   * CEP. Auto-detected from the platform when unset (issues #254/#255).
   */
  profile: z.enum(["commerce", "content"]).optional(),
  /**
   * Per-side variant pin, the file form of `--prod-cookie name=value` /
   * `--prod-header "Name: value"` (and the cand twins). CLI flags add to these.
   * See docs/cli.md "Pinning an A/B variant".
   */
  pin: z
    .object({
      prod: z
        .object({
          cookies: z.array(z.string()).optional(),
          headers: z.array(z.string()).optional(),
        })
        .optional(),
      cand: z
        .object({
          cookies: z.array(z.string()).optional(),
          headers: z.array(z.string()).optional(),
        })
        .optional(),
    })
    .optional(),
  /**
   * Environment scenarios to run besides the default (`engine/scenarios.ts`, `parity scenarios`).
   * The file form of `--scenario`. An unknown or device-only id is an error at run time, never
   * dropped.
   */
  scenarios: z.array(z.string()).optional(),
  plpUrlHint: z.string().optional(),
  /**
   * The candidate's deco major, when it is known and the page HTML does not say so
   * (see `candDecoMajor`). 8 turns off the checks that expect v7-only routes
   * (`/deco/render`) — v8 has no async rendering, so their absence is a decided
   * difference, not a defect.
   */
  candMajor: z.union([z.literal(7), z.literal(8)]).optional(),
  selectors: z
    .object({
      categoryLink: z.string().optional(),
      productCard: z.string().optional(),
      buyButton: z.string().optional(),
      minicartTrigger: z.string().optional(),
      cepInputPdp: z.string().optional(),
      cepInputCart: z.string().optional(),
      checkoutButton: z.string().optional(),
      sizeSwatch: z.string().optional(),
      colorSwatch: z.string().optional(),
      variantRow: z.string().optional(),
      quantityIncrement: z.string().optional(),
      quantityInput: z.string().optional(),
      minicartCount: z.string().optional(),
      cartOpenedIndicator: z.string().optional(),
      /** Issue #149 — the minicart drawer/panel root when open, for reveal detection. */
      minicartPanel: z.string().optional(),
      // Search flow
      searchTrigger: z.string().optional(),
      searchInput: z.string().optional(),
      searchSuggestions: z.string().optional(),
      // Cart interactions flow
      cartItemRow: z.string().optional(),
      cartQuantityIncrement: z.string().optional(),
      cartQuantityDecrement: z.string().optional(),
      cartRemoveItem: z.string().optional(),
      cartCouponInput: z.string().optional(),
      cartCouponSubmit: z.string().optional(),
      cartTotalPrice: z.string().optional(),
      /** VTEX-only: seller-code input in cart/checkout (informational orderForm probe). */
      sellerCodeInput: z.string().optional(),
      // PDP gallery + related
      pdpGalleryThumbnail: z.string().optional(),
      pdpGalleryMain: z.string().optional(),
      pdpRelatedShelf: z.string().optional(),
      // Login flow
      loginTrigger: z.string().optional(),
      loginEmailInput: z.string().optional(),
      loginPasswordInput: z.string().optional(),
      loginSubmit: z.string().optional(),
      loginErrorMessage: z.string().optional(),
      accountMenuTrigger: z.string().optional(),
      // PLP pagination flow
      paginationNext: z.string().optional(),
      loadMoreButton: z.string().optional(),
      // PLP listing controls (open-filters step)
      plpFilterTrigger: z.string().optional(),
    })
    .default({}),
  skipSteps: z.array(z.string()).default([]),
  /** Search flow config — override LLM-discovered terms, customise typing speed. */
  search: z
    .object({
      terms: z.array(z.string()).optional(),
      noResultsTerm: z.string().optional(),
      typeDelayMs: z.number().optional(),
    })
    .optional(),
  /**
   * Login flow config. The flow runs unless `enabled` is false and an account is available
   * (env, the per-host cache, or one created on the spot). Credentials NEVER live here: env vars or
   * `~/.config/parity/accounts/<host>.json`.
   */
  login: z
    .object({
      enabled: z.boolean().optional(),
      /** Create a disposable-inbox account when none is available. Default on; false opts out. */
      autoAccount: z.boolean().optional(),
      /**
       * The migration target (`faststore`, `tanstack-deco`, ...). A target that normally uses the
       * platform's login makes `site-code` prod -> `platform` cand an expected change, not a defect.
       * Filled from `.parity/migration.json` `platform` when unset.
       */
      target: z.string().optional(),
    })
    .optional(),
  /**
   * `parity sweep` — the whole-site crawl + break-it probes. Every field has a default so a
   * site with no `sweep` block still sweeps; the block exists to bound the crawl on a catalog
   * with 50k PDPs and to name the account pages a store actually has.
   */
  sweep: z
    .object({
      /** Hard cap on pages the crawler visits. Default 150. */
      maxPages: z.number().optional(),
      /** Link depth from the home. Default 3. */
      maxDepth: z.number().optional(),
      /** Per-kind sample caps for the crawl — PDPs/PLPs beyond these are counted, not visited. */
      sample: z.object({ pdp: z.number().optional(), plp: z.number().optional() }).optional(),
      /** Extra logged-in paths to verify, beyond the built-in /account, /account/orders, … */
      accountPaths: z.array(z.string()).optional(),
      /** Path prefixes the crawler never follows (logout, admin, external checkout). */
      excludePaths: z.array(z.string()).optional(),
    })
    .optional(),
  /**
   * `parity sweep` checkout flow — continues past `go-checkout` into the VTEX checkout: email,
   * profile, address, shipping, payment method (Pix). Gated by `enabled` because it fills real
   * forms on a real store. `placeOrder` goes one step further and submits the order, which
   * creates a REAL (unpaid, expiring) Pix order in the account's OMS — it needs BOTH this flag
   * and `--allow-order` on the command line, so a config file alone can never place orders.
   * Profile data comes from env (`PARITY_LOGIN_EMAIL`) and from `address`; no document numbers
   * or card data are ever read from this file.
   */
  checkout: z
    .object({
      enabled: z.boolean().default(false),
      placeOrder: z.boolean().default(false),
      /** Shipping address for the test account. Postal code falls back to `cep`. */
      address: z
        .object({
          postalCode: z.string().optional(),
          street: z.string().optional(),
          number: z.string().optional(),
          complement: z.string().optional(),
          neighborhood: z.string().optional(),
          city: z.string().optional(),
          state: z.string().optional(),
          receiverName: z.string().optional(),
        })
        .optional(),
      /** Substring the payment option's label must contain. Default "pix". */
      paymentLabel: z.string().optional(),
    })
    .optional(),
  /** Footer-links-health check config. */
  footer: z
    .object({
      maxLinks: z.number().default(20),
      followExternal: z.boolean().default(false),
    })
    .optional(),
  /** 404-page-parity check config. */
  notFound: z
    .object({
      testUrl: z.string().optional(),
    })
    .optional(),
  /**
   * Cart-interactions coupon config. `invalidCode` overrides the hardcoded
   * default; `validCode` opts into the `apply-valid-coupon` step (skipped
   * when absent — parity has no way to know a real discount code).
   */
  coupon: z
    .object({
      invalidCode: z.string().optional(),
      validCode: z.string().optional(),
    })
    .optional(),
  /**
   * Issue #54 (3/D) — TanStack's `preload="intent"` fires a `_serverFn`
   * request per hovered `<Link>`; a PLP with several product cards can
   * flood the worker with concurrent requests on hover. Configurable
   * since the exact server-fn URL convention is framework-specific and
   * we don't want to hardcode a guess that silently never matches.
   */
  serverFnFloodBudget: z.number().optional(),
  /** Regex (string form) matching server-fn request URLs. Defaults to `_serverFn` (TanStack Start's convention) when unset. */
  serverFnPattern: z.string().optional(),
  /**
   * Issue #145 — extra CSS selectors for site-specific blocking overlays
   * (newsletter/discount modals, region pickers, app-install nags) that
   * `dismissOverlays` should close before/while interacting. Merged with the
   * built-in defaults (cookie banners, toasts, alertdialogs), never replacing
   * them. Structural detection (issue #146) handles unnamed overlays that
   * actually intercept a click; this list is the explicit fast-path override.
   */
  overlaySelectors: z.array(z.string()).optional(),
  /**
   * Issue #143 — how long (ms) the purchase-journey/e2e add-to-cart step
   * polls for a success signal (URL→cart, minicart count increase, drawer
   * open, success toast) before giving up. Defaults to 3000ms. Tune it to a
   * site whose success toast is short-lived or whose TTFB/popup overlays
   * narrow the confirmation window, to avoid a false "no signal" failure on
   * an add-to-cart that actually worked. Also settable via `--add-to-cart-timeout <ms>`.
   */
  addToCartConfirmMs: z.number().optional(),
  /**
   * How long (ms) the open-minicart step polls for the drawer to become
   * visible before giving up. Drawers often reveal asynchronously (CSS
   * `allow-discrete` transition, data-gated render, slow dev-mode click
   * handler), so parity polls rather than snapshotting once. Defaults to
   * 4000ms (8000ms on localhost dev servers). Raise it for a site whose
   * minicart animates in slowly or waits on a cart API before rendering.
   */
  cartRevealTimeoutMs: z.number().optional(),
  /**
   * #769 — how politely parity paces its requests to a live (non-local) store:
   * `off | quiet | balanced | aggressive`. Defaults to `balanced`; `--noise` and
   * `PARITY_NOISE` win over this. See `src/engine/noise.ts`.
   */
  noise: z.enum(["off", "quiet", "balanced", "aggressive"]).optional(),
  /**
   * #803 — directory of the shared lessons store (`<home>/lessons/<source>__<target>.json`).
   * Relative to this file; `~` expands. `PARITY_LESSONS_HOME` wins. Unset = no sharing.
   */
  lessonsHome: z.string().optional(),
});
export type ParityRc = z.infer<typeof ParityRc>;

/**
 * Every key here must be READ by something. `ignoreSelectorsVisual` and `toleratedDomDrift` were
 * declared (and one of them documented) while nothing consumed them, so setting either bought
 * silence instead of suppression — worse than not offering the option, because it costs a debugging
 * session to discover the feature does not exist (#306). Both were removed;
 * `tests/ignore/config-keys.test.ts` now fails if a key is added back without a consumer.
 */
export const ParityIgnore = z.object({
  /** See {@link ExpectedDivergence}. Reclassifies, never silences. Absent = none. */
  expectedDivergences: z.array(ExpectedDivergence).optional(),
  ignoreRequestPatterns: z.array(z.string()).default([]),
  ignoreConsolePatterns: z.array(z.string()).default([]),
  ignoreMetaKeys: z.array(z.string()).default([]),
});
export type ParityIgnore = z.infer<typeof ParityIgnore>;
