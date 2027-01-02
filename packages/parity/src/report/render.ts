import { type CacheReport, type ClassifiedRequest, buildCacheReport } from "../diff/cache.ts";
import { formatAcceptedSeverities } from "../diff/expected-divergence.ts";
import { prodVariesSummary } from "../migrate/prod-varies.ts";
import { describeCounts, describeModuleCounts } from "../checks/lib/counts.ts";
import { moduleOfCheck } from "../checks/modules.ts";
import { FAIL_SCORE_CAP, explainCompositeScore } from "../engine/verdict.ts";
import { recordedStacks } from "../llm/stacks.ts";
import type {
  CheckResult,
  Issue,
  NetworkEntry,
  PageCapture,
  Run,
  SeoPageMeta,
  Severity,
  VisualDiffPage,
} from "../types/schema.ts";
import { groupIssues } from "./group-issues.ts";
import { REPORT_CSS, REPORT_JS, THEME_BOOT } from "./html-template.ts";
import { escapeHtml as esc, humanKey, relPath, renderIssueHtml } from "./issue-html.ts";
import { buildVisualPrompt } from "./visual-prompt-builder.ts";
import { notComparedText } from "./visual-split.ts";
import { excludedLines, isExcluded } from "../scope/capabilities.ts";
import { evidenceMeta } from "./evidence-version.ts";
import { renderWaterfall } from "./waterfall.ts";

/**
 * Local alias preserved so the rest of this file keeps the original
 * `renderIssue(issue, runDir)` call-site signature unchanged. The actual
 * implementation now lives in `src/report/issue-html.ts:renderIssueHtml`
 * — shared with the audit report.
 */
function renderIssue(issue: Issue, runDir: string): string {
  return renderIssueHtml(issue, { runDir });
}

/**
 * One-line description shown at the top of each report tab so a fresh
 * reader (or an agent) immediately knows what the tab covers — without
 * having to infer from the data. Issue #73.
 */
const TAB_HELP: Record<string, string> = {
  summary:
    "Migration health at a glance. Score, blocking issues, and a tile per check category. Click a tile to jump to the corresponding tab.",
  visualdiff:
    "Per-page heatmap of prod vs cand (the parity heatmap engine): a zero-tolerance pixel diff with prod's own motion masked out, each differing region named by element, property and px from the box tree. Deterministic — no model looks at the screenshots, so the same pages give the same findings.",
  seo: "Robots.txt, sitemap, and per-page meta-tag parity between prod and cand. Red rows diverge. Catches noindex / canonical / og:* / JSON-LD regressions that silently destroy organic traffic.",
  issues:
    "Flat list of every issue surfaced by any check, sorted by severity. The Top issues block on the Dashboard is the LLM-aggregated, deduped version of this list.",
  vitals:
    "Web Vitals (LCP / FCP / TTFB / INP / CLS) per page, prod vs cand. Δ green = cand better; Δ red = regression. Mobile is the default measurement viewport.",
  cache:
    "Cache hit rate and missed opportunities on cand. Opportunities = static assets with hashed URLs returning MISS — adding a cache rule for them is usually free perf.",
  checks:
    "Every check that ran in this run, with pass/fail status, duration, and one-line summary. Useful for narrowing down which check produced a confusing issue.",
  pages:
    "Every URL parity actually captured during the run, with status code and viewport. Use this to confirm coverage when a check reports something unexpected.",
  console:
    "JS console errors and network failures that fired on cand but not on prod. New errors are usually hydration mismatches, missing API endpoints, or broken third-party scripts.",
  network:
    "Every request captured on cand: type, status, size, cache decision. Sortable + filterable. Use this to spot bundle bloat or unexpected third-party calls.",
  diff: "Delta of this run vs the saved baseline (resolved / new / regressions). Only visible when `--baseline <name>` is loaded (Issue #68).",
};

/**
 * Render the small info-box shown at the top of each tab panel. Kept
 * minimal so it never competes with the actual content for attention.
 */
function tabHelp(text: string | undefined): string {
  if (!text) return "";
  return `<div class="tab-help">${esc(text)}</div>`;
}

function renderDashboard(run: Run): string {
  const v = run.verdict;
  const inconclusive = v.status === "inconclusive";
  // `verdict.critical/high` count every finding, inconclusive and accepted included (the schema
  // keeps them for the record). "31 blocking" or "Critical" printed from those disagrees with the
  // tiles and the sidebar, which count live findings — so the hero counts live ones too.
  const { live } = splitFindings(run.issues);
  const critical = live.filter((i) => i.severity === "critical").length;
  const blocking = critical + live.filter((i) => i.severity === "high").length;
  const statusLabel = inconclusive
    ? "Inconclusive"
    : v.status === "pass"
      ? "Excellent"
      : v.status === "warn"
        ? "Warnings"
        : // A FAIL from high findings no longer pins the score (v3), so "91 · Critical" would
          // contradict itself; "Critical" is kept for runs that actually carry one.
          critical > 0
          ? "Critical"
          : "Fail";
  const ringColor = inconclusive
    ? "var(--text-dim, #888)"
    : v.status === "pass"
      ? "var(--state-good)"
      : v.status === "warn"
        ? "var(--state-warn)"
        : "var(--state-bad)";
  // Empty ring, and `—` instead of a number below: an inconclusive run measured nothing, and a
  // score of any size in this position gets read (and quoted) as a result. See #350.
  const ringDeg = inconclusive ? "0deg" : `${Math.round((v.score / 100) * 360)}deg`;

  // Score trend vs the previous comparable run (same host pair + formula).
  const prev = run.previousRun;
  const deltaChip = prev
    ? (() => {
        const up = prev.scoreDelta > 0;
        const flat = prev.scoreDelta === 0;
        const color = flat
          ? "var(--text-dim, #888)"
          : up
            ? "var(--state-good)"
            : "var(--state-bad)";
        const label = flat
          ? `= previous run (${prev.score})`
          : `${up ? "▲ +" : "▼ "}${prev.scoreDelta} vs previous run (${prev.score})`;
        return `<div class="score-delta" style="color:${color};font-size:12px;margin-top:4px" title="previous: ${esc(prev.id)}">${label}</div>`;
      })()
    : `<div class="score-delta" style="color:var(--text-dim, #888);font-size:12px;margin-top:4px">no comparable previous run</div>`;

  // Build metric tiles from check results
  const tiles = buildTiles(run);

  return `
  <div class="dash-hero">
    <div class="health-score" style="--ring-color:${ringColor};--ring-deg:${ringDeg}">
      <div class="score-num">${inconclusive ? "—" : `${v.score}<small>/100</small>`}</div>
      <div class="score-label" title="How close the candidate is to prod, not how good it is. A candidate that improves on prod (an accepted upgrade) cannot score above 100, and findings accepted as-is are left out of this number.">Similarity to prod</div>
    </div>
    <div class="dash-hero-info">
      <div class="verdict-text ${v.status}">${statusLabel}</div>
      ${renderVisualParity(run)}
      ${inconclusive ? "" : deltaChip}
      ${renderAcceptedFindings(run)}
      ${run.visualDiff ? `<div class="score-delta" style="color:var(--text-dim, #888);font-size:12px;margin-top:4px">${esc(prodVariesSummary(run.prodVaries))}</div>` : ""}
      ${renderWaitingLinks(run)}
      <div class="verdict-sub">${
        inconclusive
          ? v.checksRun > 0
            ? `Too little was judged (${v.checksJudged ?? 0} of ${v.checksRun} checks) — this run does not show parity.`
            : "Nothing was measured — 0 checks ran, so this run says nothing about parity."
          : `${blocking} blocking issue${blocking !== 1 ? "s" : ""} ${critical > 0 ? `(${critical} critical)` : ""}`
      }</div>
      ${
        v.notJudgedInScope?.length
          ? `<div class="verdict-sub" style="color:var(--state-warn)">In scope but nothing compared: ${esc(v.notJudgedInScope.join(", "))}</div>`
          : ""
      }
      ${excludedLines(run.checks)
        .map((l) => `<div class="verdict-sub">Excluded, not judged: ${esc(l)}</div>`)
        .join("")}
      ${
        v.modulesNotMeasured?.length
          ? `<div class="verdict-sub">Modules not measured (out of the score): ${esc(v.modulesNotMeasured.join(", "))}</div>`
          : ""
      }
      <div class="verdict-meta">
        <span><strong>${v.checksPassed}</strong> checks pass</span>
        <span><strong>${v.checksFailed}</strong> fail</span>
        <span><strong>${v.checksSkipped}</strong> skipped</span>
        <span><strong>${(run.durationMs / 1000).toFixed(1)}s</strong> total</span>
      </div>
    </div>
  </div>

  ${renderScoreBreakdown(run)}

  <div class="tiles">
    ${tiles.map((t) => renderTile(t)).join("")}
  </div>

  ${renderTopIssues(run, "")}`;
}

/**
 * Links that fail because the page they lead to is not migrated yet, by that page's name. The run's own score still
 * counts them; the score of the page that has the link does not (`migrate/page-score.ts`).
 */
function renderWaitingLinks(run: Run): string {
  const by = new Map<string, Set<string>>();
  for (const w of run.waitingLinks ?? [])
    by.set(w.waitsFor, (by.get(w.waitsFor) ?? new Set()).add(w.page.replace(/::.*$/, "")));
  if (!by.size) return "";
  const list = [...by].map(([to, on]) => `waiting for page ${to} (linked from ${[...on].join(", ")})`);
  return `<div class="verdict-sub">Links to pages not migrated yet, left out of their page's score until the page is built: ${esc(list.join("; "))}</div>`;
}

/**
 * The headline score leaves out findings the user accepted as-is; this line says so and gives the
 * raw number, plus every acceptance that matched nothing this run (#481).
 */
function renderAcceptedFindings(run: Run): string {
  const a = run.acceptedFindings;
  if (!a) return "";
  // An inconclusive run has no score and no raw score (#350, #480): name the
  // acceptances, print no number.
  const line = !a.count
    ? ""
    : run.verdict.status === "inconclusive"
      ? `<div class="score-delta" style="color:var(--text-dim, #888);font-size:12px;margin-top:4px">${a.count} accepted as-is${esc(formatAcceptedSeverities(a.bySeverity))} · no score: run inconclusive</div>`
      : `<div class="score-delta" style="color:var(--text-dim, #888);font-size:12px;margin-top:4px">score ${run.verdict.score} · raw ${run.verdict.rawScore ?? run.verdict.score} · ${a.count} accepted as-is${esc(formatAcceptedSeverities(a.bySeverity))}</div>`;
  const stale = a.stale
    .map(
      (e) =>
        `<div style="color:var(--state-warn);font-size:12px;margin-top:2px">⚠ stale acceptance (matched nothing): ${esc([e.check, e.id, e.page, e.match].filter(Boolean).join(" · "))} — ${esc(e.note)}</div>`,
    )
    .join("");
  return line + stale;
}

const STATUS_COLOR = {
  pass: "var(--state-good)",
  warn: "var(--state-warn)",
  fail: "var(--state-bad)",
} as const;

/**
 * Visual parity on its own line, apart from the audits. The headline mixes
 * "does cand look like prod" with SEO/console/vitals findings, so a site whose
 * pages all match reads as broken at 68 — this says which half is which.
 */
function renderVisualParity(run: Run): string {
  const vd = run.visualDiff;
  if (!vd || vd.pagesChecked === 0) return "";
  const all = vd.pagesPassed === vd.pagesChecked;
  // "Not compared" is not "different": say which, or an inconclusive page
  // reads as a defect and a reader goes hunting for one that is not there.
  const rest = [
    vd.pagesWithDiffs > 0 ? `${vd.pagesWithDiffs} with differences` : "",
    notComparedText(vd),
  ]
    .filter(Boolean)
    .join(", ");
  return `<div class="visual-parity" style="color:${all ? STATUS_COLOR.pass : STATUS_COLOR.warn}">
    <strong>Visual: ${vd.pagesPassed} of ${vd.pagesChecked} page${vd.pagesChecked === 1 ? "" : "s"} match prod</strong>
    <span>${all ? "no visual difference found" : `${rest} — see Visual Diff`}</span>
  </div>`;
}

/**
 * Why the headline is what it is: each module's score, its weight in the
 * composite and the points it takes off 100, biggest first — plus the FAIL
 * cap, named, when it is what sets the number. Derived by
 * `explainCompositeScore` from the same formula as the headline; when that
 * can't reproduce the headline nothing is drawn rather than a table that
 * doesn't add up.
 */
function renderScoreBreakdown(run: Run): string {
  const ex = explainCompositeScore(run.moduleVerdicts ?? [], run.verdict, run.checks);
  if (!ex) return "";
  const totalLost = ex.modules.reduce((s, m) => s + m.pointsLost, 0);
  const maxLost = Math.max(...ex.modules.map((m) => m.pointsLost), 0.0001);
  const capNote = (by: string[]) =>
    by.length > 0
      ? `<div class="sb-cap">held at ${FAIL_SCORE_CAP} by ${esc(by.join(", "))}</div>`
      : "";
  const weighed = (mod: string) => {
    const line = moduleWeighedBy(run, mod);
    return line ? `<div class="sb-weighed">${esc(line)}</div>` : "";
  };
  // Audit counts per module; `—` when no check in it counts (never `0/0`).
  const countsFor = (mod: string) => {
    const mv = run.moduleVerdicts?.find((v) => v.module === mod);
    return (mv && describeModuleCounts(mv.counts, mv.checksCounting, mv.checksRun)) ?? "—";
  };
  const rows = ex.modules
    .map(
      (m) => `<tr>
        <td><strong>${esc(m.module)}</strong>${weighed(m.module)}${capNote(m.cappedBy)}</td>
        <td><span class="sb-status" style="color:${STATUS_COLOR[m.status]}">${m.status}</span></td>
        <td class="num" style="color:${STATUS_COLOR[m.status]}">${m.score}</td>
        <td class="num">${Math.round(m.weightShare * 100)}%<small> · ${m.weight} page${m.weight === 1 ? "" : "s"}</small></td>
        <td>${esc(countsFor(m.module))}</td>
        <td><div class="sb-lost"><span class="sb-bar"><span style="width:${((m.pointsLost / maxLost) * 100).toFixed(1)}%"></span></span><span class="num">−${m.pointsLost.toFixed(1)}</span></div></td>
      </tr>`,
    )
    .join("");
  const headline = ex.capped
    ? `<div class="sb-capped">Capped at ${FAIL_SCORE_CAP}: the modules average ${ex.uncappedScore}, but ${esc(ex.capBy.join(", "))} holds the score at ${FAIL_SCORE_CAP} or below.</div>`
    : "";
  // Since score v3 a FAIL no longer pins the number, so "91" next to a FAIL badge needs the
  // failing checks named right here — otherwise the two read as contradicting each other.
  const failLine =
    ex.failedBy.length > 0
      ? `<div class="sb-fail"><strong>${run.verdict.score} · FAIL</strong> — status from ${esc(ex.failedBy.join(", "))}.${
          // Over the cap and not capped is the one case where "no trigger" is certain.
          ex.capped || ex.uncappedScore <= FAIL_SCORE_CAP
            ? ""
            : ` Not capped at ${FAIL_SCORE_CAP}: no live critical finding and no check that failed without a finding.`
        }</div>`
      : "";
  return `<div class="card score-breakdown">
    <h2>Why ${ex.score}?</h2>
    ${failLine}
    <div class="hint">${ex.uncappedScore} = 100 − ${totalLost.toFixed(1)} points lost, each module weighted by the pages it analyzed.</div>
    ${headline}
    <table class="sb-table">
      <thead><tr><th>Module</th><th>Status</th><th class="num">Score</th><th class="num">Weight</th><th title="Check x unit judgements summed over the module's counting checks, not distinct pages">Judgements</th><th>Points lost</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>`;
}

interface Tile {
  icon: string;
  label: string;
  value: string;
  meta: string;
  state: "pass" | "warn" | "fail" | "info";
  href?: string;
}

/**
 * A tile's count is the live findings only. Inconclusive ones (staging noise, one-sided reads)
 * and accepted-as-is ones are out of the score, so counting them on the tile made "48 issues"
 * of what were 4 — the number next to the verdict has to be the one the verdict is about. They
 * are still named, as a suffix, so a tile with nothing live doesn't read as a clean pass when it
 * is really "nothing judged".
 */
function splitFindings(issues: Issue[]) {
  const live = issues.filter((i) => !i.inconclusive && !i.accepted);
  const notJudged = issues.filter((i) => i.inconclusive && !i.accepted).length;
  const accepted = issues.filter((i) => i.accepted).length;
  const suffix =
    (notJudged > 0 ? ` · +${notJudged} not judged (inconclusive)` : "") +
    (accepted > 0 ? ` · ${accepted} accepted` : "");
  // Nothing live but something unjudged is not a pass: it's "we couldn't tell".
  const state: Tile["state"] = notJudged > 0 ? "info" : "pass";
  return { live, notJudged, suffix, state };
}

/** Sidebar badge: the live count, with the not-judged ones after it — "4 · +44", never "48". */
function liveBadge(issues: Issue[]): string {
  const s = splitFindings(issues);
  return `${s.live.length}${s.notJudged > 0 ? ` · +${s.notJudged}` : ""}`;
}

/** `"<check> <n>"` for each of the module's checks with live findings. */
function liveByCheck(run: Run, module: string): string[] {
  return run.checks
    .filter((c) => moduleOfCheck(c.name) === module)
    .map((c) => [c.name, splitFindings(c.issues).live.length] as const)
    .filter(([, n]) => n > 0)
    .map(([name, n]) => `${name} ${n}`);
}

/**
 * What a module's score is made of, in one line under its row: each of its checks with live
 * findings and how many. A module is a bag of checks, not one measurement — "visual 63" was two
 * cookie/CEP CLS findings on a run whose heatmap matched 10 of 10 pages, and nothing on the row
 * said so. The visual module also leads with the heatmap result, so pixel parity and the layout
 * checks that share its module can't be mistaken for each other.
 */
function moduleWeighedBy(run: Run, module: string): string {
  const parts = liveByCheck(run, module);
  const vd = run.visualDiff;
  if (module === "visual" && vd && vd.pagesChecked > 0) {
    parts.unshift(`visual parity ${vd.pagesPassed}/${vd.pagesChecked} pages match`);
  }
  return parts.join(" · ");
}

/**
 * The purchase-journey tile, read per capture. It used to sum skipped steps across all four
 * viewport×side captures and subtract them from ONE capture's step count, so a journey where
 * every capture did 7/9 and reached checkout printed "1/9 · 8 skipped (recovery exhausted)".
 * Counts are per capture, the worst viewport speaks for its side, and a skip both sides share
 * (a CEP field neither exposes) is told apart from one only cand has.
 */
function journeyTile(run: Run, pj: CheckResult): Tile {
  const failed = ((pj.data ?? {}) as { failedSteps?: number }).failedSteps ?? 0;
  const caps = run.flowCaptures.filter((fc) => fc.flow === "purchase-journey" && fc.steps?.length);
  const tile = { icon: "🛒", label: "Journey", href: "#detail/purchase-journey-flow" };
  // Issue #100's lesson: the check can pass on "everything that ran, ran fine" — with nothing
  // captured that is the empty read, not "completed in both".
  if (caps.length === 0) return { ...tile, value: "—", meta: "no journey captured", state: "warn" };

  const total = Math.max(...caps.map((fc) => fc.steps!.length));
  const side = (name: "prod" | "cand") => {
    const mine = caps.filter((fc) => fc.side === name);
    const skipped = [
      ...new Set(
        mine.flatMap((fc) => fc.steps!.filter((s) => s.status === "skipped").map((s) => s.name)),
      ),
    ];
    return {
      captured: mine.length > 0,
      ok: Math.min(...mine.map((fc) => fc.steps!.filter((s) => s.status === "ok").length)),
      reached:
        mine.length > 0 &&
        mine.every((fc) => fc.steps!.some((s) => s.name === "go-checkout" && s.status === "ok")),
      skipped,
    };
  };
  const prod = side("prod");
  const cand = side("cand");

  const reach =
    prod.reached && cand.reached
      ? "both sides reached checkout"
      : `${prod.reached ? "prod reached checkout" : "prod did not reach checkout"} · ${cand.reached ? "cand reached checkout" : "cand did not reach checkout"}`;
  const sameSkips = prod.skipped.join() === cand.skipped.join();
  const skips =
    prod.skipped.length + cand.skipped.length === 0
      ? ""
      : sameSkips
        ? ` · ${prod.skipped.length} skipped on both (${prod.skipped.join(", ")})`
        : ` · skipped — prod: ${prod.skipped.join(", ") || "none"}; cand: ${cand.skipped.join(", ") || "none"}`;
  const value =
    !cand.captured || !prod.captured || prod.ok === cand.ok
      ? `${Math.min(...caps.map((fc) => fc.steps!.filter((s) => s.status === "ok").length))}/${total}`
      : `prod ${prod.ok} · cand ${cand.ok}/${total}`;
  const meta = (failed > 0 ? `${failed} step(s) failed · ` : "") + reach + skips;
  const state: Tile["state"] =
    failed > 0 || (prod.reached && !cand.reached)
      ? "fail"
      : !cand.reached || !prod.reached || !sameSkips
        ? "warn"
        : "pass";
  return { ...tile, value, meta, state };
}

function buildTiles(run: Run): Tile[] {
  const tiles: Tile[] = [];

  // An excluded check gets no tile: with nothing to count, a tile reads as green.
  const checks = run.checks.filter((c) => !isExcluded(c));
  const pj = checks.find((c) => c.name === "purchase-journey-flow");
  if (pj) tiles.push(journeyTile(run, pj));

  // Cache
  const cache = run.checks.find((c) => c.name === "cache-coverage");
  if (cache) {
    const data = (cache.data ?? {}) as { hitRate?: number; opportunityCount?: number };
    tiles.push({
      icon: "💾",
      label: "Cache",
      value: `${((data.hitRate ?? 0) * 100).toFixed(0)}%`,
      meta: `${data.opportunityCount ?? 0} opportunities`,
      state: (data.hitRate ?? 0) > 0.7 ? "pass" : (data.hitRate ?? 0) > 0.4 ? "warn" : "fail",
      href: "#detail/cache-coverage",
    });
  }

  // Vitals
  const vitals = checks.find((c) => c.name === "web-vitals-mobile");
  if (vitals) {
    const s = splitFindings(vitals.issues);
    tiles.push({
      icon: "📊",
      label: "Vitals",
      value: vitals.status === "pass" ? "✓" : `${s.live.length}`,
      meta:
        vitals.status === "pass" ? "no regressions" : `${s.live.length} regression(s)${s.suffix}`,
      state: vitals.status === "pass" ? "pass" : s.live.length > 0 ? "fail" : s.state,
      href: "#detail/web-vitals-mobile",
    });
  }

  // SEO
  const seo = run.checks.find((c) => c.name === "seo-deep-audit");
  if (seo) {
    const s = splitFindings(seo.issues);
    const critical = s.live.filter((i) => i.severity === "critical").length;
    tiles.push({
      icon: "🔍",
      label: "SEO",
      value: critical > 0 ? `${critical} crit` : seo.issues.length === 0 ? "✓" : `${s.live.length}`,
      meta: (critical > 0 ? "noindex / robots regression" : `${s.live.length} issue(s)`) + s.suffix,
      state: critical > 0 ? "fail" : s.live.length > 0 ? "warn" : s.state,
      href: "#detail/seo-deep-audit",
    });
  }

  // Console
  const console_ = run.checks.find((c) => c.name === "console-errors-baseline");
  if (console_) {
    const s = splitFindings(console_.issues);
    tiles.push({
      icon: "🔧",
      label: "Console",
      value: `${s.live.length}`,
      meta:
        (s.live.length > 0 ? `${s.live.length} new error(s) in cand` : "no new errors") + s.suffix,
      state: s.live.length > 0 ? "fail" : s.state,
      href: "#detail/console-errors-baseline",
    });
  }

  // Visual
  const visual = run.checks.find((c) => c.name === "visual-regression-keyframes");
  if (visual) {
    const vd = run.visualDiff;
    // Pages that MATCH over pages checked — the hero's "10 of 10 pages match prod". It was
    // diffs/checked, so a clean run printed "0/10" next to "all pages identical".
    const value = vd ? `${vd.pagesPassed}/${vd.pagesChecked}` : visual.issues.length.toString();
    // The visual module's score also carries layout checks (banner aspect, cookie/CEP CLS) that
    // are not pixel diffs; name them here so "visual 63" in the breakdown and a 10/10 tile
    // don't read as a contradiction.
    const layout = liveByCheck(run, "visual").filter((p) => !p.startsWith(`${visual.name} `));
    const layoutNote = layout.length > 0 ? ` · not pixel diffs: ${layout.join(", ")}` : "";
    // "all pages OK" over zero pages, or over pages that were never compared,
    // is the empty read rendered as a pass — the one thing this tile must not say.
    const pixelMeta =
      visual.status === "skipped"
        ? "not run"
        : vd && vd.pagesChecked > 0
          ? vd.pagesWithDiffs > 0
            ? `${vd.pagesWithDiffs} page(s) with diff`
            : vd.pagesFailed > 0
              ? notComparedText(vd)
              : "all pages identical"
          : visual.status === "pass"
            ? "no visual regression"
            : "nothing compared";
    tiles.push({
      icon: "🖼",
      label: "Visual",
      value,
      meta: pixelMeta + layoutNote,
      state: visual.status === "pass" ? "pass" : visual.status === "skipped" ? "info" : "warn",
      href: "#detail/visual-regression-keyframes",
    });
  }

  return tiles;
}

function renderTile(t: Tile): string {
  const inner = `
    <div class="tile-icon">${t.icon}</div>
    <div class="tile-label">${esc(t.label)}</div>
    <div class="tile-value">${esc(t.value)}</div>
    <div class="tile-meta">${esc(t.meta)}</div>`;
  if (t.href) {
    return `<a class="tile state-${t.state}" href="${esc(t.href)}" onclick="window.dispatchEvent(new HashChangeEvent('hashchange'))">${inner}</a>`;
  }
  return `<div class="tile state-${t.state}">${inner}</div>`;
}

function renderTopIssues(run: Run, runDir: string): string {
  if (run.topIssues.length === 0) {
    return `<div class="card"><div class="empty">No priority issues 🎉</div></div>`;
  }
  // Collapse page-multiplied duplicates (same check + normalized summary)
  // so one root cause reads as one row with an affected-pages note.
  const groups = groupIssues(run.topIssues);
  return `
  <div class="card">
    <h2>Top issues</h2>
    <div class="hint">Prioritized, aggregated issues; see the Issues tab for the complete list.</div>
    ${groups
      .map((g) => {
        const note =
          g.pages.length > 1
            ? `<div class="hint" style="margin:-6px 0 10px 0">↳ same issue on ${g.pages.length} pages: ${esc(g.pages.slice(0, 6).join(", "))}${g.pages.length > 6 ? "…" : ""}</div>`
            : "";
        return renderIssue(g.sample, runDir) + note;
      })
      .join("")}
  </div>`;
}

/**
 * Per-check detail panel — opened when the user clicks a dashboard tile
 * or navigates to `#detail/<checkName>`. Shows everything we have about
 * the specific check in one place: status, duration, summary, issues,
 * the raw `data` payload, and a copy-pasteable reproduction command.
 * Issue #76.
 */
function renderCheckDetailPanel(check: CheckResult, run: Run, runDir: string): string {
  const reproCmd = `parity check ${check.name} --prod ${run.prodUrl} --cand ${run.candUrl}`;
  const reproId = `repro-${check.name.replace(/[^a-zA-Z0-9]/g, "_")}`;
  const dataJson =
    check.data && Object.keys(check.data).length > 0 ? JSON.stringify(check.data, null, 2) : null;

  // Per-flow step timeline. The check's `data` only has aggregate counts;
  // the rich per-step trace (selector used, screenshot path, skip reason)
  // lives on the matching `flowCaptures` entries. Issue #98 follow-up.
  const stepTimeline = renderFlowStepTimeline(check.name, run, runDir);

  return `
  <div class="card">
    <div class="check-detail-header">
      <a class="back-link" href="#summary">← Dashboard</a>
      <h2><code>${esc(check.name)}</code></h2>
      <div class="check-detail-meta">
        <span class="status-pill status-${check.status}">${isExcluded(check) ? "excluded" : check.status}</span>
        <span class="dim">${check.durationMs}ms</span>
        <span class="dim">${check.issues.length} issue${check.issues.length !== 1 ? "s" : ""}</span>
      </div>
    </div>
    <p class="check-detail-summary">${esc(check.summary)}</p>
  </div>

  ${stepTimeline}

  <div class="card">
    <h2>Reproduce this check</h2>
    <div class="prompt-toolbar">
      <code class="repro-cmd" id="${reproId}">${esc(reproCmd)}</code>
      <button class="copy-btn" data-copy-target="${reproId}" type="button">copy</button>
    </div>
  </div>

  ${check.issues.length > 0 ? `<div class="card"><h2>Issues from this check</h2>${check.issues.map((i: Issue) => renderIssue(i, runDir)).join("")}</div>` : ""}

  ${dataJson ? `<div class="card"><h2>Raw check data</h2><pre class="check-data">${esc(dataJson)}</pre></div>` : ""}`;
}

/**
 * Map a check name to the flow whose `flowCaptures` carry the per-step
 * trace for this check. Most checks aren't backed by a flow (purely
 * static analysis on captured pages); for those we return null and the
 * timeline block is skipped.
 */
const CHECK_TO_FLOW: Record<string, string> = {
  "purchase-journey-flow": "purchase-journey",
  "cart-interactions-flow": "cart-interactions",
  "search-presence": "search",
  "search-autocomplete": "search",
  "search-results": "search",
  "search-no-results": "search",
  "login-flow": "login",
  "spa-navigation-flow": "spa-navigation",
};

function renderFlowStepTimeline(checkName: string, run: Run, runDir: string): string {
  const flowName = CHECK_TO_FLOW[checkName];
  if (!flowName) return "";
  const captures = run.flowCaptures.filter((fc) => fc.flow === flowName);
  if (captures.length === 0) return "";

  // Pair prod + cand by viewport so the user sees side-by-side step state.
  const byViewport = new Map<
    string,
    { prod?: (typeof captures)[0]; cand?: (typeof captures)[0] }
  >();
  for (const fc of captures) {
    const slot = byViewport.get(fc.viewport) ?? {};
    if (fc.side === "prod") slot.prod = fc;
    else if (fc.side === "cand") slot.cand = fc;
    byViewport.set(fc.viewport, slot);
  }

  const blocks: string[] = [];
  for (const [viewport, sides] of byViewport) {
    blocks.push(renderFlowTimelinePair(viewport, sides.prod, sides.cand, runDir));
  }
  if (blocks.length === 0) return "";
  return `
  <div class="card">
    <h2>Step timeline</h2>
    <div class="hint">Step-by-step trace of the flow on prod vs cand. Skipped steps usually mean a selector miss — the note column tells you why the runner gave up.</div>
    ${blocks.join("")}
  </div>`;
}

type FlowCaptureType = Run["flowCaptures"][number];

function renderFlowTimelinePair(
  viewport: string,
  prod: FlowCaptureType | undefined,
  cand: FlowCaptureType | undefined,
  runDir: string,
): string {
  // Build a step-keyed merge so missing steps on one side still show as
  // empty cells — that's the most useful view when prod completes 7 steps
  // and cand bails at step 3.
  const stepNumbers = new Set<number>();
  for (const fc of [prod, cand]) {
    if (!fc) continue;
    for (const s of fc.steps ?? []) stepNumbers.add(s.step);
  }
  const ordered = Array.from(stepNumbers).sort((a, b) => a - b);
  const stepBy = (fc: FlowCaptureType | undefined, n: number) =>
    fc?.steps?.find((s) => s.step === n);

  const rows = ordered
    .map((n) => {
      const ps = stepBy(prod, n);
      const cs = stepBy(cand, n);
      const stepName = ps?.name ?? cs?.name ?? `step ${n}`;
      return `<tr>
        <td class="num">${n}</td>
        <td><code>${esc(stepName)}</code></td>
        ${renderStepCell(ps, runDir)}
        ${renderStepCell(cs, runDir)}
      </tr>`;
    })
    .join("");

  return `
  <div class="step-timeline">
    <div class="step-timeline-header">
      <strong>${esc(viewport)}</strong>
      <span class="dim">prod: ${prod ? formatStepSummary(prod) : "—"}</span>
      <span class="dim">cand: ${cand ? formatStepSummary(cand) : "—"}</span>
    </div>
    <table class="step-table">
      <thead>
        <tr>
          <th class="num">#</th>
          <th>Step</th>
          <th>prod</th>
          <th>cand</th>
        </tr>
      </thead>
      <tbody>${rows}</tbody>
    </table>
  </div>`;
}

function formatStepSummary(fc: FlowCaptureType): string {
  const steps = fc.steps ?? [];
  const ok = steps.filter((s) => s.status === "ok").length;
  const skipped = steps.filter((s) => s.status === "skipped").length;
  const failed = steps.filter((s) => s.status === "failed").length;
  const total = steps.length;
  const dur = (fc.totalDurationMs / 1000).toFixed(1);
  return `${ok}/${total} ok · ${skipped} skipped · ${failed} failed · ${dur}s`;
}

type StepType = NonNullable<FlowCaptureType["steps"]>[number];

function renderStepCell(s: StepType | undefined, runDir: string): string {
  if (!s) return `<td class="step-cell empty">—</td>`;
  const statusClass = `step-${s.status}`;
  const screenshot = s.screenshotPath
    ? `<a class="step-shot" href="${esc(relPath(runDir, s.screenshotPath))}" target="_blank" title="open screenshot">📷</a>`
    : "";
  const selector = s.usedSelector
    ? `<div class="step-selector"><code>${esc(s.usedSelector)}</code></div>`
    : "";
  const note = s.note ? `<div class="step-note">${esc(s.note)}</div>` : "";
  const diagnostics = renderStepDiagnostics(s.diagnostics);
  return `<td class="step-cell ${statusClass}">
    <div class="step-cell-head"><span class="step-status">${s.status}</span>${screenshot}<span class="dim">${s.durationMs}ms</span></div>
    ${selector}
    ${note}
    ${diagnostics}
  </td>`;
}

/**
 * Renders the "why" evidence attached to a poll-based step (cart reveal,
 * add-to-cart confirmation): elapsed vs budget, and — the most actionable
 * bit — which candidate selectors were PRESENT but stayed HIDDEN vs never
 * matched at all. Only rendered when the wait actually timed out.
 */
function renderStepDiagnostics(d: StepType["diagnostics"]): string {
  if (!d?.timedOut) return "";
  const hidden = d.probes?.filter((p) => p.present && !p.visible) ?? [];
  const missing = d.probes?.filter((p) => !p.present) ?? [];
  const rows = [
    `<div>esperou ${d.elapsedMs}ms / orçamento ${d.budgetMs}ms (${d.pollCount} poll(s))</div>`,
    ...hidden.map((p) => `<div>⚠️ presente porém oculto: <code>${esc(p.selector)}</code></div>`),
    ...missing.map((p) => `<div>não encontrado no DOM: <code>${esc(p.selector)}</code></div>`),
  ];
  return `<div class="step-diagnostics">${rows.join("")}</div>`;
}

function renderChecksTable(run: Run): string {
  return `
  <div class="card">
    <h2>Checks executed</h2>
    <table>
      <thead><tr><th>Check</th><th>Status</th><th class="num">Issues</th><th>Compared</th><th class="num">Duration</th><th>Summary</th></tr></thead>
      <tbody>
        ${run.checks
          .map(
            (c) => `
          <tr>
            <td><code>${esc(c.name)}</code></td>
            <td><span class="status-pill status-${c.status}">${isExcluded(c) ? "excluded" : c.status}</span></td>
            <td class="num">${c.issues.length}</td>
            <td title="passed / compared units; — = this check does not count">${esc(describeCounts(c) ?? "—")}</td>
            <td class="num">${c.durationMs}ms</td>
            <td>${esc(c.summary)}</td>
          </tr>`,
          )
          .join("")}
      </tbody>
    </table>
  </div>`;
}

function renderIssuesPanel(run: Run, runDir: string): string {
  if (run.issues.length === 0) {
    return `<div class="empty">No issues recorded.</div>`;
  }
  return run.issues.map((i) => renderIssue(i, runDir)).join("");
}

interface VitalsRow {
  page: string;
  viewport: string;
  metric: "LCP" | "FCP" | "TTFB" | "INP" | "CLS";
  prod: number | null;
  cand: number | null;
}

function renderVitalsPanel(run: Run): string {
  // Build a table from flowCaptures (which carry per-page vitals)
  const rows: VitalsRow[] = [];
  for (const fc of run.flowCaptures) {
    if (fc.viewport !== "mobile") continue;
    for (const p of fc.pages) {
      const v = p.vitals;
      const pageKey = humanKey(`${pathOf(p.url)}::${p.viewport}`);
      const sideLabel = p.side;
      // Find matching pair on the other side
      // For simplicity, push a row per (page, metric, side), then group in render
      void sideLabel;
      rows.push({ page: pageKey, viewport: p.viewport, metric: "LCP", prod: 0, cand: 0 });
      rows.push({ page: pageKey, viewport: p.viewport, metric: "FCP", prod: 0, cand: 0 });
      rows.push({ page: pageKey, viewport: p.viewport, metric: "TTFB", prod: 0, cand: 0 });
      rows.push({ page: pageKey, viewport: p.viewport, metric: "INP", prod: 0, cand: 0 });
      rows.push({ page: pageKey, viewport: p.viewport, metric: "CLS", prod: 0, cand: 0 });
      // Will be filled in proper aggregation below; simpler approach: build by page key
    }
  }

  // Aggregation: pair pages by (path, viewport) and side
  const byPage = new Map<string, { prod: number | null; cand: number | null }[]>();
  type Vitals = NonNullable<(typeof run.flowCaptures)[number]["pages"][number]["vitals"]>;
  type Scores = PageCapture["lhScores"];
  const pageVitals = new Map<
    string,
    { prod?: Vitals; cand?: Vitals; prodScores?: Scores; candScores?: Scores; viewport: string }
  >();
  for (const fc of run.flowCaptures) {
    if (fc.viewport !== "mobile") continue;
    for (const p of fc.pages) {
      const key = pathOf(p.url);
      const entry = pageVitals.get(key) ?? { viewport: p.viewport };
      if (p.side === "prod") {
        entry.prod = p.vitals;
        entry.prodScores = p.lhScores;
      } else {
        entry.cand = p.vitals;
        entry.candScores = p.lhScores;
      }
      pageVitals.set(key, entry);
    }
  }
  void byPage; // unused placeholder

  if (pageVitals.size === 0) {
    return `<div class="empty">No mobile Web Vitals measurements recorded.</div>`;
  }

  const metricRow = (
    name: string,
    prod: number | null | undefined,
    cand: number | null | undefined,
    unit: "ms" | "score",
    higherIsBad: boolean,
  ) => {
    const p = prod ?? null;
    const c = cand ?? null;
    let deltaCell = `<td class="num delta-neutral">—</td>`;
    if (p != null && c != null) {
      const delta = c - p;
      const pct = p !== 0 ? (delta / p) * 100 : 0;
      const isBad = higherIsBad ? delta > 0 : delta < 0;
      const cls = Math.abs(delta) < 0.001 ? "delta-neutral" : isBad ? "delta-bad" : "delta-good";
      const sign = delta > 0 ? "+" : "";
      const display =
        unit === "ms"
          ? `${sign}${delta.toFixed(0)}ms (${sign}${pct.toFixed(0)}%)`
          : `${sign}${delta.toFixed(3)}`;
      deltaCell = `<td class="num ${cls}">${esc(display)}</td>`;
    }
    return `
      <tr>
        <td class="metric-name">${esc(name)}</td>
        <td class="num">${formatVital(p, unit)}</td>
        <td class="num">${formatVital(c, unit)}</td>
        ${deltaCell}
      </tr>`;
  };

  const cards = [...pageVitals.entries()].map(([path, entry]) => {
    const title = humanKey(`${path}::${entry.viewport}`);
    return `
    <div class="card">
      <h2>${esc(title)}</h2>
      ${renderCategoryScores(entry.prodScores, entry.candScores)}
      <table class="vitals-table">
        <thead>
          <tr>
            <th>Metric</th>
            <th class="num">prod</th>
            <th class="num">cand</th>
            <th class="num">Δ</th>
          </tr>
        </thead>
        <tbody>
          ${metricRow("LCP (Largest Contentful Paint)", entry.prod?.lcp, entry.cand?.lcp, "ms", true)}
          ${metricRow("FCP (First Contentful Paint)", entry.prod?.fcp, entry.cand?.fcp, "ms", true)}
          ${metricRow("TTFB (Time to First Byte)", entry.prod?.ttfb, entry.cand?.ttfb, "ms", true)}
          ${metricRow("INP (Interaction to Next Paint)", entry.prod?.inp, entry.cand?.inp, "ms", true)}
          ${entry.prod?.tbt != null || entry.cand?.tbt != null ? metricRow("TBT (Total Blocking Time)", entry.prod?.tbt, entry.cand?.tbt, "ms", true) : ""}
          ${metricRow("CLS (Cumulative Layout Shift)", entry.prod?.cls, entry.cand?.cls, "score", true)}
        </tbody>
      </table>
      <div class="hint">prod = source of truth · cand = candidate · green Δ = cand better than prod · red Δ = regression</div>
    </div>`;
  });
  return renderAgenticNav(run) + cards.join("") + renderVitalsOpportunities(run);
}

/**
 * "Navegação agêntica" panel — reads the agentic-nav check's structured data:
 * a passed/total tally chip + one block per pillar (agent accessibility with
 * failing audits + elements, llms.txt quality). Empty when the check didn't run.
 */
function renderAgenticNav(run: Run): string {
  const data = run.checks?.find((c) => c.name === "agentic-nav")?.data as
    | {
        agentic?: {
          passed: number;
          total: number;
          pillars: Array<{
            key: string;
            label: string;
            ok: boolean;
            applicable: boolean;
            note?: string;
            failingAudits?: Array<{
              id: string;
              title: string;
              elements: Array<{ selector: string; snippet: string }>;
            }>;
          }>;
        };
      }
    | undefined;
  const a = data?.agentic;
  if (!a || a.total === 0) return "";
  const tallyCls = a.passed === a.total ? "lh-good" : a.passed === 0 ? "lh-poor" : "lh-avg";
  const blocks = a.pillars
    .map((p) => {
      const icon = !p.applicable ? "—" : p.ok ? "✅" : "▲";
      const auditRows = (p.failingAudits ?? [])
        .map(
          (au) => `
        <tr>
          <td>${esc(au.title)}</td>
          <td>${au.elements
            .map((e) => `<code>${esc(e.selector || e.snippet.slice(0, 80))}</code>`)
            .join("<br>")}</td>
        </tr>`,
        )
        .join("");
      const table = auditRows
        ? `<table class="vitals-table"><thead><tr><th>Failed audit</th><th>Failing element</th></tr></thead><tbody>${auditRows}</tbody></table>`
        : "";
      return `
      <div class="agentic-pillar">
        <div class="agentic-pillar-head">${icon} ${esc(p.label)}${p.note ? ` <span class="hint">(${esc(p.note)})</span>` : ""}</div>
        ${table}
      </div>`;
    })
    .join("");
  return `
    <div class="card">
      <div class="agentic-head">
        <span class="lh-score ${tallyCls}">${a.passed}/${a.total}</span>
        <h2 style="display:inline;margin-left:10px">Agentic navigation</h2>
      </div>
      <div class="hint">Checks that keep the site navigable by AI agents (agent accessibility + llms.txt). Category still in development.</div>
      ${blocks}
    </div>`;
}

/** PageSpeed-style score band. Green ≥90, amber 50–89, red <50. */
function scoreBand(v: number): "good" | "avg" | "poor" {
  return v >= 90 ? "good" : v >= 50 ? "avg" : "poor";
}

/** A PageSpeed-style SVG donut gauge for a 0..100 score (cand). */
function scoreRing(value: number | null | undefined): string {
  if (value == null) {
    return `<svg class="ring ring-na" viewBox="0 0 64 64" width="60" height="60" aria-hidden="true"><circle class="ring-track" cx="32" cy="32" r="26" fill="none" stroke-width="6"/><text x="32" y="32" class="ring-num" text-anchor="middle" dominant-baseline="central">—</text></svg>`;
  }
  const r = 26;
  const circ = 2 * Math.PI * r;
  const dash = (value / 100) * circ;
  return `<svg class="ring ring-${scoreBand(value)}" viewBox="0 0 64 64" width="60" height="60" role="img">
    <circle class="ring-track" cx="32" cy="32" r="${r}" fill="none" stroke-width="6"/>
    <circle class="ring-arc" cx="32" cy="32" r="${r}" fill="none" stroke-width="6" stroke-linecap="round" stroke-dasharray="${dash.toFixed(1)} ${(circ - dash).toFixed(1)}" transform="rotate(-90 32 32)"/>
    <text x="32" y="32" class="ring-num" text-anchor="middle" dominant-baseline="central">${value}</text>
  </svg>`;
}

/**
 * Lighthouse category scores (performance/accessibility/best-practices/seo,
 * 0..100) as PageSpeed-style rings — cand as the gauge, prod + signed delta
 * beneath ("equal or better" at a glance). Only rendered when Lighthouse ran.
 */
function renderCategoryScores(
  prod: PageCapture["lhScores"],
  cand: PageCapture["lhScores"],
): string {
  if (!prod && !cand) return "";
  const cats = [
    ["Performance", "performance"],
    ["Accessibility", "accessibility"],
    ["Best Practices", "bestPractices"],
    ["SEO", "seo"],
  ] as const;
  const cells = cats
    .map(([label, key]) => {
      const c = cand?.[key];
      const p = prod?.[key];
      let sub = `<span class="ring-sub dim">—</span>`;
      if (c != null && p != null) {
        const d = c - p;
        const tone = d < -3 ? "delta-bad" : d > 3 ? "delta-good" : "delta-neutral";
        const arrow = d > 0 ? "▲" : d < 0 ? "▼" : "=";
        sub = `<span class="ring-sub ${tone}">prod ${p} · ${arrow}${d > 0 ? "+" : ""}${d}</span>`;
      } else if (p != null) {
        sub = `<span class="ring-sub dim">prod ${p}</span>`;
      }
      return `
      <div class="ring-cell">
        ${scoreRing(c)}
        <span class="ring-label">${label}</span>
        ${sub}
      </div>`;
    })
    .join("");
  return `<div class="lh-rings">${cells}</div>`;
}

/**
 * Lighthouse actionable audits for cand, deduped by id (worst instance kept),
 * biggest savings first. Only rendered when Lighthouse ran (`--no-lighthouse`
 * leaves `lhOpportunities` empty). Focus on cand — prod is reference only.
 */
function renderVitalsOpportunities(run: Run): string {
  const byId = new Map<string, NonNullable<PageCapture["lhOpportunities"]>[number]>();
  for (const fc of run.flowCaptures) {
    if (fc.side !== "cand") continue;
    for (const p of fc.pages) {
      for (const o of p.lhOpportunities ?? []) {
        const prev = byId.get(o.id);
        if (!prev || o.savingsMs > prev.savingsMs) byId.set(o.id, o);
      }
    }
  }
  if (byId.size === 0) return "";
  const opps = [...byId.values()].sort(
    (a, b) => b.savingsMs - a.savingsMs || b.savingsBytes - a.savingsBytes,
  );
  const rows = opps
    .map(
      (o) => `
      <tr>
        <td>${esc(o.title)}</td>
        <td class="num">${o.savingsMs > 0 ? `${o.savingsMs}ms` : "—"}</td>
        <td class="num">${o.savingsBytes > 0 ? `${(o.savingsBytes / 1024).toFixed(0)} KB` : "—"}</td>
        <td>${o.displayValue ? esc(o.displayValue) : ""}</td>
      </tr>`,
    )
    .join("");
  return `
    <div class="card">
      <h2>⚡ Lighthouse opportunities (cand)</h2>
      <div class="hint">Actionable audits from the throttled Lighthouse pass, deduped across pages, biggest wins first. What to fix to close the gap with PageSpeed.</div>
      <table class="vitals-table">
        <thead>
          <tr><th>Opportunity</th><th class="num">Est. savings</th><th class="num">Bytes</th><th>Detail</th></tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>`;
}

function formatVital(v: number | null, unit: "ms" | "score"): string {
  if (v == null) return "—";
  if (unit === "score") return v.toFixed(3);
  return `${v.toFixed(0)}ms`;
}

function pathOf(url: string): string {
  try {
    return new URL(url).pathname || "/";
  } catch {
    return url;
  }
}

function renderPagesTable(run: Run): string {
  type Row = { key: string; viewport: string; side: string; status: string; url: string };
  const seen = new Set<string>();
  const rows: Row[] = [];
  for (const fc of run.flowCaptures) {
    for (const p of fc.pages) {
      const k = `${p.url}::${p.viewport}::${p.side}`;
      if (seen.has(k)) continue;
      seen.add(k);
      rows.push({
        key: humanKey(`${pathOf(p.url)}::${p.viewport}`),
        viewport: p.viewport,
        side: p.side,
        status: String(p.status),
        url: p.url,
      });
    }
  }
  if (rows.length === 0) return `<div class="empty">No pages captured.</div>`;
  return `
  <div class="card">
    <h2>Captured pages</h2>
    <table>
      <thead><tr><th>Page</th><th>Side</th><th>Viewport</th><th class="num">Status</th><th>URL</th></tr></thead>
      <tbody>${rows.map((r) => `<tr><td>${esc(r.key)}</td><td>${esc(r.side)}</td><td>${esc(r.viewport)}</td><td class="num">${esc(r.status)}</td><td><code>${esc(r.url)}</code></td></tr>`).join("")}</tbody>
    </table>
  </div>`;
}

function renderConsolePanel(run: Run, runDir: string): string {
  const c = run.checks.find((x) => x.name === "console-errors-baseline");
  if (!c || c.issues.length === 0) {
    return `<div class="empty">No new console errors in cand vs prod.</div>`;
  }
  return c.issues.map((i) => renderIssue(i, runDir)).join("");
}

function renderNetworkPanel(run: Run): string {
  // Aggregate cand requests across all captures
  const candEntries: NetworkEntry[] = [];
  let baseUrl = "";
  // Per-page bundles for the waterfall section — keyed by page URL so we
  // can render one waterfall block per captured page. Issue #78.
  const perPage: Array<{ label: string; entries: NetworkEntry[] }> = [];
  for (const fc of run.flowCaptures) {
    for (const p of fc.pages) {
      if (p.side !== "cand") continue;
      if (!baseUrl) baseUrl = p.url;
      candEntries.push(...p.network);
      if (p.network.length > 0) {
        perPage.push({ label: `${pathOf(p.url)} · ${p.viewport}`, entries: p.network });
      }
    }
  }
  if (candEntries.length === 0) {
    return `<div class="empty">No network requests captured.</div>`;
  }
  const report = buildCacheReport(candEntries, baseUrl);
  return `${renderWaterfallsSection(perPage)}${renderNetworkTable(report, run.id)}`;
}

/**
 * Row cap for the request table. Every cand page capture lands in one table, so a full run
 * rendered ~14k rows: 16.7 MB of a 17.4 MB report, for a list no one scrolls. The rows that remain
 * are the ones a reader is hunting (anything not a cache hit, heaviest first); the full list stays
 * in report.json, and the header keeps the real total so the cap can't pass for the whole set.
 */
export const NETWORK_TABLE_MAX_ROWS = 500;

/**
 * Per-page waterfall blocks. Each `<details>` is collapsed by default so
 * the page list stays scannable; clicking opens the SVG chart. The chart
 * itself is rendered inline (no JS dependency). Issue #78.
 */
function renderWaterfallsSection(
  perPage: Array<{ label: string; entries: NetworkEntry[] }>,
): string {
  if (perPage.length === 0) return "";
  // De-dupe: a page captured under multiple flows shows up more than
  // once; keep the largest capture by request count to avoid noise.
  const byLabel = new Map<string, NetworkEntry[]>();
  for (const p of perPage) {
    const prev = byLabel.get(p.label);
    if (!prev || prev.length < p.entries.length) byLabel.set(p.label, p.entries);
  }
  const blocks: string[] = [];
  for (const [label, entries] of byLabel) {
    const svg = renderWaterfall(entries);
    if (!svg) continue;
    blocks.push(
      `<details class="wf-page"><summary>${esc(label)} <span class="dim">· ${entries.length} requests</span></summary>${svg}</details>`,
    );
  }
  if (blocks.length === 0) return "";
  return `
  <div class="card">
    <h2>Waterfalls</h2>
    <div class="hint">Per-page timing waterfall. Bars start at <code>requestStart</code> and end at <code>responseEnd</code>. Color-coded by resource type; faded bars = served from cache.</div>
    ${blocks.join("")}
  </div>`;
}

function renderNetworkTable(report: CacheReport, runId: string): string {
  // Build a single table, sortable + filterable client-side, capped at NETWORK_TABLE_MAX_ROWS.
  const shown = [...report.all]
    .sort(
      (a, b) =>
        Number(a.decision === "hit") - Number(b.decision === "hit") ||
        (b.entry.bytes ?? 0) - (a.entry.bytes ?? 0),
    )
    .slice(0, NETWORK_TABLE_MAX_ROWS);
  const hidden = report.all.length - shown.length;
  const rows = shown.map((r, idx) => {
    const url = r.entry.url;
    const sizeKb = r.entry.bytes != null ? (r.entry.bytes / 1024).toFixed(1) : "—";
    const cacheCls =
      r.decision === "hit"
        ? "cache-hit"
        : r.decision === "miss" || r.decision === "unknown"
          ? "cache-miss"
          : "cache-bypass";
    const cacheLabel = r.decision === "unknown" ? "miss?" : r.decision;
    return `<tr data-cat="${r.category}" data-decision="${r.decision}" data-status="${r.entry.status}" data-bytes="${r.entry.bytes ?? 0}" data-url="${esc(url.toLowerCase())}" data-idx="${idx}">
      <td class="url-cell"><a href="${esc(url)}" target="_blank" rel="noreferrer" title="${esc(url)}">${esc(humanizeNetworkUrl(url))}</a></td>
      <td><span class="net-cat cat-${r.category}">${esc(r.category)}</span></td>
      <td class="num">${r.entry.status}</td>
      <td class="num">${sizeKb} KB</td>
      <td><span class="net-cache ${cacheCls}">${cacheLabel}</span></td>
    </tr>`;
  });
  return `
  <div class="card">
    <h2>Network · ${report.total} requests · ${(report.totalBytes / 1024).toFixed(0)} KB</h2>
    <div class="hint">Hits, misses and categories per request captured in cand. Click a column header to sort.</div>
    ${hidden > 0 ? `<div class="hint net-capped">Showing ${shown.length} of ${report.all.length} requests (non-hits first, heaviest first) · +${hidden} more in report.json: <code>parity report ${esc(runId)} --section network --json</code></div>` : ""}
    <div class="net-toolbar">
      <input id="net-search" type="search" placeholder="filter by URL…" class="net-input"/>
      <select id="net-filter-cat" class="net-input">
        <option value="">all categories</option>
        <option value="document">document</option>
        <option value="static-asset">static-asset</option>
        <option value="image">image</option>
        <option value="font">font</option>
        <option value="api">api</option>
        <option value="third-party">third-party</option>
        <option value="other">other</option>
      </select>
      <select id="net-filter-cache" class="net-input">
        <option value="">any cache</option>
        <option value="hit">HIT only</option>
        <option value="miss">MISS/unknown only</option>
        <option value="bypass">BYPASS only</option>
      </select>
      <span class="net-count" id="net-count">${rows.length} / ${rows.length} rows</span>
    </div>
    <table class="net-table sortable" id="net-table">
      <thead>
        <tr>
          <th data-sort="url">URL</th>
          <th data-sort="cat">Type</th>
          <th data-sort="status" class="num">Status</th>
          <th data-sort="bytes" class="num">Bytes</th>
          <th data-sort="cache">Cache</th>
        </tr>
      </thead>
      <tbody>${rows.join("")}</tbody>
    </table>
  </div>`;
}

function humanizeNetworkUrl(url: string): string {
  try {
    const u = new URL(url);
    const path =
      u.pathname + (u.search ? `${u.search.slice(0, 40)}${u.search.length > 40 ? "…" : ""}` : "");
    return `${u.hostname}${path}`;
  } catch {
    return url.slice(0, 120);
  }
}

function renderCachePanel(run: Run): string {
  const candEntries: NetworkEntry[] = [];
  let baseUrl = "";
  let prodHitRate: number | null = null;
  for (const fc of run.flowCaptures) {
    for (const p of fc.pages) {
      if (p.side === "cand") {
        candEntries.push(...p.network);
        if (!baseUrl) baseUrl = p.url;
      }
    }
  }
  if (candEntries.length === 0) {
    return `<div class="empty">No network data in cand.</div>`;
  }
  const report = buildCacheReport(candEntries, baseUrl);
  // Prod hit rate (informational only)
  {
    const prodEntries: NetworkEntry[] = [];
    let prodBase = "";
    for (const fc of run.flowCaptures) {
      for (const p of fc.pages) {
        if (p.side === "prod") {
          prodEntries.push(...p.network);
          if (!prodBase) prodBase = p.url;
        }
      }
    }
    if (prodEntries.length > 0) {
      prodHitRate = buildCacheReport(prodEntries, prodBase).hitRate;
    }
  }

  const oppBytes = report.opportunities.reduce((s, r) => s + (r.entry.bytes ?? 0), 0);
  const hitPct = (report.hitRate * 100).toFixed(0);
  const deltaText =
    prodHitRate != null
      ? prodHitRate > report.hitRate
        ? `<span class="delta-bad">↓ ${((prodHitRate - report.hitRate) * 100).toFixed(0)}pp vs prod</span>`
        : `<span class="delta-good">↑ ${((report.hitRate - prodHitRate) * 100).toFixed(0)}pp vs prod</span>`
      : `<span class="dim">no prod comparison</span>`;

  return `
  <div class="card cache-hero">
    <div class="hero-grid">
      <div class="hero-stat">
        <div class="big-num">${hitPct}%</div>
        <div class="big-label">cache hit rate (cand)</div>
        <div class="hero-meta">${deltaText}</div>
      </div>
      <div class="hero-stat">
        <div class="big-num">${report.opportunities.length}</div>
        <div class="big-label">opportunities</div>
        <div class="hero-meta">${(oppBytes / 1024).toFixed(0)} KB cacheable but MISS</div>
      </div>
      <div class="hero-stat">
        <div class="big-num">${report.total}</div>
        <div class="big-label">requests analyzed</div>
        <div class="hero-meta">${(report.totalBytes / 1024).toFixed(0)} KB total</div>
      </div>
    </div>
    <div class="hint">Focus on cand — prod is reference only. Opportunity = static-asset/image/font with hash in URL that is MISS in cand.</div>
  </div>

  ${renderCategoryBreakdown(report)}

  <details class="card" open>
    <summary><h2 style="display:inline">❌ Opportunities — ${report.opportunities.length} cacheable requests in MISS</h2></summary>
    <div class="hint">Adding a cache rule for these URLs should save ${(oppBytes / 1024).toFixed(0)} KB / ${report.opportunities.length} requests.</div>
    ${renderRequestList(report.opportunities, true)}
  </details>

  <details class="card">
    <summary><h2 style="display:inline">✅ Caching well — ${report.byDecision.hit} HITs</h2></summary>
    ${renderRequestList(
      report.all
        .filter((r) => r.decision === "hit")
        .sort((a, b) => (b.entry.bytes ?? 0) - (a.entry.bytes ?? 0))
        .slice(0, 50),
      false,
    )}
  </details>

  <details class="card">
    <summary><h2 style="display:inline">⊘ Ignored — third-party and dynamic</h2></summary>
    <div class="hint">Requests that shouldn't or can't be cached (ads, analytics, dynamic APIs).</div>
    ${renderRequestList(report.all.filter((r) => r.category === "third-party" || r.category === "api").slice(0, 50), false)}
  </details>`;
}

function renderCategoryBreakdown(report: CacheReport): string {
  const rows = (
    Object.entries(report.byCategory) as Array<
      [string, { count: number; bytes: number; hitRate: number }]
    >
  )
    .filter(([, info]) => info.count > 0)
    .sort(([, a], [, b]) => b.bytes - a.bytes)
    .map(([cat, info]) => {
      const hr = (info.hitRate * 100).toFixed(0);
      const hrClass =
        info.hitRate > 0.8 ? "delta-good" : info.hitRate > 0.4 ? "delta-neutral" : "delta-bad";
      return `<tr>
        <td><span class="net-cat cat-${cat}">${cat}</span></td>
        <td class="num">${info.count}</td>
        <td class="num">${(info.bytes / 1024).toFixed(0)} KB</td>
        <td class="num ${hrClass}">${hr}%</td>
      </tr>`;
    })
    .join("");
  return `
  <div class="card">
    <h2>By category</h2>
    <table class="cat-table">
      <thead><tr><th>Category</th><th class="num">Requests</th><th class="num">Bytes</th><th class="num">Hit rate</th></tr></thead>
      <tbody>${rows}</tbody>
    </table>
  </div>`;
}

function renderRequestList(reqs: ClassifiedRequest[], highlightOpportunity: boolean): string {
  if (reqs.length === 0) {
    return `<div class="empty">No requests in this category.</div>`;
  }
  const rows = reqs.map((r) => {
    const sizeKb = r.entry.bytes != null ? (r.entry.bytes / 1024).toFixed(1) : "—";
    const url = r.entry.url;
    return `<tr ${highlightOpportunity ? 'class="opp-row"' : ""}>
      <td class="num">${sizeKb} KB</td>
      <td><span class="net-cat cat-${r.category}">${r.category}</span></td>
      <td><span class="net-cache ${r.decision === "hit" ? "cache-hit" : "cache-miss"}">${r.decision === "unknown" ? "miss?" : r.decision}</span></td>
      <td class="url-cell"><a href="${esc(url)}" target="_blank" rel="noreferrer" title="${esc(url)}">${esc(humanizeNetworkUrl(url))}</a></td>
    </tr>`;
  });
  return `<table class="net-table">
    <thead><tr><th class="num">Size</th><th>Type</th><th>Cache</th><th>URL</th></tr></thead>
    <tbody>${rows.join("")}</tbody>
  </table>`;
}

function renderDiffPanel(run: Run, runDir: string): string {
  if (!run.baseline) {
    return `<div class="empty">Run executed without baseline. Use <code>--baseline &lt;name&gt;</code> to enable comparison.</div>`;
  }
  const { resolved, new: created, regressions } = run.baseline.delta;
  return `
  <div class="card">
    <h2>Delta vs baseline <code>${esc(run.baseline.name)}</code></h2>
    <p>✅ Resolved: ${resolved.length} · 🆕 New: ${created.length} · ⚠️ Regressions: ${regressions.length}</p>
    ${created.length ? `<div class="label">New</div>${created.map((i) => renderIssue(i, runDir)).join("")}` : ""}
    ${regressions.length ? `<div class="label">Regressions</div>${regressions.map((i) => renderIssue(i, runDir)).join("")}` : ""}
  </div>`;
}

function renderVisualDiffPanel(run: Run, runDir: string, parityDir?: string): string {
  const vd = run.visualDiff;
  if (!vd || vd.results.length === 0) {
    return `
    <div class="card">
      <h2>Visual Diff</h2>
      <div class="empty">No visual comparison ran in this run — it was off (<code>--visual-pages 0</code> / <code>--no-visual-diff</code>) or no page was captured on both sides. That is not a pass. Use <code>--visual-pages &lt;n&gt;</code> (default 5), or <code>parity heatmap</code> for a single page.</div>
    </div>`;
  }

  const sortedResults = [...vd.results].sort((a, b) => {
    const order = { failed: 0, diffs: 1, pass: 2 } as const;
    return order[a.verdict] - order[b.verdict];
  });

  const cards = sortedResults
    .map((page, idx) => renderVisualDiffPage(page, runDir, idx === 0))
    .join("");

  const md = buildVisualPrompt(run, runDir, { stacks: recordedStacks(parityDir) });
  const charCount = md.length;

  return `
  <div class="card">
    <h2>Visual Diff <span class="hint-inline">prod (source of truth) vs cand</span></h2>
    <div class="vd-summary">
      <span class="vd-badge total">${vd.pagesChecked} pages</span>
      <span class="vd-badge warn">${vd.pagesWithDiffs} with diff</span>
      <span class="vd-badge good">${vd.pagesPassed} identical</span>
      ${vd.pagesFailed > 0 ? `<span class="vd-badge inconclusive">${esc(notComparedText(vd))}</span>` : ""}
      ${vd.llmCallsUsed > 0 ? `<span class="vd-badge info">${vd.llmCallsUsed} LLM Vision calls (legacy report)</span>` : ""}
    </div>
    <div class="vd-filters">
      <label class="label"><input type="checkbox" class="vd-filter" data-vd-show="diffs" checked/> with diffs</label>
      <label class="label"><input type="checkbox" class="vd-filter" data-vd-show="pass"/> identical</label>
      <label class="label"><input type="checkbox" class="vd-filter" data-vd-show="failed" checked/> inconclusive</label>
      <select id="vd-viewport-filter">
        <option value="">all viewports</option>
        <option value="mobile">mobile</option>
        <option value="desktop">desktop</option>
        <option value="tablet">tablet</option>
      </select>
    </div>
    <div class="vd-list">
      ${cards}
    </div>
  </div>

  <div class="card">
    <h2>LLM prompt (visual)</h2>
    <div class="hint">Ready to paste into an agent — every differing region with the element, property and px the heatmap measured, missing sections, and the diff images to open. Same shape as <code>parity heatmap</code>'s report.</div>
    <div class="prompt-toolbar">
      <button id="vprompt-copy">📋 Copy markdown</button>
      <button class="secondary" id="vprompt-download">⬇ Download .md</button>
      <span class="feedback" id="vprompt-feedback"></span>
      <div class="right">${charCount.toLocaleString("en-US")} chars · ${(charCount / 1024).toFixed(1)} KB</div>
    </div>
    <div class="prompt-md" id="vprompt-md">${esc(md)}</div>
  </div>`;
}

function renderFig(srcPath: string, alt: string, variantClass: string, label: string): string {
  const safeSrc = esc(srcPath);
  return `
        <figure class="vd-fig ${variantClass}">
          <figcaption>${esc(label)}</figcaption>
          <div class="vd-img-wrap">
            <img src="${safeSrc}" alt="${esc(alt)}" loading="lazy" class="vd-img" onerror="this.classList.add('broken'); var fb = this.nextElementSibling; if (fb) fb.classList.add('show');"/>
            <div class="vd-img-fallback">
              <span class="icon">🖼️</span>
              <span class="msg">image not found</span>
              <span class="path">${safeSrc}</span>
            </div>
          </div>
        </figure>`;
}

/**
 * Build the "drill into this one page" shell command: `parity heatmap` is the
 * engine this tab already shows, run against just this page + viewport, so a
 * fix can be re-verified without a whole run.
 */
function buildVisualDeepDiveCommand(page: VisualDiffPage): string {
  return `parity heatmap --prod '${page.prodUrl}' --cand '${page.candUrl}' --viewports ${page.viewport}`;
}

/**
 * Build the deepest-dive shell command (HTML + screenshot + computed-styles +
 * heatmap + CSS source). Useful when the user wants to actually FIX a specific
 * divergence — we default the selector to `body` so it works without the user
 * needing to pick one upfront. They can rerun with a tighter selector when
 * they spot the bad region.
 *
 * `parity section --all` (issue #415) — `fix` is the deprecated name for
 * the same signal bundle; this is the only place in the product that still
 * recommended it.
 */
function buildVisualFixCommand(page: VisualDiffPage): string {
  return `parity section --all --prod ${page.prodUrl} --cand ${page.candUrl} --selector body --viewport ${page.viewport}`;
}

const SEV_ORDER = { critical: 0, high: 1, medium: 2, low: 3 } as const;

/**
 * One list row per difference, whichever engine wrote the page. Heatmap pages
 * carry `findings` (element + property + px); reports written before the run
 * adopted it carry the LLM's `differences` — still rendered, so an old
 * report.json opens the way it always did.
 */
function visualRows(page: VisualDiffPage): { severity: Severity; tags: string[]; text: string }[] {
  if (page.findings) {
    return page.findings.map((f) => ({ severity: f.severity, tags: [f.type], text: f.summary }));
  }
  return page.differences.map((d) => ({
    severity: d.severity,
    tags: [d.region, d.type],
    text: d.description,
  }));
}

function renderVisualDiffPage(page: VisualDiffPage, runDir: string, openFirst: boolean): string {
  // "failed" means the page was never actually compared — the heatmap could not
  // hold the two captures to a comparison, or (legacy) the vision call errored.
  // That's inconclusive, not a defect, so it gets the muted pill instead of the
  // alarm red `.bad` a real regression gets (#410).
  const verdictClass =
    page.verdict === "pass" ? "ok" : page.verdict === "failed" ? "inconclusive" : "warn";
  const verdictLabel =
    page.verdict === "pass"
      ? page.engine
        ? "IDENTICAL"
        : "OK"
      : page.verdict === "failed"
        ? "INCONCLUSIVE"
        : "DIFFS";
  const rows = visualRows(page);
  const sectionsMissing = page.sectionsOnlyInProd.length;
  const maxSev = rows.reduce<Severity | "">(
    (best, r) => (best === "" || SEV_ORDER[r.severity] < SEV_ORDER[best] ? r.severity : best),
    "",
  );

  const headerBadges: string[] = [];
  headerBadges.push(`<span class="vd-badge ${verdictClass}">${verdictLabel}</span>`);
  if (rows.length > 0)
    headerBadges.push(
      `<span class="vd-badge info">${rows.length} ${page.engine ? "region" : "diff"}(s)</span>`,
    );
  if (sectionsMissing > 0)
    headerBadges.push(`<span class="vd-badge bad">${sectionsMissing} missing section(s)</span>`);
  if (maxSev) headerBadges.push(`<span class="vd-badge sev-${maxSev}">${maxSev}</span>`);
  // A pixel count next to INCONCLUSIVE argues with the verdict — nothing was
  // compared, so there is no number to show.
  if (page.verdict !== "failed") {
    headerBadges.push(
      page.diffPixels != null
        ? `<span class="vd-badge dim">${page.diffPixels.toLocaleString("en-US")} px differ</span>`
        : `<span class="vd-badge dim">${(page.pctDiff * 100).toFixed(2)}% pixels</span>`,
    );
  }
  if (page.maskedCoverage)
    headerBadges.push(
      `<span class="vd-badge dim" title="prod did not reproduce these pixels across two captures, so they were left out of the comparison">${(page.maskedCoverage * 100).toFixed(1)}% masked</span>`,
    );
  if (page.cachedAt)
    headerBadges.push(
      `<span class="vd-badge dim" title="reused from cross-run cache">cached</span>`,
    );

  const heatmapHtml = page.heatmapPath
    ? renderFig(relPath(runDir, page.heatmapPath), "diff", "vd-fig-heatmap", "DIFF (heatmap)")
    : `<figure class="vd-fig vd-fig-heatmap vd-fig-empty"><figcaption>DIFF</figcaption><div class="vd-empty-cell"><span class="icon">🗺️</span><span>${page.verdict === "failed" ? "not compared" : "no diff image"}</span></div></figure>`;

  const diffsList = rows
    .map(
      (r) => `
    <li class="vd-diff sev-${r.severity}">
      <span class="vd-diff-tags">
        <span class="tag sev-${r.severity}">${esc(r.severity)}</span>
        ${r.tags.map((t) => `<span class="tag tag-mono">${esc(t)}</span>`).join("")}
      </span>
      <span class="vd-diff-desc">${esc(r.text)}</span>
    </li>`,
    )
    .join("");

  const sectionsHtml =
    page.sectionsOnlyInProd.length > 0
      ? `<div class="vd-sections">
        <div class="vd-sections-title">Sections found in prod DOM but MISSING in cand:</div>
        <ul class="vd-sections-list">
          ${page.sectionsOnlyInProd.map((s) => `<li><code>${esc(s)}</code></li>`).join("")}
        </ul>
      </div>`
      : "";

  const errorHtml = page.llmError
    ? `<div class="vd-error">⚠️ LLM Vision returned an error: ${esc(page.llmError)}</div>`
    : page.verdict === "failed" && page.reason
      ? `<div class="vd-error">Not compared: ${esc(page.reason)}</div>`
      : "";

  // For pages with diffs, surface the exact CLI commands to drill in. This
  // shortens the "I see something off — how do I get more detail?" loop from
  // "remember the command name" to "click copy, paste, run".
  const showDeepDive = page.verdict !== "pass";
  const deepDiveId = `vd-cmd-${page.pageKey.replace(/[^a-zA-Z0-9]/g, "_")}`;
  const fixId = `vd-fix-${page.pageKey.replace(/[^a-zA-Z0-9]/g, "_")}`;
  const cmdCheck = buildVisualDeepDiveCommand(page);
  const cmdFix = buildVisualFixCommand(page);
  const deepDiveHtml = showDeepDive
    ? `<div class="vd-deepdive">
        <div class="vd-deepdive-title">${page.verdict === "failed" ? "This page was not compared." : "This page differs from prod."} For full details:</div>
        <div class="vd-deepdive-cmd">
          <div class="vd-deepdive-label">Re-run the heatmap on just this page (re-verify a fix):</div>
          <div class="vd-deepdive-row">
            <code class="vd-deepdive-code" id="${deepDiveId}">${esc(cmdCheck)}</code>
            <button class="copy-btn" data-copy-target="${deepDiveId}" type="button">copy</button>
          </div>
        </div>
        <div class="vd-deepdive-cmd">
          <div class="vd-deepdive-label">Deep investigation (HTML + screenshot + computed styles + heatmap + CSS source):</div>
          <div class="vd-deepdive-row">
            <code class="vd-deepdive-code" id="${fixId}">${esc(cmdFix)}</code>
            <button class="copy-btn" data-copy-target="${fixId}" type="button">copy</button>
          </div>
        </div>
      </div>`
    : "";

  const engineNote = page.engine
    ? "engine: heatmap"
    : `llm: ${page.llmCalled ? "called" : page.cachedAt ? "cached" : "skipped"}`;

  return `
  <details class="vd-page" data-vd-verdict="${esc(page.verdict)}" data-vd-viewport="${esc(page.viewport)}" ${openFirst ? "open" : ""}>
    <summary class="vd-page-header">
      <span class="vd-page-title">${esc(page.pageLabel)}</span>
      <span class="vd-page-badges">${headerBadges.join(" ")}</span>
    </summary>
    <div class="vd-page-body">
      <div class="vd-gallery">
        ${renderFig(relPath(runDir, page.prodScreenshotPath), "prod", "vd-fig-prod", "PROD (source of truth)")}
        ${renderFig(relPath(runDir, page.candScreenshotPath), "cand", "vd-fig-cand", "CAND")}
        ${heatmapHtml}
      </div>
      ${sectionsHtml}
      ${diffsList ? `<div class="vd-diffs-block"><div class="vd-diffs-title">${page.engine ? "Differing regions (element · property · px):" : "Visual differences (LLM Vision):"}</div><ul class="vd-diffs-list">${diffsList}</ul></div>` : ""}
      ${errorHtml}
      ${
        page.verdict === "pass" && rows.length === 0 && page.sectionsOnlyInProd.length === 0
          ? `<div class="vd-empty-msg">${page.engine ? "Pixel-identical to prod. ✅" : "No relevant differences detected on this page. ✅"}</div>`
          : ""
      }
      ${deepDiveHtml}
      <div class="vd-meta">
        <a href="${esc(page.prodUrl)}" target="_blank" rel="noreferrer">prod ↗</a>
        <a href="${esc(page.candUrl)}" target="_blank" rel="noreferrer">cand ↗</a>
        <span class="dim">viewport: ${esc(page.viewport)} · ${engineNote}</span>
      </div>
    </div>
  </details>`;
}

function renderSeoPanel(run: Run, runDir: string): string {
  const seo = run.seo;
  if (!seo) {
    return `
    <div class="card">
      <h2>SEO</h2>
      <div class="empty">SEO audit did not run in this run.</div>
    </div>`;
  }

  const robotsCard = renderSeoRobotsCard(seo.robotsTxt);
  const sitemapCard = renderSeoSitemapCard(seo.sitemap);
  const pagesCard = renderSeoPagesCard(seo.pages);
  const issuesCard = renderSeoIssuesCard(seo.issues, runDir);

  return `
  <div class="card">
    <h2>SEO <span class="hint-inline">robots, sitemap, meta tags, JSON-LD</span></h2>
    <div class="vd-summary">
      <span class="vd-badge total">${seo.pages.length} pages audited</span>
      <span class="vd-badge ${seo.issues.length === 0 ? "good" : "warn"}">${seo.issues.length} issue(s)</span>
      <span class="vd-badge ${seo.pagesWithIssues === 0 ? "good" : "warn"}">${seo.pagesWithIssues} affected page(s)</span>
    </div>
  </div>
  ${robotsCard}
  ${sitemapCard}
  ${pagesCard}
  ${issuesCard}`;
}

function renderSeoRobotsCard(robots: NonNullable<Run["seo"]>["robotsTxt"]): string {
  if (robots.notCompared) {
    return `
  <div class="card">
    <h2>robots.txt</h2>
    <p class="muted">Não comparado: <code>/robots.txt</code> está fora de <code>routes.json</code>.</p>
  </div>`;
  }
  const prodBadge = robots.prodPresent
    ? `<span class="vd-badge good">presente</span>`
    : `<span class="vd-badge bad">ausente</span>`;
  const candBadge = robots.candPresent
    ? `<span class="vd-badge good">presente</span>`
    : `<span class="vd-badge bad">ausente</span>`;

  const onlyProdSm = robots.prodSitemaps.filter((s) => !robots.candSitemaps.includes(s));
  const onlyCandSm = robots.candSitemaps.filter((s) => !robots.prodSitemaps.includes(s));

  return `
  <div class="card">
    <h2>robots.txt</h2>
    <table class="seo-kv">
      <tbody>
        <tr><th>prod</th><td>${prodBadge}</td></tr>
        <tr><th>cand</th><td>${candBadge}</td></tr>
        <tr><th>Sitemap(s) declarado(s)</th><td>prod: ${robots.prodSitemaps.length} · cand: ${robots.candSitemaps.length}</td></tr>
        <tr><th>User-agent divergences</th><td>${robots.uaDiffCount}</td></tr>
      </tbody>
    </table>
    ${onlyProdSm.length > 0 ? `<div class="seo-sub">Sitemap(s) em prod e ausente(s) em cand: <code>${onlyProdSm.map(esc).join(", ")}</code></div>` : ""}
    ${onlyCandSm.length > 0 ? `<div class="seo-sub">Sitemap(s) only in cand: <code>${onlyCandSm.map(esc).join(", ")}</code></div>` : ""}
    ${
      robots.raw?.prod || robots.raw?.cand
        ? `<details class="seo-raw"><summary>View raw content (prod vs cand)</summary>
            <div class="seo-raw-pair">
              <div><div class="label">prod</div><pre>${esc(robots.raw?.prod ?? "—")}</pre></div>
              <div><div class="label">cand</div><pre>${esc(robots.raw?.cand ?? "—")}</pre></div>
            </div>
          </details>`
        : ""
    }
  </div>`;
}

function renderSeoSitemapCard(sitemap: NonNullable<Run["seo"]>["sitemap"]): string {
  const deltaClass =
    sitemap.countPct < -0.05
      ? "delta-bad"
      : sitemap.countPct > 0.05
        ? "delta-good"
        : "delta-neutral";
  const deltaText = `${sitemap.countDelta > 0 ? "+" : ""}${sitemap.countDelta} (${(sitemap.countPct * 100).toFixed(1)}%)`;
  return `
  <div class="card">
    <h2>sitemap.xml</h2>
    <table class="seo-kv">
      <tbody>
        <tr><th>prod</th><td>${sitemap.prodPresent ? `<span class="vd-badge good">presente · ${sitemap.prodCount} URLs</span>` : `<span class="vd-badge bad">ausente</span>`}</td></tr>
        <tr><th>cand</th><td>${sitemap.candPresent ? `<span class="vd-badge good">presente · ${sitemap.candCount} URLs</span>` : `<span class="vd-badge bad">ausente</span>`}</td></tr>
        <tr><th>Δ cand vs prod</th><td class="${deltaClass}">${deltaText}</td></tr>
      </tbody>
    </table>
    ${
      sitemap.waiting?.length
        ? `<div class="seo-sub">Missing in cand, waiting for pages not migrated yet (not counted now, counted in the final verification): ${sitemap.waiting.map((w) => `<code>${esc(w.page)}</code> ${w.urls}`).join(", ")}</div>`
        : ""
    }
    ${
      sitemap.onlyProdSample.length > 0
        ? `<div class="seo-sub">URLs em prod e ausentes em cand (amostra ${sitemap.onlyProdSample.length}):
            <ul class="seo-list">${sitemap.onlyProdSample.map((u) => `<li><code>${esc(u)}</code></li>`).join("")}</ul>
          </div>`
        : ""
    }
    ${
      sitemap.onlyCandSample.length > 0
        ? `<div class="seo-sub">URLs only in cand (sample ${sitemap.onlyCandSample.length}):
            <ul class="seo-list">${sitemap.onlyCandSample.map((u) => `<li><code>${esc(u)}</code></li>`).join("")}</ul>
          </div>`
        : ""
    }
  </div>`;
}

function renderSeoPagesCard(pages: SeoPageMeta[]): string {
  if (pages.length === 0) {
    return `<div class="card"><h2>Per-page meta tags</h2><div class="empty">No page pairs available for audit.</div></div>`;
  }
  const rows = pages
    .map((p) => {
      const sevBadge = p.maxSeverity
        ? `<span class="vd-badge sev-${p.maxSeverity}">${p.maxSeverity}</span>`
        : `<span class="vd-badge good">ok</span>`;
      return `
      <details class="seo-page-row ${p.issueCount > 0 ? "has-issues" : ""}" ${p.issueCount > 0 ? "open" : ""}>
        <summary class="seo-page-summary">
          <span class="seo-page-title">${esc(p.pageLabel)}</span>
          <span class="seo-page-badges">
            ${sevBadge}
            ${p.issueCount > 0 ? `<span class="vd-badge warn">${p.issueCount} issue(s)</span>` : ""}
          </span>
        </summary>
        <div class="seo-page-body">
          <table class="seo-meta">
            <thead><tr><th></th><th>prod</th><th>cand</th><th>match</th></tr></thead>
            <tbody>
              ${seoMetaRow("title", p.prodTitle, p.candTitle)}
              ${seoMetaRow("description", p.prodDescription, p.candDescription)}
              ${seoMetaRow("canonical", p.prodCanonical, p.candCanonical)}
              ${seoMetaRow("robots", p.prodRobots, p.candRobots)}
              ${seoMetaRow("X-Robots-Tag", p.prodXRobotsTag, p.candXRobotsTag)}
              ${seoMetaRow("json-ld types", p.prodJsonLdTypes.join(", ") || null, p.candJsonLdTypes.join(", ") || null)}
            </tbody>
          </table>
        </div>
      </details>`;
    })
    .join("");
  return `
  <div class="card">
    <h2>Per-page meta tags</h2>
    <div class="hint">Direct comparison of title/description/canonical/robots/json-ld. Red rows differ between prod and cand.</div>
    ${rows}
  </div>`;
}

function seoMetaRow(label: string, prod: string | null, cand: string | null): string {
  const equal = (prod ?? "") === (cand ?? "");
  const cls = equal ? "match-yes" : "match-no";
  return `
    <tr class="${cls}">
      <th>${esc(label)}</th>
      <td>${prod ? `<code>${esc(prod)}</code>` : `<span class="dim">—</span>`}</td>
      <td>${cand ? `<code>${esc(cand)}</code>` : `<span class="dim">—</span>`}</td>
      <td>${equal ? "✓" : "✗"}</td>
    </tr>`;
}

function renderSeoIssuesCard(issues: Issue[], runDir: string): string {
  if (issues.length === 0) {
    return `<div class="card"><h2>SEO issues</h2><div class="empty">No SEO issues detected 🎉</div></div>`;
  }
  return `
  <div class="card">
    <h2>Issues de SEO (${issues.length})</h2>
    ${issues.map((i) => renderIssue(i, runDir)).join("")}
  </div>`;
}

interface NavEntry {
  tab: string;
  label: string;
  icon: string;
  count?: string | number;
  /** Hover text for the badge, when its number needs saying what it counts. */
  countTitle?: string;
}

function buildNav(run: Run): NavEntry[] {
  // Visual Diff used to hide without an LLM (#75). It is deterministic now —
  // the heatmap engine's output — so hiding it would hide the very evidence
  // the issues point at.
  const vd = run.visualDiff;
  const entries: NavEntry[] = [
    { tab: "summary", label: "Dashboard", icon: "🏠" },
    // Badges count what the verdict is about — pages that differ, live findings — and put the
    // not-judged ones (pages not compared, inconclusive findings) after a "+", the same split the
    // dashboard tiles make. Counting everything made "Issues 172" of a run with 68 live findings.
    {
      tab: "visualdiff",
      label: "Visual Diff",
      icon: "🖼",
      count: vd
        ? `${vd.pagesWithDiffs}${vd.pagesFailed > 0 ? ` · +${vd.pagesFailed}` : ""}`
        : undefined,
      countTitle: "pages with differences · +pages not compared",
    },
    {
      tab: "seo",
      label: "SEO",
      icon: "🔍",
      count: run.seo ? liveBadge(run.seo.issues) : undefined,
      countTitle: "live findings · +not judged (inconclusive)",
    },
    {
      tab: "issues",
      label: "Issues",
      icon: "⚠",
      count: liveBadge(run.issues),
      countTitle: "live findings · +not judged (inconclusive)",
    },
    { tab: "vitals", label: "Vitals", icon: "📊" },
    { tab: "cache", label: "Cache", icon: "💾" },
    { tab: "checks", label: "Checks", icon: "✓", count: run.checks.length },
    { tab: "pages", label: "Pages", icon: "📄" },
    { tab: "console", label: "Console", icon: "🔧" },
    { tab: "network", label: "Network", icon: "🌐" },
  ];
  // Diff tab only when a baseline is loaded — otherwise the panel just
  // shows an empty state that looks like a bug. Use --baseline <name> on
  // `parity run` to enable. Issue #68.
  if (run.baseline) {
    entries.push({ tab: "diff", label: "Diff", icon: "📈" });
  }
  return entries;
}

/** `parityDir`: the run's migration folder (`--plan-dir`); its recorded stacks reach the prompts. */
export function renderHtmlReport(run: Run, runDir: string, parityDir?: string): string {
  const nav = buildNav(run);
  return `<!DOCTYPE html>
<html lang="en" data-theme="dark">
<head>
  <meta charset="utf-8"/>
  <title>parity — ${esc(run.id)}</title>
  <meta name="viewport" content="width=device-width,initial-scale=1"/>
  ${evidenceMeta(runDir)}
  <script>${THEME_BOOT}</script>
  <link rel="stylesheet" href="https://api.fontshare.com/v2/css?f[]=switzer@400,500,600,700&display=swap"/>
  <style>${REPORT_CSS}</style>
</head>
<body>
  <div class="app">
    <aside class="app-sidebar">
      <div class="sidebar-brand">
        <strong>parity</strong>
        <small>${esc(run.id)}</small>
      </div>
      <nav class="sidebar-nav">
        ${nav
          .map(
            (n) => `<div class="nav-item" data-tab="${esc(n.tab)}">
          <span class="icon">${n.icon}</span>
          <span class="label">${esc(n.label)}</span>
          ${n.count != null ? `<span class="count"${n.countTitle ? ` title="${esc(n.countTitle)}"` : ""}>${esc(String(n.count))}</span>` : ""}
        </div>`,
          )
          .join("")}
      </nav>
      <div class="sidebar-footer">
        flows: ${esc(run.flows.join(", "))}<br/>
        viewports: ${esc(run.viewports.join(", "))}<br/>
        CEP: ${esc(run.cep)}
      </div>
    </aside>
    <header class="app-header">
      <div>
        <h1>Migration parity</h1>
        <div class="urls">
          <span class="url-prod"><a href="${esc(run.prodUrl)}" target="_blank" rel="noreferrer">${esc(run.prodUrl)}</a></span>
          <span class="url-cand"><a href="${esc(run.candUrl)}" target="_blank" rel="noreferrer">${esc(run.candUrl)}</a></span>
        </div>
      </div>
      <div class="header-actions">
        <button class="action-btn" id="theme-toggle">☀ Light</button>
        <button class="action-btn" id="help-btn">? Shortcuts</button>
      </div>
    </header>
    ${run.partial ? `<div style="background:#7c2d12;color:#fed7aa;padding:12px 24px;border-bottom:2px solid #ea580c;font-weight:600">⚠ Partial run — interrupted${run.partialReason ? ` (${esc(run.partialReason)})` : ""}. Verdict, top-issues, and some sections may be incomplete.</div>` : ""}
    ${renderPagePairs(run)}
    ${renderCaveats(run)}
    ${renderTimingsBar(run)}
    <main class="app-main">
      <section class="panel" data-panel="summary">
        ${tabHelp(TAB_HELP.summary)}
        ${renderDashboard(run)}
      </section>
      <section class="panel" data-panel="visualdiff">${tabHelp(TAB_HELP.visualdiff)}${renderVisualDiffPanel(run, runDir, parityDir)}</section>
      <section class="panel" data-panel="seo">
        ${tabHelp(TAB_HELP.seo)}
        ${renderSeoPanel(run, runDir)}
      </section>
      <section class="panel" data-panel="issues">
        ${tabHelp(TAB_HELP.issues)}
        ${renderIssuesPanel(run, runDir)}
      </section>
      <section class="panel" data-panel="vitals">
        ${tabHelp(TAB_HELP.vitals)}
        ${renderVitalsPanel(run)}
      </section>
      <section class="panel" data-panel="cache">
        ${tabHelp(TAB_HELP.cache)}
        ${renderCachePanel(run)}
      </section>
      <section class="panel" data-panel="checks">
        ${tabHelp(TAB_HELP.checks)}
        ${renderChecksTable(run)}
      </section>
      <section class="panel" data-panel="pages">
        ${tabHelp(TAB_HELP.pages)}
        ${renderPagesTable(run)}
      </section>
      <section class="panel" data-panel="console">
        ${tabHelp(TAB_HELP.console)}
        ${renderConsolePanel(run, runDir)}
      </section>
      <section class="panel" data-panel="network">
        ${tabHelp(TAB_HELP.network)}
        ${renderNetworkPanel(run)}
      </section>
      ${run.baseline ? `<section class="panel" data-panel="diff">${tabHelp(TAB_HELP.diff)}${renderDiffPanel(run, runDir)}</section>` : ""}
      ${run.checks
        .map(
          (c) =>
            `<section class="panel detail-panel" data-detail="${esc(c.name)}">${renderCheckDetailPanel(c, run, runDir)}</section>`,
        )
        .join("")}
    </main>
  </div>
  <div class="help-modal" id="help-modal">
    <div class="modal-inner">
      <h3>Keyboard shortcuts</h3>
      <table>
        <tbody>
          <tr><td><kbd>[</kbd> / <kbd>]</kbd></td><td>Navigate between tabs</td></tr>
          <tr><td><kbd>/</kbd></td><td>Focus the active tab's search field</td></tr>
          <tr><td><kbd>t</kbd></td><td>Toggle dark/light theme</td></tr>
          <tr><td><kbd>?</kbd></td><td>Show this panel</td></tr>
          <tr><td><kbd>Esc</kbd></td><td>Close</td></tr>
        </tbody>
      </table>
      <div style="margin-top:16px;text-align:right"><button class="action-btn" id="help-close">Close</button></div>
    </div>
  </div>
  <script>${REPORT_JS}</script>
</body>
</html>`;
}

/**
 * Compact bar chart showing where the wall-clock went per phase. Sits
 * under the header so it's the first thing the user sees — "the run took
 * 6m12s, and 4 of those were the checks phase" beats opening the JSON.
 */
function renderTimingsBar(run: Run): string {
  if (!run.timings || run.timings.phases.length === 0) return "";
  const total = run.timings.totalMs;
  const max = Math.max(...run.timings.phases.map((p) => p.durationMs));
  const fmtMs = (ms: number): string => {
    const s = Math.floor(ms / 1000);
    if (s < 60) return `${s}s`;
    return `${Math.floor(s / 60)}m${(s % 60).toString().padStart(2, "0")}s`;
  };
  const rows = run.timings.phases
    .map((p) => {
      const pctOfMax = max > 0 ? (p.durationMs / max) * 100 : 0;
      const pctOfTotal = total > 0 ? Math.round((p.durationMs / total) * 100) : 0;
      return `<div style="display:flex;align-items:center;gap:8px;font-size:12px">
        <span style="width:120px;color:#94a3b8">${esc(p.phase)}</span>
        <span style="width:55px;text-align:right;font-variant-numeric:tabular-nums">${fmtMs(p.durationMs)}</span>
        <span style="flex:1;background:#1e293b;border-radius:2px;height:8px;overflow:hidden">
          <span style="display:block;height:100%;width:${pctOfMax.toFixed(1)}%;background:#3b82f6"></span>
        </span>
        <span style="width:32px;text-align:right;color:#64748b">${pctOfTotal}%</span>
      </div>`;
    })
    .join("");
  return `<div style="background:#0f172a;border-bottom:1px solid #1e293b;padding:12px 24px">
    <div style="display:flex;align-items:baseline;gap:12px;margin-bottom:8px">
      <span style="font-weight:600;color:#e2e8f0">⏱ Run took ${fmtMs(total)}</span>
      <span style="color:#64748b;font-size:12px">per-phase breakdown</span>
    </div>
    <div style="display:flex;flex-direction:column;gap:4px">${rows}</div>
  </div>`;
}

/**
 * Run caveats, immediately under the header — the conditions that make the score below less
 * comparable than it looks. Deliberately above the fold rather than a footnote: a reader who sees
 * a number and not its limits will quote the number. Issue #292.
 */
function renderPagePairs(run: Run): string {
  const rows = run.pagePairs ?? [];
  if (rows.length === 0) return "";
  const bad = rows.filter((r) => !r.match).length;
  const cell = (u: string | null) => (u ? esc(u) : "<i>not measured</i>");
  const body = rows
    .map(
      (r) =>
        `<tr style="color:${r.match ? "inherit" : "#fca5a5"}"><td>${r.match ? "✔" : "✖"}</td><td>${esc(r.viewport)}</td><td>${esc(r.requested.prod)}</td><td>${esc(r.requested.cand)}</td><td>${cell(r.measured.prod)}</td><td>${cell(r.measured.cand)}</td></tr>`,
    )
    .join("");
  return `<div style="background:${bad ? "#450a0a" : "#1c1917"};color:#e7e5e4;padding:12px 24px;border-bottom:1px solid #44403c;font-size:13px">
    <div style="font-weight:600;margin-bottom:4px">${
      bad
        ? `✖ ${bad}/${rows.length} requested page pair(s) were not measured as requested — the results below describe other pages`
        : `Page pairs — all ${rows.length} measured as requested`
    }</div>
    <table style="border-collapse:collapse;width:100%"><thead><tr style="text-align:left;opacity:.7"><th></th><th>viewport</th><th>requested prod</th><th>requested cand</th><th>measured prod</th><th>measured cand</th></tr></thead><tbody>${body}</tbody></table>
  </div>`;
}

function renderCaveats(run: Run): string {
  const caveats = run.caveats ?? [];
  if (caveats.length === 0) return "";
  const rows = caveats
    .map((c) => {
      const warn = c.level === "warn";
      return `<li style="margin:4px 0"><b style="color:${warn ? "#fca5a5" : "#93c5fd"}">${
        warn ? "⚠" : "ℹ"
      } ${esc(c.summary)}</b> <span style="opacity:.85">— ${esc(c.detail)}</span></li>`;
    })
    .join("");
  return `<div style="background:#1c1917;color:#e7e5e4;padding:12px 24px;border-bottom:1px solid #44403c;font-size:13px">
    <div style="font-weight:600;margin-bottom:4px">Como ler este run</div>
    <ul style="margin:0;padding-left:18px;list-style:none">${rows}</ul>
  </div>`;
}
