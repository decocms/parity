import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { auditCommand } from "../../src/commands/audit.ts";
import type { AuditCommandOptions } from "../../src/commands/audit.ts";

/**
 * Issue #413: `audit --pages 20` used to silently audit the literal path
 * `/20` (a route that doesn't exist) and return a plausible-looking report
 * with real-looking issues — no warning, no error, ordinary failure exit
 * code. `--pages` is validated up front now: a bare-digits entry is rejected
 * before any browser launch, naming `--limit` (the flag that actually means
 * "a count", on `cache`/`cache-gap`).
 *
 * This test fails without the fix: before it, `parsePages` inside audit.ts
 * was a bare `split(",")` with no validation at all, so `auditCommand` would
 * proceed to (attempt to) launch a browser instead of returning 2 here.
 */
describe("auditCommand --pages validation (#413)", () => {
  let errSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    errSpy.mockRestore();
  });

  it("rejects --pages 20 (a count, not a path) and points at --limit", async () => {
    const opts = {
      url: "https://cand.example.com",
      viewport: "mobile",
      pages: "20",
      output: "./.tmp-audit-pages-test",
      failOn: "critical,high",
    } as AuditCommandOptions;
    const code = await auditCommand(opts);
    expect(code).toBe(2);
    const printed = errSpy.mock.calls.map((c) => String(c[0])).join("\n");
    expect(printed).toMatch(/--limit 20/);
  });
});
