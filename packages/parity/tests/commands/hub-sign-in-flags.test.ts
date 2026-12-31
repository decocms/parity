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
  it("a subscription organization people do not sign in to refuses to start", async () => {
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    const dir = ["/no/such/dir"];
    expect(await hubCommand({ dir, subscriptionOrg: "org_a" })).toBe(2);
    expect(await hubCommand({ dir, signInOrg: "org_a,org_b", subscriptionOrg: "org_c" })).toBe(2);
    expect(await hubCommand({ dir, signInOrg: "org_a", subscriptionOrg: "org_a,org_b" })).toBe(2);
    const said = err.mock.calls.map((c) => String(c[0]));
    expect(said.filter((m) => m.includes("--subscription-org"))).toHaveLength(3);
  });
  it("drops the credentials key from its environment, which every agent it starts inherits", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("PARITY_HUB_CREDENTIALS_KEY", "ab".repeat(32));
    expect(await hubCommand({ dir: ["/no/such/dir"] })).toBe(2);
    expect(process.env.PARITY_HUB_CREDENTIALS_KEY).toBeUndefined();
  });
});
