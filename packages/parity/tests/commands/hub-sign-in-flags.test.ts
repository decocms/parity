import { afterEach, describe, expect, it, vi } from "vitest";
import { hubCommand } from "../../src/commands/hub.ts";

describe("parity hub: half a sign-in configuration", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });
  it("refuses to start instead of serving an open hub", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    // `dir` does not exist: a hub that ignored the half configuration would fail on it, with another message.
    const dir = ["/no/such/dir"];
    expect(await hubCommand({ dir, admins: "ana@example.com" })).toBe(2);
    expect(await hubCommand({ dir, studioUrl: "https://studio.example.com" })).toBe(2);
    expect(await hubCommand({ dir, signInOrg: " " })).toBe(2);
    expect(await hubCommand({ dir, compareUrl: "https://compare.example.com" })).toBe(2);
    vi.stubEnv("PARITY_HUB_COMPARE_URL", "https://compare.example.com");
    expect(await hubCommand({ dir })).toBe(2);
    vi.stubEnv("PARITY_HUB_SIGN_IN_ORG", "");
    expect(await hubCommand({ dir })).toBe(2);
    expect(
      err.mock.calls.map((c) => String(c[0])).filter((m) => m.includes("--sign-in-org")),
    ).toHaveLength(6);
  });
});
