import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loopStateCommand, stagnation } from "../../src/commands/loop.ts";

function migration(loop?: string) {
  const root = mkdtempSync(join(tmpdir(), "parity-loop-"));
  mkdirSync(join(root, ".parity"));
  writeFileSync(join(root, ".parity", "migration.json"), "{}");
  if (loop !== undefined) writeFileSync(join(root, ".parity", "loop.json"), loop);
  const sub = join(root, "apps", "web");
  mkdirSync(sub, { recursive: true });
  return { root, sub };
}
const run = (dir: string) => {
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const code = loopStateCommand({ dir, json: true });
  const out = JSON.parse(String(log.mock.calls.at(-1)?.[0]));
  return { code, out };
};

describe("parity loop state", () => {
  afterEach(() => vi.restoreAllMocks());
  it("reads the loop.json next to the nearest migration.json, even from a subdirectory", () => {
    const { sub } = migration(JSON.stringify({ drainForRestart: true, drainTurns: 2 }));
    expect(run(sub)).toMatchObject({ code: 1, out: { drainForRestart: true, drainTurns: 2 } });
  });
  it("not draining is exit 0, with or without a loop.json", () => {
    expect(run(migration(JSON.stringify({ drainForRestart: false })).sub).code).toBe(0);
    expect(run(migration().sub).code).toBe(0);
  });
  it("false-positive fixture: unreadable is never 'not draining'", () => {
    expect(run(migration("{nope").sub).code).toBe(2);
    expect(run(mkdtempSync(join(tmpdir(), "parity-nomig-"))).code).toBe(2);
  });
});

describe("stagnation gate", () => {
  // Rounds are windows of events stamped with `round`; `score` events carry none.
  let t = 0;
  const at = (e: Record<string, unknown>) => ({
    ts: new Date(Date.UTC(2026, 0, 1, 0, t++)).toISOString(),
    type: "",
    ...e,
  });
  const round = (r: number, created: number, score: number | null) => [
    at({ type: "phase-change", round: r }),
    ...(score === null ? [] : [at({ type: "score", score })]),
    at({ type: "findings-filed", round: r, created, regressions: 0, updated: 3 }),
  ];

  it("two rounds with nothing new and a flat score is stagnant", () => {
    const s = stagnation([...round(1, 4, 80), ...round(2, 0, 85), ...round(3, 0, 85)]);
    expect(s.verdict).toBe("stagnant");
    expect(s.rounds.map((r) => r.round)).toEqual([2, 3]);
  });

  it("false positive: no new findings while the score still rises is a converging loop", () => {
    expect(stagnation([...round(1, 0, 80), ...round(2, 0, 88)]).verdict).toBe("moving");
    expect(stagnation([...round(1, 0, 80), ...round(2, 2, 80)]).verdict).toBe("moving");
  });

  it("progress in one group is progress, though the average stands still", () => {
    const by = (r: number, groups: Record<string, number>) => {
      const [phase, score, filed] = round(r, 0, 90) as [object, object, object];
      return [phase, { ...score, groups }, filed] as ReturnType<typeof round>;
    };
    const was = by(1, { visual: 90, behaviour: 80, seo: 100 });
    const s = stagnation([...was, ...by(2, { visual: 80, behaviour: 90, seo: 100 })]);
    expect(s).toMatchObject({ verdict: "moving" });
    expect(s.reason).toContain("behaviour rose 80 → 90");
    // False positive: nothing rose, or the event of one round has no groups.
    expect(stagnation([...was, ...by(2, { visual: 90, behaviour: 80, seo: 100 })]).verdict).toBe(
      "stagnant",
    );
    expect(stagnation([...round(1, 0, 90), ...by(2, { visual: 90 })]).verdict).toBe("stagnant");
  });

  it("nothing recorded is inconclusive, never a verdict", () => {
    expect(stagnation([]).verdict).toBe("inconclusive");
    expect(stagnation(round(5, 0, 80)).verdict).toBe("inconclusive");
    expect(stagnation([...round(1, 0, null), ...round(2, 0, 80)]).verdict).toBe("inconclusive");
  });
});
