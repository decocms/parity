import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { budgetCommand, budgetVerdict } from "../../src/commands/budget.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

describe("budgetVerdict", () => {
  it("ok under 80%, warn from 80%, spent at 100%", () => {
    expect(budgetVerdict(1000, 799)).toBe("ok");
    expect(budgetVerdict(1000, 800)).toBe("warn");
    expect(budgetVerdict(1000, 1000)).toBe("spent");
  });
  it("no budget or nothing measured is never ok", () => {
    expect(budgetVerdict(null, 10)).toBe("unset");
    expect(budgetVerdict(1000, null)).toBe("unmeasured");
    // a measured zero is a measurement, not "unmeasured"
    expect(budgetVerdict(1000, 0)).toBe("ok");
  });
});

describe("parity budget", () => {
  let tmp = makeTmpDir();
  beforeEach(() => {
    tmp = makeTmpDir();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    tmp.cleanup();
  });
  const run = () => {
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const code = budgetCommand({ dir: tmp.path, json: true });
    return { code, out: JSON.parse(String(log.mock.calls.at(-1)?.[0])) };
  };
  const ledger = (tokens: number) =>
    writeFileSync(
      join(tmp.path, "llm-usage.jsonl"),
      `${JSON.stringify({ ts: "2026-12-01T00:00:00Z", feature: "x", input: tokens, output: 0 })}\n`,
    );

  it("spent: exit 1 and a budget-usage event the Stop hook reads", () => {
    writeFileSync(
      join(tmp.path, "migration.json"),
      JSON.stringify({ round: 3, budget: { tokens: 1000 } }),
    );
    ledger(1200);
    const { code, out } = run();
    expect(code).toBe(1);
    expect(out).toMatchObject({ verdict: "spent", used: 1200, limit: 1000, pct: 120 });
    const ev = JSON.parse(readFileSync(join(tmp.path, "events.jsonl"), "utf8").trim());
    expect(ev).toMatchObject({ type: "budget-usage", verdict: "spent", used: 1200, round: 3 });
  });

  it("no budget, or nothing measured: exit 2 and no event", () => {
    writeFileSync(join(tmp.path, "migration.json"), JSON.stringify({ budget: { tokens: 1000 } }));
    expect(run()).toMatchObject({ code: 2, out: { verdict: "unmeasured", used: null } });
    writeFileSync(join(tmp.path, "migration.json"), JSON.stringify({ budget: {} }));
    ledger(10);
    expect(run()).toMatchObject({ code: 2, out: { verdict: "unset" } });
    expect(() => readFileSync(join(tmp.path, "events.jsonl"))).toThrow();
  });
});
