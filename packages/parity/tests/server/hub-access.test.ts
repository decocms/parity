import { createSign, generateKeyPairSync } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startHub } from "../../src/server/hub.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const TEAM = "acme";
const AUD = "aud-123";
const kp = () => generateKeyPairSync("rsa", { modulusLength: 2048 });
const good = kp();
const other = kp();
const jwks = async () => ({ keys: [{ ...good.publicKey.export({ format: "jwk" }), kid: "k1" }] });

const sign = (key: typeof good.privateKey, claims: object, kid = "k1") => {
  const enc = (o: object) => Buffer.from(JSON.stringify(o)).toString("base64url");
  const head = `${enc({ alg: "RS256", kid })}.${enc(claims)}`;
  return `${head}.${createSign("RSA-SHA256").update(head).sign(key).toString("base64url")}`;
};
const claims = (o: object = {}) => ({
  iss: `https://${TEAM}.cloudflareaccess.com`,
  aud: [AUD],
  exp: Math.floor(Date.now() / 1000) + 600,
  ...o,
});

describe("hub --trust-access", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let handle: Awaited<ReturnType<typeof startHub>>;
  beforeEach(async () => {
    tmp = makeTmpDir("hub-access-");
    const dir = join(tmp.path, ".parity");
    mkdirSync(dir);
    writeFileSync(
      join(dir, "migration.json"),
      JSON.stringify({ phase: "fix", round: 1, queue: [] }),
    );
    handle = await startHub({
      dir,
      port: 0,
      uiDir: "",
      token: "t0k",
      access: { team: TEAM, aud: AUD, jwks },
    });
  });
  afterEach(async () => {
    await handle.close();
    tmp.cleanup();
  });
  const get = (path: string, jwt?: string) =>
    fetch(`${handle.url}${path}`, { headers: jwt ? { "cf-access-jwt-assertion": jwt } : {} });

  it("accepts a valid Access JWT without the token", async () => {
    expect((await get("/lite", sign(good.privateKey, claims()))).status).toBe(200);
  });
  it("still rejects no header, a forged signature, wrong aud/iss, expired, unknown kid", async () => {
    expect((await get("/lite")).status).toBe(401);
    const bad = [
      sign(other.privateKey, claims()),
      sign(good.privateKey, claims({ aud: ["someone-else"] })),
      sign(good.privateKey, claims({ iss: "https://evil.cloudflareaccess.com" })),
      sign(good.privateKey, claims({ exp: 1 })),
      sign(good.privateKey, claims(), "nope"),
      "a.b.c",
    ];
    for (const jwt of bad) expect((await get("/lite", jwt)).status).toBe(401);
  });
  const mcpPost = (jwt?: string) =>
    fetch(`${handle.url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...(jwt ? { "cf-access-jwt-assertion": jwt } : {}),
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
  it("/mcp takes a valid JWT (Managed OAuth) and rejects a bad one", async () => {
    expect((await mcpPost(sign(good.privateKey, claims()))).status).toBe(200);
    expect((await mcpPost(sign(other.privateKey, claims()))).status).toBe(401);
    expect((await mcpPost()).status).toBe(401);
  });
  it("refuses to start without a token", async () => {
    await expect(
      startHub({
        dir: join(tmp.path, ".parity"),
        port: 0,
        uiDir: "",
        access: { team: TEAM, aud: AUD, jwks },
      }),
    ).rejects.toThrow(/--token/);
  });
});
