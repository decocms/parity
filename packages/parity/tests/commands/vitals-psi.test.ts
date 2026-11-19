import { describe, expect, it, vi } from "vitest";
import { vitalsCommand } from "../../src/commands/vitals.ts";

describe("vitals --psi (#504)", () => {
  it("refuses a localhost cand before doing any work", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(console, "log").mockImplementation(() => {});
    const code = await vitalsCommand({
      prod: "https://shop.example",
      cand: "http://localhost:5173",
      viewports: "mobile",
      output: "/tmp/parity-psi-test",
      psi: true,
    });
    expect(code).toBe(2);
    expect(String(err.mock.calls[0]?.[0])).toContain("localhost");
  });
});
