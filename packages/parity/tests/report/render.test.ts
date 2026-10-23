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
        // The hero reads "Critical" off live findings, not verdict.critical (which also counts
        // inconclusive ones) — so the criticals it names have to be in the run.
        issues: Array.from({ length: 3 }, (_, n) =>
          makeIssue({ id: `c${n}`, severity: "critical" }),
        ),
      }),
      "/tmp/run",
    );
    expect(html).toContain("42");
    expect(html).toMatch(/>Critical</);
    expect(html).toContain("3 blocking issues (3 critical)");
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
    expect(html).toContain("but cache-coverage holds the score at 79");
    expect(html).toContain("held at 79 by cache-coverage");
  });

  it("a FAIL that doesn't cap: the score is the formula and the failing checks sit next to it", () => {
    const issues = [makeIssue({ id: "h", check: "web-vitals-mobile", severity: "high" })];
    const checks = [
      makeCheck({ name: "web-vitals-mobile", status: "fail", issues, data: { pairs: 20 } }),
    ];
    const moduleVerdicts = computeModuleVerdicts(checks, issues);
    const verdict = computeCompositeVerdict(moduleVerdicts, checks, issues);
    expect(verdict.score).toBeGreaterThan(79);
    const html = renderHtmlReport(makeRun({ checks, moduleVerdicts, verdict }), "/tmp/run");
    expect(html).toContain(`Why ${verdict.score}?`);
    expect(html).toContain(`${verdict.score} · FAIL</strong> — status from web-vitals-mobile.`);
    expect(html).toContain("Not capped at 79");
    expect(html).not.toContain("Capped at 79");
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

describe("renderHtmlReport — dashboard tiles", () => {
  /** The tile's value + meta, asserted to exist first — a missing tile must fail, not pass vacuously. */
  function tile(html: string, label: string): { value: string; meta: string; state: string } {
    const m = html.match(
      new RegExp(
        `class="tile state-(\\w+)"[^>]*>\\s*<div class="tile-icon">[^<]*</div>\\s*<div class="tile-label">${label}</div>\\s*<div class="tile-value">([^<]*)</div>\\s*<div class="tile-meta">([^<]*)</div>`,
      ),
    );
    expect(m, `${label} tile rendered`).not.toBeNull();
    return { state: m![1]!, value: m![2]!, meta: m![3]! };
  }

  const STEPS = [
    "visit-home",
    "navigate-plp",
    "enter-pdp",
    "select-variant",
    "shipping-calc-pdp",
    "add-to-cart",
    "open-minicart",
    "shipping-calc-cart",
    "go-checkout",
  ];
  const SKIPPED = new Set(["shipping-calc-pdp", "shipping-calc-cart"]);
  function journeyCapture(
    side: "prod" | "cand",
    viewport: "desktop" | "mobile",
    status: (name: string) => "ok" | "skipped" | "failed" = (n) =>
      SKIPPED.has(n) ? "skipped" : "ok",
  ): Run["flowCaptures"][number] {
    return {
      flow: "purchase-journey",
      side,
      viewport,
      pages: [],
      totalDurationMs: 1,
      steps: STEPS.map((name, i) => ({
        step: i + 1,
        name,
        side,
        viewport,
        status: status(name),
        durationMs: 1,
        screenshotPath: "",
      })),
    };
  }
  const pjCheck = makeCheck({ name: "purchase-journey-flow", data: { failedSteps: 0 } });
  const render = (over: Partial<Run>) => renderHtmlReport(makeRun(over), "/tmp/run");

  it("journey: four captures at 7/9 that all reach checkout read 7/9, not 1/9", () => {
    const flowCaptures = (["prod", "cand"] as const).flatMap((s) =>
      (["desktop", "mobile"] as const).map((v) => journeyCapture(s, v)),
    );
    const t = tile(render({ checks: [pjCheck], flowCaptures }), "Journey");
    expect(t.value).toBe("7/9");
    expect(t.meta).toBe(
      "both sides reached checkout · 2 skipped on both (shipping-calc-pdp, shipping-calc-cart)",
    );
    expect(t.state).toBe("pass");
  });

  it("journey: a side that stops short is named per side and fails the tile", () => {
    const stuck = (n: string) =>
      n === "go-checkout" || n === "open-minicart" || SKIPPED.has(n) ? "skipped" : "ok";
    const flowCaptures = [
      journeyCapture("prod", "desktop"),
      journeyCapture("prod", "mobile"),
      journeyCapture("cand", "desktop", stuck),
      journeyCapture("cand", "mobile"),
    ];
    const t = tile(render({ checks: [pjCheck], flowCaptures }), "Journey");
    expect(t.value).toBe("prod 7 · cand 5/9");
    expect(t.meta).toContain("prod reached checkout · cand did not reach checkout");
    expect(t.meta).toContain("skipped — prod: shipping-calc-pdp, shipping-calc-cart; cand:");
    expect(t.state).toBe("fail");
  });

  it("journey: nothing captured is not 'completed in both'", () => {
    const t = tile(render({ checks: [pjCheck] }), "Journey");
    expect(t.value).toBe("—");
    expect(t.meta).toBe("no journey captured");
    expect(t.state).toBe("warn");
  });

  function withFindings(
    name: string,
    live: Issue[],
    inconclusive: number,
    status: CheckResult["status"],
  ) {
    const issues = [
      ...live,
      ...Array.from({ length: inconclusive }, (_, n) =>
        makeIssue({ id: `inc-${n}`, check: name, severity: "high", inconclusive: true }),
      ),
    ];
    return { checks: [makeCheck({ name, status, issues })] };
  }

  it("SEO counts live findings and shows the inconclusive ones apart", () => {
    const live = Array.from({ length: 4 }, (_, n) =>
      makeIssue({ id: `seo-${n}`, check: "seo-deep-audit", severity: "medium" }),
    );
    const t = tile(render(withFindings("seo-deep-audit", live, 44, "warn")), "SEO");
    expect(t.value).toBe("4");
    expect(t.meta).toBe("4 issue(s) · +44 not judged (inconclusive)");
    expect(t.state).toBe("warn");
  });

  it("SEO with only inconclusive findings is 0, not judged — neither a count of 44 nor a pass", () => {
    const t = tile(render(withFindings("seo-deep-audit", [], 44, "warn")), "SEO");
    expect(t.value).toBe("0");
    expect(t.meta).toBe("0 issue(s) · +44 not judged (inconclusive)");
    expect(t.state).toBe("info");
  });

  it("console counts live errors only; accepted ones are named, not counted", () => {
    const check = "console-errors-baseline";
    const live = [
      makeIssue({ id: "e1", check, severity: "high" }),
      makeIssue({ id: "e2", check, severity: "high" }),
      makeIssue({ id: "e3", check, severity: "high", accepted: { note: "decided" } }),
    ];
    const t = tile(render(withFindings(check, live, 7, "fail")), "Console");
    expect(t.value).toBe("2");
    expect(t.meta).toBe("2 new error(s) in cand · +7 not judged (inconclusive) · 1 accepted");
    expect(t.state).toBe("fail");
  });
});

describe("renderHtmlReport — dashboard counts agree", () => {
  /**
   * The oficina shape: the heatmap matched every page, the visual module's score comes from
   * cookie/CEP CLS findings, and most SEO findings are inconclusive. Every number on the
   * dashboard has to count the same thing — live findings — or the reader gets "visual 63"
   * next to "10/10", "SEO 50" next to a tile of 6, "Critical" over zero critical findings.
   */
  function oficinaLike(): Run {
    const iss = (check: string, n: number, over: Partial<Issue> = {}) =>
      Array.from({ length: n }, (_, k) =>
        makeIssue({ id: `${check}-${over.inconclusive ? "inc" : "live"}-${k}`, check, ...over }),
      );
    const byCheck: Record<string, Issue[]> = {
      "visual-regression-keyframes": [],
      "cookie-cep-modal-cls": iss("cookie-cep-modal-cls", 2, { severity: "high" }),
      "seo-deep-audit": [
        ...iss("seo-deep-audit", 6, { severity: "medium" }),
        ...iss("seo-deep-audit", 44, { severity: "low", inconclusive: true }),
      ],
      "picture-missing-dims": iss("picture-missing-dims", 19, { severity: "medium" }),
      "console-errors-baseline": [
        ...iss("console-errors-baseline", 3, { severity: "high" }),
        // An inconclusive critical: counted by verdict.critical, but nobody judged it.
        ...iss("console-errors-baseline", 1, { severity: "critical", inconclusive: true }),
        makeIssue({
          id: "acc",
          check: "console-errors-baseline",
          severity: "high",
          accepted: { note: "decided" },
        }),
      ],
    };
    const checks = Object.entries(byCheck).map(([name, issues]) =>
      makeCheck({ name, status: issues.length > 0 ? "fail" : "pass", issues }),
    );
    const issues = checks.flatMap((c) => c.issues);
    const moduleVerdicts = computeModuleVerdicts(checks, issues);
    const visualDiff = {
      pagesChecked: 10,
      pagesWithDiffs: 0,
      pagesPassed: 10,
      pagesFailed: 0,
      llmCallsUsed: 0,
      parityOk: true,
      pagesFromCache: 0,
      results: [],
    } satisfies VisualDiffSummary;
    return makeRun({
      checks,
      issues,
      moduleVerdicts,
      verdict: computeCompositeVerdict(moduleVerdicts, checks, issues),
      visualDiff,
      seo: {
        pages: [],
        robotsTxt: {
          prodPresent: true,
          candPresent: true,
          prodSitemaps: [],
          candSitemaps: [],
          uaDiffCount: 0,
        },
        sitemap: {
          prodPresent: true,
          candPresent: true,
          prodCount: 1,
          candCount: 1,
          countDelta: 0,
          countPct: 0,
          onlyProdSample: [],
          onlyCandSample: [],
        },
        issues: byCheck["seo-deep-audit"]!,
        pagesWithIssues: 0,
      } satisfies SeoSummary,
    });
  }

  const badge = (html: string, tab: string) => {
    const m = html.match(
      new RegExp(`data-tab="${tab}">[\\s\\S]*?<span class="count"[^>]*>([^<]*)</span>`),
    );
    expect(m, `${tab} badge rendered`).not.toBeNull();
    return m![1]!;
  };

  it("tile, sidebar badge and breakdown count the same live findings", () => {
    const run = oficinaLike();
    const html = renderHtmlReport(run, "/tmp/run");
    const rows = [...html.matchAll(/<div class="sb-weighed">([^<]*)<\/div>/g)].map((m) => m[1]!);
    // Floor: the breakdown has to have drawn module rows with findings, or the sum below
    // compares nothing and "agrees" vacuously.
    expect(rows.length).toBeGreaterThanOrEqual(1);
    const perCheck = rows
      .flatMap((r) => r.split(" · "))
      .filter((p) => !p.startsWith("visual parity"))
      .map((p) => Number(p.split(" ").at(-1)));
    expect(perCheck.length).toBeGreaterThanOrEqual(4);
    const live = run.issues.filter((i) => !i.inconclusive && !i.accepted).length;
    expect(live).toBe(30);
    expect(perCheck.reduce((a, b) => a + b, 0)).toBe(live);
    expect(badge(html, "issues")).toBe(`${live} · +45`);

    expect(badge(html, "seo")).toBe("6 · +44");
    expect(html).toMatch(/<div class="tile-label">SEO<\/div>\s*<div class="tile-value">6<\/div>/);
  });

  it("the visual row says the heatmap matched and what else weighed; the tile reads matches", () => {
    const html = renderHtmlReport(oficinaLike(), "/tmp/run");
    expect(html).toContain(
      '<div class="sb-weighed">visual parity 10/10 pages match · cookie-cep-modal-cls 2</div>',
    );
    expect(html).toMatch(/<div class="tile-label">Visual<\/div>\s*<div class="tile-value">10\/10</);
    expect(html).toContain("all pages identical · not pixel diffs: cookie-cep-modal-cls 2");
  });

  it("an inconclusive critical is neither 'Critical' nor blocking", () => {
    const run = oficinaLike();
    expect(run.verdict.critical).toBe(1);
    const html = renderHtmlReport(run, "/tmp/run");
    expect(html).not.toContain(">Critical<");
    expect(html).toContain(">Fail<");
    // 2 CLS highs + 3 console highs; the accepted high and the inconclusive critical are out.
    expect(html).toMatch(/<div class="verdict-sub">5 blocking issues\s*<\/div>/);
    // The status still fails on it (verdict rule), so "Why N?" names it — as unjudged.
    expect(html).toContain("console-errors-baseline, 1 critical, inconclusive or accepted.");
    expect(html).not.toContain("1 critical issue");
  });
});
