import { describe, expect, it } from "vitest";

describe("parity design (CLI wiring)", () => {
  it("registers the design group with every subcommand", async () => {
    const { program } = await import("../../src/cli.ts");
    const design = program.commands.find((c) => c.name() === "design");
    const names = (design?.commands ?? []).map((c) => c.name()).sort();
    expect(names).toEqual([
      "assets",
      "diff",
      "import",
      "inspect",
      "pages",
      "plan",
      "render",
      "search",
      "tokens",
    ]);
    // every read command can target the hosted server (plan works from the local import only)
    for (const c of design?.commands.filter((c) => !["import", "plan"].includes(c.name())) ?? [])
      expect(
        c.options.map((o) => o.long),
        c.name(),
      ).toContain("--remote");
  });
});
