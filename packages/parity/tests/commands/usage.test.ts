import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { usageCommand } from "../../src/commands/usage.ts";
import { type UsageLine, usageByRole } from "../../src/llm/usage.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const line = (o: Partial<UsageLine>): Partial<UsageLine> => ({
  ts: "2026-11-01T10:00:00.000Z",
  kind: "tool",
  feature: "step-recovery",
  provider: "anthropic",
  model: "claude-sonnet-5",
  ms: 1000,
  outcome: "ok",
  input: 100,
  output: 10,
  cacheRead: 900,
  cacheWrite: 0,
  costUsd: null,
  ...o,
});

describe("usageByRole", () => {
  const lines = [
    line({ ms: 1000 }),
    line({ ms: 2000, outcome: "empty" }),
    line({ ms: 9000, outcome: "error", input: null, output: null, cacheRead: null, cacheWrite: null }),
    line({ feature: "search-terms", model: "claude-haiku-4-5", ms: 300, cacheRead: 0, cacheWrite: 0 }),
  ];
  const r = usageByRole(lines);

  it("groups by feature and by model, most calls first", () => {
    expect(r.byFeature.map((x) => x.key)).toEqual(["step-recovery", "search-terms"]);
    expect(r.byModel.map((x) => x.key)).toEqual(["claude-sonnet-5", "claude-haiku-4-5"]);
    expect(r.total?.calls).toBe(4);
  });

  it("reports outcome counts, nearest-rank latency and cache hit ratio", () => {
    const s = r.byFeature[0];
    expect(s).toMatchObject({ calls: 3, ok: 1, empty: 1, errors: 1, p50Ms: 2000, p90Ms: 9000 });
    expect(s?.cacheHitRatio).toBeCloseTo(1800 / 2000);
    expect(s?.unmeasured).toBe(1);
    expect(r.byFeature[1]?.cacheHitRatio).toBe(0);
  });

  it("keeps unreported tokens null, never 0", () => {
    const r2 = usageByRole([line({ input: null, output: null, cacheRead: null, cacheWrite: null })]);
    expect(r2.total).toMatchObject({ input: null, cacheRead: null, cacheHitRatio: null, unmeasured: 1 });
  });
});

describe("parity usage", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let out: string[];
  let err: string[];
  beforeEach(() => {
    tmp = makeTmpDir();
    out = [];
    err = [];
    vi.spyOn(console, "log").mockImplementation((m) => void out.push(String(m)));
    vi.spyOn(console, "error").mockImplementation((m) => void err.push(String(m)));
  });
  afterEach(() => {
    vi.restoreAllMocks();
    tmp.cleanup();
  });
  const write = (ls: Array<Partial<UsageLine>>) =>
    writeFileSync(join(tmp.path, "llm-usage.jsonl"), ls.map((l) => JSON.stringify(l)).join("\n"));

  it("missing ledger exits 2 with 'nothing recorded', never a table of zeros", () => {
    expect(usageCommand({ dir: tmp.path })).toBe(2);
    expect(err.join()).toMatch(/nothing recorded/);
    expect(out).toEqual([]);
  });

  it("an empty ledger exits 2", () => {
    write([]);
    expect(usageCommand({ dir: tmp.path })).toBe(2);
    expect(err.join()).toMatch(/nothing recorded/);
  });

  it("--since that leaves nothing exits 2", () => {
    write([line({})]);
    expect(usageCommand({ dir: tmp.path, since: "2026-12-01T00:00:00Z" })).toBe(2);
    expect(err.join()).toMatch(/in that range/);
  });

  it("prints both tables, and --json the same data", () => {
    write([line({}), line({ feature: "explain" })]);
    expect(usageCommand({ dir: tmp.path })).toBe(0);
    const text = out.join("\n");
    expect(text).toMatch(/By feature/);
    expect(text).toMatch(/By model/);
    expect(text).toMatch(/step-recovery/);
    out.length = 0;
    expect(usageCommand({ dir: tmp.path, json: true })).toBe(0);
    const j = JSON.parse(out[0] as string);
    expect(j.byFeature).toHaveLength(2);
  });

  it("is mounted with its options", async () => {
    const { program } = await import("../../src/cli.ts");
    const flags = (program.commands.find((x) => x.name() === "usage")?.options ?? []).map(
      (o) => o.long,
    );
    expect(flags.length).toBeGreaterThanOrEqual(3);
    for (const f of ["--dir", "--since", "--json"]) expect(flags).toContain(f);
  });
});
