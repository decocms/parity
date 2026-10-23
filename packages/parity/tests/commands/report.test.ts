import { afterEach, describe, expect, it, vi } from "vitest";
import { reportCommand } from "../../src/commands/report.ts";
import type { ReportSection } from "../../src/report/extract-section.ts";

describe("reportCommand — removed sections", () => {
  afterEach(() => vi.restoreAllMocks());

  // A removed tab must fail loudly and say where it went: an empty stdout with exit 0 reads as
  // "extracted, nothing in it" to a script that still passes the old name.
  it.each([
    ["prompt", "parity prompt <runId>"],
    ["sidebyside", "parity cockpit"],
  ])("--section %s exits 1 pointing at %s", async (section, pointer) => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const out = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const code = await reportCommand("no-such-run", {
      output: "/nonexistent",
      section: section as ReportSection,
    });
    expect(code).toBe(1);
    expect(err.mock.calls.flat().join(" ")).toContain(pointer);
    expect(out).not.toHaveBeenCalled();
  });
});
