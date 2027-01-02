import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderTimeline, timelineCommand } from "../../src/commands/timeline.ts";
import { emitMeasure } from "../../src/measure-event.ts";
import { computeTimeline } from "../../src/timeline/compute.ts";
import { registry } from "../../src/timeline/registry.ts";
import { EXIT_ANSWERS } from "../../src/timeline/tool-usage.ts";
import { ev, fixtureLog, toJsonl } from "./helpers.ts";

describe("parity timeline", () => {
  let dir: string;
  let out: string[];
  let err: string[];
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "tl-"));
    out = [];
    err = [];
    vi.spyOn(console, "log").mockImplementation((m) => void out.push(String(m)));
    vi.spyOn(console, "error").mockImplementation((m) => void err.push(String(m)));
  });
  afterEach(() => vi.restoreAllMocks());

  it("missing file exits 2 with 'nothing recorded', never a table", () => {
    expect(timelineCommand({ dir })).toBe(2);
    expect(err.join()).toMatch(/nothing recorded/);
    expect(out).toEqual([]);
  });

  it("an empty file exits 2", () => {
    writeFileSync(join(dir, "events.jsonl"), "");
    expect(timelineCommand({ dir })).toBe(2);
    expect(err.join()).toMatch(/nothing recorded/);
  });

  it("a filter that leaves nothing exits 2", () => {
    writeFileSync(join(dir, "events.jsonl"), toJsonl(fixtureLog()));
    expect(timelineCommand({ dir, round: "7" })).toBe(2);
    expect(err.join()).toMatch(/in that range/);
  });

  it("prints the report and --json prints the same data", () => {
    writeFileSync(join(dir, "events.jsonl"), toJsonl(fixtureLog()));
    expect(timelineCommand({ dir })).toBe(0);
    expect(out.join("\n")).toMatch(/still running or never reported \(1/);
    out.length = 0;
    expect(timelineCommand({ dir, json: true })).toBe(0);
    const j = JSON.parse(out[0] as string);
    expect(j.events.used).toBe(fixtureLog().length);
    expect(j.agents.total).toBe(4);
  });

  it("renders a sample (fixture log)", () => {
    const text = renderTimeline(computeTimeline(fixtureLog()));
    expect(text).toMatch(/Concurrency/);
    expect(text).toMatch(/Rework .* not reported/);
  });
});

describe("measure events", () => {
  it("are written when the dir exists, and never create it", () => {
    const base = mkdtempSync(join(tmpdir(), "tl-m-"));
    const missing = join(base, ".parity");
    emitMeasure(missing, { command: "run", seconds: 1, exit: 0 });
    expect(() => readFileSync(join(missing, "events.jsonl"))).toThrow();
    mkdirSync(missing);
    emitMeasure(missing, { command: "gate", seconds: 2, pages: 3, viewports: 2, exit: 1 });
    const line = JSON.parse(readFileSync(join(missing, "events.jsonl"), "utf8"));
    expect(line).toMatchObject({
      type: "measure",
      command: "gate",
      seconds: 2,
      pages: 3,
      viewports: 2,
      exit: 1,
    });
  });
});

describe("registration and consumers", () => {
  it("`timeline` is mounted with its options", async () => {
    const { program } = await import("../../src/cli.ts");
    const c = program.commands.find((x) => x.name() === "timeline");
    expect(c).toBeDefined();
    const flags = (c?.options ?? []).map((o) => o.long);
    expect(flags.length).toBeGreaterThan(4);
    for (const f of ["--dir", "--since", "--round", "--transcripts", "--prices", "--json"])
      expect(flags).toContain(f);
  });

  it("every command whose exit code is read as its answer exists under that name", async () => {
    await import("../../src/cli.ts");
    const paths = (registry() ?? []).map((e) => e.path);
    expect(EXIT_ANSWERS.size).toBeGreaterThan(20);
    for (const c of EXIT_ANSWERS) expect(paths).toContain(c);
  });

  it("the cockpit feed renders any event type, with no closed per-type table to miss one", () => {
    const src = readFileSync(join(__dirname, "../../../cockpit/src/lib/activity.ts"), "utf8");
    expect(src).toContain("{e.type}");
    expect(src).not.toMatch(/META\[/);
  });

  it("an unknown event type does not disturb the timeline", () => {
    const t = computeTimeline([...fixtureLog(), ev(61, "brand-new-type", { x: 1 })]);
    expect(t.agents.total).toBe(4);
  });
});
