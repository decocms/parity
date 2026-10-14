import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * `--prod` on `parity check` is a plain option, not `requiredOption`, because
 * content-freshness has no prod side (#484). The manual guard in the action is
 * the only thing keeping every other check from running prod-less.
 */
async function runCheck(args: string[]) {
  const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
  const log = vi.spyOn(console, "log").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
    throw new Error(`exit ${code}`);
  }) as never);
  const { program } = await import("../../src/cli.ts");
  await program.parseAsync(["check", ...args], { from: "user" }).catch(() => {});
  return {
    exit: vi.mocked(process.exit).mock.calls[0]?.[0],
    stderr: error.mock.calls.map((c) => c.join(" ")).join("\n"),
    stdout: [...log.mock.calls, ...write.mock.calls].map((c) => String(c[0])).join("\n"),
  };
}

const PROD_MISSING = "required option '--prod <url>' not specified";

describe("parity check --prod", () => {
  afterEach(() => vi.restoreAllMocks());

  it("a regular check without --prod exits 2 with the required-option message", async () => {
    const r = await runCheck(["console-errors-baseline", "--cand", "https://cand.example.com"]);
    expect(r.exit).toBe(2);
    expect(r.stderr).toContain(PROD_MISSING);
  });

  it("content-freshness without --prod is not stopped by that guard", async () => {
    // Not a git repo: the check itself answers (inconclusive), before any fetch.
    const notRepo = mkdtempSync(join(tmpdir(), "parity-check-prod-"));
    const r = await runCheck([
      "content-freshness",
      "--cand",
      "https://cand.example.com",
      "--repo",
      notRepo,
      "--json",
    ]);
    expect(r.stderr).not.toContain(PROD_MISSING);
    expect(JSON.parse(r.stdout).status).toBe("inconclusive");
  });
});
