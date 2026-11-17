import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("open", () => ({ default: vi.fn(async () => undefined) }));

import { ensureReportHtml, reportCommand } from "../../src/commands/report.ts";
import { writeRunReport } from "../../src/commands/run.ts";
import { extractReportSection } from "../../src/report/extract-section.ts";
import { NETWORK_TABLE_MAX_ROWS, renderHtmlReport } from "../../src/report/render.ts";
import { WATERFALL_MAX_BARS, renderWaterfall } from "../../src/report/waterfall.ts";
import { createRunDir, loadRunDir } from "../../src/storage/fs.ts";
import type { NetworkEntry } from "../../src/types/schema.ts";
import { makePageCapture } from "../helpers/make-page-capture.ts";
import { makeRun } from "../helpers/make-run.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let dir: { path: string; cleanup: () => void };
beforeEach(() => {
  dir = makeTmpDir();
  vi.spyOn(console, "log").mockImplementation(() => {});
});
afterEach(() => {
  dir.cleanup();
  vi.restoreAllMocks();
});

describe("parity run — report.html is opt-in", () => {
  it("without --html writes report.json only and points at `parity report <runDir>`", () => {
    const paths = createRunDir(dir.path, "run-a");
    const lines = writeRunReport(paths, makeRun({ id: "run-a" }), false);
    expect(existsSync(paths.reportJson)).toBe(true);
    expect(existsSync(paths.reportHtml)).toBe(false);
    expect(lines).toContain(`HTML report: parity report ${paths.runDir}`);
  });

  it("with --html writes both and points at the file", () => {
    const paths = createRunDir(dir.path, "run-b");
    const lines = writeRunReport(paths, makeRun({ id: "run-b" }), true);
    expect(readFileSync(paths.reportHtml, "utf8")).toMatch(/^<!DOCTYPE html>/);
    expect(lines).toEqual([`→ ${paths.reportHtml}`]);
  });
});

describe("parity report — renders report.html on demand", () => {
  it("the command `parity run` prints renders the file from report.json", async () => {
    const paths = createRunDir(dir.path, "run-c");
    const [, hint] = writeRunReport(paths, makeRun({ id: "run-c" }), false);
    const target = hint?.replace("HTML report: parity report ", "") ?? "";
    // Different --output than the run used: the printed run dir must still resolve.
    expect(await reportCommand(target, { output: "/nonexistent" })).toBe(0);
    expect(readFileSync(paths.reportHtml, "utf8")).toMatch(/^<!DOCTYPE html>/);
  });

  it("resolves a bare run id under --output too", async () => {
    const paths = createRunDir(dir.path, "run-d");
    writeRunReport(paths, makeRun({ id: "run-d" }), false);
    expect(await reportCommand("run-d", { output: dir.path })).toBe(0);
    expect(existsSync(paths.reportHtml)).toBe(true);
  });

  it("--section <tab> (HTML slice) works on a run that never wrote report.html", async () => {
    const paths = createRunDir(dir.path, "run-e");
    writeRunReport(paths, makeRun({ id: "run-e" }), false);
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    expect(await reportCommand("run-e", { output: dir.path, section: "summary" })).toBe(0);
    expect(out.mock.calls.flat().join("")).toContain('class="tab-help"');
  });

  it("keeps an existing report.html (benchmark/vitals/cache write their own renderer's page)", () => {
    const paths = createRunDir(dir.path, "run-f");
    writeRunReport(paths, makeRun({ id: "run-f" }), false);
    writeFileSync(paths.reportHtml, "<html>benchmark</html>");
    expect(ensureReportHtml(paths).rendered).toBe(false);
    expect(readFileSync(paths.reportHtml, "utf8")).toBe("<html>benchmark</html>");
  });

  it("fails, without writing a file, when the run has no report.json", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const paths = createRunDir(dir.path, "run-g");
    expect(await reportCommand("run-g", { output: dir.path })).toBe(1);
    expect(existsSync(paths.reportHtml)).toBe(false);
    expect(err).toHaveBeenCalled();
  });
});

describe("Network tab — capped row table", () => {
  const entry = (i: number, over: Partial<NetworkEntry> = {}): NetworkEntry => ({
    url: `https://cand.example/asset-${i}.js`,
    method: "GET",
    status: 200,
    resourceType: "script",
    fromCache: false,
    bytes: i,
    durationMs: 10,
    cacheControl: null,
    serverTiming: null,
    decoSection: null,
    ...over,
  });

  function runWith(n: number) {
    const network = Array.from({ length: n }, (_, i) => entry(i));
    return makeRun({
      flowCaptures: [
        {
          flow: "homepage",
          side: "cand",
          viewport: "mobile",
          totalDurationMs: 1,
          pages: [makePageCapture({ side: "cand", url: "https://cand.example/", network })],
        },
      ],
    });
  }

  const rowsIn = (html: string) => (html.match(/<tr data-cat=/g) ?? []).length;

  it("caps the rows and states the real total, which matches report.json", () => {
    const n = NETWORK_TABLE_MAX_ROWS + 37;
    const run = runWith(n);
    const html = renderHtmlReport(run, "/tmp/run");
    const total = (
      extractReportSection({ kind: "json", section: "network", run }) as {
        total: number;
      }
    ).total;
    expect(total).toBe(n);
    expect(rowsIn(html)).toBe(NETWORK_TABLE_MAX_ROWS);
    expect(html).toContain(`Network · ${total} requests`);
    expect(html).toContain(`Showing ${NETWORK_TABLE_MAX_ROWS} of ${total} requests`);
    expect(html).toContain("+37 more in report.json");
  });

  it("keeps the heaviest rows when it cuts", () => {
    const html = renderHtmlReport(runWith(NETWORK_TABLE_MAX_ROWS + 5), "/tmp/run");
    // The Cache tab lists requests too; look only at the Network table.
    const table = html.slice(html.indexOf('id="net-table"'));
    expect(table).toContain(`asset-${NETWORK_TABLE_MAX_ROWS + 4}.js`);
    expect(table).not.toContain('href="https://cand.example/asset-0.js"');
  });

  it("caps waterfall bars per page and says how many it cut", () => {
    const n = WATERFALL_MAX_BARS + 9;
    const timed = Array.from({ length: n }, (_, i) => entry(i, { startMs: i, endMs: i + 5 }));
    const svg = renderWaterfall(timed);
    expect((svg.match(/<rect /g) ?? []).length).toBe(WATERFALL_MAX_BARS);
    expect(svg).toContain(`First ${WATERFALL_MAX_BARS} of ${n} timed requests`);
    expect(renderWaterfall(timed.slice(0, 3))).not.toContain("more in report.json");
  });

  it("under the cap: every row, no truncation note", () => {
    const html = renderHtmlReport(runWith(3), "/tmp/run");
    expect(rowsIn(html)).toBe(3);
    expect(html).not.toContain("more in report.json");
  });
});

// report.json written without the HTML still round-trips — nothing the renderer needs was lost.
it("report.json alone is enough to render", () => {
  const paths = createRunDir(dir.path, "run-h");
  writeRunReport(paths, makeRun({ id: "run-h" }), false);
  expect(renderHtmlReport(loadRunDir(paths.runDir), paths.runDir)).toMatch(/^<!DOCTYPE html>/);
});
