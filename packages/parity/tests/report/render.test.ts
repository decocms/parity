import { describe, expect, it } from "vitest";
import { computeCompositeVerdict, computeModuleVerdicts } from "../../src/engine/verdict.ts";
import { renderHtmlReport } from "../../src/report/render.ts";
import type {
  CheckResult,
  Issue,
  Run,
  SeoSummary,
  VisualDiffSummary,
} from "../../src/types/schema.ts";
import { makeIssue, makeRun } from "../helpers/make-run.ts";

function makeCheck(over: Partial<CheckResult> = {}): CheckResult {
  return {
    name: "demo",
    status: "pass",
    severity: "high",
    durationMs: 100,
    summary: "ok",
    issues: [],
    ...over,
  };
}

describe("renderHtmlReport — structure", () => {
  it("returns a full HTML document with sidebar nav and panels", () => {
    const html = renderHtmlReport(makeRun(), "/tmp/run");
    expect(html).toMatch(/^<!DOCTYPE html>/);
    expect(html).toMatch(/<html lang="en"/);
    expect(html).toMatch(/<aside class="app-sidebar"/);
    expect(html).toMatch(/<main class="app-main"/);
    expect(html).toMatch(/<\/html>$/);
  });

  it("includes the always-visible navigation tabs", () => {
    const html = renderHtmlReport(makeRun(), "/tmp/run");
    // Default makeRun() has no baseline, so "diff" (Issue #68) is absent.
    // Visual Diff and Prompt are deterministic now — shown with or without an LLM.
    const tabs = [
      "summary",
      "visualdiff",
      "prompt",
      "seo",
      "issues",
      "vitals",
      "cache",
      "checks",
      "pages",
      "console",
      "network",
    ];
    for (const tab of tabs) {
      expect(html).toContain(`data-tab="${tab}"`);
      expect(html).toContain(`data-panel="${tab}"`);
    }
    // Side-by-side moved to `parity cockpit`; the report no longer carries it.
    expect(html).not.toContain('data-tab="sidebyside"');
    expect(html).not.toContain("__parity_sbs");
    expect(html).not.toContain('data-tab="diff"');
    expect(html).not.toContain('data-panel="diff"');
    expect(html).not.toContain("LLM disabled");
  });

  it("renders the health score from verdict", () => {
    const html = renderHtmlReport(
      makeRun({
        verdict: {
          status: "fail",
          score: 42,
          critical: 3,
          high: 1,
          medium: 0,
          low: 0,
          checksRun: 5,
          checksPassed: 1,
          checksFailed: 3,
          checksSkipped: 1,
        },
      }),
      "/tmp/run",
    );
    expect(html).toContain("42");
    expect(html).toMatch(/Critical/);
  });

  it("renders top issues with severity classes", () => {
    const issue: Issue = makeIssue({
      id: "x",
      severity: "critical",
      summary: "VERY-BAD-THING",
      details: "what happened",
    });
    const html = renderHtmlReport(makeRun({ topIssues: [issue], issues: [issue] }), "/tmp/run");
    expect(html).toContain("VERY-BAD-THING");
    expect(html).toContain("sev-critical");
  });

  it("renders Visual Diff tab content when run.visualDiff is present", () => {
    const visualDiff: VisualDiffSummary = {
      pagesChecked: 1,
      pagesWithDiffs: 1,
      pagesPassed: 0,
      pagesFailed: 0,
      llmCallsUsed: 1,
      parityOk: false,
      pagesFromCache: 0,
      results: [
        {
          pageKey: "/::mobile",
          pagePath: "/",
          pageLabel: "Home · mobile",
          viewport: "mobile",
          prodUrl: "https://prod/",
          candUrl: "https://cand/",
          prodScreenshotPath: "/tmp/run/screenshots/prod.png",
          candScreenshotPath: "/tmp/run/screenshots/cand.png",
          heatmapPath: "/tmp/run/screenshots/heat.png",
          pctDiff: 0.1,
          verdict: "diffs",
          prodSections: ["Hero"],
          candSections: [],
          sectionsOnlyInProd: ["Hero"],
          sectionsOnlyInCand: [],
          differences: [
            {
              type: "missing-component",
              region: "hero",
              severity: "critical",
              description: "missing",
            },
          ],
          llmCalled: true,
        },
      ],
    };
    const html = renderHtmlReport(makeRun({ visualDiff }), "/tmp/run");
    expect(html).toContain("Home · mobile");
    expect(html).toMatch(/missing/);
    expect(html).toContain("vd-gallery");
    // sections-only-in-prod block
    expect(html).toMatch(/MISSING in cand/);
  });

  it("renders SEO tab with cards when run.seo is present", () => {
    const seo: SeoSummary = {
      pages: [
        {
          pageKey: "/::mobile",
          pageLabel: "Home · mobile",
          prodTitle: "PT",
          candTitle: "CT",
          prodDescription: null,
          candDescription: null,
          prodCanonical: null,
          candCanonical: null,
          prodRobots: null,
          candRobots: null,
          prodXRobotsTag: null,
          candXRobotsTag: null,
          prodJsonLdTypes: [],
          candJsonLdTypes: [],
          maxSeverity: "high",
          issueCount: 1,
        },
      ],
      robotsTxt: {
        prodPresent: true,
        candPresent: false,
        prodSitemaps: ["https://x/s.xml"],
        candSitemaps: [],
        uaDiffCount: 0,
      },
      sitemap: {
        prodPresent: true,
        candPresent: false,
        prodCount: 100,
        candCount: 0,
        countDelta: -100,
        countPct: -1,
        onlyProdSample: ["https://x/a"],
        onlyCandSample: [],
      },
      issues: [
        makeIssue({ id: "seo:1", category: "seo", severity: "high", summary: "title diverges" }),
      ],
      pagesWithIssues: 1,
    };
    const html = renderHtmlReport(makeRun({ seo }), "/tmp/run");
    expect(html).toContain("robots.txt");
    expect(html).toContain("sitemap.xml");
    expect(html).toContain("title diverges");
  });

  it("renders the LLM prompt panel with copy button when LLM ran", () => {
    // The Prompt tab is now LLM-only (Issue #75) — it shows only when at
    // least one visualDiff result was produced by an actual LLM call.
    const html = renderHtmlReport(
      makeRun({
        visualDiff: {
          pagesChecked: 1,
          pagesWithDiffs: 0,
          pagesPassed: 1,
          pagesFailed: 0,
          llmCallsUsed: 1,
          parityOk: true,
          pagesFromCache: 0,
          results: [
            {
              pageKey: "/::mobile",
              pagePath: "/",
              pageLabel: "Home · mobile",
              viewport: "mobile",
              prodUrl: "https://prod/",
              candUrl: "https://cand/",
              prodScreenshotPath: "/tmp/run/p.png",
              candScreenshotPath: "/tmp/run/c.png",
              heatmapPath: undefined,
              pctDiff: 0,
              verdict: "pass",
              prodSections: [],
              candSections: [],
              sectionsOnlyInProd: [],
              sectionsOnlyInCand: [],
              differences: [],
              llmCalled: true,
            },
          ],
        },
      }),
      "/tmp/run",
    );
    expect(html).toContain("LLM prompt");
    expect(html).toMatch(/prompt-copy/);
    expect(html).toMatch(/prompt-download/);
    expect(html).toContain('data-tab="prompt"');
  });

  it("renders checks table from run.checks", () => {
    const html = renderHtmlReport(
      makeRun({
        checks: [
          makeCheck({ name: "x-check", status: "pass", summary: "all good" }),
          makeCheck({ name: "y-check", status: "fail", summary: "broken" }),
        ],
      }),
      "/tmp/run",
    );
    expect(html).toContain("x-check");
    expect(html).toContain("y-check");
    expect(html).toContain("all good");
    expect(html).toContain("broken");
  });

  it("says a run without a visual pass compared nothing — never an empty pass", () => {
    const html = renderHtmlReport(makeRun(), "/tmp/run");
    expect(html).toContain('data-panel="visualdiff"');
    expect(html).toContain("No visual comparison ran");
    expect(html).toContain("That is not a pass");
  });

  it("renders a heatmap page: prod | cand | diff and the element/property/px list", () => {
    const visualDiff: VisualDiffSummary = {
      pagesChecked: 2,
      pagesWithDiffs: 1,
      pagesPassed: 0,
      pagesFailed: 1,
      llmCallsUsed: 0,
      parityOk: false,
      pagesFromCache: 0,
      results: [
        {
          pageKey: "/::mobile",
          pagePath: "/",
          pageLabel: "Home · mobile",
          viewport: "mobile",
          prodUrl: "https://prod/",
          candUrl: "https://cand/",
          prodScreenshotPath: "/tmp/run/screenshots/prod.png",
          candScreenshotPath: "/tmp/run/screenshots/cand.png",
          heatmapPath: "/tmp/run/screenshots/heat.png",
          pctDiff: 0.002,
          verdict: "diffs",
          prodSections: [],
          candSections: [],
          sectionsOnlyInProd: [],
          sectionsOnlyInCand: [],
          differences: [],
          llmCalled: false,
          engine: "heatmap",
          diffPixels: 7200,
          findings: [
            {
              type: "offset",
              severity: "medium",
              summary: "BUTTON-MOVED rect.offsetY: 572px → 590px",
              hotspot: { x: 0, y: 572, width: 200, height: 58, pixelCount: 7200 },
            },
          ],
        },
        {
          pageKey: "/p::mobile",
          pagePath: "/p",
          pageLabel: "/p · mobile",
          viewport: "mobile",
          prodUrl: "https://prod/p",
          candUrl: "https://cand/p",
          prodScreenshotPath: "/tmp/run/screenshots/p-prod.png",
          candScreenshotPath: "/tmp/run/screenshots/p-cand.png",
          pctDiff: 0,
          verdict: "failed",
          prodSections: [],
          candSections: [],
          sectionsOnlyInProd: [],
          sectionsOnlyInCand: [],
          differences: [],
          llmCalled: false,
          engine: "heatmap",
          findings: [],
          reason: "DIMENSIONS-DIFFER",
        },
      ],
    };
    const html = renderHtmlReport(makeRun({ visualDiff }), "/tmp/run");
    expect(html).toContain("DIFF (heatmap)");
    expect(html).toContain("BUTTON-MOVED rect.offsetY: 572px → 590px");
    expect(html).toContain("7,200 px differ");
    expect(html).toContain("Not compared: DIMENSIONS-DIFFER");
    expect(html).toContain("parity heatmap --prod");
    expect(html).not.toContain("LLM Vision calls");
  });

  it("escapes HTML in user-supplied strings to prevent injection", () => {
    const html = renderHtmlReport(
      makeRun({
        issues: [
          makeIssue({
            id: "xss",
            summary: "<script>alert(1)</script>",
            details: "<img src=x onerror=alert(1)>",
          }),
        ],
        topIssues: [
          makeIssue({
            id: "xss",
            summary: "<script>alert(1)</script>",
            details: "<img src=x onerror=alert(1)>",
          }),
        ],
      }),
      "/tmp/run",
    );
    // Critical: the literal <script> tag should be escaped, not present as a real tag
    expect(html).not.toMatch(/<script>alert\(1\)<\/script>/);
    expect(html).toContain("&lt;script&gt;");
  });

  it("includes baseline delta panel when run.baseline is present", () => {
    const html = renderHtmlReport(
      makeRun({
        baseline: {
          name: "stable",
          delta: {
            resolved: [makeIssue({ id: "r1", summary: "resolved-issue" })],
            new: [makeIssue({ id: "n1", summary: "new-issue" })],
            regressions: [makeIssue({ id: "g1", summary: "regression-issue" })],
          },
        },
      }),
      "/tmp/run",
    );
    expect(html).toContain("stable");
    expect(html).toContain("new-issue");
    expect(html).toContain("regression-issue");
  });

  // Regression guard for Issue #67. If a future change adds Portuguese copy
  // to render.ts, the diacritic scan catches it; the deny-list catches
  // PT-BR strings that happen to have no accents. Keep both — diacritics
  // alone wouldn't have caught "Prompt para LLM" / "Copiar markdown".
  it("has no Portuguese-only diacritics in the rendered HTML", () => {
    const html = renderHtmlReport(makeRun(), "/tmp/run");
    const hits = html.match(/[áéíóúâêîôûãõçÁÉÍÓÚÂÊÎÔÛÃÕÇ]/g);
    expect(hits, `unexpected diacritics in report HTML: ${hits?.slice(0, 5).join(" ")}`).toBeNull();
  });

  it("has no untranslated PT-BR substrings in the rendered HTML", () => {
    const html = renderHtmlReport(makeRun(), "/tmp/run");
    const banned = [
      "Páginas",
      "Atalhos",
      "Copiar",
      "Fechar",
      "Coleta",
      "carregando",
      "Prompt para LLM",
      "Pronto pra",
    ];
    for (const word of banned) {
      expect(html, `unexpected PT-BR token "${word}" in report HTML`).not.toContain(word);
    }
  });
});

describe("renderHtmlReport — requested vs measured page pairs (#480)", () => {
  const row = (match: boolean, candMeasured: string | null) => ({
    viewport: "mobile" as const,
    requested: { prod: "/feminino", cand: "/feminino" },
    measured: { prod: "https://prod.example.com/feminino", cand: candMeasured },
    match,
  });

  it("shows the pair table above the dashboard and calls out a mismatch", () => {
    const html = renderHtmlReport(makeRun({ pagePairs: [row(false, null)] }), "/tmp");
    expect(html).toContain("1/1 requested page pair(s) were not measured as requested");
    expect(html).toContain("<i>not measured</i>");
    expect(html.indexOf("requested prod")).toBeLessThan(html.indexOf('data-panel="summary"'));
  });

  it("prints no score or raw score for accepted findings on an inconclusive run", () => {
    const run = makeRun({
      verdict: { ...makeRun().verdict, status: "inconclusive", score: 0 },
      pagePairs: [row(false, null)],
      acceptedFindings: { count: 2, stale: [] },
    });
    const html = renderHtmlReport(run, "/tmp");
    expect(html).toContain("2 accepted as-is");
    expect(html).toContain("no score: run inconclusive");
    expect(html).not.toMatch(/· raw \d/);
  });

  it("renders a quiet table when every pair matched, and nothing without --pages", () => {
    const ok = renderHtmlReport(
      makeRun({ pagePairs: [row(true, "https://cand.example.com/feminino/")] }),
      "/tmp",
    );
    expect(ok).toContain("all 1 measured as requested");
    expect(renderHtmlReport(makeRun(), "/tmp")).not.toContain("requested prod");
  });
});

describe("renderHtmlReport — score breakdown", () => {
  function cappedRun(over: Partial<Run> = {}): Run {
    const checks = [
      makeCheck({ name: "cache-coverage", status: "fail", data: { pairs: 1 } }),
      makeCheck({ name: "web-vitals-mobile", data: { pairs: 20 } }),
    ];
    const moduleVerdicts = computeModuleVerdicts(checks, []);
    return makeRun({
      checks,
      moduleVerdicts,
      verdict: computeCompositeVerdict(moduleVerdicts, checks, []),
      ...over,
    });
  }

  it("names the FAIL cap and the check that triggered it", () => {
    const html = renderHtmlReport(cappedRun(), "/tmp/run");
    expect(html).toContain("Why 79?");
    expect(html).toMatch(/Capped at 79: the modules average \d+/);
    expect(html).toContain("Triggered by cache-coverage");
    expect(html).toContain("held at 79 by FAIL: cache-coverage");
  });

  it("draws nothing when there are no module verdicts to explain the score with", () => {
    const html = renderHtmlReport(cappedRun({ moduleVerdicts: undefined }), "/tmp/run");
    expect(html).not.toContain("Why 79?");
  });

  it("puts visual parity on its own line, apart from the audits", () => {
    const visualDiff = {
      pagesChecked: 14,
      pagesWithDiffs: 1,
      pagesPassed: 13,
      pagesFailed: 0,
      llmCallsUsed: 1,
      parityOk: false,
      pagesFromCache: 0,
      results: [],
    } satisfies VisualDiffSummary;
    const html = renderHtmlReport(cappedRun({ visualDiff }), "/tmp/run");
    expect(html).toContain("Visual: 13 of 14 pages match prod");
  });
});

describe("report theme", () => {
  it("sets the theme in <head>, before the stylesheet, so a light reader sees no dark flash", () => {
    const html = renderHtmlReport(makeRun(), "/tmp/run");
    const head = html.slice(0, html.indexOf("</head>"));
    const boot = head.indexOf("parity-theme");
    expect(boot).toBeGreaterThan(-1);
    expect(boot).toBeLessThan(head.indexOf("<style>"));
    expect(head).toContain("prefers-color-scheme: light");
  });
});
