import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SCENARIOS } from "../../src/engine/scenarios.ts";
import { readingsDir } from "../../src/hub/measure-now.ts";
import { scenarioMatrix, scenarioShot } from "../../src/hub/scenarios.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let tmp: ReturnType<typeof makeTmpDir>;
let dir: string;
let output: string;
beforeEach(() => {
  tmp = makeTmpDir();
  dir = join(tmp.path, ".parity");
  output = join(dir, "parity-output");
  mkdirSync(output, { recursive: true });
});
afterEach(() => tmp.cleanup());

// biome-ignore lint/suspicious/noExplicitAny: a raw report.json fixture
function writeRun(id: string, report: Record<string, any>, shots: string[] = [], into = output) {
  const runDir = join(into, "runs", id);
  mkdirSync(join(runDir, "screenshots"), { recursive: true });
  writeFileSync(join(runDir, "report.json"), JSON.stringify({ id, timestamp: id, ...report }));
  for (const s of shots) writeFileSync(join(runDir, "screenshots", s), "png");
  return runDir;
}

const cap = (scenario: string, side: "prod" | "cand", page = "/p/x::mobile", over: Record<string, unknown> = {}) => ({
  scenario,
  key: `${page}::${scenario}`,
  viewport: "mobile",
  side,
  status: 200,
  finalUrl: `https://${side}.example.com/p/x`,
  screenshotPath: `/abs/run/screenshots/scenario-${scenario}-_p_x-mobile-${side}.png`,
  ...over,
});
const both = (s: string, page?: string) => [cap(s, "prod", page), cap(s, "cand", page)];

describe("scenarioMatrix", () => {
  it("with no scenario run: no matrix, every automated scenario listed as not run", () => {
    writeRun("2026-12-01T00-00-00Z", { issues: [], checks: [] });
    const m = scenarioMatrix(dir, output);
    expect(m.run).toBeNull();
    const automated = SCENARIOS.filter((s) => !s.manualOnly);
    expect(automated.length).toBeGreaterThan(0);
    expect(m.notRun.map((s) => s.id)).toEqual(automated.map((s) => s.id));
    expect(m.deviceOnly.map((s) => s.id).sort()).toEqual(["inapp-instagram-app", "ios-low-power", "voiceover"]);
  });

  it("greens a cell only when both sides were captured, readable and judged clean", () => {
    writeRun("2026-12-02T00-00-00Z", {
      scenarioRun: {
        requested: ["slow-3g", "inapp-facebook", "returning", "low-power", "offline-after-load", "keyboard"],
        captures: [
          ...both("slow-3g"),
          ...both("inapp-facebook"),
          ...both("returning"),
          cap("low-power", "prod"), // cand never captured
          cap("offline-after-load", "prod"),
          cap("offline-after-load", "cand", undefined, { error: "scenario not applied: CDP" }),
          ...both("keyboard"),
        ],
      },
      issues: [
        { id: "a", check: "inapp-arrival", severity: "medium", summary: "params dropped", page: "/p/x::mobile::inapp-facebook" },
        // A finding on the base run's page key must never land in a scenario cell.
        { id: "b", check: "web-vitals-mobile", severity: "high", summary: "x", page: "/p/x::mobile" },
        { id: "c", check: "scenario-page-health", severity: "medium", summary: "both fail", page: "/p/x::mobile::keyboard", inconclusive: true },
      ],
      checks: [{ name: "returning-visit", data: { unjudged: ["/p/x::mobile::returning (cand stored nothing on the first visit)"] } }],
    });
    const m = scenarioMatrix(dir, output);
    const row = m.cells["/p/x::mobile"];
    expect(m.pages).toEqual(["/p/x::mobile"]);
    expect(row?.["slow-3g"]?.state).toBe("pass");
    expect(row?.["inapp-facebook"]?.state).toBe("warn");
    expect(row?.returning?.state).toBe("inconclusive");
    expect(row?.returning?.reason).toMatch(/stored nothing/);
    expect(row?.["low-power"]?.state).toBe("not-measured");
    expect(row?.["low-power"]?.reason).toMatch(/candidata/);
    expect(row?.["offline-after-load"]?.state).toBe("not-measured");
    expect(row?.["offline-after-load"]?.reason).toMatch(/CDP/);
    expect(row?.keyboard?.state).toBe("inconclusive");
    // Every cell counted once: the counts are the grid, not a separate tally.
    const total = Object.values(m.counts).reduce((a, b) => a + b, 0);
    expect(total).toBe(m.pages.length * m.scenarios.length);
    expect(m.counts.pass).toBe(1);
    expect(m.notRun.map((s) => s.id)).not.toContain("slow-3g");
  });

  it("a scenario no check judges reads as not judged when both sides opened clean, and says why", () => {
    writeRun("2026-12-02T00-00-00Z", {
      scenarioRun: { requested: ["keyboard", "a11y-tree", "private"], captures: [...both("keyboard"), ...both("a11y-tree"), ...both("private")] },
      issues: [],
      checks: [],
    });
    const m = scenarioMatrix(dir, output);
    const row = m.cells["/p/x::mobile"];
    for (const id of ["keyboard", "a11y-tree"]) {
      expect(row?.[id]?.state).toBe("inconclusive");
      expect(row?.[id]?.reason).toMatch(/^só a abertura da página foi verificada/);
    }
    // False positive: the clean context's question is the page load itself, and a check answers it.
    expect(row?.private?.state).toBe("pass");
    expect(m.counts.pass).toBe(1);
    expect(m.automated.filter((s) => s.unchecked).map((s) => s.id)).toEqual(["keyboard", "a11y-tree"]);
  });

  it("fails a cell on a high finding and reads the newest run that has scenarios", () => {
    writeRun("2026-12-03T00-00-00Z", {
      scenarioRun: { requested: ["slow-3g"], captures: both("slow-3g", "/::mobile") },
      issues: [{ id: "x", check: "scenario-page-health", severity: "high", summary: "503", page: "/::mobile::slow-3g" }],
      checks: [],
    });
    writeRun("2026-12-04T00-00-00Z", { issues: [], checks: [] }); // newer, no scenarios
    const m = scenarioMatrix(dir, output);
    expect(m.run?.id).toBe("2026-12-03T00-00-00Z");
    expect(m.cells["/::mobile"]?.["slow-3g"]?.state).toBe("fail");
  });

  it("says so when the run asked for scenarios but recorded none", () => {
    writeRun("2026-12-05T00-00-00Z", { scenarioRun: { requested: ["slow-3g"], captures: [], skippedReason: "golden run" }, issues: [], checks: [] });
    const m = scenarioMatrix(dir, output);
    expect(m.pages).toEqual([]);
    expect(m.skippedReason).toBe("golden run");
  });
});

/** The two events "Testar agora" leaves for a scenario pass. */
function asked(id: string, runId: string, o: Record<string, unknown> = {}) {
  const ev = [
    { ts: "2026-12-10T00:00:00Z", type: "measure-now-start", id, kind: "scenarios", pages: ["/p/x"], by: "ana@example.com", scenarios: ["slow-3g"], ...o },
    { ts: "2026-12-10T00:05:00Z", type: "measure-now-end", id, kind: "scenarios", by: "ana@example.com", outcome: "measured", runId },
  ];
  writeFileSync(join(dir, "events.jsonl"), `${ev.map((e) => JSON.stringify(e)).join("\n")}\n`, { flag: "a" });
}

/** The two events of a scenario test, with the end exactly as measureNow records it. */
function ended(id: string, end: Record<string, unknown>) {
  const ev = [
    { ts: "2026-12-10T00:00:00Z", type: "measure-now-start", id, kind: "scenarios", pages: ["/p/x"], by: "ana@example.com", scenarios: ["slow-3g"] },
    { ts: "2026-12-10T00:05:00Z", type: "measure-now-end", id, kind: "scenarios", by: "ana@example.com", ...end },
  ];
  writeFileSync(join(dir, "events.jsonl"), `${ev.map((e) => JSON.stringify(e)).join("\n")}\n`, { flag: "a" });
}

describe("scenarioMatrix over the readings", () => {
  it("reads a pass asked in the hub, newest first beside the migration's runs, with who asked and the commit", () => {
    writeRun("2026-12-06T00-00-00Z", { scenarioRun: { requested: ["slow-3g"], captures: both("slow-3g") }, issues: [], checks: [] });
    writeRun(
      "2026-12-09T00-00-00Z",
      { scenarioRun: { requested: ["inapp-instagram"], captures: both("inapp-instagram") }, issues: [], checks: [] },
      [],
      readingsDir(dir),
    );
    asked("m-1", "2026-12-09T00-00-00Z", { commit: "0123456789" });
    const m = scenarioMatrix(dir, output);
    expect(m.runs.map((r) => [r.id, r.from])).toEqual([
      ["2026-12-09T00-00-00Z", "reading"],
      ["2026-12-06T00-00-00Z", "run"],
    ]);
    expect(m.run).toMatchObject({ id: "2026-12-09T00-00-00Z", by: "ana@example.com", commit: "0123456789" });
    expect(m.cells["/p/x::mobile"]?.["inapp-instagram"]?.state).toBe("pass");
    // The older one is still there to open.
    expect(scenarioMatrix(dir, output, "2026-12-06T00-00-00Z").cells["/p/x::mobile"]?.["slow-3g"]?.state).toBe("pass");
    // Its screenshots are served from the readings too, by name only.
    const shot = "scenario-inapp-instagram-_p_x-mobile-cand.png";
    writeRun(
      "2026-12-09T00-00-00Z",
      { scenarioRun: { requested: ["inapp-instagram"], captures: both("inapp-instagram") }, issues: [], checks: [] },
      [shot],
      readingsDir(dir),
    );
    expect(scenarioShot(dir, output, "2026-12-09T00-00-00Z", shot)?.toString()).toBe("png");
  });

  it("an unreadable pass the hub asked for is the latest word, never replaced by an older green one", () => {
    writeRun("2026-12-06T00-00-00Z", { scenarioRun: { requested: ["slow-3g"], captures: both("slow-3g") }, issues: [], checks: [] });
    const torn = join(readingsDir(dir), "runs", "2026-12-09T00-00-00Z");
    mkdirSync(torn, { recursive: true });
    writeFileSync(join(torn, "report.json"), '{"timestamp": "2026-12-09T00-00-00Z", "scenarioRun": {');
    // What measureNow records for it: failed, with the run it left.
    ended("m-1", { outcome: "failed", runId: "2026-12-09T00-00-00Z", reason: "exit 1, no report: boom" });
    const m = scenarioMatrix(dir, output);
    expect(m.run?.id).toBe("2026-12-09T00-00-00Z");
    expect(m.run?.unreadable).toMatch(/não pôde ser lido/);
    expect(m.pages).toEqual([]);
    expect(m.counts.pass).toBe(0);
    // Said as not run, every one of them: nothing of it counts.
    expect(m.notRun).toHaveLength(m.automated.length);
    expect(m.runs).toHaveLength(2);
  });

  it("a test that crashed before leaving a run is the latest word too; one a person stopped is not", () => {
    writeRun("2026-12-06T00-00-00Z", { scenarioRun: { requested: ["slow-3g"], captures: both("slow-3g") }, issues: [], checks: [] });
    // What measureNow records when the command left no folder: failed, no runId.
    ended("m-1", { outcome: "failed", reason: "exit null, no report: killed" });
    const m = scenarioMatrix(dir, output);
    expect(m.runs).toHaveLength(2);
    expect(m.run).toMatchObject({ id: "m-1", from: "reading", by: "ana@example.com", unreadable: expect.stringMatching(/falhou/) });
    expect(m.counts.pass).toBe(0);
    // False positive: a stop says nothing about the candidate, and the pass before it stays the newest.
    tmp.cleanup();
    mkdirSync(output, { recursive: true });
    writeRun("2026-12-06T00-00-00Z", { scenarioRun: { requested: ["slow-3g"], captures: both("slow-3g") }, issues: [], checks: [] });
    ended("m-2", { outcome: "stopped" });
    expect(scenarioMatrix(dir, output).run?.id).toBe("2026-12-06T00-00-00Z");
  });

  it("false positive: a torn report nobody asked for as a scenario pass is not listed", () => {
    const torn = join(readingsDir(dir), "runs", "2026-12-09T00-00-00Z");
    mkdirSync(torn, { recursive: true });
    writeFileSync(join(torn, "report.json"), "{");
    writeRun("2026-12-08T00-00-00Z", { verdict: { score: 90 } }, [], readingsDir(dir)); // a parity reading
    const m = scenarioMatrix(dir, output);
    expect(m.run).toBeNull();
    expect(m.runs).toEqual([]);
    expect(m.automated.length).toBeGreaterThan(0);
  });
});

describe("scenarioShot", () => {
  it("serves only a screenshot the run's scenarioRun lists", () => {
    const listed = "scenario-slow-3g-_p_x-mobile-cand.png";
    writeRun("r1", { scenarioRun: { requested: ["slow-3g"], captures: [cap("slow-3g", "cand")] } }, [listed, "scenario-other.png", "home-mobile-cand.png"]);
    expect(scenarioShot(dir, output, "r1", listed)?.toString()).toBe("png");
    expect(scenarioShot(dir, output, "r1", "scenario-other.png")).toBeNull();
    expect(scenarioShot(dir, output, "r1", "home-mobile-cand.png")).toBeNull();
    expect(scenarioShot(dir, output, "r1", "../report.json")).toBeNull();
    expect(scenarioShot(dir, output, "nope", listed)).toBeNull();
  });
});
