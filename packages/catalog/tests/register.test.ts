import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { registerCommands } from "../src/register.ts";

describe("registerCommands", () => {
  const tree = registerCommands(new Command("catalog"));
  const names = tree.commands.map((c) => c.name());

  it("mounts every phase", () => {
    // Floor first: an empty tree would pass an arrayContaining of nothing.
    expect(names.length).toBeGreaterThanOrEqual(6);
    expect(names).toEqual(
      expect.arrayContaining(["extract", "transform", "plan", "load", "import", "rollback"]),
    );
  });

  it("writing commands are dry runs by default", () => {
    for (const name of ["load", "import", "rollback"]) {
      const yes = tree.commands
        .find((c) => c.name() === name)!
        .options.find((o) => o.long === "--yes");
      expect(yes?.defaultValue, name).toBe(false);
    }
  });
});
