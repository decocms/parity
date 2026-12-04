import { relative } from "node:path";
import { UNTRUSTED_DATA_RULE, wrapUntrusted } from "../llm/untrusted.ts";
import type { Run, Severity, VisualDiffPage } from "../types/schema.ts";
import { notComparedBreakdown } from "./visual-split.ts";

/**
 * The visual tab's "LLM prompt": the heatmap engine's findings, in the shape
 * `parity heatmap` reports them (`report/qa-comment.ts`) — one block per page ×
 * viewport, each differing region named by element, property and px, the diff
 * image beside it.
 *
 * The prompt hands an agent measurements, not impressions. Each line already
 * says what moved and by how much; the agent's job is to find the CSS that
 * produced it, not to look at two screenshots and guess what differs. Legacy
 * reports (LLM `differences`, no `findings`) still render, under their own label.
 */

const SEVERITY_ORDER: Record<Severity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

export interface BuildVisualPromptOptions {
  /** Only include pages at or above this severity. Default: "low" (all with any diff). */
  minSeverity?: Severity;
  /** Include pages that fully passed (no diffs). Default: false. */
  includePassed?: boolean;
}

function relPath(runDir: string, absPath: string | undefined): string {
  if (!absPath) return "";
  try {
    return relative(runDir, absPath);
  } catch {
    return absPath;
  }
}

function severities(page: VisualDiffPage): Severity[] {
  const own = page.findings
    ? page.findings.map((f) => f.severity)
    : page.differences.map((d) => d.severity);
  // Missing sections are treated as at least "high".
  return page.sectionsOnlyInProd.length > 0 ? [...own, "high"] : own;
}

/**
 * Worst severity on the page, or null when there is nothing to fix. An
 * inconclusive page has no severity but is still listed — "not compared" is
 * something the reader has to know, not a clean page.
 */
function pageMaxSeverity(page: VisualDiffPage): Severity | null {
  const sevs = severities(page);
  if (sevs.length === 0) return null;
  return sevs.reduce((best, s) => (SEVERITY_ORDER[s] < SEVERITY_ORDER[best] ? s : best));
}

export function buildVisualPrompt(
  run: Run,
  runDir: string,
  opts: BuildVisualPromptOptions = {},
): string {
  const minSev = opts.minSeverity ?? "low";
  const includePassed = opts.includePassed ?? false;
  const summary = run.visualDiff;

  const sections: string[] = [];
  sections.push(buildHeader(run, summary));

  if (!summary || summary.results.length === 0) {
    sections.push(
      "_No visual comparison ran in this run (visual-pages=0 or capture error). Nothing was compared — this is not a pass._",
    );
    return sections.join("\n");
  }

  const rank = (p: VisualDiffPage) => {
    const sev = pageMaxSeverity(p);
    return sev ? SEVERITY_ORDER[sev] : p.verdict === "failed" ? 4 : 99;
  };
  const pages = summary.results
    .filter((p) => {
      if (includePassed) return true;
      if (p.verdict === "failed") return true;
      const sev = pageMaxSeverity(p);
      return sev !== null && SEVERITY_ORDER[sev] <= SEVERITY_ORDER[minSev];
    })
    .sort((a, b) => rank(a) - rank(b));

  if (pages.length === 0) {
    sections.push(`_All ${summary.pagesChecked} compared pages are identical to prod._`);
    return sections.join("\n");
  }

  sections.push("", `## Pages to fix (${pages.length}/${summary.pagesChecked})`, "");
  // Findings name elements by the page's own selectors and text, and legacy `differences` are a
  // model's description of the page — page-derived either way, so framed as data (#771).
  sections.push(
    UNTRUSTED_DATA_RULE,
    "",
    wrapUntrusted("visual-findings", pages.map((page) => renderPageBlock(page, runDir)).join("\n")),
  );
  sections.push(buildInstructions());
  return sections.join("\n");
}

function buildHeader(run: Run, summary: Run["visualDiff"]): string {
  const lines: string[] = [
    `# Visual Diff Report — ${run.id}`,
    "",
    "Visual differences between two versions of a storefront, measured by the heatmap engine (`parity heatmap`): a zero-tolerance pixel diff of full-page screenshots, with the pixels prod cannot reproduce across two of its own captures masked out, and each differing region named from the box tree — element, property, px.",
    "",
    `- **prod (source of truth):** ${run.prodUrl}`,
    `- **cand (migrated):** ${run.candUrl}`,
    "",
    "Prod is always correct. Every difference in cand is a regression to fix, unless explicitly intentional in the migration.",
    "",
  ];
  if (summary) {
    lines.push(
      "## Summary",
      "",
      `- **Pages compared:** ${summary.pagesChecked}`,
      `- **Identical:** ${summary.pagesPassed}`,
      `- **With differences:** ${summary.pagesWithDiffs}`,
      `- **Not compared (inconclusive):** ${summary.pagesFailed}${notComparedBreakdown(summary)}`,
      "",
    );
  }
  return lines.join("\n");
}

function renderPageBlock(page: VisualDiffPage, runDir: string): string {
  const head =
    page.verdict === "failed"
      ? "not compared"
      : page.diffPixels != null
        ? `${page.diffPixels.toLocaleString("en-US")} differing pixels`
        : `${(page.pctDiff * 100).toFixed(2)}% pixel diff`;
  const lines: string[] = [`### ${page.pageLabel} — ${head}`, ""];
  if (page.reason) lines.push(page.reason, "");
  lines.push(
    `- prod: ${page.prodUrl} · \`${relPath(runDir, page.prodScreenshotPath)}\``,
    `- cand: ${page.candUrl} · \`${relPath(runDir, page.candScreenshotPath)}\``,
  );
  if (page.heatmapPath && page.verdict !== "failed") {
    lines.push(`- diff: \`${relPath(runDir, page.heatmapPath)}\``);
  }
  if (page.maskedCoverage) {
    lines.push(
      `- ${(page.maskedCoverage * 100).toFixed(1)}% of the frame excluded: prod does not reproduce those pixels`,
    );
  }
  lines.push("");

  if (page.findings && page.findings.length > 0) {
    for (const f of page.findings) lines.push(`- **${f.type}** (${f.severity}) — ${f.summary}`);
    lines.push("");
  } else if (!page.findings && page.differences.length > 0) {
    lines.push("**Visual differences identified by LLM Vision (legacy report):**", "");
    for (const d of page.differences) {
      lines.push(`- [${d.region} · ${d.type} · ${d.severity}] ${d.description}`);
    }
    lines.push("");
  }

  if (page.sectionsOnlyInProd.length > 0) {
    lines.push(
      "**Sections in prod's DOM but MISSING in cand (probably not yet migrated):**",
      ...page.sectionsOnlyInProd.map((s) => `- \`${s}\``),
      "",
    );
  }
  if (page.sectionsOnlyInCand.length > 0) {
    lines.push(
      "**Sections only in cand (new/extra, suspicious):**",
      ...page.sectionsOnlyInCand.map((s) => `- \`${s}\``),
      "",
    );
  }
  if (page.llmError) lines.push(`> LLM Vision returned an error: ${page.llmError}`, "");
  return lines.join("\n");
}

function buildInstructions(): string {
  return `
---

## What I need from you

Each finding above is a measurement: the element, the property that differs, and both values. Work from those, not from the screenshots.

1. **Fix the property.** \`rect.offsetY: 572px → 590px\` means something above that element is 18px taller in cand — find the first element on the page whose box differs and fix that; everything below it is the same shift. \`font-size\`, \`color\`, \`padding\`… name the longhand: find the rule that sets it in cand and match prod.
2. **\`unattributed\`** means the pixels differ but no box-tree delta explains them — check computed styles and the CSS source for the element under that region (\`parity section --all --selector <sel>\`).
3. **\`image-source\`** means both sides serve images from different hosts; recompression alone moves pixels, so that region cannot reach zero until both use the same provider. Say so instead of chasing it.
4. **Not compared** pages have no verdict. Re-run them (\`parity heatmap --prod <url> --cand <url>\`) before calling them clean.
5. **Missing sections** → usually not registered in \`registerSections()\` in \`src/setup.ts\`, or the CMS key does not resolve in cand.

Group findings that share a root cause (the same shift on several pages is one fix), and re-verify each fix with \`parity heatmap\` on the page it touched.

Important: **only change cand**. Prod is the source of truth — never ask to modify prod.
`;
}
