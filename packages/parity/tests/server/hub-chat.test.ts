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

  describe("a question to a session that can no longer answer", () => {
    const dir = () => join(tmp.path, "store-a", ".parity");
    const ask = (body: Record<string, unknown>, admin = ADMIN) =>
      fetch(`${h.url}/m/store-a/api/sessions/ask`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/json",
          ...(admin ? { "x-parity-admin": admin } : {}),
        },
        body: JSON.stringify(body),
      });
    const conversation = async (key: string) =>
      (await (
        await fetch(`${h.url}/m/store-a/api/sessions/chat?key=${key}`, {
          headers: { authorization: `Bearer ${TOKEN}` },
        })
      ).json()) as {
        items: Array<{
          text: string;
          owner?: { state: string; answer?: { state: string; items: Array<{ text: string }> } };
        }>;
      };
    const events = (...e: object[]) =>
      writeFileSync(join(dir(), "events.jsonl"), `${e.map((x) => JSON.stringify(x)).join("\n")}\n`);

    it("the hub chat answers an ended session's question, and the answer sits under it in that session", async () => {
      events(
        {
          ts: "2027-01-01T01:51:21.000Z",
          type: "agent-start",
          agent: "parity:scout",
          id: "d-1",
          task: "task: full-discovery",
          source: "dispatch",
        },
        {
          ts: "2027-01-01T01:51:43.000Z",
          type: "agent-stop",
          agent: "parity:scout",
          id: "d-1",
          ok: true,
          status: "done",
        },
      );
      expect((await ask({ key: "d-1", text: "why 3 errors?" }, "")).status).toBe(403);
      expect((await ask({ key: "d-nobody", text: "x" })).status).toBe(404);
      const r = await ask({ key: "d-1", text: "why 3 errors?" });
      expect(r.status).toBe(200);
      await settle();
      const c = await conversation("d-1");
      const mine = c.items.filter((i) => i.owner);
      expect(mine).toHaveLength(1);
      expect(mine[0]?.owner?.state).toBe("hub");
      expect(mine[0]?.owner?.answer?.state).toBe("answered");
      // The chat was told which session and where its steps are, not only the question.
      const prompt = JSON.parse(mine[0]?.owner?.answer?.items[0]?.text ?? "{}").prompt as string;
      expect(prompt).toContain("why 3 errors?");
      expect(prompt).toContain("parity:scout");
      // The general chat shows what the person wrote, not the prompt it was given.
      const general = await settle();
      expect(general.items[0].text).toMatch(/^why 3 errors\?/);
      expect(general.items[0].text).not.toContain("steps");
    });

    it("the migration itself (no orchestrator agent) is answered by the chat too; a running dispatch is not", async () => {
      events({
        ts: new Date().toISOString(),
        type: "agent-start",
        agent: "parity:fixer",
        id: "d-2",
        task: "fix",
        source: "dispatch",
      });
      const busy = await ask({ key: "d-2", text: "how is it going?" });
      expect(busy.status).toBe(409);
      expect((await busy.json()).code).toBe("has-reader");
      expect((await ask({ key: "orchestrator", text: "what is it doing now?" })).status).toBe(200);
      await settle();
      expect(
        (await conversation("orchestrator")).items.find((i) => i.owner)?.owner?.answer?.state,
      ).toBe("answered");
    });

    it("an unanswered message is asked again by its id, without a second copy of it", async () => {
      events(
        {
          ts: "2027-01-01T01:51:21.000Z",
          type: "agent-start",
          agent: "parity:scout",
          id: "d-1",
          task: "t",
          source: "dispatch",
        },
        {
          ts: "2027-01-01T01:51:43.000Z",
          type: "agent-stop",
          agent: "parity:scout",
          id: "d-1",
          ok: true,
          status: "done",
        },
      );
      writeFileSync(
        join(dir(), "inbox.jsonl"),
        `${JSON.stringify({ id: "t-old", ts: "2027-01-01T01:54:08.000Z", text: "why 3 errors?", from: "owner", via: "web", kind: "message", to: "d-1" })}\n`,
      );
      expect((await conversation("d-1")).items.find((i) => i.owner)?.owner?.state).toBe(
        "unanswered",
      );
      expect((await ask({ retry: "t-nope" })).status).toBe(404);
      expect((await ask({ retry: "t-old" })).status).toBe(200);
      await settle();
      const mine = (await conversation("d-1")).items.filter((i) => i.owner);
      expect(mine).toHaveLength(1);
      expect(mine[0]?.owner?.state).toBe("hub");
    });
  });
});
