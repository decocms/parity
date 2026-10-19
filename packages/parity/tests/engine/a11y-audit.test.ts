import { describe, expect, it } from "vitest";
import { type A11yPageResult, a11yIssues } from "../../src/engine/a11y-audit.ts";

const v = (id: string, impact: string, n: number) => ({
  id,
  impact,
  help: `${id} help`,
  helpUrl: `https://dequeuniversity.com/rules/axe/4.14/${id}`,
  tags: ["cat.text-alternatives", "wcag2a", "wcag111"],
  nodes: Array.from({ length: n }, (_, i) => ({ target: [`img.hero-${i}`] })),
});

describe("a11yIssues", () => {
  it("one issue per rule across templates, severity from axe impact", () => {
    const results: A11yPageResult[] = [
      { path: "/", violations: [v("image-alt", "critical", 2), v("color-contrast", "serious", 3)] },
      { path: "/men", violations: [v("image-alt", "critical", 1)] },
    ];
    const issues = a11yIssues(results);
    expect(issues.map((i) => [i.id, i.severity])).toEqual([
      ["sweep:a11y:image-alt", "high"],
      ["sweep:a11y:color-contrast", "medium"],
    ]);
    const alt = issues[0]!;
    expect(alt.page).toBeUndefined(); // two pages → no single page
    expect(alt.summary).toContain("(3 elemento(s), 2 página(s))");
    expect(alt.details).toContain("wcag2a, wcag111");
    expect(alt.details).toContain("Páginas: /, /men");
    expect(issues[1]!.page).toBe("/");
  });

  it("a clean scan files nothing", () => {
    expect(a11yIssues([{ path: "/", violations: [] }])).toEqual([]);
  });
});
