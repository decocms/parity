import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { scoreOf } from "../../../cockpit/src/lib/verdict.ts";
import { overview } from "../../src/hub/data.ts";
import { readiness } from "../../src/hub/readiness.ts";
import { scoreOfRecord } from "../../src/migrate/score.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const PROD = "https://prod.example.com";
const OLD = "https://old.example.com";
const PAGES = ["/", "/c/shoes", "/p/sku"];

const json = (p: string, v: unknown) => {
  mkdirSync(join(p, ".."), { recursive: true });
  writeFileSync(p, JSON.stringify(v));
};

describe("scoreOfRecord (#816): one score, every surface", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  /** A paired run under a per-round dir, the way the orchestrator lays them out. */
  const run = (round: string, id: string, score: number, over: Record<string, unknown> = {}) =>
    json(join(dir, "runs", round, "runs", id, "report.json"), {
      timestamp: `2026-11-${id}T00:00:00.000Z`,
      prodUrl: PROD,
      candUrl: "https://cand.example.com",
      viewports: ["desktop"],
      verdict: { status: "warn", score },
      ...over,
    });
  const events = (...e: object[]) =>
    writeFileSync(join(dir, "events.jsonl"), e.map((x) => `${JSON.stringify({ ts: "2026-11-20T00:00:00Z", ...x })}\n`).join(""));
  const scoped = { pagePairs: [{ viewport: "desktop", requested: { prod: "/" }, measured: { prod: "/", cand: "/" } }] };
  const surfaces = () => {
    const o = overview(dir);
    const r = readiness(dir).items.find((i) => i.id === "score");
    return { sor: scoreOfRecord(dir), o, r, cockpit: scoreOf(o, [55]) };
  };

  beforeEach(() => {
    tmp = makeTmpDir("score-of-record-");
    dir = join(tmp.path, ".parity");
    mkdirSync(dir, { recursive: true });
    json(join(dir, "migration.json"), { parity: { target: 97 } });
    json(join(dir, "migration-plan.json"), { url: PROD, components: [], pages: PAGES.map((path) => ({ path, kind: "other" })) });
    // The closing run, then everything an agent runs after it: a full diagnostic, a scoped spot
    // check, and a reference comparison against the old site — each newer, each a trap.
    run("r3-prod", "10", 91);
    run("r3-ab-ref", "11", 70);
    run("r3-grid-check", "12", 99, scoped);
    run("r3-v7", "13", 79, { prodUrl: OLD });
  });
  afterEach(() => tmp.cleanup());

  it("a declared closing run wins over newer diagnostic, scoped and old-site runs, on every surface, with its id", () => {
    // The last score event is the old-site reference: the cockpit used to show it.
    events({ type: "source-run", round: 3, source: "measure", found: 4, runId: "10" }, { type: "score", score: 79 });
    const { sor, o, r, cockpit } = surfaces();
    expect(sor).toMatchObject({ measured: true, score: 91, runId: "10", declared: true });
    expect(sor.measured && sor.caveat).toBeFalsy();
    expect(o.scoreOfRecord).toEqual(sor);
    expect(o.coverage).toMatchObject({ score: 91, scoreRun: "10" });
    expect(r).toMatchObject({ status: "fail", link: "run:10" });
    expect(r?.detail).toBe("91 de meta 97 (run 10)");
    expect(cockpit).toEqual({ value: 91, delta: null, runId: "10", declared: true });
  });

  it("a round-summary naming the run declares it too, the newest declaration wins", () => {
    events({ type: "source-run", source: "measure", runId: "11" }, { type: "round-summary", round: 3, score: 91, runId: "10" });
    expect(scoreOfRecord(dir)).toMatchObject({ runId: "10", declared: true });
  });

  it("nothing declared falls back to the newest full prod run, and says it is not declared", () => {
    events({ type: "source-run", source: "measure", found: 2 }); // no runId: not a declaration
    const { sor, o, r, cockpit } = surfaces();
    // 13 is the old site and 12 a 1-of-3-pages subset: the full prod run 11 is the fallback.
    expect(sor).toMatchObject({ measured: true, score: 70, runId: "11", declared: false, caveat: "not a declared closing measurement" });
    expect(o.coverage).toMatchObject({ score: 70, scoreRun: "11" });
    expect(r?.detail).toBe("70 de meta 97 (run 11, não é uma medição de fechamento declarada)");
    expect(cockpit).toMatchObject({ value: 70, runId: "11", declared: false });
  });

  it("a later round-summary with a score and no runId makes the declared run stale: the newest full run stands, the report rides beside it", () => {
    // The shape a live pilot emitted: round 3 declared run 10, rounds 4 and 5 closed with no runId.
    events(
      { type: "round-summary", round: 3, score: 91, runId: "10" },
      { type: "round-summary", round: 4, score: 93, adjusted: 96 },
    );
    const sor = scoreOfRecord(dir);
    expect(sor).toMatchObject({ measured: true, runId: "11", declared: false, reported: { round: 4, score: 93, adjusted: 96 } });
    expect(sor.measured && sor.caveat).toContain("round 4 closed without a run id");
    expect(overview(dir).scoreOfRecord).toEqual(sor);
  });

  it("a stamped (inferred) runId is not a declaration: it is the newest full run, flagged, with the summary's numbers beside it", () => {
    // The CLI stamped round 4 with run 11 (the newest full run); the orchestrator declared 10 in round 3.
    events(
      { type: "round-summary", round: 3, score: 91, runId: "10" },
      { type: "round-summary", round: 4, score: 93, runId: "11", runIdInferred: true },
    );
    const sor = scoreOfRecord(dir);
    expect(sor).toMatchObject({ measured: true, runId: "11", declared: false, reported: { round: 4, score: 93 } });
    // The summary said 93, the run it was stamped with measured 70: both stay visible, the run as the measurement.
    expect(sor.measured && sor.score).toBe(70);
    expect(sor.measured && sor.caveat).toContain("round 4 closed without a run id");
  });

  it("an inferred stamp alone declares nothing, and an explicit declaration after it still wins", () => {
    events({ type: "round-summary", round: 4, score: 93, runId: "10", runIdInferred: true });
    expect(scoreOfRecord(dir)).toMatchObject({ runId: "11", declared: false }); // 10 is not taken on the CLI's word
    events({ type: "round-summary", round: 4, score: 93, runId: "10", runIdInferred: true }, { type: "round-summary", round: 5, score: 91, runId: "10" });
    expect(scoreOfRecord(dir)).toMatchObject({ runId: "10", declared: true });
  });

  it("the declared run stays declared when it is also the newest full run, and a runId-less summary BEFORE it changes nothing", () => {
    events({ type: "round-summary", round: 2, score: 60 }, { type: "round-summary", round: 3, score: 70, runId: "11" });
    const sor = scoreOfRecord(dir);
    expect(sor).toMatchObject({ runId: "11", declared: true });
    expect(sor.measured && sor.reported).toBeUndefined();
  });

  it("readiness evidence is shown from the repo root, never as this host's absolute path", () => {
    events({ type: "source-run", round: 3, source: "measure", runId: "10" });
    const withEvidence = readiness(dir).items.filter((i) => i.evidence);
    // Floor: the score item carries the run's report.json, so an empty list would pass vacuously.
    expect(withEvidence.length).toBeGreaterThan(0);
    for (const i of withEvidence) expect(i.evidence).not.toMatch(/^\/|^[A-Za-z]:\\/);
    expect(withEvidence.find((i) => i.id === "score")?.evidence).toBe(".parity/runs/r3-prod/runs/10/report.json");
  });

  it("a declared run that measured another host is not taken; the fallback says why", () => {
    events({ type: "round-summary", round: 3, runId: "13" });
    const sor = scoreOfRecord(dir);
    expect(sor).toMatchObject({ runId: "11", declared: false });
    expect(sor.measured && sor.caveat).toContain("old.example.com");
  });

  it("old-site runs alone are 'not measured', never their score, even with score events on file", () => {
    tmp.cleanup();
    tmp = makeTmpDir("score-of-record-old-");
    dir = join(tmp.path, ".parity");
    json(join(dir, "migration.json"), { parity: { target: 70 } });
    json(join(dir, "migration-plan.json"), { url: PROD, components: [], pages: [{ path: "/", kind: "home" }] });
    run("r1-v7", "13", 79, { prodUrl: OLD });
    run("r1-v7", "14", 81, { prodUrl: OLD });
    events({ type: "source-run", source: "measure", runId: "14" }, { type: "score", score: 81 });
    const { sor, o, r, cockpit } = surfaces();
    expect(sor.measured).toBe(false);
    expect(o.coverage.score).toBeNull();
    expect(o.coverage.scoreRun).toBeNull();
    expect(r?.status).toBe("unknown");
    expect(r?.detail).not.toMatch(/79|81/);
    // the cockpit does not fall back to the score events when the server answered "not measured"
    expect(cockpit).toBeNull();
  });
});
