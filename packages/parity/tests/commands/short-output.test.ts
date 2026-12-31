import { describe, expect, it } from "vitest";
import { bound } from "../../src/commands/short-output.ts";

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
