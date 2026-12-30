import { describe, expect, it } from "vitest";
import { redactSecrets } from "../../src/hub/redact.ts";

// Joined, so that a secret scanner does not read this file as a leak.
const jwt = ["eyJhbGciOiJIUzI1NiJ9", "eyJzdWIiOiIxMjM0NTY3ODkwIn0", "c2lnbmF0dXJlLXZhbHVl"].join(
  ".",
);

describe("redactSecrets", () => {
  it.each([
    [`x=${jwt} end`, "x=[redacted] end"],
    ["deploy --client-secret-value abc123", "deploy --client-secret-value [redacted]"],
    ["cookie: sid=abc; theme=dark", "cookie: [redacted]"],
    ["cookie: string", "cookie: string"],
    ["token: string", "token: string"],
    ["at 3fa9c1d2e4b5a69788776655443322110099aabb", "at 3fa9c1d2e4b5a69788776655443322110099aabb"],
  ])("%s", (text, want) => expect(redactSecrets(text)).toBe(want));

  it.each([
    'fetch(url, { credentials: "include" })',
    "credentials: 'same-origin'",
    '{"new_string":"fetch(u, { credentials: \\"omit\\" })"}',
    "  token: ctx.token,",
    "  apiKey: process.env.ACME_APP_KEY,",
    "secret = import.meta.env.S3_SECRET;",
    "login({ password: this.form.password })",
    "authorization: req?.auth?.token!;",
    "run({ apiKey: opts.apiKey, token: props.accessToken })",
  ])("code stays: %s", (text) => expect(redactSecrets(text)).toBe(text));

  it.each([
    // Identifiers and words are passwords too.
    ["password=correcthorsebattery", "password=[redacted]"],
    ["token: abcdefghijk", "token: [redacted]"],
    ['password: "hunter"', 'password: "[redacted]"'],
    // The three words are `credentials` values and nothing else's.
    ['password: "include"', 'password: "[redacted]"'],
    ['credentials: "same-origins"', 'credentials: "[redacted]"'],
    // Dotted, and still not code.
    ["token: abcdefgh.ijklmnop.qrstuvwx", "token: [redacted]"],
    ["password=correct.horse.token", "password=[redacted]"],
    ["password=this.is.my.secret", "password=[redacted]"],
    ["password: this.isfine", "password: [redacted]"],
    ["token: ctx.a8f3k2d9token", "token: [redacted]"],
    ["secret: process.env.8f3a9c2b7d", "secret: [redacted]"],
    ["token: xprocess.env.ACME", "token: [redacted]"],
    ["token: ctx.token||abcdefghijk", "token: [redacted]"],
    // What follows an unquoted value is not part of it.
    ["f({ token: abcdefghijk });", "f({ token: [redacted] });"],
    ["f(token=abcdefghijk);", "f(token=[redacted]);"],
    ["password=correcthorse, next", "password=[redacted], next"],
    ["$(login --token abc123)", "$(login --token [redacted])"],
    [`token: ${jwt},`, "token: [redacted],"],
  ])("a secret that looks like code goes: %s", (text, want) =>
    expect(redactSecrets(text)).toBe(want),
  );

  // An agent prints what it likes, and the hub has one thread. Quadratic, each of these takes minutes.
  it("stays linear on a long line", () => {
    const n = 500_000;
    const lines = [
      "-",
      "--a",
      "secret-",
      "--secret-",
      "eyJ",
      "eyJa",
      "cookie: ",
      "token='",
      "://a:",
      "token=,",
      "token:ctx.",
      "password=1",
    ];
    const tails = [
      `token=${",".repeat(n)}`,
      `token=${"ctx.a".repeat(n / 5)}`,
      `credentials: '${"omit".repeat(n / 4)}`,
    ];
    const start = performance.now();
    for (const l of lines) redactSecrets(l.repeat(n / l.length));
    for (const t of tails) redactSecrets(t);
    expect(performance.now() - start).toBeLessThan(5_000);
  });
});
