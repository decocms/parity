import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type ChatFetch, signEvent, writeChatConfig } from "../../src/hub/chat-bot.ts";
import { parkQuestion, readQuestions } from "../../src/questions.ts";
import { startHub } from "../../src/server/hub.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const ADMIN = "admin-token-bbbbbbbb";
const TOKEN = "hub-token-aaaaaaaa";
const CHAT = {
  chatUrl: "https://chat.example.test",
  chatRoom: "room-test",
  chatBotId: "bot-test",
  chatBotToken: "tok-SECRET-111",
  chatSigningSecret: "sig-SECRET-222",
};

describe("POST /api/chat/bot", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let hub: Awaited<ReturnType<typeof startHub>>;
  let dir: string;
  let sent: Array<{ path: string; body: Record<string, unknown> }>;

  const fake: ChatFetch = async (url, init) => {
    sent.push({ path: url.split("/").pop() as string, body: JSON.parse(init.body) });
    return {
      status: 200,
      headers: { get: () => null },
      json: async () => ({ ok: true, id: 100 + sent.length, thread: "th-1" }),
    };
  };
  const start = async (over: Record<string, unknown> = {}) => {
    hub = await startHub({
      dir,
      port: 0,
      uiDir: "",
      token: TOKEN,
      adminToken: ADMIN,
      settingsFile: join(tmp.path, "s.json"),
      notifyFile: join(tmp.path, "n.json"),
      chatStateFile: join(tmp.path, "c.json"),
      chatFetch: fake,
      ...CHAT,
      ...over,
    });
  };
  const deliver = (
    body: object,
    over: {
      ts?: string;
      sig?: string;
      id?: string;
      header?: string;
      path?: string;
      secret?: string;
    } = {},
  ) => {
    const id = over.id ?? `d-${Math.random()}`;
    // The signed `event_id` is the delivery id; the header must agree with it.
    const raw = JSON.stringify({ ...body, event_id: id });
    const ts = over.ts ?? String(Math.floor(Date.now() / 1000));
    return fetch(`${hub.url}${over.path ?? "/api/chat/bot"}`, {
      method: "POST",
      // No hub token and no cookie: the signature is the credential.
      headers: {
        "content-type": "application/json",
        "x-deco-timestamp": ts,
        "x-deco-signature": over.sig ?? signEvent(over.secret ?? CHAT.chatSigningSecret, ts, raw),
        "x-deco-delivery-id": over.header ?? id,
      },
      body: raw,
    });
  };
  const event = (replyTo: number | null, text: string) => ({
    event_id: "e",
    type: "message",
    room: "room-test",
    thread: "t",
    message: { id: 500, text, reply_to: replyTo, from: { kind: "person", name: "Alice" } },
  });

  beforeEach(() => {
    tmp = makeTmpDir("hub-chat-");
    dir = join(tmp.path, "mig", ".parity");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "migration.json"), JSON.stringify({ phase: "fix" }));
    sent = [];
  });
  afterEach(async () => {
    await hub?.close();
    tmp.cleanup();
  });

  it("answers a question from a signed reply, once, and acks after the 200", async () => {
    const r = parkQuestion(dir, {
      code: "agent",
      kind: "judgement",
      phase: "parity",
      question: "Which?",
      options: ["A", "B"],
      applied: "none",
      blocks: "x",
    });
    if (!r.ok) throw new Error(r.error);
    writeFileSync(
      join(tmp.path, "c.json"),
      JSON.stringify({ messages: { "321": { migration: "default", questions: [r.value.id] } } }),
    );
    await start();
    const res = await deliver(event(321, "2"), { id: "dup-1" });
    expect(res.status).toBe(200);
    await vi.waitFor(() =>
      expect(readQuestions(dir)[0]).toMatchObject({
        status: "answered",
        answer: "B",
        via: "chat",
        by: "Alice",
      }),
    );
    await vi.waitFor(() =>
      expect(sent.filter((s) => s.path === "ack").map((s) => s.body.status)).toEqual([
        "doing",
        "done",
      ]),
    );
    // The same delivery id again: 200, nothing reapplied.
    const again = await deliver(event(321, "1"), { id: "dup-1" });
    expect(again.status).toBe(200);
    expect(readQuestions(dir)[0]?.answer).toBe("B");
  });

  it("refuses a bad signature, a stale timestamp and the wrong secret — before the token gate and without it", async () => {
    await start();
    expect((await deliver(event(1, "x"), { sig: "v1=00" })).status).toBe(401);
    expect((await deliver(event(1, "x"), { secret: "someone-else-secret" })).status).toBe(401);
    const old = String(Math.floor(Date.now() / 1000) - 3600);
    expect((await deliver(event(1, "x"), { ts: old })).status).toBe(401);
    // No signature at all is the same 401 (not the hub's "unauthorized" page).
    const bare = await fetch(`${hub.url}/api/chat/bot`, { method: "POST", body: "{}" });
    expect(bare.status).toBe(401);
    expect(((await bare.json()) as { error: string }).error).toBe("bad signature");
  });

  it("accepts the scoped path too, and ignores test/installed events and unknown threads", async () => {
    await start();
    expect((await deliver({ event_id: "t", type: "test", room: "room-test" })).status).toBe(200);
    expect((await deliver({ event_id: "i", type: "installed" })).status).toBe(200);
    expect((await deliver(event(999, "aprovar"), { path: "/m/default/api/chat/bot" })).status).toBe(
      200,
    );
    await vi.waitFor(() => expect(sent.length).toBeGreaterThan(0)); // the "Não entendi" line, a mention is acknowledged
    expect(readQuestions(dir)).toEqual([]);
  });

  it("a line in the migration's thread reaches the inbox once, however many times it is delivered", async () => {
    writeChatConfig(dir, { thread: { main: 1, id: "t" } });
    await start();
    const inboxLines = () => {
      try {
        return readFileSync(join(dir, "inbox.jsonl"), "utf8").split("\n").filter(Boolean);
      } catch {
        return [];
      }
    };
    expect((await deliver(event(null, "como vai o header?"), { id: "say-1" })).status).toBe(200);
    await vi.waitFor(() => expect(inboxLines()).toHaveLength(1));
    expect((await deliver(event(null, "como vai o header?"), { id: "say-1" })).status).toBe(200);
    await new Promise((r) => setTimeout(r, 100));
    expect(inboxLines()).toHaveLength(1);
    expect(JSON.parse(inboxLines()[0] as string)).toMatchObject({ via: "chat", untrusted_by: "Alice" });
  });

  describe("POST /api/chat/say (the agent answers in the thread)", () => {
    const say = (body: object, headers: Record<string, string> = { authorization: `Bearer ${TOKEN}` }) =>
      fetch(`${hub.url}/api/chat/say`, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) });

    it("posts in the migration's thread as the bot, acks the line done, and never shows the bot token", async () => {
      writeChatConfig(dir, { thread: { main: 1, id: "t-say" } });
      await start();
      const r = await say({ text: "Está no passo 3 de 5.", dir, reply_to: 777 });
      expect(r.status).toBe(200);
      expect(await r.text()).not.toContain(CHAT.chatBotToken);
      const post = sent.find((x) => x.path === "post");
      expect(post?.body).toMatchObject({ text: "Está no passo 3 de 5.", thread: "t-say", reply_to: 777 });
      expect(sent.find((x) => x.path === "ack")?.body).toMatchObject({ message_id: 777, status: "done" });
    });

    it("needs the hub token, a thread, and a text", async () => {
      await start();
      expect((await say({ text: "x" }, {})).status).toBe(401);
      expect((await say({ text: "x", dir })).status).toBe(409); // no thread yet
      writeChatConfig(dir, { thread: { main: 1, id: "t-say" } });
      expect((await say({ text: "   ", dir })).status).toBe(400);
      expect((await say({ dir })).status).toBe(400);
      expect(sent).toEqual([]);
    });
  });

  it("dedupes on the signed event_id: a header that disagrees is a forgery, a missing event_id is refused", async () => {
    await start();
    const r1 = await deliver(event(1, "x"), { id: "signed-1", header: "other-header" });
    expect(r1.status).toBe(401);
    // A captured body replayed under a fresh header cannot dodge the dedupe.
    expect((await deliver(event(1, "x"), { id: "signed-2" })).status).toBe(200);
    expect((await deliver(event(1, "x"), { id: "signed-2", header: "fresh-header" })).status).toBe(
      401,
    );
    expect((await deliver(event(1, "x"), { id: "signed-2" })).status).toBe(200);
    const raw = JSON.stringify({ type: "message" });
    const ts = String(Math.floor(Date.now() / 1000));
    const noId = await fetch(`${hub.url}/api/chat/bot`, {
      method: "POST",
      headers: {
        "x-deco-timestamp": ts,
        "x-deco-signature": signEvent(CHAT.chatSigningSecret, ts, raw),
      },
      body: raw,
    });
    expect(noId.status).toBe(400);
  });

  it("does not run the bot over http: a chatUrl from env that is not https leaves it off", async () => {
    await start({ chatUrl: "http://chat.example.test" });
    const raw = JSON.stringify({ event_id: "e1" });
    const ts = String(Math.floor(Date.now() / 1000));
    const r = await fetch(`${hub.url}/api/chat/bot`, {
      method: "POST",
      headers: {
        "x-deco-timestamp": ts,
        "x-deco-signature": signEvent(CHAT.chatSigningSecret, ts, raw),
      },
      body: raw,
    });
    expect(r.status).toBe(404);
  });

  it("shows on the settings view when the room refuses the bot for good, without a token", async () => {
    writeFileSync(
      join(tmp.path, "c.json"),
      JSON.stringify({ error: { status: 404, at: 1_800_000_000_000 } }),
    );
    await start();
    const view = await (
      await fetch(`${hub.url}/api/hub-settings`, { headers: { authorization: `Bearer ${TOKEN}` } })
    ).text();
    expect(JSON.parse(view).chat).toMatchObject({
      configured: true,
      error: { status: 404, at: 1_800_000_000_000 },
    });
    for (const secret of [CHAT.chatBotToken, CHAT.chatSigningSecret])
      expect(view).not.toContain(secret);
  });

  it("is off (404) until the bot is fully configured", async () => {
    await start({ chatSigningSecret: undefined });
    const raw = "{}";
    const ts = String(Math.floor(Date.now() / 1000));
    const r = await fetch(`${hub.url}/api/chat/bot`, {
      method: "POST",
      headers: { "x-deco-timestamp": ts, "x-deco-signature": signEvent("x", ts, raw) },
      body: raw,
    });
    expect(r.status).toBe(404);
  });

  it("only POST", async () => {
    await start();
    expect((await fetch(`${hub.url}/api/chat/bot`)).status).toBe(405);
  });

  it("the settings page's test posts one daily test thread and the answers carry no secret", async () => {
    await start();
    const res = await fetch(`${hub.url}/api/hub-settings/test-chat`, {
      method: "POST",
      headers: { authorization: `Bearer ${TOKEN}`, "x-parity-admin": ADMIN },
    });
    expect(res.status).toBe(200);
    expect(sent.map((s) => s.path)).toEqual(["post", "thread", "post"]);
    const view = await (
      await fetch(`${hub.url}/api/hub-settings`, { headers: { authorization: `Bearer ${TOKEN}` } })
    ).text();
    for (const secret of [CHAT.chatBotToken, CHAT.chatSigningSecret])
      expect(view).not.toContain(secret);
    expect(
      JSON.parse(view).keys.find((k: { key: string }) => k.key === "chatBotToken"),
    ).toMatchObject({ secret: true, set: true });
  });

  it("per-migration handles: read is open, write needs the admin token, bad handles refused", async () => {
    await start();
    const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
    const put = (headers: Record<string, string>, mention: unknown) =>
      fetch(`${hub.url}/api/hub-chat/default`, {
        method: "PUT",
        headers,
        body: JSON.stringify({ mention }),
      });
    expect((await put(auth, ["alice"])).status).toBe(403);
    expect((await put({ ...auth, "x-parity-admin": ADMIN }, ["@alice", "bob"])).status).toBe(200);
    expect((await put({ ...auth, "x-parity-admin": ADMIN }, ["not a handle"])).status).toBe(400);
    const list = (await (await fetch(`${hub.url}/api/hub-chat`, { headers: auth })).json()) as {
      migrations: Array<{ mention: string[] }>;
    };
    expect(list.migrations).toHaveLength(1);
    expect(list.migrations[0]?.mention).toEqual(["alice", "bob"]);
    expect(JSON.parse(readFileSync(join(dir, "migration.json"), "utf8")).chat.mention).toEqual([
      "alice",
      "bob",
    ]);
  });

  describe("connecting from the settings page", () => {
    const auth = {
      authorization: `Bearer ${TOKEN}`,
      "x-parity-admin": ADMIN,
      "content-type": "application/json",
    };
    const NO_CHAT = {
      chatUrl: undefined,
      chatRoom: undefined,
      chatBotId: undefined,
      chatBotToken: undefined,
      chatSigningSecret: undefined,
    };
    const settingsOf = async () =>
      (await (
        await fetch(`${hub.url}/api/hub-settings`, {
          headers: { authorization: `Bearer ${TOKEN}` },
        })
      ).json()) as {
        keys: Array<{ key: string; set: boolean; value?: string }>;
        chat: {
          configured: boolean;
          lastCheck: { ok: boolean; status: number } | null;
          lastInboundAt: number | null;
        };
      };
    const putRoom = (link: unknown) =>
      fetch(`${hub.url}/api/hub-settings/chat-room`, {
        method: "PUT",
        headers: auth,
        body: JSON.stringify({ link }),
      });
    const refusing =
      (status: number): ChatFetch =>
      async () => ({ status, headers: { get: () => null }, json: async () => ({}) });
    const testIt = () =>
      fetch(`${hub.url}/api/hub-settings/test-chat`, { method: "POST", headers: auth });

    it("derives the url and the room from the pasted link, on the server", async () => {
      await start(NO_CHAT);
      const res = await putRoom("https://chat.example.test/b/room-xyz?utm=1");
      expect(res.status).toBe(200);
      expect(((await res.json()) as { room: string }).room).toBe("room-xyz");
      const s = await settingsOf();
      expect(s.keys.find((k) => k.key === "chatUrl")?.value).toBe("https://chat.example.test");
      expect(s.keys.find((k) => k.key === "chatRoom")?.value).toBe("room-xyz");
    });

    it("refuses a link that is not a room (and saves nothing), and needs the admin token", async () => {
      await start(NO_CHAT);
      for (const bad of [
        "http://chat.example.test/b/room-xyz",
        "https://chat.example.test/",
        "not a link",
        42,
      ])
        expect((await putRoom(bad)).status).toBe(400);
      const anon = await fetch(`${hub.url}/api/hub-settings/chat-room`, {
        method: "PUT",
        headers: { authorization: `Bearer ${TOKEN}` },
        body: JSON.stringify({ link: "https://chat.example.test/b/room-xyz" }),
      });
      expect(anon.status).toBe(403);
      expect((await settingsOf()).keys.find((k) => k.key === "chatRoom")?.set).toBe(false);
    });

    it("a room given by env/flag is not overwritten by the link", async () => {
      await start();
      expect((await putRoom("https://chat.example.test/b/other-room")).status).toBe(409);
    });

    it.each([
      [401, "token errado"],
      [404, "não instalado nesta sala"],
      [0, "não respondeu"],
    ])(
      "the test maps a %s to words and records it, so the page cannot call it connected",
      async (status, words) => {
        const down: ChatFetch = async () => {
          throw new Error("network");
        };
        await start({ chatFetch: status === 0 ? down : refusing(status) });
        const res = await testIt();
        expect(res.status).toBe(502);
        const body = (await res.json()) as { error: string; status: number };
        expect(body.error).toContain(words);
        expect(body.status).toBe(status);
        expect(JSON.stringify(body)).not.toContain(CHAT.chatBotToken);
        expect((await settingsOf()).chat.lastCheck).toMatchObject({ ok: false, status });
      },
    );

    it("a passing test is recorded; changing the room afterwards forgets it", async () => {
      await start({ chatUrl: undefined, chatRoom: undefined });
      expect((await settingsOf()).chat.lastCheck).toBeNull();
      expect((await putRoom("https://chat.example.test/b/room-aaaa")).status).toBe(200);
      expect((await testIt()).status).toBe(200);
      expect((await settingsOf()).chat.lastCheck).toMatchObject({ ok: true });
      expect((await putRoom("https://chat.example.test/b/room-bbbb")).status).toBe(200);
      expect((await settingsOf()).chat.lastCheck).toBeNull();
    });

    it("only a correctly signed delivery counts as proof of the inbound direction", async () => {
      await start();
      expect((await settingsOf()).chat.lastInboundAt).toBeNull();
      expect((await deliver(event(1, "x"), { sig: "v1=00" })).status).toBe(401);
      expect((await deliver(event(1, "x"), { secret: "someone-else-secret" })).status).toBe(401);
      expect((await settingsOf()).chat.lastInboundAt).toBeNull();
      expect((await deliver(event(1, "x"))).status).toBe(200);
      expect((await settingsOf()).chat.lastInboundAt).toBeGreaterThan(0);
    });
  });
});
