import { describe, expect, it } from "vitest";
import { redact, redactValue } from "../../../../hooks/lib/redact.mjs";

describe("redact", () => {
  it.each([
    ['{"password":"two words","a":1}', '{"password":[redacted],"a":1}'],
    ['{"password":"quo\\"te","a":1}', '{"password":[redacted],"a":1}'],
    ['{\\"api_key\\":\\"two words\\",\\"a\\":1}', '{\\"api_key\\":[redacted],\\"a\\":1}'],
    ["DB_PASSWORD=short ls", "DB_PASSWORD=[redacted] ls"],
    ["Authorization: Basic c2hvcnQ= next", "Authorization: [redacted] next"],
    ["Cookie: a=1; b=2\nnext", "Cookie: [redacted]\nnext"],
    ["https://acme:short@example.com/x", "https://acme:[redacted]@example.com/x"],
    ["-----BEGIN PRIVATE KEY-----\nabc\n-----END PRIVATE KEY-----\nnext", "[redacted]\nnext"],
  ])("%s", (input, output) => expect(redact(input)).toBe(output));

  it.each([
    "the token was refreshed, 500 tokens left",
    "input_tokens: 500",
    "see https://example.com:8080/a@b",
    "=".repeat(200),
  ])("leaves %s alone", (text) => expect(redact(text)).toBe(text));

  it("is linear on a long run: a tool's output must not block the process", () => {
    const t = Date.now();
    redact("A".repeat(2_000_000));
    expect(Date.now() - t).toBeLessThan(2000);
  });

  it("keeps a path readable, but not a secret inside one", () => {
    const file_path = "/work/store-v2/packages/storefront/src/components/ProductShelf.tsx";
    expect(redactValue({ file_path })).toEqual({ file_path });
    expect(redactValue({ file_path: `/tmp/${"a1".repeat(20)}/x` })).toEqual({
      file_path: "/tmp/[redacted]/x",
    });
  });

  it("keeps the name of a token count, and still hides a secret used as a key", () => {
    const usage = {
      cacheCreationEphemeral5mInputTokens: 0,
      cacheCreationEphemeral1hInputTokens: 8067,
    };
    expect(redactValue(usage)).toEqual(usage);
    expect(redactValue({ ["a1".repeat(20)]: 1 })).toEqual({ "[redacted]": 1 });
  });
});
