import { describe, expect, it } from "vitest";
import { redactSecrets } from "../../src/hub/redact.ts";

// Joined, so that a secret scanner does not read this file as a leak.
const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "c2lnbmF0dXJlLXZhbHVl"].join(".");

describe("redactSecrets", () => {
  it.each([
    [`x=${jwt} end`, "x=[redacted] end"],
    ["deploy --client-secret-value abc123", "deploy --client-secret-value [redacted]"],
    ["cookie: sid=abc; theme=dark", "cookie: [redacted]"],
    ["cookie: string", "cookie: string"],
    ["token: string", "token: string"],
    ["at 3fa9c1d2e4b5a69788776655443322110099aabb", "at 3fa9c1d2e4b5a69788776655443322110099aabb"],
  ])("%s", (text, want) => expect(redactSecrets(text)).toBe(want));

  // An agent prints what it likes, and the hub has one thread. Quadratic, each of these takes minutes.
  it("stays linear on a long line", () => {
    const n = 500_000;
    const lines = ["-", "--a", "secret-", "--secret-", "eyJ", "eyJa", "cookie: ", "token='", "://a:"];
    const start = performance.now();
    for (const l of lines) redactSecrets(l.repeat(n / l.length));
    expect(performance.now() - start).toBeLessThan(5_000);
  });
});
