import { describe, expect, it } from "vitest";
import { redact, redactValue } from "../../src/agent-runtime/redact.mjs";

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

  // Joined from pieces: the secret scan of CI reads this file too.
  const PW = ["hun", "ter2"].join("");
  it.each([
    [`tool --password ${PW} --json`, "tool --password [redacted] --json"],
    [`tool --admin-token "${PW} two" x`, "tool --admin-token [redacted] x"],
    [`tool -token '${PW} two' x`, "tool -token [redacted] x"],
    [`tool --secret-key \\\n  ${PW}\nnext`, "tool --secret-key \\\n  [redacted]\nnext"],
    [`{"command":"t --api-key \\"${PW} two\\" x"}`, '{"command":"t --api-key [redacted] x"}'],
    // In single quotes a `$` is a character of the password, not a variable.
    [`tool --password '$${PW}'`, "tool --password [redacted]"],
    [`tool --password "$${PW}!x"`, "tool --password [redacted]"],
    [`curl -u acme:${PW} https://example.com`, "curl -u acme:[redacted] https://example.com"],
    [`curl -sSu 'acme:${PW} two' x`, "curl -sSu 'acme:[redacted]' x"],
    [
      `curl "/x?a=1&b=2" \\\n  --user "acme:${PW}" x`,
      'curl "/x?a=1&b=2" \\\n  --user "acme:[redacted]" x',
    ],
    [`{"c":"curl --user=\\"acme:${PW} two\\" x"}`, '{"c":"curl --user=\\"acme:[redacted]\\" x"}'],
    [`curl -uacme:${PW} x`, "curl -uacme:[redacted] x"],
    [
      `[{"name":"DB_PASSWORD","value":"${PW} two"},{"name":"A","value":"b"}]`,
      '[{"name":"DB_PASSWORD","value":[redacted]},{"name":"A","value":"b"}]',
    ],
    [
      `{"Key": "API_TOKEN",\n  "type": "plain",\n  "Value": 482913}`,
      '{"Key": "API_TOKEN",\n  "type": "plain",\n  "Value": [redacted]}',
    ],
    [
      `{\\"name\\":\\"db_credentials\\",\\"value\\":\\"${PW} two\\"}`,
      '{\\"name\\":\\"db_credentials\\",\\"value\\":[redacted]}',
    ],
  ])("hides the secret of %s", (input, output) => expect(redact(input)).toBe(output));

  it.each([
    "parity run --token-limit 5",
    "tool --max-tokens 4096",
    'git commit -m "token bucket"',
    "sort -u file:1",
    "docker run -u 1000:1000 example/curl",
    "git push -u origin main",
    'curl -u "$API_USER:$API_PASS" https://example.com',
    "curl -u acme:${API_PASS} https://example.com",
    "curl --user $CREDS https://example.com:8080/a",
    'tool --password "$DB_PASSWORD" x',
    "tool --token $(gh auth token) x",
    "gh auth login --with-token < file.txt",
    "docker login --password-stdin example.com",
    "psql --no-password shop",
    "tool --password -h example.com",
    "tool --token --json",
    '[{"name":"color","value":"red"},{"name":"token","type":"x"},{"name":"a","value":"b"}]',
    '{"name":"DB_PASSWORD","valueFrom":{"key":"x"}}',
  ])("leaves the command %s alone", (text) => expect(redact(text)).toBe(text));

  it.each([
    "A",
    "-",
    "\\",
    " ",
    "--token ",
    "--token \\",
    "curl -u ",
    'curl -u "a',
    'curl -u \\"a:',
    '"name":"token",',
    '"name":"token","value":\\"',
  ])("is linear on a long run of %j: a tool's output must not block the process", (piece) => {
    const long = piece.repeat(Math.ceil(2_000_000 / piece.length));
    const t = Date.now();
    redact(long);
    // After an opening, the run is the middle of a value.
    redact(`curl -u \\"a:${long}`);
    redact(`password=\\"${long}`);
    redact(`"name":"token","x":"${long}`);
    expect(Date.now() - t).toBeLessThan(4000);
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
