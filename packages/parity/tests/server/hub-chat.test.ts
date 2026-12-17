import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startHub } from "../../src/server/hub.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const TOKEN = "hub-token";
const ADMIN = "admin-token";

describe("hub: the general chat", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let h: Awaited<ReturnType<typeof startHub>>;
  const prevBin = process.env.PARITY_CLAUDE_BIN;
  const call = (init: { admin?: string; text?: string } = {}) =>
    fetch(`${h.url}/api/chat`, {
      method: init.text === undefined ? "GET" : "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...(init.admin ? { "x-parity-admin": init.admin } : {}) },
      body: init.text === undefined ? undefined : JSON.stringify({ text: init.text }),
    });
  const settle = async () => {
    for (let i = 0; i < 100; i++) {
      const v = await (await call()).json();
      if (!v.running) return v;
      await new Promise((r) => setTimeout(r, 50));
    }
    throw new Error("the turn never ended");
  };

  beforeEach(async () => {
    tmp = makeTmpDir("hub-chat-");
    const a = join(tmp.path, "store-a", ".parity");
    mkdirSync(a, { recursive: true });
    // A stand-in for `claude -p`: one assistant line that echoes how it was called.
    const bin = join(tmp.path, "claude");
    writeFileSync(
      bin,
      `#!/bin/sh\nnode -e 'const a=process.argv.slice(1);const i=a.indexOf("--append-system-prompt");console.log(JSON.stringify({type:"assistant",message:{model:"m",content:[{type:"text",text:JSON.stringify({resume:a.includes("--resume"),prompt:a[1],system:a[i+1]})}]}}))' -- "$@"\n`,
    );
    chmodSync(bin, 0o755);
    process.env.PARITY_CLAUDE_BIN = bin;
    h = await startHub({
      port: 0,
      token: TOKEN,
      adminToken: ADMIN,
      uiDir: "",
      migrations: [{ id: "store-a", name: "Store A", dir: a }],
      chatDir: join(tmp.path, "chat"),
    });
  });
  afterEach(async () => {
    await h?.close();
    if (prevBin === undefined) delete process.env.PARITY_CLAUDE_BIN;
    else process.env.PARITY_CLAUDE_BIN = prevBin;
    tmp.cleanup();
  });

  it("sending needs the admin token; reading needs the hub token", async () => {
    expect((await fetch(`${h.url}/api/chat`)).status).toBe(401);
    expect((await call({ text: "hi" })).status).toBe(403);
    expect((await call({ text: "hi", admin: "wrong" })).status).toBe(403);
    const v = await (await call()).json();
    expect(v).toMatchObject({ items: [], running: false, canSend: true });
  });

  it("one session across messages: the owner's line, then the reply, the second turn resumes", async () => {
    expect((await call({ text: "how are the migrations going?", admin: ADMIN })).status).toBe(200);
    const first = await settle();
    expect(first.items.map((i: { kind: string }) => i.kind)).toEqual(["user", "assistant"]);
    expect(first.items[0].text).toBe("how are the migrations going?");
    const reply = JSON.parse(first.items[1].text);
    expect(reply).toMatchObject({ resume: false, prompt: "how are the migrations going?" });
    // The session is told which migrations this hub serves, with their dirs.
    expect(reply.system).toContain("Store A (id store-a)");
    expect(reply.system).toContain(join("store-a", ".parity"));

    await call({ text: "and store A?", admin: ADMIN });
    const second = await settle();
    expect(second.items).toHaveLength(4);
    expect(JSON.parse(second.items[3].text).resume).toBe(true);
  });
});
