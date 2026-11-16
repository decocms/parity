import type { CheckResult, FlowCapture, Issue, StepCapture, Viewport } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { unitCounts } from "./lib/counts.ts";
import {
  PJ_CRITICAL_STEPS as CRITICAL_STEPS,
  PJ_STEP_LABELS as STEP_LABELS,
} from "./lib/step-names.ts";

export function purchaseJourneyFlow(ctx: CheckContext): CheckResult {
  const start = Date.now();
  const issues: Issue[] = [];
  let totalSteps = 0;
  let failedSteps = 0;
  let asymmetricSkips = 0;
  // Steps that reached `ok` on BOTH sides — the only ones that compared
  // anything. `totalSteps` counts every step name seen, including ones that
  // failed on both sides, which is how "18 step(s), 0 falha(s)" read as a pass
  // on a run where neither side ever got past add-to-cart.
  let comparedSteps = 0;
  // Audit counts (see lib/counts.ts), keyed `${viewport}:${step}`. Distinct from `comparedSteps`
  // above, which only counts ok/ok: a step that failed in cand while prod passed WAS judged — it
  // is a failed unit, not an absent one.
  const judgedUnits = new Set<string>();
  const unjudgedUnits = new Set<string>();

  // Was the purchase-journey flow even in scope for this run? If neither
  // side has any flow capture for it, the user didn't request it — skip
  // the check entirely instead of silently reporting "0 steps / pass",
  // which would let real checkout regressions slip through.
  const hasAnyPurchaseFlow =
    ctx.prodFlows.some((f) => f.flow === "purchase-journey") ||
    ctx.candFlows.some((f) => f.flow === "purchase-journey");
  if (!hasAnyPurchaseFlow) {
    return {
      name: "purchase-journey-flow",
      status: "skipped",
      severity: "critical",
      durationMs: Date.now() - start,
      summary: "purchase-journey não estava no escopo do run (sem captura de flow)",
      issues: [],
      data: { totalSteps: 0, failedSteps: 0, asymmetricSkips: 0, comparedSteps: 0 },
    };
  }

  // Single-site mode (`parity e2e`): there's no prod baseline to diff against,
  // so evaluate the journey on its own terms — a failed step, or a skipped
  // CRITICAL step (the flow couldn't get past checkout/add-to-cart/etc), is a
  // real problem regardless of any other site.
  //
  // We key this on prod being EMPTY, not the OR-based isSingleSite(): `e2e`
  // always populates the cand slot (side="cand"), so a prod-only capture
  // (prod present, cand empty) never means single-site — it means cand
  // crashed during a comparison run, which must stay a critical
  // "checkout indisponível" signal in the comparative path below.
  //
  // Use `candFlows.some(pj)` instead of `candFlows.length > 0` because
  // `candFlows` carries ALL flow captures (homepage, plp, pdp, …) — a
  // non-empty array doesn't guarantee a purchase-journey capture exists.
  // Without this guard, the loop falls into the comparative branch and
  // fires the spurious "prod não produziu captura" issue (issue #168).
  const single =
    ctx.prodFlows.length === 0 &&
    ctx.candFlows.some((f) => f.flow === "purchase-journey");

  // Pair flows by viewport
  for (const viewport of ctx.viewports) {
    const prodFlow = findFlow(ctx.prodFlows, viewport);
    const candFlow = findFlow(ctx.candFlows, viewport);

    if (single) {
      const flow = prodFlow ?? candFlow;
      if (!flow) continue;
      for (const step of flow.steps ?? []) {
        totalSteps++;
        const unit = `${viewport}:${step.name}`;
        // A non-critical skip (single-SKU variant, no CEP calculator) judged nothing.
        if (step.status === "skipped" && !CRITICAL_STEPS.has(step.name)) unjudgedUnits.add(unit);
        else judgedUnits.add(unit);
        const label = STEP_LABELS[step.name] ?? step.name;
        const isCritical = CRITICAL_STEPS.has(step.name);
        if (step.status === "failed") {
          failedSteps++;
          issues.push({
            id: `pj:${viewport}:${step.name}:failed`,
            severity: isCritical ? "critical" : "high",
            category: "functional",
            check: "purchase-journey-flow",
            summary: `[${viewport}] Step "${label}" falhou: ${step.note ?? "elemento não encontrado ou ação sem efeito"}`,
            evidence: step.screenshotPath
              ? [{ kind: "screenshot", path: step.screenshotPath }]
              : [],
          });
        } else if (step.status === "skipped" && isCritical) {
          // A skipped CRITICAL step means the journey couldn't proceed past a
          // must-work point (e.g. no PDP reachable → add-to-cart never ran).
          // Non-critical skips (single-SKU variant, no CEP calculator) are
          // legitimate and stay silent.
          asymmetricSkips++;
          issues.push({
            id: `pj:${viewport}:${step.name}:skipped`,
            severity: "critical",
            category: "functional",
            check: "purchase-journey-flow",
            summary: `[${viewport}] Step crítico "${label}" pulou (motivo: ${step.note ?? "elemento não encontrado"}) — jornada não completou`,
            evidence: step.screenshotPath
              ? [{ kind: "screenshot", path: step.screenshotPath }]
              : [],
          });
        }
      }
      continue;
    }

    if (!prodFlow || !candFlow) {
      // The flow was requested for the run (we just confirmed above), so a
      // missing side here is itself a critical signal — either prod never
      // produced steps (selectors broke against the source-of-truth) or
      // cand crashed before any step could run. Either way, "pass" is
      // dangerous.
      if (prodFlow && !candFlow) {
        issues.push({
          id: `pj:${viewport}:missing-cand-flow`,
          severity: "critical",
          category: "functional",
          check: "purchase-journey-flow",
          summary: `[${viewport}] cand não produziu captura da purchase-journey (prod produziu) — checkout indisponível ou cliente nunca hidratou`,
        });
      } else if (!prodFlow && candFlow) {
        issues.push({
          id: `pj:${viewport}:missing-prod-flow`,
          severity: "high",
          category: "functional",
          check: "purchase-journey-flow",
          summary: `[${viewport}] prod não produziu captura da purchase-journey — selectors podem estar desalinhados com a source-of-truth`,
        });
      } else {
        issues.push({
          id: `pj:${viewport}:no-flow-either-side`,
          severity: "critical",
          category: "functional",
          check: "purchase-journey-flow",
          summary: `[${viewport}] purchase-journey foi requisitada mas não há captura em prod nem cand — flow falhou completamente`,
        });
      }
      continue;
    }

    const prodSteps = indexBy(prodFlow.steps ?? [], (s) => s.name);
    const candSteps = indexBy(candFlow.steps ?? [], (s) => s.name);
    const allNames = new Set([...prodSteps.keys(), ...candSteps.keys()]);

    // A critical step neither side completed compared nothing: a symmetric
    // failure is not a regression, but it is not a pass either — the harness
    // (or both sites) stopped there and everything after it went unjudged.
    // Absent-on-both counts too: the flow returns early after a failed
    // add-to-cart, so open-minicart / go-checkout never even get a step.
    const uncompared = [...CRITICAL_STEPS].filter(
      (n) => prodSteps.get(n)?.status !== "ok" && candSteps.get(n)?.status !== "ok",
    );
    if (uncompared.length > 0 && allNames.size > 0) {
      const first = uncompared[0]!;
      const why = [prodSteps.get(first), candSteps.get(first)]
        .map(
          (s, i) =>
            `${i === 0 ? "prod" : "cand"}: ${s ? `${s.status}${s.note ? ` (${s.note.slice(0, 80)})` : ""}` : "não executou"}`,
        )
        .join("; ");
      issues.push({
        id: `pj:${viewport}:uncompared`,
        severity: "high",
        inconclusive: true,
        category: "functional",
        check: "purchase-journey-flow",
        summary: `[${viewport}] inconclusivo — nenhum dos lados completou ${uncompared.map((n) => `"${STEP_LABELS[n] ?? n}"`).join(", ")}; nada a partir daí foi comparado (${why})`,
        evidence: [prodSteps.get(first), candSteps.get(first)].flatMap((s, i) =>
          s?.screenshotPath
            ? [
                {
                  kind: "screenshot" as const,
                  path: s.screenshotPath,
                  label: i === 0 ? "prod" : "cand",
                },
              ]
            : [],
        ),
      });
    }

    for (const name of allNames) {
      totalSteps++;
      const p = prodSteps.get(name);
      const c = candSteps.get(name);
      const label = STEP_LABELS[name] ?? name;
      const unit = `${viewport}:${name}`;

      if (!p && c) continue; // step só em cand, ignore
      // prod is the baseline: a step it did not complete has nothing to compare against.
      if (p) (p.status === "ok" || !c ? judgedUnits : unjudgedUnits).add(unit);
      if (p && !c) {
        failedSteps++;
        issues.push({
          id: `pj:${viewport}:${name}:missing-cand`,
          severity: "critical",
          category: "functional",
          check: "purchase-journey-flow",
          summary: `[${viewport}] Step "${label}" não executou em cand (existe em prod)`,
          evidence: p.screenshotPath
            ? [{ kind: "screenshot", path: p.screenshotPath, label: "prod" }]
            : [],
        });
        continue;
      }
      if (!p || !c) continue;
      if (p.status === "ok" && c.status === "ok") comparedSteps++;

      // Both present — compare
      if (p.status === "ok" && c.status === "failed") {
        failedSteps++;
        issues.push({
          id: `pj:${viewport}:${name}:failed-cand`,
          severity: CRITICAL_STEPS.has(name) ? "critical" : "high",
          category: "functional",
          check: "purchase-journey-flow",
          summary: `[${viewport}] Step "${label}" falhou em cand mas passou em prod`,
          evidence: buildPairEvidence(p, c),
        });
      } else if (p.status === "ok" && c.status === "skipped") {
        asymmetricSkips++;
        issues.push({
          id: `pj:${viewport}:${name}:skipped-cand`,
          severity: CRITICAL_STEPS.has(name) ? "critical" : "high",
          category: "functional",
          check: "purchase-journey-flow",
          summary: `[${viewport}] Step "${label}" pulou em cand (motivo: ${c.note ?? "elemento não encontrado"}) mas executou em prod — provável regressão de UI`,
          evidence: buildPairEvidence(p, c),
        });
      } else if (p.status === "skipped" && c.status === "ok") {
        // Cand has something prod doesn't — neutral
      }
    }
  }

  // Captures existed but 0 steps were actually evaluated (selectors produced
  // empty step arrays on both sides, or the only steps were cand-only and
  // skipped at line 47). With no comparable steps the check can't claim
  // pass — the purchase-journey is effectively unverified.
  if (totalSteps === 0 && issues.length === 0) {
    issues.push({
      id: "pj:zero-steps-evaluated",
      severity: "critical",
      category: "functional",
      check: "purchase-journey-flow",
      summary:
        "purchase-journey rodou mas avaliou 0 step(s) — capturas existem mas estão vazias dos dois lados (selectors quebrados ou home não hidratou)",
    });
  }

  const status: CheckResult["status"] = issues.some((i) => i.severity === "critical")
    ? "fail"
    : issues.length > 0
      ? "warn"
      : "pass";

  return {
    name: "purchase-journey-flow",
    status,
    severity: "critical",
    durationMs: Date.now() - start,
    // CheckResult.status has no `inconclusive` (report.json is additive-only and
    // every consumer switches on the four values), so the verdict rides on
    // `warn` + an `inconclusive` issue, and the summary says it in words.
    summary: `${status === "warn" && issues.every((i) => i.inconclusive) ? "inconclusivo — " : ""}${totalSteps} step(s) avaliado(s), ${comparedSteps} comparado(s) com ok nos dois lados, ${failedSteps} falha(s), ${asymmetricSkips} skip(s) assimétrico(s)`,
    issues,
    ...unitCounts({
      unit: "flow-step",
      judged: judgedUnits,
      unjudged: unjudgedUnits,
      issues,
      // Issue ids are `pj:<viewport>:<step>:<outcome>`; the viewport-level ones (missing flow,
      // uncompared, zero steps) match nothing, and a LIVE one of those drops the counts entirely
      // rather than let a viewport with no steps read as clean.
      unitOf: (i) =>
        /^pj:([^:]+):(.+):(?:failed|skipped|missing-cand|failed-cand|skipped-cand)$/
          .exec(i.id)
          ?.slice(1, 3)
          .join(":"),
    }),
    data: { totalSteps, failedSteps, asymmetricSkips, comparedSteps },
  };
}

function findFlow(flows: FlowCapture[], viewport: Viewport): FlowCapture | undefined {
  return flows.find((f) => f.flow === "purchase-journey" && f.viewport === viewport);
}

function indexBy<T, K>(arr: T[], key: (t: T) => K): Map<K, T> {
  const m = new Map<K, T>();
  for (const it of arr) m.set(key(it), it);
  return m;
}

function buildPairEvidence(p: StepCapture, c: StepCapture) {
  const out: Issue["evidence"] = [];
  if (p.screenshotPath) out.push({ kind: "screenshot", path: p.screenshotPath, label: "prod" });
  if (c.screenshotPath) out.push({ kind: "screenshot", path: c.screenshotPath, label: "cand" });
  return out;
}
