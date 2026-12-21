import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SCENARIOS } from "../../src/engine/scenarios.ts";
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
function writeRun(id: string, report: Record<string, any>, shots: string[] = []) {
  const runDir = join(output, "runs", id);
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
    expect(m.deviceOnly.map((s) => s.id).sort()).toEqual(["ios-low-power", "voiceover"]);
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
    expect(row?.["returning"]?.state).toBe("inconclusive");
    expect(row?.["returning"]?.reason).toMatch(/stored nothing/);
    expect(row?.["low-power"]?.state).toBe("not-measured");
    expect(row?.["low-power"]?.reason).toMatch(/candidata/);
    expect(row?.["offline-after-load"]?.state).toBe("not-measured");
    expect(row?.["offline-after-load"]?.reason).toMatch(/CDP/);
    expect(row?.["keyboard"]?.state).toBe("inconclusive");
    // Every cell counted once: the counts are the grid, not a separate tally.
    const total = Object.values(m.counts).reduce((a, b) => a + b, 0);
    expect(total).toBe(m.pages.length * m.scenarios.length);
    expect(m.counts.pass).toBe(1);
    expect(m.notRun.map((s) => s.id)).not.toContain("slow-3g");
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
