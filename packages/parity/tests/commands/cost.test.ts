import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { costCommand } from "../../src/commands/cost.ts";
import { timeCommand } from "../../src/commands/time.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let tmp: ReturnType<typeof makeTmpDir>;
let out: string[];
let err: string[];
beforeEach(() => {
  tmp = makeTmpDir();
  out = [];
  err = [];
  vi.spyOn(console, "log").mockImplementation((s) => void out.push(String(s)));
  vi.spyOn(console, "error").mockImplementation((s) => void err.push(String(s)));
  vi.stubEnv("PARITY_MACHINE_PRICES", "");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  tmp.cleanup();
});

const log = (dir: string, events: Array<Record<string, unknown>>) => {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "events.jsonl"), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
};
const at = (min: number) =>
  new Date(Date.parse("2026-12-01T10:00:00Z") + min * 60_000).toISOString();

describe("parity cost", () => {
  it("prints machine time with its price `not set`, and the total unknown, not zero", () => {
    log(tmp.path, [
      {
        ts: at(0),
        type: "span-start",
        spanId: "a",
        kind: "task",
        task: "t",
        worker: "w",
        workerKind: "local",
      },
      { ts: at(60), type: "span-stop", spanId: "a", kind: "task", result: "done", ms: 3_600_000 },
    ]);
    expect(costCommand({ dir: tmp.path })).toBe(0);
    expect(out.join("\n")).toMatch(/machine 1h00m price not set \| total unknown/);
    out = [];
    expect(
      costCommand({ dir: tmp.path, json: true, machinePrices: '{"local":{"usdPerHour":2}}' }),
    ).toBe(0);
    expect(JSON.parse(out[0] as string).total.totalUsd).toBe(2);
  });

  it("refuses a bad --by or bad prices, and says no data on an empty migration", () => {
    log(tmp.path, [{ ts: at(0), type: "note" }]);
    expect(costCommand({ dir: tmp.path, by: "colour" })).toBe(2);
    expect(costCommand({ dir: tmp.path, machinePrices: "{" })).toBe(2);
    expect(costCommand({ dir: tmp.path })).toBe(2);
    expect(err.join("\n")).toMatch(/no data/);
  });
});

describe("parity time --steps", () => {
  it("reads an old log, compares it with another, and keeps --top and --compare to --steps", () => {
    const a = join(tmp.path, "a");
    const b = join(tmp.path, "b");
    log(a, [
      { ts: at(0), type: "agent-start", id: "d1", agent: "parity:fixer" },
      { ts: at(10), type: "agent-stop", id: "d1", ok: true },
    ]);
    log(b, [
      { ts: at(0), type: "agent-start", id: "d1", agent: "parity:fixer" },
      { ts: at(4), type: "agent-stop", id: "d1", ok: true },
    ]);
    expect(timeCommand({ dir: a, steps: true, compare: b })).toBe(0);
    const text = out.join("\n");
    expect(text).toMatch(/no span-\* line in this log/);
    expect(text).toMatch(/agent\s+0h10m\s+vs 0h04m\s+\+0h06m/);
    expect(timeCommand({ dir: a, top: "3" })).toBe(2);
    expect(timeCommand({ dir: a, steps: true, top: "0" })).toBe(2);
    expect(timeCommand({ dir: join(tmp.path, "none"), steps: true })).toBe(2);
  });
});
