import { request as httpRequest } from "node:http";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startHub } from "../../src/server/hub.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const TOKEN = "s3cret-token";
const HUB_TOOLS = [
  "RUN_OVERVIEW",
  "EVENTS_TAIL",
  "ROUNDS",
  "HUNT",
  "QUESTIONS",
  "ANSWER_QUESTION",
  "TASK_ADD",
  "TASK_LIST",
  "SESSIONS",
  "LLM_USAGE",
];
const STDIO_TOOLS = [
  "MIGRATION_STATE",
  "PLAN_STATUS",
  "PLAN_BOARD",
  "PAGE_WORKSHEET",
  "RUN_LIST",
  "RUN_REPORT",
];

describe("parity hub server", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  let handle: Awaited<ReturnType<typeof startHub>> | null = null;
  beforeEach(() => {
    tmp = makeTmpDir("hub-srv-");
    dir = join(tmp.path, ".parity");
    mkdirSync(dir);
    writeFileSync(
      join(dir, "migration.json"),
      JSON.stringify({ phase: "fix", round: 3, queue: [] }),
    );
    writeFileSync(
      join(dir, "questions.jsonl"),
      `${JSON.stringify({ id: "q-1", status: "open", question: "go?", options: ["yes", "no"] })}\n`,
    );
  });
  afterEach(async () => {
    await handle?.close();
    handle = null;
    tmp.cleanup();
  });

  const start = async (o: { token?: string; host?: string } = {}) => {
    // uiDir "" = no cockpit build: these tests are about the lite page and the MCP face.
    handle = await startHub({ dir, port: 0, uiDir: "", ...o });
    return handle.url;
  };
  const rpc = (url: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${url}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify(body),
    });
  const bearer = { authorization: `Bearer ${TOKEN}` };

  describe("auth", () => {
    it("refuses to start on a non-loopback host without a token", async () => {
      await expect(startHub({ dir, port: 0, host: "0.0.0.0" })).rejects.toThrow(/without a token/);
      await expect(startHub({ dir, port: 0, host: "0.0.0.0", token: "  " })).rejects.toThrow(
        /without a token/,
      );
    });
    it("loopback without a token is open", async () => {
      const url = await start();
      expect((await fetch(`${url}/`)).status).toBe(200);
    });
    it("a tokenless loopback server rejects a foreign Host header (DNS rebinding)", async () => {
      const url = await start();
      // fetch (undici) ignores a custom Host header, so go through node:http.
      const status = await new Promise<number>((done, fail) => {
        const r = httpRequest(
          { host: "127.0.0.1", port: handle?.port, path: "/", headers: { host: "evil.example" } },
          (res) => {
            res.resume();
            done(res.statusCode ?? 0);
          },
        );
        r.on("error", fail);
        r.end();
      });
      expect(status).toBe(403);
      expect((await fetch(`${url}/`)).status).toBe(200);
    });
    it("a token-protected server answers 401 without or with a wrong token", async () => {
      const url = await start({ token: TOKEN });
      expect((await fetch(`${url}/`)).status).toBe(401);
      expect((await fetch(`${url}/?token=nope`)).status).toBe(401);
      const r = await rpc(
        url,
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { authorization: "Bearer nope" },
      );
      expect(r.status).toBe(401);
      expect(r.headers.get("www-authenticate")).toContain("Bearer");
      expect((await rpc(url, { jsonrpc: "2.0", id: 1, method: "ping" })).status).toBe(401);
    });
    it("?token= once becomes an HttpOnly SameSite=Strict cookie and then works alone", async () => {
      const url = await start({ token: TOKEN });
      const r = await fetch(`${url}/?token=${TOKEN}`, { redirect: "manual" });
      expect(r.status).toBe(302);
      expect(r.headers.get("location")).toBe("/");
      const set = r.headers.get("set-cookie") ?? "";
      expect(set).toMatch(/HttpOnly/);
      expect(set).toMatch(/SameSite=Strict/);
      expect(set).not.toContain(TOKEN); // the cookie holds a hash, not the secret
      const cookie = set.split(";")[0] ?? "";
      const page = await fetch(`${url}/`, { headers: { cookie } });
      expect(page.status).toBe(200);
      expect(await page.text()).toContain("parity hub");
      const api = await fetch(`${url}/api/tool/TASK_LIST`, {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: "{}",
      });
      expect(api.status).toBe(200);
      // a tampered cookie is not accepted
      expect((await fetch(`${url}/`, { headers: { cookie: `${cookie}0` } })).status).toBe(401);
    });
    it("never sends CORS headers and refuses a cross-origin request", async () => {
      const url = await start({ token: TOKEN });
      const ok = await rpc(url, { jsonrpc: "2.0", id: 1, method: "ping" }, bearer);
      expect(ok.headers.get("access-control-allow-origin")).toBeNull();
      const evil = await rpc(
        url,
        { jsonrpc: "2.0", id: 1, method: "ping" },
        { ...bearer, origin: "https://evil.example" },
      );
      expect(evil.status).toBe(403);
    });
    it("the web tool API requires application/json", async () => {
      const url = await start();
      const r = await fetch(`${url}/api/tool/TASK_LIST`, {
        method: "POST",
        headers: { "content-type": "text/plain" },
        body: "{}",
      });
      expect(r.status).toBe(415);
    });
  });

  describe("MCP over Streamable HTTP", () => {
    it("initialize negotiates version and advertises tools + resources", async () => {
      const url = await start({ token: TOKEN });
      const r = await rpc(
        url,
        { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } },
        bearer,
      );
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toContain("application/json");
      const j = await r.json();
      expect(j.result.protocolVersion).toBe("2025-06-18");
      expect(j.result.capabilities.resources).toBeDefined();
      expect(j.result.serverInfo.name).toBe("parity-hub");
    });
    it("an unknown requested version falls back to one the server speaks", async () => {
      const url = await start();
      const j = await (
        await rpc(url, {
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "1999-01-01" },
        })
      ).json();
      expect(j.result.protocolVersion).toBe("2024-11-05");
    });
    it("a notification is 202 with no body; GET is 405; bad version header is 400", async () => {
      const url = await start();
      const n = await rpc(url, { jsonrpc: "2.0", method: "notifications/initialized" });
      expect(n.status).toBe(202);
      expect(await n.text()).toBe("");
      expect((await fetch(`${url}/mcp`)).status).toBe(405);
      expect(
        (
          await rpc(
            url,
            { jsonrpc: "2.0", id: 1, method: "ping" },
            { "mcp-protocol-version": "1999-01-01" },
          )
        ).status,
      ).toBe(400);
    });
    it("tools/list carries the stdio tools plus the hub tools, and links RUN_OVERVIEW to its UI", async () => {
      const url = await start();
      const j = await (await rpc(url, { jsonrpc: "2.0", id: 2, method: "tools/list" })).json();
      const names: string[] = j.result.tools.map((t: { name: string }) => t.name);
      expect(names.length).toBeGreaterThanOrEqual(HUB_TOOLS.length + STDIO_TOOLS.length); // floor
      for (const n of [...HUB_TOOLS, ...STDIO_TOOLS]) expect(names).toContain(n);
      const overview = j.result.tools.find((t: { name: string }) => t.name === "RUN_OVERVIEW");
      expect(overview._meta.ui.resourceUri).toBe("ui://parity/hub");
    });
    it("tools/call RUN_OVERVIEW returns the run state from the fixture", async () => {
      const url = await start();
      const j = await (
        await rpc(url, {
          jsonrpc: "2.0",
          id: 3,
          method: "tools/call",
          params: { name: "RUN_OVERVIEW", arguments: {} },
        })
      ).json();
      const o = JSON.parse(j.result.content[0].text);
      expect(o.state.phase).toBe("fix");
      expect(o.counts.openQuestions).toBe(1);
      expect(o.runState.status).toBe("no-events");
    });
    it("TASK_ADD and ANSWER_QUESTION write the contract lines (via mcp)", async () => {
      const url = await start();
      const add = await (
        await rpc(url, {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "TASK_ADD", arguments: { text: "do x" } },
        })
      ).json();
      const id = JSON.parse(add.result.content[0].text).id;
      const inbox = JSON.parse(readFileSync(join(dir, "inbox.jsonl"), "utf8").trim());
      expect(inbox).toMatchObject({ id, text: "do x", from: "owner", via: "mcp" });
      const ans = await (
        await rpc(url, {
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "ANSWER_QUESTION", arguments: { id: "q-1", answer: "yes" } },
        })
      ).json();
      expect(ans.result.isError).toBeUndefined();
      // no pane.json in this dir: the wake is reported, never thrown
      expect(JSON.parse(ans.result.content[0].text).wake).toBe("no-pane");
      const last =
        readFileSync(join(dir, "questions.jsonl"), "utf8").trim().split("\n").pop() ?? "";
      expect(JSON.parse(last)).toMatchObject({
        id: "q-1",
        status: "answered",
        answer: "yes",
        by: "user",
      });
    });
    it("plan-mutating tools stay refused", async () => {
      const url = await start();
      const j = await (
        await rpc(url, {
          jsonrpc: "2.0",
          id: 6,
          method: "tools/call",
          params: { name: "SET_STATUS", arguments: { name: "A", status: "done" } },
        })
      ).json();
      expect(j.result.isError).toBe(true);
    });
    it("resources/list and resources/read serve ui://parity/hub as an MCP App", async () => {
      const url = await start();
      const list = await (
        await rpc(url, { jsonrpc: "2.0", id: 7, method: "resources/list" })
      ).json();
      expect(list.result.resources.map((r: { uri: string }) => r.uri)).toEqual(["ui://parity/hub"]);
      const read = await (
        await rpc(url, {
          jsonrpc: "2.0",
          id: 8,
          method: "resources/read",
          params: { uri: "ui://parity/hub" },
        })
      ).json();
      const c = read.result.contents[0];
      expect(c.mimeType).toBe("text/html;profile=mcp-app");
      expect(c.text).toContain("ui/initialize");
      expect(c.text).toContain("tools/call");
      const bad = await (
        await rpc(url, {
          jsonrpc: "2.0",
          id: 9,
          method: "resources/read",
          params: { uri: "ui://other" },
        })
      ).json();
      expect(bad.error).toBeDefined();
    });
  });

  describe("web API", () => {
    it("the page's task form path writes to the inbox with via=web", async () => {
      const url = await start();
      const r = await fetch(`${url}/api/tool/TASK_ADD`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text: "from the phone" }),
      });
      expect(r.status).toBe(200);
      expect(JSON.parse(readFileSync(join(dir, "inbox.jsonl"), "utf8").trim())).toMatchObject({
        via: "web",
        text: "from the phone",
      });
    });
    it("serves rounds as markdown and refuses traversal", async () => {
      mkdirSync(join(dir, "rounds"));
      writeFileSync(join(dir, "rounds", "1.md"), "# one");
      const url = await start();
      const ok = await fetch(`${url}/api/rounds/1.md`);
      expect(ok.headers.get("content-type")).toContain("text/markdown");
      expect(await ok.text()).toBe("# one");
      expect((await fetch(`${url}/api/rounds/..%2Fmigration.json`)).status).toBe(404);
    });
    it("streams appended events over SSE", async () => {
      writeFileSync(join(dir, "events.jsonl"), "");
      const url = await start();
      const ctl = new AbortController();
      const res = await fetch(`${url}/api/stream`, { signal: ctl.signal });
      expect(res.headers.get("content-type")).toContain("text/event-stream");
      const reader = res.body?.getReader();
      if (!reader) throw new Error("no body");
      writeFileSync(
        join(dir, "events.jsonl"),
        `${JSON.stringify({ ts: new Date().toISOString(), type: "decision", n: 1 })}\n`,
      );
      let got = "";
      const dec = new TextDecoder();
      const until = Date.now() + 5000;
      while (!got.includes('"decision"') && Date.now() < until) {
        got += dec.decode((await reader.read()).value);
      }
      ctl.abort();
      expect(got).toContain('data: {"ts"');
    });
  });
});
