import type { CheckResult, Issue, StepCapture } from "../types/schema.ts";
import { type ProbeDetail, isProbeDetail } from "../engine/flows/sweep-probe.ts";
import type { CheckContext } from "./index.ts";

/** The flows whose steps carry a probe verdict in `detail`. */
const SWEEP_FLOWS = new Set(["account-area", "adversarial", "checkout"]);

/**
 * One check for every sweep probe. The probes write their verdict, severity and reproduction
 * into the step (`engine/flows/sweep-probe.ts`), so this check is a translation, not a judgement:
 * `bug` → Issue, `ok` → nothing, `inconclusive` → nothing filed but COUNTED, because "we could
 * not verify the checkout" has to reach the summary, and a sweep where every probe was
 * inconclusive must not read as a clean sweep (AGENTS.md: an empty result is not a pass).
 *
 * Single-site only by nature — a sweep has no prod to compare against.
 */
export function sweepFlows(ctx: CheckContext): CheckResult {
  const start = Date.now();
  const flows = [...ctx.prodFlows, ...ctx.candFlows].filter((f) => SWEEP_FLOWS.has(f.flow));
  if (flows.length === 0) {
    return {
      name: "sweep-flows",
      status: "skipped",
      severity: "high",
      durationMs: Date.now() - start,
      summary: "nenhum flow de sweep no escopo do run",
      issues: [],
    };
  }

  const issues: Issue[] = [];
  let probes = 0;
  let inconclusive = 0;
  const unverified: string[] = [];
  for (const flow of flows) {
    for (const step of flow.steps ?? []) {
      if (!isProbeDetail(step.detail)) continue;
      probes += 1;
      const d = step.detail;
      if (d.verdict === "inconclusive") {
        inconclusive += 1;
        unverified.push(`${flow.flow}/${step.name}`);
        continue;
      }
      if (d.verdict !== "bug") continue;
      issues.push(issueFromProbe(flow.flow, step, d, flow.videoPaths ?? []));
    }
  }

  const status: CheckResult["status"] = issues.some(
    (i) => i.severity === "critical" || i.severity === "high",
  )
    ? "fail"
    : issues.length > 0
      ? "warn"
      : probes > 0 && inconclusive === probes
        ? "warn" // nothing verified is not a pass — the summary says why
        : "pass";

  return {
    name: "sweep-flows",
    status,
    severity: "high",
    durationMs: Date.now() - start,
    summary: `${probes} sonda(s): ${issues.length} bug(s), ${inconclusive} não verificada(s)${
      unverified.length ? ` — ${unverified.join(", ")}` : ""
    }`,
    issues,
  };
}

function issueFromProbe(
  flow: string,
  step: StepCapture,
  d: ProbeDetail,
  videoPaths: string[],
): Issue {
  const page = step.url ? safePath(step.url) : undefined;
  const lines: string[] = [];
  if (d.expected) lines.push(`Esperado: ${d.expected}`);
  if (d.actual) lines.push(`Obtido: ${d.actual}`);
  if (d.pageErrors?.length)
    lines.push(`Erros de runtime:\n${d.pageErrors.map((e) => `  - ${e}`).join("\n")}`);
  return {
    // Viewport-free id: the same probe failing on mobile and desktop is one bug, and the id is
    // what `recurring` is matched on across months.
    id: `sweep:${flow}:${step.name}${page ? `:${page}` : ""}`,
    severity: d.severity ?? "medium",
    category: "functional",
    page,
    check: "sweep-flows",
    summary: `[${step.viewport}] ${step.note ?? step.actionDescription ?? step.name}`,
    details: lines.length ? lines.join("\n") : undefined,
    evidence: [
      ...(step.screenshotPath
        ? [{ kind: "screenshot" as const, path: step.screenshotPath, label: step.name }]
        : []),
      // The whole flow's recording: the probe's moment is in there, with the motion around it.
      ...videoPaths.map((path) => ({ kind: "video" as const, path, label: `${flow} recording` })),
    ],
    reproduction: d.reproduction?.map((r, i) => `${i + 1}. ${r}`).join("\n"),
    suggestedFix: d.suggestedFix,
  };
}

function safePath(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname + u.search;
  } catch {
    return url;
  }
}
