import { describe, expect, it } from "vitest";
import { analyze } from "../../src/learn/analyze.ts";
import { templateDraft } from "../../src/learn/draft.ts";
import { bestCoverage, parseKnowledgeIndex } from "../../src/learn/knowledge.ts";
import { jaccard, tokenSet } from "../../src/learn/text.ts";
import type { TranscriptUsage } from "../../src/timeline/transcript.ts";
import { ev } from "../timeline/helpers.ts";

const INDEX = `# Knowledge Index

## TanStack

| Path | When to load |
|---|---|
| \`skills/knowledge/tanstack/hydration-fixes.md\` | "Hydration mismatch", \`Text content does not match\`, SSR errors |
| \`skills/knowledge/tanstack/responsive-device.md\` | Mobile layout on desktop, React #418/#419, any use of \`useDevice\`/\`isMobile\` |

## VTEX

| Path | When to load |
|---|---|
| \`skills/knowledge/vtex/invoke.md\` | Server functions, createServerFn, CORS, invoke.gen.ts |
`;
const K = parseKnowledgeIndex(INDEX);

/** start + stop for one run, `min` minutes in, lasting `len`. */
function run(
  id: string,
  min: number,
  len: number,
  stop: Record<string, unknown>,
  start: Record<string, unknown> = {},
) {
  return [
    ev(min, "agent-start", { agent: "fixer", id, task: `fix ${id}`, page: "/", ...start }),
    ev(min + len, "agent-stop", { agent: "fixer", id, ...stop }),
  ];
}

const usage = (total: number, scripts = 0): TranscriptUsage => ({
  turns: 1,
  tokens: { input: total, output: 0, cacheRead: 0, cacheCreation: 0, total },
  byModel: {},
  firstInput: 0,
  lastInput: 0,
  messages: [],
  compactions: [],
  tools: {},
  scripts,
});

describe("text", () => {
  it("folds paths, numbers and inflections so the same failure meets itself", () => {
    const a = tokenSet(
      "Hydration mismatch on /products/123 — Text content does not match (2 errors)",
    );
    const b = tokenSet("hydration mismatched in src/sections/Hero.tsx: text content did not match");
    expect(jaccard(a, b)).toBeGreaterThan(0.5);
  });
});

describe("knowledge", () => {
  it("parses INDEX rows with their section", () => {
    expect(K.map((k) => k.path)).toEqual([
      "skills/knowledge/tanstack/hydration-fixes.md",
      "skills/knowledge/tanstack/responsive-device.md",
      "skills/knowledge/vtex/invoke.md",
    ]);
    expect(K[2]?.section).toBe("VTEX");
  });
  it("one shared generic word is not coverage", () => {
    expect(bestCoverage(tokenSet("cart drawer errors"), K)).toBeNull();
    expect(bestCoverage(tokenSet("hydration mismatch on PDP"), K)?.entry.path).toContain(
      "hydration-fixes",
    );
  });
});

describe("analyze", () => {
  const a = [
    ev(0, "phase-change", { phase: "fixing" }),
    ...run("a1", 1, 10, {
      ok: false,
      signal: "Hydration mismatch: text content does not match on PDP",
    }),
    ...run("a2", 12, 5, { ok: true }, { task: "fix a1" }),
    ...run("a3", 20, 8, { ok: false, signal: "image srcset lost width params from VTEX arquivos" }),
    ...run("a4", 30, 3, { ok: true, probeGap: "compare carousel slide order across viewports" }),
    ev(40, "agent-start", { agent: "porter", id: "a5", task: "port footer" }),
  ];
  const b = [
    ...run("b1", 100, 10, {
      ok: false,
      signal: "hydration mismatch, text content did not match",
      refsUsed: ["skills/knowledge/tanstack/hydration-fixes.md"],
    }),
    ...run("b2", 120, 6, {
      ok: false,
      signal: "srcset lost the width params of vtex arquivos images",
    }),
    ...run("b3", 130, 6, { ok: true, probeGap: "carousel slide order across both viewports" }),
    ...run("b4", 140, 2, { ok: false }),
    ev(150, "agent-start", { agent: "fixer", id: "b5", task: "x" }),
    ev(151, "agent-orphaned", { agent: "fixer", id: "b5" }),
  ];
  const usageA = new Map<string, TranscriptUsage | null>([
    ["a1", usage(40_000, 6)],
    ["a2", usage(10_000)],
    ["a3", null],
    ["a4", usage(20_000, 3)],
  ]);
  const r = analyze(
    [
      { name: "store-a", events: a, usage: usageA },
      { name: "store-b", events: b },
    ],
    K,
  );

  it("gives every run an outcome from its own stop", () => {
    const o = Object.fromEntries(r.runs.map((x) => [x.key, x.outcome]));
    expect(o).toMatchObject({
      a1: "failed",
      a2: "ok",
      a5: "unmatched",
      b4: "failed",
      b5: "orphaned",
    });
  });

  it("marks rework when the same target is dispatched again after a failure", () => {
    // a1 and a2 share agent+page+task slug ("fix a1")
    expect(r.runs.find((x) => x.key === "a1")?.reworked).toBe(true);
    expect(r.runs.find((x) => x.key === "a3")?.reworked).toBe(false);
  });

  it("clusters the same failure across migrations and keeps where it started", () => {
    const hyd = r.clusters.find((c) => c.label.toLowerCase().includes("hydration"));
    expect(hyd?.runs).toEqual(["store-a/a1", "store-b/b1"]);
    expect(hyd?.migrations).toEqual(["store-a", "store-b"]);
    expect(hyd?.first.migration).toBe("store-a");
    expect(hyd?.recurring).toBe(true);
  });

  it("splits covered-and-loaded, covered-not-loaded and gaps", () => {
    const hyd = r.clusters.find((c) => c.label.toLowerCase().includes("hydration"));
    expect(hyd?.coverage?.path).toBe("skills/knowledge/tanstack/hydration-fixes.md");
    expect(hyd?.status).toBe("covered"); // b1 loaded it
    const img = r.clusters.find((c) => c.label.includes("srcset"));
    expect(img?.status).toBe("gap");
    expect(img?.recurring).toBe(true);
    expect(r.totals.gaps).toBe(1);
  });

  it("clusters probe gaps as command gaps", () => {
    const t = r.clusters.filter((c) => c.kind === "tool-gap");
    expect(t).toHaveLength(1);
    expect(t[0]?.runs).toHaveLength(2);
  });

  it("never counts an unmeasured run as zero tokens", () => {
    const img = r.clusters.find((c) => c.label.includes("srcset"));
    expect(img?.tokens).toEqual({ total: 0, measuredRuns: 0 });
    const sa = r.migrations.find((m) => m.name === "store-a");
    expect(sa?.tokens).toEqual({ total: 70_000, measuredRuns: 3 });
    expect(sa?.wastedTokens).toEqual({ total: 40_000, measuredRuns: 1 });
    expect(sa?.scripts.total).toBe(9);
    expect(r.notes.join("\n")).toContain("store-b: no transcripts read");
  });

  it("counts failures that had already happened in an earlier migration", () => {
    const sb = r.migrations.find((m) => m.name === "store-b");
    expect(sb).toMatchObject({ failuresWithSignal: 2, failuresSeenBefore: 2 });
    const sa = r.migrations.find((m) => m.name === "store-a");
    expect(sa).toMatchObject({ failuresWithSignal: 2, failuresSeenBefore: 0 });
  });

  it("reports failures with no signal instead of guessing", () => {
    expect(r.totals.unexplained).toBe(2); // b4 (no signal) and b5 (orphaned)
  });

  it("drafts a knowledge file with an INDEX row for a gap", () => {
    const img = r.clusters.find((c) => c.label.includes("srcset"));
    if (!img) throw new Error("no cluster");
    const d = templateDraft(
      img,
      r.runs.filter((x) => ["a3", "b2"].includes(x.key)),
      K,
    );
    expect(d.kind).toBe("knowledge");
    expect(d.path).toMatch(/^skills\/knowledge\/vtex\/.+\.md$/);
    expect(d.indexRow).toContain(d.path);
    expect(d.body).toContain("2 migration(s)");
  });
});
