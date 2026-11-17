import type { CheckResult, ClickProbe, ClickProbePoint, Issue } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { unitCounts } from "./lib/counts.ts";
import { type PagePair, pairCaptures } from "./lib/pairing.ts";
import { TOLERANCES } from "./tolerances.ts";

const MIN_COVERAGE = TOLERANCES.clickProbe.overlayMinCoverage.value;
const MIN_SHARE = TOLERANCES.clickProbe.blockedShareMin.value;
const HIGH_VISIBLE_SHARE = TOLERANCES.clickProbe.visibleBlockHighShare.value;

/**
 * "Can the user click the page on the candidate where they can on prod?"
 *
 * The defect class: a drawer / modal / consent backdrop that a signal kept closed in the source
 * mounts open, or without content, in the port. A transparent layer changes no pixel, so the
 * visual checks stay green; the only symptom was a journey flow failing with a generic "no
 * category link found". The capture samples a grid of viewport points before any consent
 * dismissal (`engine/click-probe.ts`); this check is a pure function of those recorded points, so
 * `parity replay` and `--golden` judge it without a browser.
 *
 * Decision rules, per page pair, comparing the SAME grid point on both sides:
 *  - A point is BLOCKED when an overlay ancestor of the hit element covers at least
 *    `overlayMinCoverage` of the viewport, the hit element takes pointer events, and there is page
 *    content stacked beneath it. The last condition keeps a full-viewport app wrapper (fixed
 *    scroll container, nothing under it) from reading as a blocker, and ignores a layer that
 *    swallows clicks on nothing.
 *  - Blocked on cand, not on prod, and the overlay paints nothing there -> `invisible` (high):
 *    the user cannot see why the page is dead. Share of points at or above `blockedShareMin`.
 *  - Same, but the overlay paints (a scrim, an open modal) -> `overlay-cand-only`. High when it
 *    blocks at least `visibleBlockHighShare` of the grid (a majority: the page is unusable until
 *    the overlay is dismissed and prod does not ask for that; the probe cannot verify the overlay
 *    offers a usable way to dismiss it, so that is not assumed). Medium below that share, down
 *    to `blockedShareMin`.
 *  - Blocked on prod, not on cand -> not this check's defect (the candidate is MORE clickable).
 *    Reported as an informational inconclusive note, never a failure.
 *  - Blocked on both sides (a consent modal that really is modal on prod too), or the share
 *    differs under tolerance -> nothing.
 *  - Small fixed things (sticky header, chat bubble, back-to-top) fall under `overlayMinCoverage`
 *    and a `pointer-events: none` layer is never hit, so neither is ever a blocked point.
 *
 * A pair where either side has no probe (a recording from before the field existed, a probe that
 * threw, a changed grid) is inconclusive: absence is "cannot judge", never "nothing blocks". Zero
 * judged pairs is `skipped` with a summary saying so, never `pass`.
 */
export function clickBlockerParity(ctx: CheckContext): CheckResult {
  const start = Date.now();
  const { pairs } = pairCaptures(ctx.prodPages, ctx.candPages);
  const issues: Issue[] = [];
  const judged: string[] = [];
  const unjudged: string[] = [];

  for (const pair of pairs) {
    const why = unjudgeable(pair.prod.clickProbe, pair.cand.clickProbe);
    if (why) {
      unjudged.push(pair.key);
      issues.push({
        id: `click-blocker:no-probe:${pair.key}`,
        severity: "low",
        inconclusive: true,
        category: "functional",
        page: pair.key,
        check: "click-blocker-parity",
        summary: `[${pair.viewport}] ${pair.key}: click probe unavailable (${why}) — not compared by click-blocker-parity`,
        details:
          "Without a probe on both sides there is nothing to compare, and absence is not evidence that nothing blocks clicks. Re-capture with a current parity.",
      });
      continue;
    }
    judged.push(pair.key);
    issues.push(...judgePair(pair));
  }

  const live = issues.filter((i) => !i.inconclusive);
  const compared = judged.length;
  const status: CheckResult["status"] = live.some(
    (i) => i.severity === "high" || i.severity === "critical",
  )
    ? "fail"
    : live.length > 0
      ? "warn"
      : compared === 0
        ? "skipped"
        : "pass";

  const summary =
    compared === 0
      ? `nothing compared: ${
          pairs.length === 0
            ? "no prod x cand page pairs"
            : `${unjudged.length} of ${pairs.length} page pair(s) had no click probe on a side`
        }`
      : `${compared} page pair(s) compared, ${live.length} click-blocking finding(s)${
          unjudged.length ? `, ${unjudged.length} without a probe` : ""
        }`;

  return {
    name: "click-blocker-parity",
    status,
    severity: "high",
    durationMs: Date.now() - start,
    summary,
    issues,
    ...unitCounts({
      unit: "page-pair",
      judged,
      unjudged,
      issues,
      // The prod-only note is a side remark on a pair that WAS judged and is clean.
      informational: (i) => i.id.startsWith("click-blocker:prod-only:"),
    }),
    data: { pairs: pairs.length, compared, withoutProbe: unjudged.length },
  };
}

function unjudgeable(prod: ClickProbe | undefined, cand: ClickProbe | undefined): string | null {
  if (!prod || !cand) return `no probe on ${!prod && !cand ? "either side" : !prod ? "prod" : "cand"}`;
  // An empty grid is a probe that sampled nothing (zero-size viewport): the same "nothing
  // compared" as a missing one, and it must not read as "no point is blocked".
  if (prod.points.length === 0 || cand.points.length === 0) return "probe sampled no points";
  if (prod.points.length !== cand.points.length) return "grids differ between sides";
  return null;
}

export function isBlocked(p: ClickProbePoint): boolean {
  return (
    p.overlay !== null &&
    p.overlay.coverage >= MIN_COVERAGE &&
    p.pointerEvents !== "none" &&
    p.under !== null
  );
}

function judgePair(pair: PagePair): Issue[] {
  const prodPts = pair.prod.clickProbe?.points ?? [];
  const candPts = pair.cand.clickProbe?.points ?? [];
  const n = candPts.length;
  const newInvisible: ClickProbePoint[] = [];
  const newVisible: ClickProbePoint[] = [];
  const prodOnly: ClickProbePoint[] = [];
  candPts.forEach((c, i) => {
    const p = prodPts[i];
    if (!p) return;
    const cb = isBlocked(c);
    const pb = isBlocked(p);
    if (cb && !pb) (c.paints ? newVisible : newInvisible).push(c);
    else if (pb && !cb) prodOnly.push(p);
  });

  const out: Issue[] = [];
  const common = {
    category: "functional" as const,
    page: pair.key,
    check: "click-blocker-parity",
  };
  const evidence = pair.cand.screenshotPath
    ? [{ kind: "screenshot" as const, path: pair.cand.screenshotPath }]
    : undefined;

  if (newInvisible.length / n >= MIN_SHARE) {
    out.push({
      ...common,
      id: `click-blocker:invisible:${pair.key}`,
      severity: "high",
      summary: `[${pair.viewport}] cand has an invisible overlay swallowing clicks (${describeBlock(newInvisible, n)}); prod does not block those points`,
      details: `${blockDetails(newInvisible, n)} The layer paints nothing at the sampled points, so the page looks fine and does not respond. Typical cause: a drawer, modal or consent section that a signal kept closed in the source mounts open, or without content, in the port. Page URL: ${pair.cand.url}`,
      suggestedFix:
        "Find the overlay named above in the candidate and check what mounts it: it should render nothing (or `pointer-events: none`) until its trigger fires, as it does on prod.",
      evidence,
    });
  }
  if (newVisible.length / n >= MIN_SHARE) {
    const high = newVisible.length / n >= HIGH_VISIBLE_SHARE;
    out.push({
      ...common,
      id: `click-blocker:overlay-cand-only:${pair.key}`,
      severity: high ? "high" : "medium",
      summary: `[${pair.viewport}] cand has a visible overlay blocking the page (${describeBlock(newVisible, n)}) that prod does not have`,
      details: `${blockDetails(newVisible, n)} The overlay is visible, but ${high ? "it blocks most of the page, which stays unusable until the overlay is dismissed" : "it blocks part of the page"}, and prod's page is usable at the same moment; whether the overlay offers a way to dismiss it is not verified. Typical cause: a modal or drawer open in the port that starts closed on prod. Page URL: ${pair.cand.url}`,
      evidence,
    });
  }
  if (prodOnly.length / n >= MIN_SHARE) {
    out.push({
      ...common,
      id: `click-blocker:prod-only:${pair.key}`,
      severity: "low",
      inconclusive: true,
      summary: `[${pair.viewport}] prod blocks the page with an overlay (${describeBlock(prodOnly, n)}) that cand does not render`,
      details:
        "The candidate is more clickable than prod here, so this is not a click-blocking defect. Informational: a consent or promo layer prod shows and the port does not (see the visual and html checks).",
    });
  }
  return out;
}

function describeBlock(points: ClickProbePoint[], n: number): string {
  const { selector } = dominantOverlay(points);
  return `${selector}, ${Math.round((points.length / n) * 100)}% of the viewport grid`;
}

function dominantOverlay(points: ClickProbePoint[]): { selector: string; coverage: number } {
  const counts = new Map<string, { n: number; coverage: number }>();
  for (const p of points) {
    if (!p.overlay) continue;
    const e = counts.get(p.overlay.selector) ?? { n: 0, coverage: 0 };
    e.n++;
    e.coverage = Math.max(e.coverage, p.overlay.coverage);
    counts.set(p.overlay.selector, e);
  }
  const [selector, e] = [...counts.entries()].sort((a, b) => b[1].n - a[1].n)[0] ?? [
    "unknown",
    { coverage: 0 },
  ];
  return { selector, coverage: e.coverage };
}

function blockDetails(points: ClickProbePoint[], n: number): string {
  const { selector, coverage } = dominantOverlay(points);
  const under = [...new Set(points.map((p) => p.underInteractive ?? p.under).filter(Boolean))]
    .slice(0, 3)
    .join("; ");
  const interactive = points.filter((p) => p.underInteractive).length;
  return `Overlay ${selector} covers ${Math.round(coverage * 100)}% of the viewport and intercepts ${points.length} of ${n} sampled points (${interactive} with a link/button/field underneath). Underneath: ${under || "page content"}.`;
}
