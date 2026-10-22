import { registerCommands } from "@decocms/catalog";
import { Command } from "commander";
import { describe, expect, it } from "vitest";

/** `parity catalog` mounts @decocms/catalog's tree; it must be the standalone bin's tree, not a copy that drifts. */
describe("parity catalog — mounted tree", () => {
  const tree = (c: Command): string[] =>
    c.commands.flatMap((s) => [s.name(), ...s.options.map((o) => `${s.name()} ${o.long}`)]).sort();

  it("exposes the same commands and options as the `catalog` bin", async () => {
    const { program } = await import("../../src/cli.ts");
    const mounted = program.commands.find((c) => c.name() === "catalog");
    expect(mounted).toBeDefined();
    const standalone = registerCommands(new Command("catalog"));
    const names = tree(standalone);
    expect(names.length).toBeGreaterThan(20); // phases × options: an empty tree is not a match
    expect(tree(mounted!)).toEqual(names);
  });
});
