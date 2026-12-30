import type { CheckResult, FlowCapture, Issue, ParityRc } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { findFlow, isSingleSite } from "./lib/flow-pairing.ts";
import { STACK_CAUSES, provesDecoTanstack } from "./lib/stack-causes.ts";
import { SPA_NAVIGATION_STEP_LABELS as STEP_LABELS } from "./lib/step-names.ts";

/**
 * Step-by-step parity check for the `spa-navigation` flow (issue #54,
 * M2.5). Highest-value signal: a `verify-section-parity` failure means
 * the site drops CMS sections (site-globals, help buttons, nested
 * matched sections — issue #54's bugs 2.5/2.6/5) specifically when
 * navigated to client-side, invisible on a plain F5. Second signal:
 * hydration-classified console errors appearing during the SPA nav
 * itself (`navigate-via-spa`) — often the earlier, cheaper-to-catch
 * symptom of the same class of bug.
 *
 * Runs in both comparative (`parity run`) and single-site (`parity e2e`)
 * modes — a from-scratch migration target has no "prod" to diff against,
 * but "did sections drop after an in-app nav" is meaningful on its own.
 */
export function spaNavigationFlow(ctx: CheckContext): CheckResult {
  const start = Date.now();
  const issues: Issue[] = [];
  const single = isSingleSite(ctx.prodFlows, ctx.candFlows);

  const hasFlow =
    ctx.prodFlows.some((f) => f.flow === "spa-navigation") ||
    ctx.candFlows.some((f) => f.flow === "spa-navigation");
  if (!hasFlow) {
    return {
      name: "spa-navigation-flow",
      status: "skipped",
      severity: "critical",
      durationMs: Date.now() - start,
      summary: "spa-navigation flow não estava no escopo do run",
      issues: [],
    };
  }

  // The side under judgement per viewport, and how many of them had sections to compare.
  let judgedFlows = 0;
  let sectionsCompared = 0;

  for (const viewport of ctx.viewports) {
    const prodFlow = findFlow(ctx.prodFlows, "spa-navigation", viewport);
    const candFlow = findFlow(ctx.candFlows, "spa-navigation", viewport);

    const subject = single ? (prodFlow ?? candFlow) : candFlow;
    if (subject) judgedFlows++;
    const sectionStep = subject?.steps?.find((s) => s.name === "verify-section-parity");
    if (sectionStep && sectionStep.status !== "skipped") sectionsCompared++;

    if (single) {
      const flow = subject;
      if (!flow) continue;
      for (const step of flow.steps ?? []) {
        if (step.name === "verify-section-parity" && step.status === "failed") {
          issues.push(sectionParityIssue(viewport, step.side, step, ctx.rc, flow));
        }
        if (step.name === "navigate-via-spa" && step.status === "ok") {
          const hydrationCount = (step.detail?.hydrationErrorCount as number | undefined) ?? 0;
          if (hydrationCount > 0) {
            issues.push(hydrationDuringNavIssue(viewport, step.side, hydrationCount, step));
          }
        }
      }
      continue;
    }

    // Comparative mode
    const prodSteps = new Map((prodFlow?.steps ?? []).map((s) => [s.name, s]));
    const candSteps = new Map((candFlow?.steps ?? []).map((s) => [s.name, s]));

    const pSectionStep = prodSteps.get("verify-section-parity");
    const cSectionStep = candSteps.get("verify-section-parity");
    if (
      cSectionStep?.status === "failed" &&
      (pSectionStep === undefined || pSectionStep.status !== "failed")
    ) {
      issues.push(sectionParityIssue(viewport, "cand", cSectionStep, ctx.rc, candFlow));
    }

    const pNavStep = prodSteps.get("navigate-via-spa");
    const cNavStep = candSteps.get("navigate-via-spa");
    const cHydrationCount = (cNavStep?.detail?.hydrationErrorCount as number | undefined) ?? 0;
    const pHydrationCount = (pNavStep?.detail?.hydrationErrorCount as number | undefined) ?? 0;
    if (cNavStep?.status === "ok" && cHydrationCount > 0 && pHydrationCount === 0) {
      issues.push(hydrationDuringNavIssue(viewport, "cand", cHydrationCount, cNavStep));
    }
  }

  // Clean hydration alone does not carry a pass: only a stack that hydrates can log those errors, so
  // zero of them on a page with no section marker cannot be told from "nothing to log".
  if (issues.length === 0 && sectionsCompared === 0) {
    return {
      name: "spa-navigation-flow",
      status: "skipped",
      severity: "critical",
      durationMs: Date.now() - start,
      summary: "nothing compared: no SPA navigation reached a page with section markers",
      issues: [],
    };
  }

  const status: CheckResult["status"] = issues.some((i) => i.severity === "critical")
    ? "fail"
    : issues.length > 0
      ? "warn"
      : "pass";

  return {
    name: "spa-navigation-flow",
    status,
    severity: "critical",
    durationMs: Date.now() - start,
    summary: `${issues.length} issue(s) — mode: ${single ? "single-site" : "comparative"}${
      sectionsCompared < judgedFlows
        ? ` — sections compared in ${sectionsCompared} of ${judgedFlows} viewport(s)`
        : ""
    }`,
    issues,
  };
}

function sectionParityIssue(
  viewport: string,
  side: string,
  { note, screenshotPath }: { note?: string; screenshotPath?: string },
  rc: ParityRc,
  flow: FlowCapture | undefined,
): Issue {
  return {
    id: `spa-navigation:${viewport}:verify-section-parity:${side}`,
    severity: "critical",
    category: "functional",
    check: "spa-navigation-flow",
    summary: `[${viewport}/${side}] "${STEP_LABELS["verify-section-parity"]}" falhou: ${note ?? "sections desapareceram após navegação SPA"}`,
    details: `Sections presentes num F5 da mesma URL sumiram quando a página foi alcançada via navegação client-side (SPA).${
      provesDecoTanstack(rc, flow?.pages ?? []) ? ` ${STACK_CAUSES["spa-navigation:"]}` : ""
    }`,
    evidence: screenshotPath ? [{ kind: "screenshot", path: screenshotPath }] : [],
  };
}

function hydrationDuringNavIssue(
  viewport: string,
  side: string,
  count: number,
  step: { note?: string; screenshotPath?: string; detail?: Record<string, unknown> },
): Issue {
  const samples = (step.detail?.hydrationSamples as string[] | undefined) ?? [];
  return {
    id: `spa-navigation:${viewport}:navigate-via-spa:hydration:${side}`,
    severity: "high",
    category: "console",
    check: "spa-navigation-flow",
    summary: `[${viewport}/${side}] ${count} erro(s) de hidratação durante navegação SPA`,
    details: samples.length > 0 ? samples.join("\n") : undefined,
    evidence: step.screenshotPath ? [{ kind: "screenshot", path: step.screenshotPath }] : [],
  };
}
