import { describe, expect, it } from "vitest";
import { regressionIssues } from "../../src/engine/regression-specs.ts";

const report = (specs: { title: string; status: string; error?: string }[]) => ({
  suites: [
    {
      file: "variant-image.spec.ts",
      specs: specs.map((s) => ({
        title: s.title,
        tests: [
          { results: [{ status: s.status, error: s.error ? { message: s.error } : undefined }] },
        ],
      })),
    },
  ],
});

describe("regressionIssues", () => {
  it("a test that fails again is a high regression with its own error; passing tests file nothing", () => {
    const issues = regressionIssues(
      report([
        {
          title: "lilac shows the lilac photo",
          status: "failed",
          error: "\u001b[31mexpected src to match /lila/\u001b[39m",
        },
        { title: "cart total equals line sum", status: "passed" },
      ]),
    );
    expect(issues).toHaveLength(1);
    expect(issues[0]?.severity).toBe("high");
    expect(issues[0]?.summary).toBe(
      'Regressão: "lilac shows the lilac photo" voltou a falhar (variant-image.spec.ts)',
    );
    expect(issues[0]?.details).toContain("expected src to match /lila/");
    expect(issues[0]?.details).not.toContain("\u001b");
  });

  it("a suite that ran nothing is inconclusive, never a green gate", () => {
    for (const r of [
      null,
      { suites: [] },
      report([{ title: "only skipped", status: "skipped" }]),
      { errors: [{ message: "Error: Cannot find module '@playwright/test'\n at ..." }] },
    ]) {
      const issues = regressionIssues(r);
      expect(issues).toHaveLength(1);
      expect(issues[0]?.inconclusive).toBe(true);
    }
    expect(
      regressionIssues({ errors: [{ message: "Error: Cannot find module '@playwright/test'" }] })[0]
        ?.summary,
    ).toContain("Cannot find module");
  });
});

describe("regressionIssues: the runner failing is not the site regressing", () => {
  it("a test that died launching the browser is not verified, never a Regressão", () => {
    const issues = regressionIssues(
      report([
        {
          title: "double-click adds one",
          status: "failed",
          error: "Error: browserType.launch: Executable doesn't exist at /x/headless_shell",
        },
        { title: "sort works", status: "failed", error: "expected 39.9 to be greater than 189" },
        { title: "canonical present", status: "passed" },
      ]),
    );
    expect(issues.map((i) => [i.check, Boolean(i.inconclusive), i.summary.slice(0, 40)])).toEqual([
      ["regression-spec", false, 'Regressão: "sort works" voltou a falhar '],
      ["regression-spec", true, "Suíte de regressão: 1 teste(s) não chega"],
    ]);
  });
});
