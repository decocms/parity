import { describe, expect, it } from "vitest";
import { loginFlow } from "../../src/checks/login-flow.ts";
import type { FlowCapture, StepCapture } from "../../src/types/schema.ts";
import { makeContext } from "../helpers/make-context.ts";

function step(
  name: string,
  status: StepCapture["status"],
  side: "prod" | "cand",
  note?: string,
): StepCapture {
  return {
    step: 1,
    name,
    side,
    viewport: "mobile",
    status,
    durationMs: 100,
    screenshotPath: "",
    note,
  };
}

function flow(side: "prod" | "cand", steps: StepCapture[]): FlowCapture {
  return { flow: "login", side, viewport: "mobile", pages: [], steps, totalDurationMs: 1000 };
}

describe("loginFlow", () => {
  it("skipa quando flow não rodou", () => {
    const r = loginFlow(makeContext());
    expect(r.status).toBe("skipped");
  });

  it("passa quando login funciona em ambos", () => {
    const steps = [
      step("visit-home", "ok", "prod"),
      step("open-login", "ok", "prod"),
      step("submit-invalid", "ok", "prod"),
      step("submit-valid", "ok", "prod"),
      step("verify-account-area", "ok", "prod"),
    ];
    const cands = steps.map((s) => ({ ...s, side: "cand" as const }));
    const r = loginFlow(
      makeContext({ prodFlows: [flow("prod", steps)], candFlows: [flow("cand", cands)] }),
    );
    expect(r.status).toBe("pass");
  });

  it("high quando a mesma conta loga em prod e não em cand", () => {
    const prod = [step("submit-valid", "ok", "prod")];
    const cand = [step("submit-valid", "failed", "cand", "accountMenu não detectado")];
    const r = loginFlow(
      makeContext({ prodFlows: [flow("prod", prod)], candFlows: [flow("cand", cand)] }),
    );
    expect(r.issues.some((i) => i.severity === "high")).toBe(true);
  });

  it("single-site: critical quando submit-valid falha", () => {
    const r = loginFlow(
      makeContext({
        candFlows: [
          flow("cand", [step("submit-valid", "failed", "cand", "credenciais não funcionaram")]),
        ],
      }),
    );
    expect(r.issues.some((i) => i.severity === "critical")).toBe(true);
  });
});

type M = "platform" | "site-code" | "unknown" | "broken-proxy";
function side(
  s: "prod" | "cand",
  mode: M,
  valid: StepCapture["status"],
  account: StepCapture["status"] = "ok",
): FlowCapture {
  const withMode = (st: StepCapture): StepCapture => ({
    ...st,
    loginValidation: { stage: "form-loaded", mode },
  });
  return flow(s, [
    withMode(step("open-login", "ok", s)),
    withMode(step("submit-valid", valid, s, valid === "skipped" ? "no test account: none" : "x")),
    step("verify-account-area", account, s),
  ]);
}
const run = (p: FlowCapture, c: FlowCapture, target?: string) =>
  loginFlow(
    makeContext({ prodFlows: [p], candFlows: [c], rc: target ? { login: { target } } : {} }),
  );

describe("loginFlow by mode pair", () => {
  it("cand login route served by the storefront while prod's form opens: high, no credentials needed", () => {
    const cand = side("cand", "broken-proxy", "skipped");
    cand.steps![0]!.status = "failed";
    const r = run(side("prod", "platform", "skipped"), cand);
    expect(r.issues.map((i) => i.severity)).toEqual(["high"]);
    expect(r.issues[0]!.summary).toContain("users cannot log in");
  });

  it("broken route on cand but prod's form did not open either: inconclusive, not a finding", () => {
    const prod = side("prod", "unknown", "skipped");
    prod.steps![0]!.status = "failed";
    const cand = side("cand", "broken-proxy", "skipped");
    cand.steps![0]!.status = "failed";
    const r = run(prod, cand);
    expect(r.issues).toEqual([]);
    expect(r.status).toBe("skipped");
  });

  it("platform/platform: smoke only, clean", () => {
    const r = run(side("prod", "platform", "ok"), side("cand", "platform", "ok"));
    expect(r.status).toBe("pass");
    expect(r.issues).toEqual([]);
  });

  it("platform/platform: account page failing on cand is still flagged (smoke)", () => {
    const r = run(side("prod", "platform", "ok"), side("cand", "platform", "ok", "failed"));
    expect(r.issues.map((i) => i.severity)).toEqual(["high"]);
  });

  it("site-code/site-code: full comparison, clean when equal", () => {
    expect(run(side("prod", "site-code", "ok"), side("cand", "site-code", "ok")).status).toBe(
      "pass",
    );
  });

  it("site-code/site-code: a cand step that fails is flagged", () => {
    const r = run(side("prod", "site-code", "ok"), side("cand", "site-code", "ok", "failed"));
    expect(r.issues.some((i) => i.id.includes("verify-account-area"))).toBe(true);
  });

  it("site-code -> platform with a platform-login target: info, never a finding", () => {
    const r = run(side("prod", "site-code", "ok"), side("cand", "platform", "ok"), "faststore");
    expect(r.issues).toEqual([]);
    expect(r.status).toBe("pass");
    expect((r.data?.info as string[]).join()).toContain("expected");
  });

  it("site-code -> platform without a platform-login target: high, needs a decision", () => {
    for (const target of [undefined, "tanstack-deco"]) {
      const r = run(side("prod", "site-code", "ok"), side("cand", "platform", "ok"), target);
      expect(r.issues.map((i) => i.id)).toContain("login:mobile:login-moved-to-platform");
      expect(r.issues[0]?.severity).toBe("high");
    }
  });

  it("one side could not log in while the other could: high", () => {
    const r = run(side("prod", "site-code", "ok"), side("cand", "site-code", "failed"));
    expect(r.issues.map((i) => i.severity)).toEqual(["high"]);
  });

  it("neither side could log in (no account): inconclusive, not a pass", () => {
    const r = run(side("prod", "site-code", "skipped"), side("cand", "site-code", "skipped"));
    expect(r.status).toBe("skipped");
    expect(r.summary).toContain("inconclusive");
  });
});
