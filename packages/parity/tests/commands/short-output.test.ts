import { existsSync, utimesSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { bound, writeFull } from "../../src/commands/short-output.ts";

describe("writeFull", () => {
  it("removes full results older than a day, and no newer one", () => {
    const files = ["old", "recent"].map((c) => {
      const w = writeFull(c, {});
      if (!("path" in w)) throw new Error(w.error);
      return w.path;
    }) as [string, string];
    const twoDaysAgo = Date.now() / 1000 - 2 * 86_400;
    utimesSync(files[0], twoDaysAgo, twoDaysAgo);
    writeFull("next", {});
    expect(files.map((f) => existsSync(f))).toEqual([false, true]);
  });
});

describe("bound", () => {
  it("keeps everything that fits", () => {
    expect(bound(["a", "b"], ["end"], 100)).toBe("a\nb\nend");
  });
  it("drops from the end, says how many, and always keeps the tail", () => {
    const lines = Array.from({ length: 50 }, (_, i) => `line ${i} ${"x".repeat(30)}`);
    expect(lines.length).toBe(50);
    const out = bound(lines, ["full result: f.json"], 500);
    expect(out.length).toBeLessThanOrEqual(500);
    expect(out.startsWith("line 0 ")).toBe(true);
    const kept = out.split("\n").filter((l) => l.startsWith("line ")).length;
    expect(out).toContain(`… ${50 - kept} more line(s) left out`);
    expect(out.endsWith("full result: f.json")).toBe(true);
  });
});
