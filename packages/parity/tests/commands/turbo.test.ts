import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { turboCommand } from "../../src/commands/turbo.ts";
import { parseIntake } from "../../src/intake/schema.ts";
import { readTurbo, setTurbo } from "../../src/migrate/turbo.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

describe("turbo mode", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  const state = (extra = {}) =>
    writeFileSync(
      join(tmp.path, "migration.json"),
      JSON.stringify({ phase: "fix", budget: { maxParallel: 3 }, ...extra }),
    );
  beforeEach(() => {
    tmp = makeTmpDir("turbo-");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.restoreAllMocks();
    tmp.cleanup();
  });

  it("is off by default: absent in the state, absent in the intake", () => {
    state();
    expect(readTurbo(tmp.path)).toEqual({ turbo: false, source: "default" });
    expect(parseIntake({ budget: { maxParallel: 3 } }).intake?.budget?.turbo).toBeUndefined();
    expect(parseIntake({ budget: { turbo: "yes" } }).errors.length).toBeGreaterThan(0);
  });

  it("on/off writes budget.turbo, keeps the rest of the state, and records an event", () => {
    state({ round: 4 });
    expect(turboCommand("on", { dir: tmp.path })).toBe(0);
    const s = JSON.parse(readFileSync(join(tmp.path, "migration.json"), "utf8"));
    expect(s).toMatchObject({ phase: "fix", round: 4, budget: { maxParallel: 3, turbo: true } });
    expect(readFileSync(join(tmp.path, "events.jsonl"), "utf8")).toContain('"type":"turbo"');
    expect(readTurbo(tmp.path)).toEqual({ turbo: true, source: "event" });
    expect(turboCommand("off", { dir: tmp.path })).toBe(0);
    expect(readTurbo(tmp.path).turbo).toBe(false);
  });

  it("the last event beats a whole-file rewrite that dropped the flag", () => {
    state();
    setTurbo(tmp.path, true);
    state(); // the orchestrator rewrote migration.json from stale context
    expect(readTurbo(tmp.path).turbo).toBe(true);
    appendFileSync(join(tmp.path, "events.jsonl"), "not json\n");
    expect(readTurbo(tmp.path).turbo).toBe(true);
  });

  it("reads the flag the intake wrote when no event exists", () => {
    state({ budget: { turbo: true } });
    expect(readTurbo(tmp.path)).toEqual({ turbo: true, source: "state" });
  });

  it("refuses a missing migration.json and an unknown action, exit 1, writing nothing", () => {
    expect(turboCommand("on", { dir: tmp.path })).toBe(1);
    state();
    expect(turboCommand("fast", { dir: tmp.path })).toBe(1);
    expect(readTurbo(tmp.path).source).toBe("default");
  });
});
