import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { planBatches, routeBatchCommand } from "../../src/commands/route-batch.ts";
import type { QueueCard } from "../../src/hub/queue.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const steps = (...s: string[]) => s.map((step) => ({ step }));
const card = (id: string, over: Partial<QueueCard> = {}): QueueCard => ({
  id,
  title: id,
  status: "todo",
  round: 3,
  component: "Hero",
  route: steps("fixer", "gate", "deterministic", "merge"),
  ...over,
});

describe("planBatches", () => {
  it("puts cards of one component in one batch, and one writer's route is the union", () => {
    const plan = planBatches([
      card("a"),
      card("b", { route: steps("fixer", "gate", "reviewer", "qa", "merge") }),
    ]);
    expect(plan.batches).toHaveLength(1);
    expect(plan.batches[0]?.cards).toEqual(["a", "b"]);
    expect(plan.batches[0]?.route.map((s) => s.step)).toEqual([
      "fixer",
      "gate",
      "deterministic",
      "merge",
      "reviewer",
      "qa",
    ]);
  });

  it("caps a batch and opens a new one for the rest; a leftover of one is solo", () => {
    const plan = planBatches(
      ["a", "b", "c", "d", "e"].map((id) => card(id)),
      4,
    );
    expect(plan.batches.map((b) => b.cards)).toEqual([["a", "b", "c", "d"]]);
    expect(plan.solo).toEqual([{ card: "e", why: "alone in its group" }]);
  });

  it("falls back to the page when there is no component, and never mixes rounds or components", () => {
    const plan = planBatches([
      card("a", { component: undefined, page: "/plp" }),
      card("b", { component: undefined, page: "/plp" }),
      card("c", { component: "Footer" }),
      card("d", { round: 4 }),
      card("e", { component: "Footer", round: 4 }),
    ]);
    expect(plan.batches.map((b) => [b.key, b.cards])).toEqual([["page:/plp", ["a", "b"]]]);
    expect(plan.solo.map((s) => s.card).sort()).toEqual(["c", "d", "e"]);
  });

  // False-positive fixtures: work whose gates a neighbour's diff does not share must stay one-per-agent.
  it.each([
    ["sensitive kind", { kind: "sensitive" as const }],
    ["perf kind", { kind: "perf" as const }],
    ["security step", { route: steps("fixer", "gate", "security", "merge") }],
    ["cms writer", { route: steps("cms-writer", "gate", "merge") }],
    ["benchmark", { route: steps("fixer", "gate", "benchmark", "merge") }],
    ["checkout test", { route: steps("fixer", "gate", "checkout-test", "merge") }],
    ["any other -test step", { route: steps("fixer", "gate", "a11y-test", "merge") }],
    ["no round recorded", { round: undefined }],
    ["no route", { route: undefined }],
    ["not waiting", { status: "in_progress" as const }],
    ["nothing to group on", { component: undefined, page: undefined }],
  ])("keeps a %s card out of a batch", (_n, over) => {
    const plan = planBatches([card("a"), card("b"), card("x", over)]);
    expect(plan.batches[0]?.cards).toEqual(["a", "b"]);
    expect(plan.solo.map((s) => s.card)).toContain("x");
  });

  it("returns nothing to batch for an empty queue (never a fabricated batch)", () => {
    expect(planBatches([])).toEqual({ batches: [], solo: [] });
  });
});

describe("routeBatchCommand", () => {
  it("hands the budget's size caps to the batch, so the fixer can split by card when they trip", () => {
    const t = makeTmpDir();
    try {
      mkdirSync(join(t.path, ".parity"));
      writeFileSync(
        join(t.path, ".parity", "migration.json"),
        JSON.stringify({
          budget: { maxPrFiles: 8, maxPrLines: 120 },
          queue: [card("a"), card("b")],
        }),
      );
      const out: string[] = [];
      vi.spyOn(console, "log").mockImplementation((m) => void out.push(String(m)));
      expect(routeBatchCommand({ dir: join(t.path, ".parity"), json: true })).toBe(0);
      const j = JSON.parse(out.join(""));
      expect(j.limits).toEqual({ maxPrFiles: 8, maxPrLines: 120 });
      expect(j.batches).toHaveLength(1);
    } finally {
      vi.restoreAllMocks();
      t.cleanup();
    }
  });
});
