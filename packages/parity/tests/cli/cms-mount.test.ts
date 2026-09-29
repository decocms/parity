import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

/**
 * `parity cms` mounts @decocms/vtex-cms's tree under parity's root, and parity's root has its own
 * `--version`. Without positional options that root flag wins: `parity cms schema push --version
 * 1.2.0` printed parity's version and exited 0 — a publish that did nothing and said nothing.
 */
describe("parity cms — mounted tree", () => {
  afterEach(() => vi.restoreAllMocks());

  it("`--version` depois de um subcomando vai para o subcomando, nao imprime a versao do parity", async () => {
    const home = process.env.HOME;
    process.env.HOME = mkdtempSync(join(tmpdir(), "parity-cms-mount-"));
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process, "exit").mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
    try {
      const { program } = await import("../../src/cli.ts");
      await program
        .parseAsync(["cms", "schema", "push", "--version", "9.9.9"], { from: "user" })
        .catch(() => {});
    } finally {
      process.env.HOME = home;
    }
    // Reached the command: with no target configured it refuses (exit 1) instead of printing a version.
    expect(vi.mocked(process.exit)).toHaveBeenCalledWith(1);
    const printed = write.mock.calls.map((c) => String(c[0])).join("");
    expect(printed).not.toMatch(/^\d+\.\d+\.\d+\s*$/m);
  });
});
