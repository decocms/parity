/**
 * The one table of numbers that decide pass/fail in `src/checks` and `src/diff`.
 *
 * CHANGING A VALUE HERE CHANGES VERDICTS. Every entry used to be a file-local
 * constant or an inline literal; they live together so a reviewer can see what
 * parity treats as "the same" in one place, and so each number says where it
 * came from. `basis` is the honest part:
 *
 *   measured — a recorded measurement backs the number (the `note` names the
 *              evidence). Re-measure before moving it.
 *   spec     — taken from an external specification (web.dev Core Web Vitals
 *              bands). Move it only when the spec moves.
 *   assumed  — chosen by judgement with no recorded evidence. Most entries are
 *              this, and that is the point of the field: a number that "reads
 *              like a threshold" is not one until someone measures it. Do not
 *              upgrade an `assumed` entry to `measured` without the data.
 *
 * Mirrors `src/audit/thresholds.ts` (single-site absolute cutoffs, kept there)
 * in shape. Not here on purpose: the scoring constants in `src/engine/verdict.ts`
 * (`SCORE_VERSION`, `FAIL_SCORE_CAP`, severity weights) — they turn findings
 * into a score, they do not decide whether something is a finding — nor the
 * ranking weights in `diff/box-tree.ts`, nor capture/settle timings in
 * `src/engine`.
 *
 * Intentionally NOT user-configurable: a tolerance a run can override is a
 * verdict two runs cannot compare.
 */

export type ToleranceBasis = "measured" | "assumed" | "spec";

export interface Tolerance {
  value: number;
  /** What `value` counts: "px", "ratio (0-1)", "ms", "count"... */
  unit: string;
  basis: ToleranceBasis;
  /** What it guards and, for `measured`, on what evidence. Never empty. */
  note: string;
}

export const TOLERANCES = {
  scrollGrowth: {
    minGrowthViewportShare: {
      value: 0.5,
      unit: "viewport heights",
      basis: "assumed",
      note: "A rise of the document height, seen while the autoscroll is at the bottom, counts as one growth event only when it is at least this share of the viewport: a batch of cards appended by scroll is whole rows; lazy images and webfonts settling add a few px. Half a viewport is below one row of a listing at either viewport and far above a settle.",
    },
    flagAfterEvents: {
      value: 3,
      unit: "growth events",
      basis: "assumed",
      note: "A page is `grew` (appends content on scroll) at this many growth events. One late section is one event; a hero and a shelf landing late are two. Three in a row is a page that keeps extending as it is scrolled.",
    },
    captureCapEvents: {
      value: 6,
      unit: "growth events",
      basis: "assumed",
      note: "A full capture stops scrolling after this many growth events. The unit is events, not time or px: batches landing is what the page does in response to the scroll, so both sides stop after the same number of batches however fast either server answers. Six batches is far past the first screens of any listing while the screenshot stays inside Chromium's capture ceiling.",
    },
    gateDepthViewports: {
      value: 4,
      unit: "viewport heights",
      basis: "assumed",
      note: "`parity gate` scrolls until the viewport's bottom edge is this many viewport heights from the top, then reads the height and the interactive count and stops, wherever the document ends. A reading over a FIXED depth does not depend on how many batches a feed appends or how fast it answers, which a stop on growth does (the same listing read 15 000 and 41 000 px). Four screens is past the first rows of a listing and the lazy sections of a home page's upper half; what lies below it is not seen (NEXT.md).",
    },
    gateCapEvents: {
      value: 3,
      unit: "growth events",
      basis: "assumed",
      note: "`parity gate` stops after this many growth events when a page appends before the fixed depth is reached (equal to `flagAfterEvents`, so reaching it is what flags the page): a page shorter than `gateDepthViewports` screens whose feed keeps extending as it is scrolled.",
    },
  },

  visual: {
    prodVariesMaxShare: {
      value: 0.33,
      unit: "ratio (0-1) of the page's area",
      basis: "assumed",
      note: "Regions where production differs from itself (two loads in the golden recording) are set aside only while their areas add up to at most this share of the full-page screenshot. A rotating hero and a recommendation shelf stay well under it on a store page; past a third, so little of the page would still be compared that its score would mean nothing, so the page is called unsteady and nothing is set aside.",
    },
    prodVariesPadPx: {
      value: 4,
      unit: "screenshot px",
      basis: "assumed",
      note: "A finding counts as wholly inside a region of production's own variation when its box fits the region grown by this much on each side: two diffs of the same element rarely draw the same anti-aliased edge. Small against any region worth naming (one is at least a 3x3 block).",
    },
    highRegionPixels: {
      value: 50_000,
      unit: "differing px",
      basis: "assumed",
      note: "A heatmap region at or above this is `high`: about a 250x200 block (banner, shelf, a section pushed down). A deliberately plain rule a reader can predict, not a calibrated one.",
    },
    mediumRegionPixels: {
      value: 2_500,
      unit: "differing px",
      basis: "assumed",
      note: "A heatmap region at or above this is `medium`: about a 50x50 button or a line of text. Smaller is `low`.",
    },
    minRegionPixels: {
      value: 9,
      unit: "differing px",
      basis: "measured",
      note: "Fewer differing pixels than a 3x3 block is dropped as imperceptible by `run` (`parity heatmap` keeps them). Evidence: on live runs these were 2-7px anti-aliasing specks on a product thumbnail.",
    },
    pixelmatchThreshold: {
      value: 0.1,
      unit: "sensitivity (0 strict - 1 loose)",
      basis: "assumed",
      note: "Per-pixel colour sensitivity passed to the pixel differ (diff/visual.ts default). Same value as pixelmatch's own default; no parity-specific measurement.",
    },
    maxPctDiff: {
      value: 0.02,
      unit: "ratio (0-1)",
      basis: "assumed",
      note: "Fraction of differing pixels diff/visual.ts tolerates before failing a screenshot pair. Default only; no recorded justification.",
    },
    maxMaskCoverage: {
      value: 0.2,
      unit: "ratio (0-1)",
      basis: "assumed",
      note: "Above this share of the frame in motion on prod's own, the remainder is not worth a verdict (saying `identical` about the other four fifths would be a pass produced by not looking). NEXT.md 16e calls it still a guess.",
    },
    maskDilatePx: {
      value: 2,
      unit: "px",
      basis: "assumed",
      note: "Dilation of the noise mask: anti-aliasing puts the true edge of a moving element just outside the pixels that differed between two captures. More starts swallowing real defects next to a noisy region.",
    },
    minComparablePixels: {
      value: 100,
      unit: "px",
      basis: "assumed",
      note: "Below this many pixels `parity heatmap` calls the crop inconclusive, not identical (a collapsed wrapper trivially matches). About a 10x10 icon.",
    },
    maxHotspots: {
      value: 5,
      unit: "count",
      basis: "assumed",
      note: "Default cap on hotspot regions returned per heatmap. The comment says the first few cover >95% of the diff; that figure is not backed by a recorded measurement.",
    },
    minHotspotComponentPixels: {
      value: 50,
      unit: "px",
      basis: "assumed",
      note: "Minimum connected-component size to count as a hotspot; drops 1-2px anti-aliasing specks. About a small icon.",
    },
    heightLowMaxPx: {
      value: 50,
      unit: "px",
      basis: "assumed",
      note: "A page-height difference under this and under heightLowMaxPct is `low` (margin / rounding).",
    },
    heightLowMaxPct: {
      value: 2,
      unit: "% of prod height",
      basis: "assumed",
      note: "Paired with heightLowMaxPx so a short page is not 'low' at 49 px.",
    },
    heightHighMinPct: {
      value: 10,
      unit: "% of prod height",
      basis: "assumed",
      note: "A page-height difference at or above this is `high`: a block of content is missing or extra.",
    },
  },

  candHealth: {
    bytesCollapseRatio: {
      value: 0.25,
      unit: "ratio (0-1) of the primed document bytes",
      basis: "assumed",
      note: "A local candidate's document smaller than this share of what the same URL weighed at priming is a degraded answer (a wedged dev server returned 245 KB for a ~1.9 MB page, 13%). Deliberately far below 1: mobile and desktop SSR, A/B copy and a different cart state move a document by tens of percent, not by 4x.",
    },
    slowRatio: {
      value: 5,
      unit: "x primed response time",
      basis: "assumed",
      note: "A re-request this many times slower than the priming load counts as slow, subject to slowFloorMs. The priming load is the cold compile, so a warm server is expected to be FASTER than it; slower by this much is not jitter.",
    },
    slowFloorMs: {
      value: 5_000,
      unit: "ms",
      basis: "assumed",
      note: "A response under this is never slow, whatever the ratio: 20 ms to 150 ms is 7x and means nothing.",
    },
    slowMinUrls: {
      value: 2,
      unit: "count",
      basis: "assumed",
      note: "Slowness alone needs this many URLs to agree before the candidate is called degraded; one slow request is a GC pause, a compile or a busy machine. Hard evidence (no answer, a 5xx the prime did not see, collapsed bytes) is enough on one URL.",
    },
    collapsedCapturesMin: {
      value: 2,
      unit: "count",
      basis: "assumed",
      note: "Without a failing re-request, this many captures with a collapsed document is what it takes to call the run degraded from the captures alone (the server may have recovered by the end of the run).",
    },
  },
  clickProbe: {
    gridCols: {
      value: 5,
      unit: "count",
      basis: "assumed",
      note: "Columns of the click-probe grid, sampled at the centres of equal cells (x = 10/30/50/70/90% of the viewport). 5x5 = 25 points: enough that a banner strip or a centred modal shows up as several points, few enough that one `elementsFromPoint` pass costs milliseconds. Not calibrated against real storefronts.",
    },
    gridRows: {
      value: 5,
      unit: "count",
      basis: "assumed",
      note: "Rows of the click-probe grid (y = 10/30/50/70/90% of the viewport). Same reasoning as gridCols. The grid is part of what a recording stores, so changing it makes older recordings inconclusive for this check (point counts differ), not wrong.",
    },
    overlayMinCoverage: {
      value: 0.5,
      unit: "ratio (0-1)",
      basis: "assumed",
      note: "An overlay counts as page-blocking at a point when its box covers at least this share of the viewport. A sticky header, a chat bubble or a back-to-top button covers a few percent; a backdrop, a drawer scrim or a full-screen wrapper covers most of it. A half-viewport side drawer sits right on the line, on purpose.",
    },
    blockedShareMin: {
      value: 0.2,
      unit: "ratio (0-1)",
      basis: "assumed",
      note: "Share of grid points newly blocked on cand (not blocked on prod) at which click-blocker-parity files a finding: 5 of 25. Below it the difference is a thin strip (an edge-hugging bar a few px taller), which the grid cannot tell from sampling noise.",
    },
    visibleBlockHighShare: {
      value: 0.5,
      unit: "ratio (0-1)",
      basis: "assumed",
      note: "Share of grid points newly blocked on cand by a VISIBLE overlay at which click-blocker-parity files high instead of medium. At a majority of the viewport the page is unusable until the overlay is dismissed, and prod does not ask for that; the probe cannot verify the overlay offers a way to dismiss it (a confirm button can itself be nearly illegible), so 'the user can close it' is not assumed. Below it, down to blockedShareMin, the finding stays medium.",
    },
    paintAlpha: {
      value: 0.05,
      unit: "alpha (0-1)",
      basis: "assumed",
      note: "A background, border or `::backdrop` colour with alpha below this, or an element chain whose opacity multiplies down below it, is treated as painting nothing. Matches 'nearly invisible' (a confirm button at opacity 0.02) without calling a faint tint invisible. Baked into the recorded `paints` flag, so changing it applies to new captures only.",
    },
  },

  firstViewportSsr: {
    minViewportShare: {
      value: 0.05,
      unit: "ratio (0-1)",
      basis: "assumed",
      note: "A section counts as 'in the first viewport' for first-viewport-ssr only when it covers at least this share of the viewport area (a full-width band about 65 px tall on a 900 px viewport). Below it the section merely pokes in: a cart count, a thin promo strip, a sliver of the next block. Bottom-anchored fixed layers (consent bar, chat bubble) are dropped by the probe itself.",
    },
    deferredBelow: {
      value: 0.5,
      unit: "ratio (0-1)",
      basis: "assumed",
      note: "A section is deferred when the mean, over the content kinds it has in the final DOM (text, links, images, form fields), of min(1, server count / final count) is at or below this. A skeleton keeps a logo or a wrapper link and loses the rest, so a single well-covered kind must not clear it (that is why it is a mean, not a max); a section the client merely adds to (a few more links after hydration, extra carousel slides) stays well above it. Not calibrated against real storefronts.",
    },
    contentMinChars: {
      value: 20,
      unit: "chars",
      basis: "assumed",
      note: "Text counts as a content kind of a section only when its final DOM holds at least this many characters; a cart '3' or a 'Menu' label is not content. Links, images and form fields count from 1. A section with no content kind at or above the floor is not judgeable (it is empty in the final render too, which is another check's question).",
    },
    maxSections: {
      value: 40,
      unit: "count",
      basis: "assumed",
      note: "Sections recorded per page, first-viewport ones first. Bounds the size of a recording; below-the-fold sections are only kept so the other side's counterpart can be found.",
    },
  },

  serverHtml: {
    absentShare: {
      value: 0.2,
      unit: "ratio (0-1)",
      basis: "assumed",
      note: "A section one server sends counts as not sent by the other when at most this share of its texts and links is in the other server's HTML. Not zero: a menu or the footer shares a link with any section. Not calibrated against real storefronts.",
    },
    presentShare: {
      value: 0.8,
      unit: "ratio (0-1)",
      basis: "assumed",
      note: "The same section must have at least this share of its texts and links in the other side's rendered page; below it the content is missing or different there, which says nothing about where it renders. Not calibrated against real storefronts.",
    },
    sentShare: {
      value: 0.8,
      unit: "ratio (0-1)",
      basis: "assumed",
      note: "A section counts as sent by the other server when at most the rest of it (a fifth of its texts and links) arrives there later; between this and absentShare nobody can say where it renders, and it is reported as not settled. The mirror of absentShare: the fifth that a shared link may add to a section that was not sent is what a stock label, a greeting or one card of a shelf may take from one that was. Prices are not in it (numbers are not compared), nor is content that differs between visits (only what arrives later counts). Not calibrated against real storefronts.",
    },
    minContent: {
      value: 3,
      unit: "count",
      basis: "assumed",
      note: "Distinct texts (4 characters or more) and link targets a section needs before it is judged. With one or two, a single shared word decides.",
    },
  },

  fixedStyle: {
    minWidthPx: {
      value: 300,
      unit: "px",
      basis: "assumed",
      note: "A position: fixed|sticky element is recorded by the fixed-elements probe when it is at least this wide, or at least minWidthShare of the viewport. A header/footer bar, a promo strip or a drawer is wide; a chat bubble, a back-to-top button or a badge is not, and their styling is not what this check is for.",
    },
    minWidthShare: {
      value: 0.25,
      unit: "ratio (0-1)",
      basis: "assumed",
      note: "Same floor as a share of the viewport width, so a mobile viewport (390 px, where 300 px is most of it) and a desktop one both keep the bars and drop the bubbles.",
    },
    maxElements: {
      value: 12,
      unit: "count",
      basis: "assumed",
      note: "Fixed/sticky elements recorded per page, largest first, outermost only (a fixed child of a fixed wrapper is the wrapper's business). Bounds the recording; a page with more is rare and the rest are small.",
    },
    rectTolPx: {
      value: 8,
      unit: "px",
      basis: "assumed",
      note: "Two fixed elements are the same one across sides when each rect edge (x, y, width, height) is within the larger of this and rectTolRatio of that dimension. The rects of the motivating pair were identical; this absorbs a scrollbar or a few px of padding without pairing a different bar.",
    },
    rectTolRatio: {
      value: 0.03,
      unit: "ratio (0-1)",
      basis: "assumed",
      note: "Relative part of the rect tolerance, so a 1200 px bar may differ by 36 px and a 50 px one by 8.",
    },
    alphaMedium: {
      value: 0.3,
      unit: "alpha (0-1)",
      basis: "assumed",
      note: "Background alpha differing by more than this is translucent vs opaque, a visible change of what shows through (the motivating pair: 0.08 vs 1). medium. Origin: a floating header wrapper that was rgba(255,255,255,0.08) with a backdrop blur on production and rgb(255,255,255) on the candidate, invisible at load on both sides, so no pixel check saw it.",
    },
    alphaLow: {
      value: 0.05,
      unit: "alpha (0-1)",
      basis: "assumed",
      note: "Background alpha differing by more than this and up to alphaMedium is a lower finding; at or below it is serialisation noise (0.5 vs 0.502 after a colour-space round trip).",
    },
    channelLow: {
      value: 0.1,
      unit: "ratio (0-1)",
      basis: "assumed",
      note: "Largest sRGB channel difference (0-1) at which two parsed colours of the same box are reported (low). Below it is rounding between rgb(), oklab() and oklch() serialisations of one colour.",
    },
    channelMedium: {
      value: 0.5,
      unit: "ratio (0-1)",
      basis: "assumed",
      note: "A channel difference this large is a different colour (white vs black), not a shade: medium. Between channelLow and this stays low, because palette drift is the visual checks' question.",
    },
    blurPx: {
      value: 1,
      unit: "px",
      basis: "assumed",
      note: "Both sides blur the backdrop and the radii differ by more than this (4px vs 8px): low. Presence vs absence of backdrop-filter is medium whatever the radius.",
    },
    borderPx: {
      value: 1,
      unit: "px",
      basis: "assumed",
      note: "Bottom border widths differing by more than this are reported (low); a border present on one side only is reported at any width at or above 1 px.",
    },
    visibleOpacity: {
      value: 0.05,
      unit: "alpha (0-1)",
      basis: "assumed",
      note: "An element at or below this opacity (or visibility hidden) is 'not visible at load'. Visible on one side and not the other is a low finding: a reveal-on-scroll bar and an always-on bar differ in behaviour.",
    },
    siteWideMinPages: {
      value: 3,
      unit: "count",
      basis: "assumed",
      note: "A medium finding on the same bar with the same differing properties on at least this many pages (and siteWideRatio of the viewport's judged pages) is a site-wide defect, raised to high. Two pages can be a template pair; three is a bar every visitor sees.",
    },
    siteWideRatio: {
      value: 0.6,
      unit: "ratio (0-1)",
      basis: "assumed",
      note: "Share of the viewport's judged page pairs the finding must appear on to count as site-wide. Origin: a floating header that was translucent with a backdrop blur on production and opaque on the candidate on every page pair, reported as one medium per page and ranked under single-page highs.",
    },
  },

  geometry: {
    subpixelPx: {
      value: 1,
      unit: "px",
      basis: "assumed",
      note: "A box-geometry delta at or below this is rasterisation, not layout (920.02px vs 920px). The same 1px line as boxTreeTolerancePx; lives separately because the heatmap explainer runs the box diff at zero tolerance.",
    },
    boxTreeTolerancePx: {
      value: 1,
      unit: "px",
      basis: "assumed",
      note: "Default `diffBoxTrees` tolerance: subpixel rounding and font-metric noise between two engines. The claim 'a real spacing regression is never 1px' is not backed by a recorded measurement.",
    },
    bannerWidthPx: {
      value: 600,
      unit: "px",
      basis: "assumed",
      note: "Images with a width attribute at or above this are treated as banners for aspect-ratio comparison; PDP images and shelf thumbnails fall well below it.",
    },
    bannerAspectRatioDelta: {
      value: 0.15,
      unit: "ratio (0-1)",
      basis: "assumed",
      note: "Aspect-ratio delta at or above which banner-aspect-ratio reports a pair.",
    },
    cookieModalClsHigh: {
      value: 0.1,
      unit: "CLS",
      basis: "spec",
      note: "Upper bound of the web.dev 'good' CLS band; a modal pushing cand above it while prod stays under is a regression.",
    },
    cookieModalClsRatio: {
      value: 1.5,
      unit: "ratio (cand/prod)",
      basis: "assumed",
      note: "cand CLS more than this multiple of prod's (both nonzero) is flagged by cookie-cep-modal-cls.",
    },
  },

  vitals: {
    lcpRatio: {
      value: 1.2,
      unit: "ratio (cand/prod)",
      basis: "assumed",
      note: "cand may be this much worse than prod before the ratio trips. The ratio alone was measured to be noise (see minDelta* notes), which is why it is never used alone.",
    },
    fcpRatio: {
      value: 1.2,
      unit: "ratio (cand/prod)",
      basis: "assumed",
      note: "As lcpRatio, for FCP.",
    },
    ttfbRatio: {
      value: 1.1,
      unit: "ratio (cand/prod)",
      basis: "assumed",
      note: "As lcpRatio, for TTFB (tighter: server time is the least noisy of the four).",
    },
    inpRatio: {
      value: 1.2,
      unit: "ratio (cand/prod)",
      basis: "assumed",
      note: "As lcpRatio, for INP.",
    },
    clsAbsolute: {
      value: 0.05,
      unit: "CLS",
      basis: "assumed",
      note: "Absolute CLS increase tolerated (CLS has no meaningful ratio near zero).",
    },
    minDeltaLcpMs: {
      value: 200,
      unit: "ms",
      basis: "measured",
      note: "Smallest absolute LCP increase that can be a regression. Evidence: 43 mobile page pairs of one deployment over 13 runs, ratio-only flagged 24/43 as 'cand regressed' and 26/43 with sides swapped; with the floors and the good-band guard 7/43 vs 8/43 (scripts/vitals-swap.ts reproduces it). Same-page LCP |delta| p50 560ms / p90 2.8s.",
    },
    minDeltaFcpMs: {
      value: 200,
      unit: "ms",
      basis: "measured",
      note: "As minDeltaLcpMs, for FCP. Same-page FCP |delta| p50 276ms / p90 2.4s on the same data.",
    },
    minDeltaTtfbMs: {
      value: 100,
      unit: "ms",
      basis: "measured",
      note: "As minDeltaLcpMs, for TTFB: about 1/8 of the 800ms good budget; TTFB 17.8 -> 22.3ms is +25% and 4.5ms of network noise.",
    },
    minDeltaInpMs: {
      value: 50,
      unit: "ms",
      basis: "measured",
      note: "As minDeltaLcpMs, for INP: 1/4 of the 200ms good budget.",
    },
    goodLcpMs: {
      value: 2500,
      unit: "ms",
      basis: "spec",
      note: "web.dev 'good' LCP. A cand at or under it never regresses (in-band deltas were indistinguishable from noise on single samples).",
    },
    goodFcpMs: {
      value: 1800,
      unit: "ms",
      basis: "spec",
      note: "web.dev 'good' FCP.",
    },
    goodTtfbMs: {
      value: 800,
      unit: "ms",
      basis: "spec",
      note: "web.dev 'good' TTFB.",
    },
    goodInpMs: {
      value: 200,
      unit: "ms",
      basis: "spec",
      note: "web.dev 'good' INP.",
    },
    goodCls: {
      value: 0.1,
      unit: "CLS",
      basis: "spec",
      note: "web.dev 'good' CLS.",
    },
    lighthouseScoreDrop: {
      value: 3,
      unit: "score points (0-100)",
      basis: "assumed",
      note: "A Lighthouse category drop smaller than this is jitter (scores are integers).",
    },
    lighthouseScoreHighDrop: {
      value: 10,
      unit: "score points (0-100)",
      basis: "assumed",
      note: "A Lighthouse category drop of at least this is `high`, otherwise `medium`.",
    },
    lighthouseHighSavingsMs: {
      value: 500,
      unit: "ms",
      basis: "assumed",
      note: "Opportunity worth at least this much time is `high` (thresholds chosen in issue #264; no measurement recorded).",
    },
    lighthouseMediumSavingsMs: {
      value: 200,
      unit: "ms",
      basis: "assumed",
      note: "Opportunity worth at least this much time is `medium`, below is `low`.",
    },
    lighthouseRegressionMs: {
      value: 200,
      unit: "ms",
      basis: "assumed",
      note: "How much worse cand's savings must be than prod's for a shared opportunity to count as a regression.",
    },
  },

  network: {
    maxTotalPct: {
      value: 0.3,
      unit: "ratio (0-1)",
      basis: "assumed",
      note: "Request-count delta between prod and cand beyond which network-summary-delta flags the page.",
    },
    footerLatencyRatio: {
      value: 1.5,
      unit: "ratio (cand/prod)",
      basis: "assumed",
      note: "Average footer-link HEAD latency in cand above this multiple of prod's is a regression.",
    },
    plpPage2CountDelta: {
      value: 0.3,
      unit: "ratio (0-1)",
      basis: "assumed",
      note: "PLP page=2 product-count divergence beyond which plp-pagination flags (wildly different counts mean the migrated index is not paginating the same list).",
    },
    searchResultsDelta: {
      value: 0.3,
      unit: "ratio (0-1)",
      basis: "assumed",
      note: "Search result-count divergence (relative to the larger side) at which search-results reports `high`.",
    },
    searchMatchEverythingCount: {
      value: 10,
      unit: "count",
      basis: "assumed",
      note: "A no-results query that still lists more than this many products without an empty state is `matches everything` (critical); 1-10 is a fuzzy fallback (medium).",
    },
    sitemapCountDrop: {
      value: -0.05,
      unit: "ratio (signed)",
      basis: "assumed",
      note: "cand sitemap with a URL count more than 5% under prod's is flagged by seo-deep-audit.",
    },
  },

  imagesDom: {
    domCountTolerance: {
      value: 2,
      unit: "count (+/- per element count)",
      basis: "assumed",
      note: "Per-count tolerance of `diffDom` (also passed explicitly by html-structural). Absorbs a stray wrapper or hidden node.",
    },
    imageAltIncrease: {
      value: 1,
      unit: "count",
      basis: "assumed",
      note: "cand may have this many more images without alt than prod before image-loading-health flags it.",
    },
    imageSrcsetLoss: {
      value: 2,
      unit: "count",
      basis: "assumed",
      note: "cand may lose this many srcset images vs prod before image-loading-health flags it.",
    },
    contentStructureKeep: {
      value: 0.8,
      unit: "ratio (0-1)",
      basis: "assumed",
      note: "cand must keep at least this share of prod's text length, bold, line breaks, links and paragraphs on editorial pages.",
    },
    contentStructureMinChars: {
      value: 500,
      unit: "chars",
      basis: "assumed",
      note: "A prod editorial page under this is a stub: nothing to compare against, so the candidate is not behind.",
    },
    lazyOverlapMin: {
      value: 0.9,
      unit: "ratio (Jaccard)",
      basis: "assumed",
      note: "Lazy-section overlap between prod and cand under which lazy-section-presence reports a divergence.",
    },
    lazyOverlapMinUnion: {
      value: 4,
      unit: "count",
      basis: "assumed",
      note: "The overlap check needs more than this many sections in the union; fewer makes the Jaccard ratio meaningless.",
    },
    eagerProdBaseline: {
      value: 3,
      unit: "count",
      basis: "assumed",
      note: "Prod needs at least this many inline deco markers to be a useful baseline for detecting a cand that is eager by design.",
    },
    eagerCandMinMarkers: {
      value: 4,
      unit: "count",
      basis: "assumed",
      note: "When prod's baseline is too small, cand needs at least this many deco markers to be read as eager-by-design rather than a generic fallback layout.",
    },
    jsonldPriceDelta: {
      value: 0.01,
      unit: "ratio (0-1)",
      basis: "assumed",
      note: "offers.price relative change above which JSON-LD reports a price change (absorbs rounding).",
    },
  },

  cache: {
    cacheableMaxAgeSec: {
      value: 60,
      unit: "s",
      basis: "assumed",
      note: "Minimum max-age for a response to count as deliberately cacheable. Rationale recorded: VTEX edge defaults to 5min and Cloudflare to 4h for static, so >=60s is a deliberate config; no measurement.",
    },
    coverageHighOpportunities: {
      value: 10,
      unit: "count",
      basis: "assumed",
      note: "At least this many uncached cacheable requests makes cache-coverage's summary `high`.",
    },
    coverageHighBytes: {
      value: 1_000_000,
      unit: "bytes",
      basis: "assumed",
      note: "Uncached cacheable bytes above this makes cache-coverage's summary `high`.",
    },
    hitRateRegression: {
      value: 0.15,
      unit: "ratio (0-1)",
      basis: "assumed",
      note: "cand hit rate this far under prod's (15 points) is a regression.",
    },
    probeBaselineFloor: {
      value: 0.8,
      unit: "ratio (0-1)",
      basis: "assumed",
      note: "The undecorated baseline must hit at least this often before a decorated collapse means anything.",
    },
    probeCollapseCeiling: {
      value: 0.34,
      unit: "ratio (0-1)",
      basis: "assumed",
      note: "A decorated variant at or below this hit rate is considered collapsed.",
    },
    probeOkFloor: {
      value: 0.66,
      unit: "ratio (0-1)",
      basis: "assumed",
      note: "At or above this the decoration demonstrably shares the baseline entry. Between collapse and this is inconclusive.",
    },
    probeMinSamples: {
      value: 3,
      unit: "count",
      basis: "assumed",
      note: "Fewer samples than this is inconclusive (a single-sample probe produced a false leak during the manual investigation).",
    },
    probeMinRoutes: {
      value: 2,
      unit: "count",
      basis: "assumed",
      note: "A collapse on fewer routes than this is inconclusive: one route is never enough to rule out a flaky route.",
    },
    warmBandFactor: {
      value: 2,
      unit: "x fastest sample",
      basis: "assumed",
      note: "A sample is 'warm' if within this multiple of the fastest, plus warmBandOffsetMs. Fixed band, not a clustering algorithm; separates a ~100ms memory read from a ~2s upstream call.",
    },
    warmBandOffsetMs: {
      value: 50,
      unit: "ms",
      basis: "assumed",
      note: "Added to the warm band so sub-100ms jitter does not split an all-warm set.",
    },
  },
  plpControls: {
    panelMinShare: {
      value: 0.25,
      unit: "ratio (0-1) of the viewport",
      basis: "assumed",
      note: "A fixed or absolute element that newly covers at least this share of the viewport after the filter click counts as an opened panel. Below it, a toast, a chat bubble or a sticky bar appearing by coincidence would read as 'the filters opened'. Not calibrated against real drawers (they are usually a full-height side sheet, well above it).",
    },
    facetsVisibleMin: {
      value: 3,
      unit: "count",
      basis: "assumed",
      note: "Visible checkbox/radio facet inputs at or above this, before any click, mean the filters are already on the page (a desktop sidebar): recorded as 'already visible', never as a dead trigger.",
    },
    firstN: {
      value: 8,
      unit: "count",
      basis: "assumed",
      note: "Product identifiers recorded before and after a sort. Large enough that a price sort replaces most of them on any real catalogue, small enough to stay on the first screens.",
    },
    minPricedItems: {
      value: 4,
      unit: "count",
      basis: "assumed",
      note: "Fewer visible prices than this and the price order is not judged (inconclusive): three numbers are in order by chance too often to be a signal.",
    },
    priceInversionsAllowed: {
      value: 1,
      unit: "count of adjacent pairs",
      basis: "assumed",
      note: "Adjacent pairs out of order that a price sort may show before it is called not monotonic. One is allowed because the price read from a card is the first non-struck, non-instalment figure and a promotional or Pix price can sit outside the sort key.",
    },
  },
  linkDestination: {
    maxPerPage: {
      value: 10,
      unit: "count",
      basis: "assumed",
      note: "Content links of one page filed one by one when they lead somewhere else. Past it the page has one cause (another URL scheme), so the rest are one finding that lists them.",
    },
  },
  linkTarget: {
    dropRatio: {
      value: 0.8,
      unit: "ratio (0-1)",
      basis: "assumed",
      note: "A footer/nav target whose repeated-item count or main-content text shrinks by more than this on cand is a page that lost its content (a store locator with 18 of 4612 stores). Below it a drop is a different editorial cut, not a lost listing: banners and copy are rewritten in a migration, a listing is not.",
    },
    minProdItems: {
      value: 10,
      unit: "count",
      basis: "assumed",
      note: "Repeated items prod must show before the count is judged. A handful of repeated blocks is a layout (three benefit cards), not a listing, and going from 4 to 1 is design.",
    },
    minProdTextChars: {
      value: 800,
      unit: "chars",
      basis: "assumed",
      note: "Main-content text prod must carry before the size is judged. A short institutional page that loses a paragraph is the editorial cut above, not a defect.",
    },
    maxLinks: {
      value: 12,
      unit: "count",
      basis: "assumed",
      note: "Footer + nav targets fetched per side. Two GETs per link on every run; the first links of a footer are the ones with content (stores, help, brands).",
    },
  },
  missingCta: {
    maxPerPage: {
      value: 15,
      unit: "count",
      basis: "assumed",
      note: "Missing CTAs filed per page. Past this the page is a different template and one structural finding already says so; fifty named CTAs bury the report.",
    },
    minCandCtas: {
      value: 1,
      unit: "count",
      basis: "assumed",
      note: "A cand capture that lists fewer CTAs than this did not hydrate or is not the same page: the comparison is inconclusive, never fifty missing buttons.",
    },
  },
} satisfies Record<string, Record<string, Tolerance>>;
