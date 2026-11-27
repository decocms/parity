import { describe, expect, it } from "vitest";

describe("parity design (CLI wiring)", () => {
  it("registers the design group with every subcommand", async () => {
    const { program } = await import("../../src/cli.ts");
    const design = program.commands.find((c) => c.name() === "design");
    const names = (design?.commands ?? []).map((c) => c.name()).sort();
    expect(names).toEqual([
      "assets",
      "changes",
      "diff",
      "import",
      "inspect",
      "pages",
      "plan",
      "render",
      "search",
      "tokens",
    ]);
    // every read command can target the hosted server (plan works from the local import only,
    // and changes compares two files on disk: the hosted server holds one version)
    for (const c of design?.commands.filter((c) => !["import", "plan", "changes"].includes(c.name())) ?? [])
      expect(
        c.options.map((o) => o.long),
        c.name(),
      ).toContain("--remote");
  });
});
