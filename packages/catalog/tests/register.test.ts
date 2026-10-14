import { Command } from "commander";
import { describe, expect, it } from "vitest";
import { registerCommands } from "../src/register.ts";

describe("registerCommands", () => {
  it("mounts every phase", () => {
    const names = registerCommands(new Command("catalog")).commands.map((c) => c.name());
    // Floor first: an empty tree would pass an arrayContaining of nothing.
    expect(names.length).toBeGreaterThanOrEqual(2);
    expect(names).toEqual(expect.arrayContaining(["extract", "transform"]));
  });
});
