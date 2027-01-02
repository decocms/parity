import { describe, expect, it } from "vitest";
import { renderCost } from "../../src/commands/cost.ts";
import type { MigrationEvent } from "../../src/events.ts";
import type { UsageLine } from "../../src/llm/usage.ts";
import { type CostReport, costOf, hourlyUsd, parseMachinePrices } from "../../src/timeline/cost.ts";

const T0 = Date.parse("2026-12-01T10:00:00Z");
const ev = (min: number, type: string, data: Record<string, unknown> = {}): MigrationEvent => ({
  ts: new Date(T0 + min * 60_000).toISOString(),
  type,
  ...data,
});
const task = (id: string, startMin: number, hours: number, about: Record<string, unknown>) => [
  ev(startMin, "span-start", { spanId: id, kind: "task", task: id, ...about }),
  ev(startMin + hours * 60, "span-stop", {
    spanId: id,
    kind: "task",
    result: "done",
    ms: hours * 3_600_000,
  }),
];
const local = { worker: "local-1", workerKind: "local", memoryGB: 16, cpus: 8 };
const box = { worker: "container-x", workerKind: "container", memoryGB: 8, cpus: 2 };
const line = (over: Partial<UsageLine>): Partial<UsageLine> => ({
  ts: new Date(T0).toISOString(),
  kind: "agent",
  feature: "agent",
  model: "claude-sonnet-4-6",
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  costUsd: null,
  ...over,
});
const ok = (r: ReturnType<typeof costOf>): CostReport => {
  if (r.noData) throw new Error(r.reason);
  return r;
};

describe("machine prices", () => {
  it("takes a price per hour, or watts and a price per kWh, per kind of worker", () => {
    const p = parseMachinePrices(
      '{"local":{"watts":200,"usdPerKwh":0.25},"container":{"usdPerHour":0.1}}',
    );
    expect(p).toEqual({
      prices: { local: { watts: 200, usdPerKwh: 0.25 }, container: { usdPerHour: 0.1 } },
    });
    if ("error" in p) throw new Error(p.error);
    expect(hourlyUsd(p.prices.local as never)).toBeCloseTo(0.05);
    expect(parseMachinePrices(undefined)).toEqual({ prices: {} });
  });

  it("refuses the whole value when one entry is wrong, so a typo never prices half the machines", () => {
    for (const bad of [
      "{",
      "[]",
      '{"local":{"watts":100}}',
      '{"local":{"usdPerHour":-1}}',
      '{"local":{"usdPerHour":1,"watts":1,"usdPerKwh":1}}',
      '{"a b":{"usdPerHour":1}}',
    ])
      expect(parseMachinePrices(bad), bad).toHaveProperty("error");
  });
});

describe("parity cost", () => {
  it("shows machine time with no price as `not set`, never as zero, and the total as unknown", () => {
    const r = ok(costOf([...task("t1", 0, 2, local)], [], {}));
    expect(r.total.machine).toMatchObject({ seconds: 7200, usd: null, price: "not set" });
    expect(r.total.totalUsd).toBeNull();
    expect(r.notes.join(" ")).toMatch(/no price set for "local" workers/);
  });

  it("prices each kind of worker by its own figure, apart by worker", () => {
    const r = ok(
      costOf(
        [...task("t1", 0, 2, local), ...task("t2", 0, 1, box), ...task("t3", 60, 1, box)],
        [],
        {
          by: "worker",
          machinePrices: { local: { watts: 100, usdPerKwh: 0.5 }, container: { usdPerHour: 0.2 } },
        },
      ),
    );
    expect(r.rows).toHaveLength(2);
    expect(r.rows.find((x) => x.key === "local-1")?.machine.usd).toBeCloseTo(0.1);
    expect(r.rows.find((x) => x.key === "container-x")?.machine.usd).toBeCloseTo(0.4);
    expect(r.total.totalUsd).toBeCloseTo(0.5);
    expect(r.workers.map((w) => [w.kind, w.seconds, w.memoryGB, w.cpus])).toEqual([
      ["local", 7200, 16, 8],
      ["container", 7200, 8, 2],
    ]);
  });

  it("keeps a price for only some workers `partial`: what is priced is a floor, the total unknown", () => {
    const r = ok(
      costOf([...task("t1", 0, 1, local), ...task("t2", 0, 1, box)], [], {
        machinePrices: { container: { usdPerHour: 1 } },
      }),
    );
    expect(r.total.machine).toMatchObject({ price: "partial", usd: 1 });
    expect(r.total.totalUsd).toBeNull();
    expect(r.total.knownUsd).toBe(1);
  });

  it("does not time or price a task its killed process never closed", () => {
    const r = ok(
      costOf([ev(0, "span-start", { spanId: "k", kind: "task", task: "k", ...local })], [], {
        machinePrices: { local: { usdPerHour: 1 } },
      }),
    );
    expect(r.total.machine).toMatchObject({ seconds: 0, open: 1 });
    expect(r.total.totalUsd).toBeNull();
  });

  it("keeps the model's reported cost apart from the one estimated from tokens, and an unpriced call unknown", () => {
    const r = ok(
      costOf(
        [...task("d-1", 0, 1, { ...local, role: "fixer" })],
        [
          line({ dispatchId: "d-1", agent: "parity:fixer", page: "/", costUsd: 2 }),
          line({
            dispatchId: "d-2",
            agent: "parity:porter",
            page: "/p",
            models: {
              "claude-sonnet-4-6": { input: 1_000_000, output: 0, cacheRead: 0, cacheWrite: 0 },
            },
          }),
          line({
            dispatchId: "d-3",
            agent: "parity:qa",
            page: "/p",
            model: "some-unknown-model",
            models: {
              "some-unknown-model": { input: 10, output: 10, cacheRead: 0, cacheWrite: 0 },
            },
          }),
        ],
        { by: "worker", machinePrices: { local: { usdPerHour: 0.5 } } },
      ),
    );
    expect(r.total.model.measuredUsd).toBe(2);
    expect(r.total.model.estimatedUsd).toBeGreaterThan(0);
    expect(r.total.model.unpriced).toBe(1);
    expect(r.total.totalUsd).toBeNull();
    // The dispatch is joined to its worker task through its id.
    expect(r.rows.find((x) => x.key === "local-1")).toMatchObject({
      model: { measuredUsd: 2 },
      machine: { usd: 0.5 },
      totalUsd: 2.5,
    });
  });

  it("says machine time is not recorded on an old log with no span, never a zero machine cost", () => {
    const r = ok(
      costOf(
        [
          ev(0, "agent-start", { id: "d-1", agent: "parity:fixer" }),
          ev(5, "agent-stop", { id: "d-1", ok: true }),
        ],
        [line({ dispatchId: "d-1", costUsd: 1 })],
        {},
      ),
    );
    expect(r.total.machine).toMatchObject({ price: "not recorded", usd: null });
    expect(r.total.totalUsd).toBeNull();
    expect(r.total.knownUsd).toBe(1);
    expect(r.notes[0]).toMatch(/machine time is unknown, not zero/);
  });

  it("says there is nothing to cost rather than a zero total", () => {
    expect(costOf([ev(0, "note")], [], {})).toMatchObject({ noData: true });
  });

  describe("the wait for a joined worker", () => {
    const joined = (n: string) => ({ worker: `joined-${n}`, workerKind: "joined", cpus: 2 });
    const wait = (min: number, ms: number, about: Record<string, unknown>) =>
      ev(min, "span", { kind: "wait:worker", ms, result: "ok", ...about });

    it("is said apart from the machine's work, per worker, and adds nothing to the price", () => {
      const r = ok(
        costOf(
          [
            wait(0, 90_000, { task: "a", name: "busy", ...joined("a") }),
            ...task("a", 2, 1, joined("a")),
            wait(0, 30_000, { task: "b", ...joined("b") }),
            ...task("b", 1, 0.5, joined("b")),
            // Nobody took it: its wait is still the run's, under no worker.
            wait(3, 10_000, { task: "c", result: "fallback" }),
          ],
          [],
          { by: "worker", machinePrices: { joined: { usdPerHour: 1 } } },
        ),
      );
      expect(r.rows.length).toBe(3);
      expect(r.total.workerWait).toEqual({ seconds: 130, tasks: 3 });
      expect(r.total.machine.seconds).toBe(5400);
      expect(r.total.totalUsd).toBeCloseTo(1.5);
      expect(r.rows.find((x) => x.key === "joined-a")).toMatchObject({
        machine: { seconds: 3600 },
        workerWait: { seconds: 90, tasks: 1 },
      });
      expect(r.rows.find((x) => x.key === "(none)")?.workerWait).toEqual({ seconds: 10, tasks: 1 });
      expect(renderCost(r)).toMatch(/total .*waiting for a worker 0h02m \(3 task\(s\)\)/);
      expect(renderCost(r)).toMatch(/joined-b .*waiting for a worker 30\.0s \(1 task\(s\)\)/);
    });

    it("reads not recorded when joined workers worked and no wait was written, never zero", () => {
      const r = ok(costOf([...task("a", 0, 1, joined("a"))], [], { by: "worker" }));
      expect(r.total.workerWait).toBeNull();
      expect(r.rows.find((x) => x.key === "joined-a")?.workerWait).toBeNull();
      expect(r.notes.join("\n")).toMatch(/no wait for one is recorded.*not recorded, not zero/);
      expect(renderCost(r)).toMatch(/total .*waiting for a worker not recorded/);
    });

    it("is not said at all where no joined worker ever was", () => {
      const r = ok(costOf([...task("l", 0, 1, local)], [], {}));
      expect(r.total).not.toHaveProperty("workerWait");
      expect(renderCost(r)).not.toMatch(/waiting for a worker/);
    });
  });
});
