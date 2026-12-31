import { skillPart } from "../llm/skill.ts";
import { type Stack, stackParts } from "../llm/stacks.ts";
import { UNTRUSTED_DATA_RULE, wrapUntrusted } from "../llm/untrusted.ts";
import type { Issue, Run } from "../types/schema.ts";

const SEVERITY_ORDER: Record<Issue["severity"], number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

const SEVERITY_EMOJI: Record<Issue["severity"], string> = {
  critical: "🔴",
  high: "🟠",
  medium: "🟡",
  low: "⚪",
};

export interface BuildPromptOptions {
  /** Only include issues at or above this severity. Default: "low" (all). */
  minSeverity?: Issue["severity"];
  /** Cap number of issues. Default: 20. */
  limit?: number;
  /** The migration's stacks (`recordedStacks()`): what may be named as a cause. None: no stack is. */
  stacks?: Stack[];
}

export function buildLlmPrompt(run: Run, opts: BuildPromptOptions = {}): string {
  const minSev = opts.minSeverity ?? "low";
  const limit = opts.limit ?? 20;

  const baseIssues = run.topIssues.length > 0 ? run.topIssues : run.issues;
  const filtered = baseIssues
    .filter((i) => SEVERITY_ORDER[i.severity] <= SEVERITY_ORDER[minSev])
    .sort((a, b) => SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity])
    .slice(0, limit);

  return buildPromptInner(run, filtered, baseIssues.length, opts.stacks ?? []);
}

function buildPromptInner(run: Run, issues: Issue[], totalIssues: number, stacks: Stack[]): string {
  const v = run.verdict;
  const sections: string[] = [];

  sections.push(
    `# Migration Parity Report — ${run.id}

${skillPart("issues-prompt", "role", { prodUrl: run.prodUrl, candUrl: run.candUrl })}

The test ran flows \`${run.flows.join(", ")}\` in viewports \`${run.viewports.join(", ")}\` using CEP \`${run.cep}\`. Total duration: ${(run.durationMs / 1000).toFixed(1)}s.

## Verdict

- **Status:** ${v.status.toUpperCase()}
- **Parity score:** ${v.score}/100
- **Issues:** ${v.critical} critical · ${v.high} high · ${v.medium} medium · ${v.low} low
- **Checks:** ${v.checksRun} run (${v.checksPassed} pass · ${v.checksFailed} fail · ${v.checksSkipped} skipped)

${skillPart("issues-prompt", "goal")}

---

## Top ${issues.length} of ${totalIssues} issues (ranked by severity)
`,
  );

  if (issues.length === 0) {
    sections.push("\n_No issues at or above the requested severity._\n");
  } else {
    // Issue summaries and details quote the pages (titles, copy, console text), and this prompt is
    // pasted into an agent with no system prompt of ours — so the rule travels inside it (#771).
    sections.push(
      UNTRUSTED_DATA_RULE,
      "",
      wrapUntrusted(
        "issues",
        issues.map((issue, idx) => renderIssueBlock(idx + 1, issue)).join("\n"),
      ),
    );
  }

  sections.push(`
---

${skillPart("issues-prompt", "request")}
`);
  for (const part of stackParts("issues-prompt", stacks)) sections.push(`${part}\n`);

  return sections.join("\n");
}

function renderIssueBlock(idx: number, issue: Issue): string {
  const lines: string[] = [];
  const emoji = SEVERITY_EMOJI[issue.severity];
  lines.push(
    `### ${idx}. ${emoji} [${issue.severity.toUpperCase()}] ${issue.summary}`,
    "",
    `- **Category:** \`${issue.category}\`  ·  **Check:** \`${issue.check}\`${issue.page ? `  ·  **Page:** \`${humanKey(issue.page)}\`` : ""}`,
  );
  if (issue.details) {
    lines.push("", "**Details:**", "", "```", issue.details, "```");
  }
  if (issue.reproduction) {
    lines.push("", "**Reproduction:**", "", issue.reproduction);
  }
  if (issue.suggestedFix) {
    lines.push("", "**Suggested fix (preliminary):**", "", issue.suggestedFix);
  }
  if (issue.evidence && issue.evidence.length > 0) {
    const refs = issue.evidence
      .map((e) => `\`${e.path}\`${e.label ? ` (${e.label})` : ""}`)
      .join(", ");
    lines.push("", `**Evidence:** ${refs}`);
  }
  lines.push("", "");
  return lines.join("\n");
}

function humanKey(key: string): string {
  const parts = key.split("::");
  const path = parts[0] ?? key;
  const viewport = parts[1] ?? "";
  const niceName = path === "/" || path === "" ? "Home" : path;
  return viewport ? `${niceName} · ${viewport}` : niceName;
}
