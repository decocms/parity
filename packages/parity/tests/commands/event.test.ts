import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { eventCommand } from "../../src/commands/event.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const tmp = makeTmpDir();
afterEach(() => tmp.cleanup());

describe("parity event round-summary", () => {
  it("appends the data unchanged", () => {
    const dir = tmp.path;
    const data = {
      round: 3,
      score: 94,
      prs: [{ n: 41, title: "fix header" }],
      hunt: { tested: 17, found: 4, filed: 4 },
      next: ["a", "b", "c"],
      text: "Done.",
    };
    expect(eventCommand("round-summary", { dir, data: JSON.stringify(data) })).toBe(0);
    const line = JSON.parse(readFileSync(join(dir, "events.jsonl"), "utf8").trim());
    const { ts, type, ...rest } = line;
    expect(ts).toBeTruthy();
    expect(type).toBe("round-summary");
    expect(rest).toEqual(data);
  });

  const paired = (id: string, score: number) => {
    const d = join(tmp.path, "parity-output", "runs", id);
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "report.json"), JSON.stringify({ timestamp: "2026-11-01T00:00:00.000Z", prodUrl: "https://prod.example.com", candUrl: "https://cand.example.com", verdict: { status: "warn", score } }));
  };
  const written = () => readFileSync(join(tmp.path, ".parity", "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));

  it("stamps a scored summary that names no run with the newest full paired run", () => {
    const dir = join(tmp.path, ".parity");
    mkdirSync(dir, { recursive: true });
    paired("2026-11-01T00-00-00-000Z", 89);
    expect(eventCommand("round-summary", { dir, data: JSON.stringify({ round: 7, score: 89 }) })).toBe(0);
    const [e, ...more] = written();
    expect(more).toHaveLength(0);
    expect(e).toMatchObject({ round: 7, score: 89, runId: "2026-11-01T00-00-00-000Z", runIdInferred: true });
  });

  it("keeps a runId the caller named, and writes the summary unstamped when no run exists (never invents one)", () => {
    const dir = join(tmp.path, ".parity");
    mkdirSync(dir, { recursive: true });
    expect(eventCommand("round-summary", { dir, data: JSON.stringify({ round: 1, score: 50 }) })).toBe(0);
    paired("2026-11-01T00-00-00-000Z", 89);
    expect(eventCommand("round-summary", { dir, data: JSON.stringify({ round: 2, score: 60, runId: "named" }) })).toBe(0);
    const [a, b] = written();
    expect(a.runId).toBeUndefined();
    expect(b.runId).toBe("named");
    expect(b.runIdInferred).toBeUndefined(); // a named id is the caller's declaration
  });
});
