import { afterEach, describe, expect, it, vi } from "vitest";

// `Number("abc")` is NaN, and Math.max(1, NaN) is NaN: the loop ran zero times and measured nothing.
describe("parity vitals --runs", () => {
  afterEach(() => vi.restoreAllMocks());

  it.each(["abc", "0", "1.5", "-2"])("rejects --runs %s at the CLI", async (v) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(process.stderr, "write").mockImplementation((() => true) as never);
    vi.spyOn(process, "exit").mockImplementation(((c?: number) => {
      throw new Error(`exit ${c}`);
    }) as never);
    const { program } = await import("../../src/cli.ts");
    await program
      .parseAsync(
        ["vitals", "--prod", "https://a.example", "--cand", "https://b.example", "--runs", v],
        { from: "user" },
      )
      .catch(() => {});
    expect(vi.mocked(process.exit).mock.calls[0]?.[0]).toBe(1);
    expect(error).not.toHaveBeenCalled();
  });
});
