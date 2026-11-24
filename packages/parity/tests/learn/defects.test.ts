import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { analyze } from "../../src/learn/analyze.ts";
import { parseKnowledgeIndex } from "../../src/learn/knowledge.ts";
import { renderLearn } from "../../src/learn/render.ts";
import { findIndex, learnCommand, logFiles } from "../../src/commands/learn.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { ev, toJsonl } from "../timeline/helpers.ts";

const K = parseKnowledgeIndex(`## VTEX

| Path | When to load |
|---|---|
| \`skills/knowledge/vtex/invoke.md\` | Server functions, createServerFn, CORS, invoke.gen.ts |
`);

/** start + stop on a card, `min` minutes in. */
const on = (
  card: string,
  agent: string,
  id: string,
  min: number,
  stop: Record<string, unknown>,
) => [
  ev(min, "agent-start", { agent, id, task: `${agent} ${card}`, card }),
  ev(min + 5, "agent-stop", { agent, id, card, ...stop }),
];

describe("outcomes a learner can trust", () => {
  const r = analyze(
    [
      {
        name: "acme",
        events: [
          ...on("B01", "parity:porter", "u1", 0, { ok: null }),
          ...on("B02", "parity:porter", "u2", 10, {}),
          ...on("B03", "parity:porter", "e1", 20, {
            ok: false,
            signal: "api-error 429",
            reason: "api-error",
          }),
          ...on("B04", "parity:porter", "e2", 30, {
            ok: false,
            signal: "api-error 429",
            reason: "api-error",
          }),
          ...on("B05", "parity:porter", "n1", 40, {
            ok: false,
            signal: "no-result",
            reason: "no-result",
          }),
          // an old log: SubagentStop (agentId only) and PostToolUse (id + agentId) for one agent
          ev(50, "agent-start", { agent: "parity:fixer", id: "d1", task: "fix", card: "B06" }),
          ev(55, "agent-stop", { agent: "parity:fixer", agentId: "ag-d1", source: "SubagentStop" }),
          ev(55, "agent-stop", { agent: "parity:fixer", id: "d1", agentId: "ag-d1", ok: true }),
          ev(56, "agent-stop", { agent: "parity:fixer", id: "d1", agentId: "ag-d1", ok: true }),
        ],
      },
    ],
    K,
  );
  const o = Object.fromEntries(r.runs.map((x) => [x.key, x.outcome]));

  it("ok:null and a missing ok are unknown, not failures", () => {
    expect(o).toMatchObject({ u1: "unknown", u2: "unknown", n1: "no-result" });
    expect(r.totals.failed).toBe(2); // the two API errors only
  });

  it("an API error is its own outcome and is never clustered as a knowledge gap", () => {
    expect(o).toMatchObject({ e1: "api-error", e2: "api-error" });
    expect(r.clusters).toEqual([]);
    expect(r.totals.unexplained).toBe(0);
    expect(r.notes.join("\n")).toContain("2 run(s) ended on an API error");
  });

  it("duplicate stops of one agent are one run", () => {
    expect(r.runs.filter((x) => x.key === "d1")).toHaveLength(1);
    expect(o.d1).toBe("ok");
    expect(r.runs).toHaveLength(6);
  });
});

describe("defects: card-followup and review-verdict first", () => {
  const acme = [
    ...on("B04b", "parity:porter", "p1", 0, { ok: true }),
    ...on("B04b", "parity:reviewer", "r1", 10, { ok: false, signal: "blockers" }),
    ev(16, "review-verdict", {
      card: "B04b",
      verdict: "changes",
      by: "reviewer",
      reasons: ["createServerFn CORS failure on invoke"],
    }),
    ...on("B04b", "parity:fixer", "f1", 20, { ok: true }),
    ...on("B04b", "parity:reviewer", "r2", 30, { ok: true }),
    ev(36, "review-verdict", { card: "B04b", verdict: "approve", by: "reviewer", reasons: [] }),
    ev(60, "card-followup", {
      card: "R-SEG",
      of: "B04b",
      foundBy: "parity-compare",
      reason: "segment banner missing on mobile after the hero port",
    }),
    ...on("R-SEG", "parity:fixer", "f2", 70, { ok: true }),
  ];
  const other = [
    ...on("C1", "parity:fixer", "x1", 200, {
      ok: false,
      signal: "invoke createServerFn CORS failure",
    }),
  ];
  const r = analyze(
    [
      { name: "acme", events: acme },
      { name: "other", events: other },
    ],
    K,
  );
  const run = (k: string) => r.runs.find((x) => x.key === k);

  it("pins each defect on the last producing run before it, never on the gate", () => {
    expect(run("p1")?.defects.map((d) => d.via)).toEqual(["review-verdict"]);
    // the follow-up came after the fixer's run: the fixer's work is what shipped
    expect(run("f1")?.defects).toMatchObject([
      { via: "card-followup", card: "B04b", followup: "R-SEG", foundBy: "parity-compare" },
    ]);
    expect(run("r1")?.defects).toEqual([]);
    expect(run("r2")?.defects).toEqual([]);
  });

  it("does not guess from ids when the events are there", () => {
    expect(r.totals.defects).toMatchObject({
      total: 2,
      fromEvents: 2,
      guessed: 0,
      unattributed: 0,
    });
    expect(r.totals.defects.byFoundBy).toEqual({ reviewer: 1, "parity-compare": 1 });
    expect(r.notes.join("\n")).not.toContain("guessed");
  });

  it("clusters a defect's reason with the same failure elsewhere and checks coverage", () => {
    const c = r.clusters.find((x) => x.label.toLowerCase().includes("cors"));
    expect(c?.runs.sort()).toEqual(["acme/p1", "other/x1"]);
    expect(c?.coverage?.path).toBe("skills/knowledge/vtex/invoke.md");
    expect(c?.recurring).toBe(true);
  });

  it("says it in the report", () => {
    expect(renderLearn(r, [])).toContain(
      "Defects shipped by work that succeeded: 2 (found by parity-compare 1, reviewer 1; all from card-followup/review-verdict)",
    );
  });
});

describe("defects: old logs fall back to gate stops and follow-up ids", () => {
  const r = analyze(
    [
      {
        name: "acme",
        events: [
          ...on("B04b", "parity:porter", "p1", 0, { ok: true }),
          ...on("B04b", "parity:qa", "q1", 10, {
            ok: false,
            signal: "hero image 12px taller than prod",
          }),
          ...on("B04b-3", "parity:fixer", "f1", 30, { ok: true }),
          ...on("B07-2", "parity:fixer", "f2", 40, { ok: true }), // B07 never ran: not a follow-up
        ],
      },
    ],
    K,
  );

  it("guesses, and says so", () => {
    const p1 = r.runs.find((x) => x.key === "p1");
    expect(p1?.defects.map((d) => `${d.via}:${d.foundBy}:${d.followup ?? ""}`)).toEqual([
      "gate-stop:qa:",
      "followup-id:unknown:B04b-3",
    ]);
    expect(r.totals.defects).toMatchObject({ total: 2, fromEvents: 0, guessed: 2 });
    expect(r.notes.join("\n")).toContain("acme: 2 defect(s) guessed");
  });
});

describe("parity learn reads real-world layouts", () => {
  const tmp = makeTmpDir();
  afterEach(() => {
    tmp.cleanup();
    vi.restoreAllMocks();
  });

  it("dated log names, the same event in two copies once, --knowledge as a directory", async () => {
    const dir = join(tmp.path, "acme", ".parity");
    mkdirSync(dir, { recursive: true });
    const a = on("B01", "parity:fixer", "a1", 0, {
      ok: false,
      signal: "createServerFn CORS preflight fails on invoke",
    });
    const b = on("B02", "parity:fixer", "a2", 10, {
      ok: false,
      signal: "createServerFn invoke CORS preflight fails",
    });
    writeFileSync(join(dir, "events.2026-11-23.jsonl"), toJsonl(a));
    writeFileSync(join(dir, "events.jsonl"), toJsonl([...a, ...b]));
    writeFileSync(join(dir, "notes.jsonl"), toJsonl(b));
    expect(logFiles(dir).map((f) => f.split("/").at(-1))).toEqual([
      "events.2026-11-23.jsonl",
      "events.jsonl",
    ]);
    expect(logFiles(join(dir, "events.2026-11-23.jsonl"))).toHaveLength(1);

    const skills = join(tmp.path, "skills");
    mkdirSync(join(skills, "knowledge"), { recursive: true });
    writeFileSync(
      join(skills, "knowledge", "INDEX.md"),
      "## VTEX\n\n| `skills/knowledge/vtex/invoke.md` | Server functions, createServerFn, CORS, invoke |\n",
    );
    expect(findIndex(skills)).toBe(join(skills, "knowledge", "INDEX.md"));
    expect(findIndex(join(skills, "knowledge"))).toBe(join(skills, "knowledge", "INDEX.md"));

    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    const out = join(tmp.path, "out");
    expect(await learnCommand({ dir: [dir], knowledge: skills, out, llm: "none" })).toBe(0);
    const rep = JSON.parse(readFileSync(join(out, "report.json"), "utf8"));
    expect(rep.migrations[0]).toMatchObject({ name: "acme", runs: 2 });
    expect(rep.clusters[0]).toMatchObject({ status: "covered", runs: ["acme/a1", "acme/a2"] });
  });
});
