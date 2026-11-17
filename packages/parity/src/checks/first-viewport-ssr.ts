import type {
  CheckResult,
  FirstViewportProbe,
  FirstViewportSection,
  Issue,
  SectionContent,
} from "../types/schema.ts";
import { isLocalhost } from "../util/localhost.ts";
import type { CheckContext } from "./index.ts";
import { unitCounts } from "./lib/counts.ts";
import { type PagePair, pairCaptures } from "./lib/pairing.ts";
import { TOLERANCES } from "./tolerances.ts";

const T = TOLERANCES.firstViewportSsr;

/**
 * "Is what the user sees in the first viewport already in the server response, or does it arrive
 * later?"
 *
 * The defect class: the header (or hero) section is deferred, a skeleton in the server HTML that
 * client JS fills in, so a reload shows an empty block where it belongs. `ssr-no-js` passes on
 * "the page renders 4116 chars without JS" (the footer carried that), and `lazy-section-presence`
 * passes because the final DOM has the section on both sides. Deferring below the fold is the
 * framework doing its job; deferring what is in the first viewport is first paint arriving late,
 * and it is a defect on its own even when prod has the same flaw.
 *
 * The capture records, per section, what the final DOM holds and what the same section held in
 * the raw navigation response (`engine/first-viewport-probe.ts`); this check is a pure function
 * of those recorded numbers, so `parity replay` and `--golden` judge it without a browser.
 *
 * Decision rules, per page pair, over the cand sections that cover at least `minViewportShare` of
 * the first viewport and have content in the final render:
 *  - A section is DEFERRED when the mean, over the content kinds it has (text, links, images,
 *    form fields), of min(1, server count / final count) is at or below `deferredBelow`. A section
 *    with no server counterpart at all is deferred (0). Text inside a `<script>` payload was never
 *    counted by the probe, so serialized state does not read as server-rendered.
 *  - Cand defers it and prod server-renders its counterpart -> `first-viewport:regression:`
 *    (high): the migration made first paint worse.
 *  - Cand defers it and prod defers it too (or prod has no counterpart to judge) ->
 *    `first-viewport:improve:` (medium). NOT a regression, and still reported: the check says what
 *    the first viewport costs, it does not decide whether the team accepts it. `as-is` and
 *    `upgrade` stay the owner's call (an `expectedDivergences` entry scoped to the id), and the
 *    score only carries a medium's weight: nothing critical, no cap.
 *  - Prod defers a first-viewport section that cand server-renders -> an informational
 *    inconclusive `first-viewport:prod-deferred:` note, never a failure (cand is better).
 *  - A section under `minViewportShare`, or with no content in the final render, is not judged.
 *  - Below-the-fold sections are never judged: deferring them is intended.
 *
 * Counterpart across sides is by identity, not position: a shared manifest key (the wrapper's own
 * key excluded by the probe, so differently named lazy wrappers still pair on what they wrap),
 * else the same landmark. Sections that pair on neither are judged on cand alone.
 *
 * Local dev candidate: the finding is a framework/CMS decision that ships in dev and production
 * builds alike (a deferred section is a skeleton in the SSR of both), so it stays live, with one
 * exception. When EVERY judged first-viewport section of a localhost cand is deferred, the whole
 * page rendered client-side, which is the case a dev server does for some frameworks
 * (`expected-divergence`'s sibling rule in `ssr-no-js`, #292): those findings are inconclusive
 * until a production build says otherwise. A selective deferral, some sections server-rendered
 * and one not, is a per-section decision and stays live.
 *
 * A pair where either side has no probe, no server HTML (an older recording, an unreadable or
 * foreign navigation body) or cand has nothing judgeable in the first viewport is inconclusive:
 * absence is "cannot judge", never "server-rendered". Zero judged pairs is `skipped`, never pass.
 */
export function firstViewportSsr(ctx: CheckContext): CheckResult {
  const start = Date.now();
  const { pairs } = pairCaptures(ctx.prodPages, ctx.candPages);
  const issues: Issue[] = [];
  const judged: string[] = [];
  const unjudged: string[] = [];

  for (const pair of pairs) {
    const why = unjudgeable(pair.prod.firstViewport, pair.cand.firstViewport);
    if (why) {
      unjudged.push(pair.key);
      issues.push({
        id: `first-viewport:no-probe:${pair.key}`,
        severity: "low",
        inconclusive: true,
        category: "performance",
        page: pair.key,
        check: "first-viewport-ssr",
        summary: `${pair.key}: first-viewport probe unavailable (${why}) — not compared by first-viewport-ssr`,
        details:
          "Without server HTML and judgeable first-viewport sections on both sides there is nothing to compare, and absence is not evidence that the server rendered them. Re-capture with a current parity.",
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
  const regressions = live.filter((i) => i.id.startsWith("first-viewport:regression:")).length;
  const summary =
    compared === 0
      ? `nothing compared: ${
          pairs.length === 0
            ? "no prod x cand page pairs"
            : `${unjudged.length} of ${pairs.length} page pair(s) had no judgeable first-viewport probe`
        }`
      : `${compared} page pair(s) compared, ${regressions} first-viewport regression(s), ${
          live.length - regressions
        } deferred section(s) prod shares${unjudged.length ? `, ${unjudged.length} without a probe` : ""}`;

  return {
    name: "first-viewport-ssr",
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
      // The prod-deferred note is a side remark on a pair that WAS judged.
      informational: (i) => i.id.startsWith("first-viewport:prod-deferred:"),
    }),
    data: { pairs: pairs.length, compared, withoutProbe: unjudged.length },
  };
}

type Kind = { label: string; final: number; server: number };

/** The content kinds a section has in the final render, with what the server HTML held of each. */
function kindsOf(final: SectionContent, server: SectionContent | null): Kind[] {
  const s = server ?? { text: 0, links: 0, images: 0, inputs: 0 };
  const all: Kind[] = [
    { label: "text chars", final: final.text, server: s.text },
    { label: "links", final: final.links, server: s.links },
    { label: "images", final: final.images, server: s.images },
    { label: "inputs", final: final.inputs, server: s.inputs },
  ];
  return all.filter((k) => k.final >= (k.label === "text chars" ? T.contentMinChars.value : 1));
}

const judgeable = (s: FirstViewportSection): boolean => kindsOf(s.final, s.server).length > 0;
export const inViewport = (s: FirstViewportSection): boolean =>
  s.share >= T.minViewportShare.value && judgeable(s);

function serverShare(s: FirstViewportSection): number {
  const kinds = kindsOf(s.final, s.server);
  return kinds.reduce((sum, k) => sum + Math.min(1, k.server / k.final), 0) / kinds.length;
}
export const isDeferred = (s: FirstViewportSection): boolean => serverShare(s) <= T.deferredBelow.value;

function unjudgeable(
  prod: FirstViewportProbe | undefined,
  cand: FirstViewportProbe | undefined,
): string | null {
  if (!prod || !cand)
    return `no probe on ${!prod && !cand ? "either side" : !prod ? "prod" : "cand"}`;
  if (prod.serverChars === 0 || cand.serverChars === 0) return "no server HTML recorded on a side";
  if (!cand.sections.some(inViewport)) return "no judgeable section in cand's first viewport";
  return null;
}

/** The other side's section for `s`: a shared key, else the same landmark; each used once. */
function counterpart(
  s: FirstViewportSection,
  others: FirstViewportSection[],
  used: Set<FirstViewportSection>,
): FirstViewportSection | null {
  const free = others.filter((o) => !used.has(o));
  const hit =
    free.find((o) => o.keys.some((k) => s.keys.includes(k))) ??
    (s.landmark ? free.find((o) => o.landmark === s.landmark) : undefined) ??
    null;
  if (hit) used.add(hit);
  return hit;
}

function missing(s: FirstViewportSection): string {
  return kindsOf(s.final, s.server)
    .map((k) => `${k.server} of ${k.final} ${k.label}`)
    .join(", ");
}

function judgePair(pair: PagePair): Issue[] {
  const prod = pair.prod.firstViewport as FirstViewportProbe;
  const cand = pair.cand.firstViewport as FirstViewportProbe;
  const candView = cand.sections.filter(inViewport);
  // Everything judged deferred on a dev server = the page rendered client-side as a whole.
  const wholePageClientSide =
    isLocalhost(pair.cand.finalUrl) && candView.length > 0 && candView.every(isDeferred);
  const caveat = wholePageClientSide
    ? " Measured against a local dev server on which every judged first-viewport section is deferred, i.e. the whole page rendered client-side, which several frameworks do in dev: reconfirm on a production build before treating this as a defect."
    : "";

  const out: Issue[] = [];
  const usedProd = new Set<FirstViewportSection>();
  const names = new Map<string, number>();
  const idFor = (kind: string, name: string): string => {
    const n = (names.get(`${kind}:${name}`) ?? 0) + 1;
    names.set(`${kind}:${name}`, n);
    return `first-viewport:${kind}:${name}${n > 1 ? `#${n}` : ""}:${pair.key}`;
  };
  const common = { category: "performance" as const, page: pair.key, check: "first-viewport-ssr" };
  const where = `[${pair.viewport}] ${pair.cand.url}`;

  for (const s of candView) {
    const p = counterpart(s, prod.sections, usedProd);
    if (!isDeferred(s)) continue;
    const pct = Math.round(s.share * 100);
    const lack = `${missing(s)} in the server HTML`;
    const prodState = p && judgeable(p) ? (isDeferred(p) ? "deferred" : "rendered") : "unknown";
    const fix =
      "Server-render this section (do not wrap it in a lazy/deferred section, or mark it eager) so it is in the first response; if it must stay deferred, give its fallback the section's real size.";
    const inconclusive = wholePageClientSide ? { inconclusive: true as const } : {};
    if (prodState === "rendered") {
      out.push({
        ...common,
        ...inconclusive,
        id: idFor("regression", s.name),
        severity: "high",
        summary: `cand defers the ${s.name} section in the first viewport that prod server-renders (${lack})`,
        details: `${where}: ${s.name} covers ${pct}% of the first viewport and reaches the browser as a skeleton until client JS runs, while prod's server HTML already holds it (${missing(p as FirstViewportSection)}).${caveat}`,
        suggestedFix: fix,
      });
    } else {
      const why =
        prodState === "deferred"
          ? "prod defers it too, so this is not a regression: prod has the same flaw and the candidate can fix it"
          : "prod has no first-viewport counterpart to compare with";
      out.push({
        ...common,
        ...inconclusive,
        id: idFor("improve", s.name),
        severity: "medium",
        summary: `${s.name} is deferred in the first viewport on cand (${lack}); ${prodState === "deferred" ? "prod has the same flaw, the candidate can fix it" : "no prod counterpart to compare"}`,
        details: `${where}: ${s.name} covers ${pct}% of the first viewport and arrives after client JS runs; ${why}. Reported because content in the first viewport arriving late is a defect on its own. Whether to fix it or keep it as-is is the owner's decision (accept it with an expectedDivergences entry for this id).${caveat}`,
        suggestedFix: fix,
      });
    }
  }

  // Prod defers a first-viewport section that cand server-renders: cand is better, say so quietly.
  const usedCand = new Set<FirstViewportSection>();
  for (const p of prod.sections.filter(inViewport)) {
    const c = counterpart(p, cand.sections, usedCand);
    if (!isDeferred(p) || !c || !judgeable(c) || isDeferred(c)) continue;
    out.push({
      ...common,
      id: idFor("prod-deferred", p.name),
      severity: "low",
      inconclusive: true,
      summary: `prod defers the ${p.name} section in the first viewport (${missing(p)} in the server HTML) and cand server-renders it`,
      details: `${where}: informational, the candidate is better than prod here.`,
    });
  }
  return out;
}
