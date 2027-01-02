import { describe, expect, it } from "vitest";
import { verdictOf } from "../../src/agent-runtime/parity-result.mjs";

const said = (r: unknown) => verdictOf(`done\nPARITY_RESULT: ${JSON.stringify(r)}`);

describe("a gate's verdict", () => {
  it("names a structured finding by its id, else its file and rule, and not by its words", () => {
    const a = said({
      approved: false,
      blockers: [
        { rule: "CSRF", file: "src/server/account.ts:41", what: "add the Origin check" },
        { id: "SEC-2", rule: "cache", file: "src/x.ts", what: "no-store" },
      ],
    });
    // The same two findings, reworded, after a fix above them moved the line.
    const b = said({
      approved: false,
      blockers: [
        { rule: "csrf ", file: "src/server/account.ts:57", what: "the guard is still missing" },
        { id: "SEC-2", rule: "caching", file: "src/y.ts", what: "per-user data cached" },
      ],
    });
    expect(a?.keys).toEqual(["src/server/account.ts|csrf", "id:SEC-2"]);
    expect(b?.keys).toEqual(a?.keys);
    expect(a?.reasons).toEqual([
      "CSRF — src/server/account.ts:41 — add the Origin check",
      "cache — src/x.ts — no-store",
    ]);
  });

  it.each([
    "src/a.ts",
    "src/a.ts:41",
    "src/a.ts:41:7",
    "src/a.ts:41-57",
    "src/a.ts#L41",
    "src/a.ts#L41-L57",
    "./src/a.ts:60-76",
    "src\\a.ts:41",
  ])("reads %s as the same place", (file) => {
    const r = verdictOf(
      `PARITY_RESULT: ${JSON.stringify({ approved: false, blockers: [{ rule: "csrf", file, what: "x" }] })}`,
    );
    expect(r?.keys).toEqual(["src/a.ts|csrf"]);
  });

  it("has no keys when any finding is free text, so the router reads it as a repeat", () => {
    const partial: unknown[] = [
      ["csrf — src/a.ts:1 — add the check"],
      [{ rule: "csrf", file: "src/a.ts", what: "x" }, "and one more thing"],
      [{ rule: "csrf", what: "no file" }],
      [{ file: "src/a.ts", what: "no rule" }],
      [],
    ];
    expect(partial).toHaveLength(5);
    for (const blockers of partial) {
      const v = said({ approved: false, blockers });
      expect(v, JSON.stringify(blockers)).toBeDefined();
      expect(v?.keys, JSON.stringify(blockers)).toBeUndefined();
    }
    // The text of each finding is still what the fixer is given.
    expect(said({ approved: false, blockers: partial[1] })?.reasons).toEqual([
      "csrf — src/a.ts — x",
      "and one more thing",
    ]);
  });

  it("is a refusal only with a finding, and an approval only when it judged", () => {
    const verdict = (r: object) => said(r)?.verdict;
    const could = ["selector not found on prod"];
    expect(verdict({ approved: false, verdict: "inconclusive", findings: could })).toBe(
      "inconclusive",
    );
    expect(verdict({ approved: false, verdict: "Inconclusive: no preview", findings: could })).toBe(
      "inconclusive",
    );
    expect(verdict({ approved: false, verdict: "differs", blockers: [], findings: [] })).toBe(
      "inconclusive",
    );
    expect(verdict({ approved: true, verdict: "inconclusive" })).toBe("inconclusive");
    expect(verdict({ approved: false, verdict: "differs", findings: ["gap — 8px"] })).toBe(
      "changes",
    );
    expect(verdict({ approved: true, verdict: "identical", findings: [] })).toBe("approve");
  });

  it("is still no verdict without `approved`", () => {
    expect(said({ blockers: [{ id: "A" }] })).toBeUndefined();
  });
});
