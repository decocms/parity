import { targetUsesPlatformLogin } from "../migrate/targets/index.ts";
import type { CheckResult, FlowCapture, Issue } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { buildPairEvidence, findFlow, findStep, isSingleSite } from "./lib/flow-pairing.ts";

const STEP_LABELS: Record<string, string> = {
  "visit-home": "Visitar home",
  "open-login": "Abrir formulário de login",
  "submit-invalid": "Submeter credencial inválida (esperar erro)",
  "submit-valid": "Submeter credencial válida (esperar redirect)",
  "verify-account-area": "Verificar área logada",
};

const CRITICAL_STEPS = new Set(["submit-valid", "verify-account-area"]);

type Mode = "platform" | "site-code" | "none" | "unknown" | "broken-proxy";
type Outcome = "in" | "out" | "unknown";

function sideState(flow: FlowCapture | undefined): { mode: Mode; outcome: Outcome; why?: string } {
  const open = findStep(flow, "open-login");
  const valid = findStep(flow, "submit-valid");
  const mode = (valid?.loginValidation?.mode ?? open?.loginValidation?.mode ?? "unknown") as Mode;
  const outcome: Outcome =
    valid?.status === "ok" ? "in" : valid?.status === "failed" ? "out" : "unknown";
  return { mode, outcome, why: valid?.note ?? valid?.actionDescription ?? open?.note };
}

/**
 * Login flow parity check, judged by the pair of login modes (engine/login/mode.ts):
 *  platform/platform  -> smoke (the platform serves both; only "it logs in and the account opens");
 *  site-code/site-code -> every step compared;
 *  site-code -> platform -> info when the target keeps the platform login (FastStore), else high;
 *  one side logged in and the other could not -> high; neither could -> inconclusive.
 *
 * Original note: Only meaningful when the flow ran (gated by
 * `rc.login.enabled` + env credentials). Critical when cand can't log in
 * with valid credentials that work in prod.
 */
export function loginFlow(ctx: CheckContext): CheckResult {
  const start = Date.now();
  const issues: Issue[] = [];
  const info: string[] = [];
  const inconclusive: string[] = [];
  let judged = false;
  // Platform login is the platform's code: only "it logs in and the account page opens" is ours.
  const smoke = (
    viewport: string,
    prodFlow: FlowCapture | undefined,
    candFlow: FlowCapture | undefined,
  ) => {
    judged = true;
    const ps = findStep(prodFlow, "verify-account-area");
    const cs = findStep(candFlow, "verify-account-area");
    if (ps?.status === "ok" && cs?.status === "failed") {
      issues.push({
        id: `login:${viewport}:verify-account-area:failed-cand`,
        severity: "high",
        category: "functional",
        check: "login-flow",
        summary: `[${viewport}] Logged in, but the account page did not open on cand — ${cs.note ?? cs.actionDescription ?? ""}`,
        evidence: buildPairEvidence(ps, cs),
      });
    }
  };
  const single = isSingleSite(ctx.prodFlows, ctx.candFlows);

  const hasFlow =
    ctx.prodFlows.some((f) => f.flow === "login") || ctx.candFlows.some((f) => f.flow === "login");
  if (!hasFlow) {
    return {
      name: "login-flow",
      status: "skipped",
      severity: "critical",
      durationMs: Date.now() - start,
      summary:
        "login flow não estava no escopo do run (rc.login.enabled=false ou credenciais ausentes)",
      issues: [],
    };
  }

  for (const viewport of ctx.viewports) {
    const prodFlow = findFlow(ctx.prodFlows, "login", viewport);
    const candFlow = findFlow(ctx.candFlows, "login", viewport);

    if (single) {
      const flow = prodFlow ?? candFlow;
      const submitValid = findStep(flow, "submit-valid");
      if (submitValid && submitValid.status === "failed") {
        issues.push({
          id: `login:${viewport}:submit-valid-failed`,
          severity: "critical",
          category: "functional",
          check: "login-flow",
          summary: `[${viewport}] Login com credenciais válidas falhou: ${submitValid.note ?? submitValid.actionDescription ?? ""}`,
          evidence: submitValid.screenshotPath
            ? [{ kind: "screenshot", path: submitValid.screenshotPath }]
            : [],
        });
      }
      const submitInvalid = findStep(flow, "submit-invalid");
      if (submitInvalid && submitInvalid.status === "failed") {
        issues.push({
          id: `login:${viewport}:no-error-message`,
          severity: "high",
          category: "functional",
          check: "login-flow",
          summary: `[${viewport}] Credencial inválida não exibiu mensagem de erro — UX prejudicada (usuário não sabe o que falhou)`,
        });
      }
      continue;
    }

    const p = sideState(prodFlow);
    const c = sideState(candFlow);
    const modes = `${p.mode} -> ${c.mode}`;
    // Judged from the form alone, no credentials: prod's opens, cand's route never offers one.
    if (c.mode === "broken-proxy" || p.mode === "broken-proxy") {
      const bad = c.mode === "broken-proxy" ? "cand" : "prod";
      const good = bad === "cand" ? prodFlow : candFlow;
      if (
        findStep(good, "open-login")?.status === "ok" &&
        (bad === "cand" ? p : c).mode !== "broken-proxy"
      ) {
        issues.push({
          id: `login:${viewport}:login-route-not-platform:${bad}`,
          severity: "high",
          category: "functional",
          check: "login-flow",
          summary: `[${viewport}] The login route is served by the storefront instead of the platform login on ${bad}; users cannot log in (${modes}) — the other side's form opens`,
          evidence: buildPairEvidence(
            findStep(prodFlow, "open-login"),
            findStep(candFlow, "open-login"),
          ),
        });
      } else {
        inconclusive.push(
          `[${viewport}] login route on ${bad} serves no form, but the other side's form did not open either (${modes})`,
        );
      }
      continue;
    }
    if (p.outcome === "unknown" && c.outcome === "unknown") {
      inconclusive.push(
        `[${viewport}] neither side logged in (${modes}): ${c.why ?? p.why ?? "no account"}`,
      );
      continue;
    }
    if (p.outcome !== c.outcome) {
      const bad = p.outcome === "in" ? "cand" : "prod";
      const badState = bad === "cand" ? c : p;
      if (p.outcome === "unknown" || c.outcome === "unknown") {
        inconclusive.push(`[${viewport}] only one side could be judged (${modes})`);
        continue;
      }
      issues.push({
        id: `login:${viewport}:login-failed-${bad}`,
        severity: "high",
        category: "functional",
        check: "login-flow",
        summary: `[${viewport}] The same account logged in on ${bad === "cand" ? "prod" : "cand"} but not on ${bad} (${modes}) — ${badState.why ?? ""}`,
        evidence: buildPairEvidence(
          findStep(prodFlow, "submit-valid"),
          findStep(candFlow, "submit-valid"),
        ),
      });
      continue;
    }
    if (p.mode !== c.mode && p.mode !== "unknown" && c.mode !== "unknown") {
      if (p.mode === "site-code" && c.mode === "platform") {
        if (targetUsesPlatformLogin(ctx.rc.login?.target)) {
          info.push(
            `[${viewport}] login is served by the platform on cand while prod has its own — expected for target ${ctx.rc.login?.target}; smoke only`,
          );
        } else {
          issues.push({
            id: `login:${viewport}:login-moved-to-platform`,
            severity: "high",
            category: "functional",
            check: "login-flow",
            summary: `[${viewport}] Login moved to the platform (${modes}): prod renders its own form, cand uses the platform's login UI. Needs a decision — accept it, or port the form`,
          });
        }
      } else {
        issues.push({
          id: `login:${viewport}:login-mode-changed`,
          severity: "medium",
          category: "functional",
          check: "login-flow",
          summary: `[${viewport}] Login mode differs (${modes}); only the logged-in smoke was compared`,
        });
      }
      smoke(viewport, prodFlow, candFlow);
      continue;
    }
    if (p.mode === "platform") {
      info.push(`[${viewport}] platform login on both sides: smoke only`);
      smoke(viewport, prodFlow, candFlow);
      continue;
    }
    // site-code/site-code, or a mode the page did not reveal: compare every step.
    judged = true;
    const prodSteps = new Map((prodFlow?.steps ?? []).map((s) => [s.name, s]));
    const candSteps = new Map((candFlow?.steps ?? []).map((s) => [s.name, s]));
    const allNames = new Set([...prodSteps.keys(), ...candSteps.keys()]);
    for (const name of allNames) {
      const ps = prodSteps.get(name);
      const cs = candSteps.get(name);
      if (!ps || !cs) continue;
      const label = STEP_LABELS[name] ?? name;

      if (ps.status === "ok" && cs.status === "failed") {
        issues.push({
          id: `login:${viewport}:${name}:failed-cand`,
          severity: CRITICAL_STEPS.has(name) ? "critical" : "high",
          category: "functional",
          check: "login-flow",
          summary: `[${viewport}] "${label}" falhou em cand (passou em prod) — ${cs.note ?? cs.actionDescription ?? ""}`,
          evidence: buildPairEvidence(ps, cs),
        });
      }
    }
  }

  const status: CheckResult["status"] = issues.some((i) => i.severity === "critical")
    ? "fail"
    : issues.length > 0
      ? "warn"
      : inconclusive.length > 0 && info.length === 0 && !single && !judged
        ? "skipped"
        : "pass";

  return {
    name: "login-flow",
    status,
    severity: "critical",
    durationMs: Date.now() - start,
    summary:
      status === "skipped"
        ? `inconclusive — ${inconclusive.join("; ")}`
        : `${issues.length} issue(s) — mode: ${single ? "single-site" : "comparative"}${info.length ? ` — info: ${info.join("; ")}` : ""}`,
    data: { info, inconclusive },
    issues,
  };
}
