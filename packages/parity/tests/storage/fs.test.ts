import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  createRunDir,
  findComparableRuns,
  findPreviousRun,
  getRunPaths,
  listRuns,
  loadRun,
  newRunId,
  pruneRuns,
  writeRunReportHtml,
  writeRunReportJson,
} from "../../src/storage/fs.ts";
import type { Run } from "../../src/types/schema.ts";
import { makeRun } from "../helpers/make-run.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

describe("newRunId", () => {
  it("returns an ISO-like timestamp string", () => {
    const id = newRunId();
    expect(id).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z$/);
  });

  it("is monotonically unique over time", async () => {
    const a = newRunId();
    await new Promise((r) => setTimeout(r, 5));
    const b = newRunId();
    expect(b > a).toBe(true);
  });
});

describe("createRunDir + getRunPaths", () => {
  let dir: { path: string; cleanup: () => void };
  beforeEach(() => (dir = makeTmpDir()));
  afterEach(() => dir.cleanup());

  it("creates all subdirectories", () => {
    const p = createRunDir(dir.path, "run-1");
    expect(existsSync(p.runDir)).toBe(true);
    expect(existsSync(p.screenshotsDir)).toBe(true);
    expect(existsSync(p.harDir)).toBe(true);
    expect(existsSync(p.tracesDir)).toBe(true);
  });

  it("getRunPaths returns same paths without creating", () => {
    const p = getRunPaths(dir.path, "run-2");
    expect(p.reportJson).toBe(join(dir.path, "runs", "run-2", "report.json"));
    expect(existsSync(p.runDir)).toBe(false);
  });
});

describe("writeRunReportJson / writeRunReportHtml + loadRun", () => {
  let dir: { path: string; cleanup: () => void };
  beforeEach(() => (dir = makeTmpDir()));
  afterEach(() => dir.cleanup());

  it("writes report.json and report.html", () => {
    const p = createRunDir(dir.path, "run-w");
    const run = makeRun({ id: "run-w" });
    const jsonPath = writeRunReportJson(p.runDir, run);
    const htmlPath = writeRunReportHtml(p.runDir, "<html>x</html>");
    expect(existsSync(jsonPath)).toBe(true);
    expect(existsSync(htmlPath)).toBe(true);
    expect(readFileSync(htmlPath, "utf8")).toBe("<html>x</html>");
  });

  it("loadRun roundtrips a written run through Zod", () => {
    const p = createRunDir(dir.path, "run-rt");
    const run = makeRun({ id: "run-rt" });
    writeRunReportJson(p.runDir, run);
    const loaded = loadRun(dir.path, "run-rt");
    expect(loaded.id).toBe("run-rt");
  });

  it("loadRun throws when run is missing", () => {
    expect(() => loadRun(dir.path, "nope")).toThrow(/Run not found/);
  });

  it("loadRun throws when JSON does not match schema", () => {
    const p = createRunDir(dir.path, "bad");
    writeFileSync(p.reportJson, JSON.stringify({ not: "a run" }));
    expect(() => loadRun(dir.path, "bad")).toThrow();
  });

  // Issue #411: a full run's report.json was 93 MB, 95% of it raw page
  // HTML that no post-run reader (report/prompt/explain/compare/loadRun)
  // ever reads back — it's only needed by checks while the run is live.
  it("drops pages[].html on disk but keeps it on the in-memory run", () => {
    const p = createRunDir(dir.path, "run-html");
    const bigHtml = "<html>".padEnd(50_000, "x");
    const run = makeRun({
      id: "run-html",
      flowCaptures: [
        {
          flow: "homepage",
          side: "cand",
          viewport: "mobile",
          totalDurationMs: 100,
          pages: [
            {
              url: "https://cand.example.com/",
              finalUrl: "https://cand.example.com/",
              status: 200,
              viewport: "mobile",
              side: "cand",
              durationMs: 50,
              html: bigHtml,
              vitals: { lcp: null, cls: null, inp: null, fcp: null, ttfb: null },
              console: [],
              network: [],
              screenshotPath: "screenshots/home.png",
            },
          ],
        },
      ],
    });

    writeRunReportJson(p.runDir, run);

    // The in-memory object is untouched — checks running before this
    // write still see `html` (writeRunReportJson must strip, not mutate).
    expect(run.flowCaptures[0]?.pages[0]?.html).toBe(bigHtml);

    const onDisk = readFileSync(p.reportJson, "utf8");
    expect(onDisk).not.toContain(bigHtml);
    expect(onDisk).not.toContain('"html"');

    // Everything else about the page capture still round-trips.
    const loaded = loadRun(dir.path, "run-html");
    const loadedPage = loaded.flowCaptures[0]?.pages[0];
    expect(loadedPage?.url).toBe("https://cand.example.com/");
    expect(loadedPage?.html).toBeUndefined();
  });
});

describe("listRuns", () => {
  let dir: { path: string; cleanup: () => void };
  beforeEach(() => (dir = makeTmpDir()));
  afterEach(() => dir.cleanup());

  it("returns [] when runs directory does not exist", () => {
    expect(listRuns(dir.path)).toEqual([]);
  });

  it("lists runs sorted desc by id (newest first)", () => {
    const a = createRunDir(dir.path, "2026-01-01");
    writeRunReportJson(a.runDir, makeRun({ id: "2026-01-01" }));
    const b = createRunDir(dir.path, "2026-02-01");
    writeRunReportJson(b.runDir, makeRun({ id: "2026-02-01" }));
    const list = listRuns(dir.path);
    expect(list.map((r) => r.id)).toEqual(["2026-02-01", "2026-01-01"]);
  });

  it("falls back to run id when report.json cannot be read", () => {
    createRunDir(dir.path, "broken");
    const list = listRuns(dir.path);
    expect(list[0]?.id).toBe("broken");
    expect(list[0]?.timestamp).toBe("broken"); // fallback
  });
});

describe("findPreviousRun", () => {
  let dir: { path: string; cleanup: () => void };
  beforeEach(() => (dir = makeTmpDir()));
  afterEach(() => dir.cleanup());

  const HOSTS = { prodUrl: "https://prod.example.com", candUrl: "https://cand.example.com" };

  function writeRunFixture(
    id: string,
    over: Omit<Partial<Run>, "verdict"> & { verdict?: Partial<Run["verdict"]> } = {},
  ): void {
    const p = createRunDir(dir.path, id);
    const base = makeRun({ id, timestamp: `${id}T00:00:00Z`, ...HOSTS });
    const run = {
      ...base,
      ...over,
      verdict: { ...base.verdict, scoreVersion: 2, ...(over.verdict ?? {}) },
    };
    writeFileSync(p.reportJson, JSON.stringify(run));
  }

  it("returns the newest run matching the same host pair", () => {
    writeRunFixture("2026-01-01", { verdict: { score: 30 } });
    writeRunFixture("2026-02-01", { verdict: { score: 55 } });
    const prev = findPreviousRun(dir.path, HOSTS);
    expect(prev?.id).toBe("2026-02-01");
    expect(prev?.score).toBe(55);
  });

  it("excludes the current run id", () => {
    writeRunFixture("2026-01-01", { verdict: { score: 30 } });
    writeRunFixture("2026-02-01", { verdict: { score: 55 } });
    const prev = findPreviousRun(dir.path, { ...HOSTS, excludeRunId: "2026-02-01" });
    expect(prev?.id).toBe("2026-01-01");
  });

  it("skips runs against a different host pair", () => {
    writeRunFixture("2026-02-01", {
      prodUrl: "https://other-prod.com",
      verdict: { score: 90 },
    });
    expect(findPreviousRun(dir.path, HOSTS)).toBeNull();
  });

  it("matches by hostname, ignoring path/query differences", () => {
    writeRunFixture("2026-01-01", {
      prodUrl: "https://prod.example.com/home?x=1",
      verdict: { score: 42 },
    });
    expect(findPreviousRun(dir.path, HOSTS)?.score).toBe(42);
  });

  it("skips partial runs (verdict not authoritative)", () => {
    writeRunFixture("2026-02-01", { partial: true, verdict: { score: 80 } });
    writeRunFixture("2026-01-01", { verdict: { score: 20 } });
    expect(findPreviousRun(dir.path, HOSTS)?.id).toBe("2026-01-01");
  });

  it("skips an inconclusive run: its score (0) is not a measurement, so it is no band or delta baseline", () => {
    writeRunFixture("2026-02-01", { verdict: { score: 0, status: "inconclusive" } });
    writeRunFixture("2026-01-01", { verdict: { score: 93 } });
    expect(findPreviousRun(dir.path, HOSTS)?.id).toBe("2026-01-01");
    expect(findComparableRuns(dir.path, HOSTS, 5).map((r) => r.id)).toEqual(["2026-01-01"]);
  });

  it("skips runs from a different score formula version when requested", () => {
    writeRunFixture("2026-02-01", { verdict: { score: 0, scoreVersion: undefined } });
    writeRunFixture("2026-01-01", { verdict: { score: 33, scoreVersion: 2 } });
    const prev = findPreviousRun(dir.path, { ...HOSTS, scoreVersion: 2 });
    expect(prev?.id).toBe("2026-01-01");
  });

  it("tolerates unreadable report.json files", () => {
    const p = createRunDir(dir.path, "2026-02-01");
    writeFileSync(p.reportJson, "{not json");
    writeRunFixture("2026-01-01", { verdict: { score: 10 } });
    expect(findPreviousRun(dir.path, HOSTS)?.id).toBe("2026-01-01");
  });

  it("returns null when there is no comparable run", () => {
    expect(findPreviousRun(dir.path, HOSTS)).toBeNull();
  });

  describe("module-scoped comparability (M3 module scoring)", () => {
    it("only matches a previous run with the SAME module set", () => {
      writeRunFixture("2026-01-01", { verdict: { score: 40, modulesRun: ["e2e", "seo"] } });
      const prev = findPreviousRun(dir.path, { ...HOSTS, modulesRun: ["e2e", "seo"] });
      expect(prev?.id).toBe("2026-01-01");
    });

    it("skips a previous run whose module set differs (not apples-to-apples)", () => {
      writeRunFixture("2026-01-01", { verdict: { score: 40, modulesRun: ["e2e"] } });
      expect(findPreviousRun(dir.path, { ...HOSTS, modulesRun: ["e2e", "seo"] })).toBeNull();
    });

    it("module-set match is order/dedup independent", () => {
      writeRunFixture("2026-01-01", {
        verdict: { score: 40, modulesRun: ["seo", "e2e", "e2e"] },
      });
      const prev = findPreviousRun(dir.path, { ...HOSTS, modulesRun: ["e2e", "seo"] });
      expect(prev?.id).toBe("2026-01-01");
    });

    it("does not filter by module when the current run has no module data (legacy path)", () => {
      writeRunFixture("2026-01-01", { verdict: { score: 40, modulesRun: ["e2e"] } });
      const prev = findPreviousRun(dir.path, HOSTS);
      expect(prev?.id).toBe("2026-01-01");
    });

    it("treats a previous run with no modulesRun as an empty set for comparison", () => {
      writeRunFixture("2026-01-01", { verdict: { score: 40 } });
      expect(findPreviousRun(dir.path, { ...HOSTS, modulesRun: ["e2e"] })).toBeNull();
    });
  });
});

describe("pruneRuns (--keep-runs)", () => {
  let dir: { path: string; cleanup: () => void };
  beforeEach(() => (dir = makeTmpDir()));
  afterEach(() => dir.cleanup());

  const HOSTS = { prodUrl: "https://prod.example.com", candUrl: "https://cand.example.com" };
  const write = (id: string, hosts = HOSTS) =>
    writeFileSync(createRunDir(dir.path, id).reportJson, JSON.stringify(makeRun({ id, ...hosts })));
  const left = () => listRuns(dir.path).map((r) => r.id);

  it("keeps the n newest of the pair and spares protected, foreign and unreadable runs", () => {
    for (const id of ["2026-01", "2026-02", "2026-03", "2026-04", "2026-05"]) write(id);
    write("2026-00", { prodUrl: "https://other.com", candUrl: "https://cand.example.com" });
    createRunDir(dir.path, "2025-12"); // in progress: no report.json yet
    expect(left().length).toBe(7);

    const pruned = pruneRuns(dir.path, { ...HOSTS, keep: 2, protect: new Set(["2026-01"]) });

    expect(pruned.sort()).toEqual(["2026-02", "2026-03"]);
    expect(left().sort()).toEqual(["2025-12", "2026-00", "2026-01", "2026-04", "2026-05"]);
  });
});
