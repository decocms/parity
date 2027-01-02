import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startHub } from "../../src/server/hub.ts";
import { loadHubConfig, resolveSources, sourcesFromDirs } from "../../src/server/hub-config.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const TOKEN = "central-token";
const REMOTE_TOKEN = "remote-secret-do-not-leak";

const ev = (min: number, type: string, extra: Record<string, unknown> = {}) =>
  JSON.stringify({ ts: new Date(Date.now() - min * 60000).toISOString(), type, ...extra });

describe("parity hub with several migrations", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let a: string; // running
  let b: string; // stopped, one open question
  let r: string; // served by the remote hub
  let central: Awaited<ReturnType<typeof startHub>>;
  let remote: Awaited<ReturnType<typeof startHub>>;
  const stubs: Server[] = [];

  const mk = (name: string, events: string[], phase: string) => {
    const d = join(tmp.path, name, ".parity");
    mkdirSync(d, { recursive: true });
    writeFileSync(join(d, "migration.json"), JSON.stringify({ phase, round: 3, source: { prodUrl: `https://${name}.example.com/` } }));
    writeFileSync(join(d, "events.jsonl"), `${events.join("\n")}\n`);
    return d;
  };
  const bearer = { authorization: `Bearer ${TOKEN}` };
  const get = (p: string, headers: Record<string, string> = bearer) => fetch(`${central.url}${p}`, { headers });
  const post = (p: string, body: unknown) =>
    fetch(`${central.url}${p}`, { method: "POST", headers: { ...bearer, "content-type": "application/json" }, body: JSON.stringify(body) });

  beforeEach(async () => {
    tmp = makeTmpDir("hub-multi-");
    a = mk("alpha", [ev(2, "phase-change", { phase: "fix" }), ev(1, "commit")], "fix");
    b = mk("bravo", [ev(60, "commit"), ev(50, "loop-stop", { reason: "fix-round-budget" })], "fix");
    writeFileSync(join(b, "questions.jsonl"), `${JSON.stringify({ id: "q1", status: "open", question: "ok?", options: ["y", "n"] })}\n`);
    r = mk("remote-site", [ev(1, "commit")], "parity");
    remote = await startHub({ dir: r, port: 0, token: REMOTE_TOKEN, uiDir: "" });
    central = await startHub({
      port: 0,
      token: TOKEN,
      uiDir: "",
      migrations: [
        { id: "alpha", name: "Alpha", dir: a },
        { id: "bravo", name: "Bravo", dir: b },
        { id: "far", name: "Far away", url: remote.url, token: REMOTE_TOKEN },
        { id: "down", name: "Down", url: "http://127.0.0.1:1", token: "x" },
      ],
    });
  });
  afterEach(async () => {
    await central.close();
    await remote.close();
    for (const s of stubs.splice(0)) await new Promise((done) => s.close(done));
    tmp.cleanup();
  });

  it("lists every migration, urgent first, and an unreachable remote is a card", async () => {
    const list = await (await get("/api/migrations")).json();
    expect(list.map((c: { id: string }) => c.id)).toEqual(["bravo", "down", "alpha", "far"]);
    const byId = Object.fromEntries(list.map((c: { id: string }) => [c.id, c]));
    expect(byId.bravo.runState.status).toBe("stopped");
    expect(byId.bravo.runState.reason).toBe("round budget spent");
    expect(byId.bravo.counts.openQuestions).toBe(1);
    expect(byId.alpha.runState.status).toBe("running");
    expect(byId.alpha.site).toBe("alpha.example.com");
    expect(byId.far.reachable).toBe(true);
    expect(byId.far.site).toBe("remote-site.example.com"); // read through the remote's API
    expect(byId.down.reachable).toBe(false);
  });

  // The list read the log's silence: a run an answer had stopped was "Rodando", a long quiet recording "Parado".
  it("a card says the hub's own run where it has one, and nothing where it never ran one", async () => {
    writeFileSync(
      join(a, "events.jsonl"),
      `${[ev(3, "run-loop-start", { id: "run-1" }), ev(2, "run-loop-end", { id: "run-1", end: "waiting", why: "answer" }), ev(1, "question-answered", { id: "q1" })].join("\n")}\n`,
    );
    const list = await (await get("/api/migrations")).json();
    const byId = Object.fromEntries(list.map((c: { id: string }) => [c.id, c]));
    expect(Object.keys(byId)).toHaveLength(4);
    expect(byId.alpha.runState.status).toBe("running"); // the log alone still says it
    expect(byId.alpha.run).toBe("waiting");
    expect(byId.bravo.run).toBeUndefined(); // never ran in the hub: the log's words stand
    expect(byId.far.run).toBeUndefined();
  });

  it("answers the list inside a migration's scope too — the app there asks through it", async () => {
    const scoped = await (await get("/m/alpha/api/migrations")).json();
    expect(scoped.length).toBe(4); // the whole list, not alpha alone
    expect(scoped.map((c: { id: string }) => c.id)).toEqual(["bravo", "down", "alpha", "far"]);
  });

  it("scopes every route: each migration answers from its own directory, the bare path is a 404", async () => {
    expect((await (await get("/m/alpha/api/hub")).json()).state.phase).toBe("fix");
    expect((await (await get("/m/bravo/api/hub")).json()).runState.status).toBe("stopped");
    expect((await get("/api/hub")).status).toBe(404);
    expect((await get("/m/nope/api/hub")).status).toBe(404);
    const redirect = await fetch(`${central.url}/m/alpha`, { headers: bearer, redirect: "manual" });
    expect([redirect.status, redirect.headers.get("location")]).toEqual([302, "/m/alpha/"]);
  });

  it("a task for one migration lands in that migration's inbox only", async () => {
    const r1 = await post("/m/bravo/api/tool/TASK_ADD", { text: "for bravo" });
    expect(r1.status).toBe(200);
    expect(readFileSync(join(b, "inbox.jsonl"), "utf8")).toContain("for bravo");
    expect(existsSync(join(a, "inbox.jsonl"))).toBe(false);
    expect(existsSync(join(r, "inbox.jsonl"))).toBe(false);
  });

  it("reads and writes for a remote go through that hub's own API, with its token added here", async () => {
    expect((await (await get("/m/far/api/hub")).json()).state.phase).toBe("parity");
    const add = await post("/m/far/api/tool/TASK_ADD", { text: "for the far one", component: "Header" });
    expect(add.status).toBe(200);
    expect(readFileSync(join(r, "inbox.jsonl"), "utf8")).toContain("for the far one");
    expect(existsSync(join(a, "inbox.jsonl"))).toBe(false);
    // the remote still refuses anyone without its token
    expect((await fetch(`${remote.url}/api/hub`)).status).toBe(401);
  });

  it("a remote's token never appears in anything sent to the browser", async () => {
    const bodies: string[] = [];
    for (const p of ["/api/migrations", "/m/far/api/hub", "/m/far/api/context", "/m/far/api/overview"]) {
      bodies.push(await (await get(p)).text());
    }
    const mcp = await post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "MIGRATIONS_LIST", arguments: {} } });
    bodies.push(await mcp.text());
    for (const body of bodies) expect(body).not.toContain(REMOTE_TOKEN);
    expect(bodies.every((x) => x.length > 2)).toBe(true); // a floor: it compared something
  });

  it("sends a remote only its own credentials: no cookie, no origin, no central token", async () => {
    const seen: Array<Record<string, string | string[] | undefined>> = [];
    const stub = createServer((req, res) => {
      seen.push(req.headers);
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, prodUrl: null }));
    });
    stubs.push(stub);
    await new Promise<void>((ready) => stub.listen(0, "127.0.0.1", () => ready()));
    const url = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
    const h = await startHub({ port: 0, token: TOKEN, uiDir: "", migrations: [{ id: "x", url, token: REMOTE_TOKEN }, { id: "y", dir: a }] });
    try {
      await fetch(`${h.url}/m/x/api/board`, { headers: { ...bearer, cookie: "parity_hub=abc; other=1" } });
      expect(seen.length).toBe(1);
      expect(seen[0]?.authorization).toBe(`Bearer ${REMOTE_TOKEN}`);
      expect(seen[0]?.cookie).toBeUndefined();
      expect(seen[0]?.origin).toBeUndefined();
      expect(JSON.stringify(seen[0])).not.toContain(TOKEN);
      // only the routes the app uses are forwarded
      expect((await fetch(`${h.url}/m/x/api/anything/../../etc`, { headers: bearer })).status).toBeLessThan(500);
      const n = seen.length;
      expect((await fetch(`${h.url}/m/x/secret`, { headers: bearer })).status).toBe(404);
      expect((await fetch(`${h.url}/m/x/api/plan`, { method: "DELETE", headers: bearer })).status).toBe(404);
      expect(seen.length).toBe(n);
    } finally {
      await h.close();
    }
  });

  it("the central hub's own token guards every scoped route", async () => {
    for (const p of ["/api/migrations", "/m/alpha/api/hub", "/m/far/api/hub", "/m/alpha/events", "/m/far/events", "/m/alpha/proxy?url=http://x"]) {
      expect((await fetch(`${central.url}${p}`)).status, p).toBe(401);
    }
  });

  it("MCP: MIGRATIONS_LIST, a `migration` argument on every tool, and no silent default among several", async () => {
    const rpc = async (method: string, params: unknown) =>
      (await (await post("/mcp", { jsonrpc: "2.0", id: 1, method, params })).json()).result;
    const tools = (await rpc("tools/list", {})).tools as Array<{ name: string; inputSchema: { properties: Record<string, unknown> } }>;
    expect(tools.length).toBeGreaterThan(8); // a floor
    expect(tools.find((t) => t.name === "MIGRATIONS_LIST")).toBeTruthy();
    for (const t of tools.filter((t) => t.name !== "MIGRATIONS_LIST")) {
      expect(t.inputSchema.properties.migration, t.name).toBeTruthy();
    }
    const text = (r: { content: Array<{ text: string }> }) => r.content[0]?.text ?? "";
    const ok = await rpc("tools/call", { name: "QUESTIONS", arguments: { migration: "bravo" } });
    expect(JSON.parse(text(ok))[0].id).toBe("q1");
    const far = await rpc("tools/call", { name: "TASK_ADD", arguments: { migration: "far", text: "via mcp" } });
    expect(far.isError).toBeFalsy();
    expect(readFileSync(join(r, "inbox.jsonl"), "utf8")).toContain("via mcp");
    const ambiguous = await rpc("tools/call", { name: "QUESTIONS", arguments: {} });
    expect(ambiguous.isError).toBe(true);
    expect(text(ambiguous)).toContain("alpha");
    const unknown = await rpc("tools/call", { name: "QUESTIONS", arguments: { migration: "zzz" } });
    expect(unknown.isError).toBe(true);
    // the App's first call: with several migrations, RUN_OVERVIEW is the chooser
    const first = JSON.parse(text(await rpc("tools/call", { name: "RUN_OVERVIEW", arguments: {} })));
    expect(first.migrations.map((m: { id: string }) => m.id)).toContain("alpha");
  });

  it("the proxied page's shim calls back through the scoped route", async () => {
    const site = createServer((_req, res) => res.writeHead(200, { "content-type": "text/html" }).end("<html><head></head><body>x</body></html>"));
    stubs.push(site);
    await new Promise<void>((ready) => site.listen(0, "127.0.0.1", () => ready()));
    const origin = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
    const h = await startHub({
      port: 0,
      token: TOKEN,
      uiDir: "",
      migrations: [{ id: "alpha", dir: a, prodUrl: origin, candUrl: origin }, { id: "bravo", dir: b }],
    });
    try {
      const html = await (await fetch(`${h.url}/m/alpha/proxy?url=${encodeURIComponent(`${origin}/`)}`, { headers: bearer })).text();
      expect(html).toContain('"/m/alpha/proxy?url="');
      expect(html).not.toContain('L+"/proxy?url="');
    } finally {
      await h.close();
    }
  });

  it("refuses to start with duplicate ids, a bad id, a missing directory or a non-http remote", async () => {
    const base = { port: 0, token: TOKEN, uiDir: "" };
    await expect(startHub({ ...base, migrations: [{ id: "a", dir: a }, { id: "a", dir: b }] })).rejects.toThrow(/unique/);
    await expect(startHub({ ...base, migrations: [{ id: "A B", dir: a }] })).rejects.toThrow(/lowercase/);
    await expect(startHub({ ...base, migrations: [{ id: "ok", dir: join(tmp.path, "nope") }] })).rejects.toThrow(/no such directory/);
    await expect(startHub({ ...base, migrations: [{ id: "ok", url: "ftp://x" }] })).rejects.toThrow(/http/);
  });
});

describe("hub sources from flags and config", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  beforeEach(() => {
    tmp = makeTmpDir("hub-cfg-");
  });
  afterEach(() => tmp.cleanup());

  it("one bare --dir is the default migration; several get ids from the repo above .parity", () => {
    expect(sourcesFromDirs([join(tmp.path, "acme", ".parity")]).map((s) => s.id)).toEqual(["default"]);
    const many = sourcesFromDirs([join(tmp.path, "acme", ".parity"), join(tmp.path, "Other Store", ".parity"), `x=${join(tmp.path, "acme", ".parity")}`]);
    expect(many.map((s) => s.id)).toEqual(["acme", "other-store", "x"]);
  });
  it("name=path names a migration even when alone, and ids never collide", () => {
    expect(sourcesFromDirs([`mine=${tmp.path}`])[0]).toMatchObject({ id: "mine", name: "mine" });
    expect(sourcesFromDirs([join(tmp.path, "a", ".parity"), join(tmp.path, "a", ".parity")]).map((s) => s.id)).toEqual(["a", "a-2"]);
  });
  it("reads a config with local and remote entries and says what is wrong with a bad one", () => {
    const f = join(tmp.path, "hub.json");
    writeFileSync(f, JSON.stringify([{ id: "l", dir: tmp.path, candUrl: "http://localhost:1" }, { id: "r", name: "R", url: "https://h.example", token: "t" }]));
    const got = loadHubConfig(f);
    expect(got).toHaveLength(2);
    expect(got[1]).toMatchObject({ id: "r", url: "https://h.example", token: "t" });
    writeFileSync(f, JSON.stringify([{ id: "x" }]));
    expect(() => loadHubConfig(f)).toThrow(/needs a "dir"/);
    writeFileSync(f, JSON.stringify({ not: "an array" }));
    expect(() => loadHubConfig(f)).toThrow(/array/);
    expect(() => loadHubConfig(join(tmp.path, "missing.json"))).toThrow(/cannot read/);
  });
  it("a config alone is not given a stray .parity, and no flags at all means ./.parity", () => {
    const f = join(tmp.path, "hub.json");
    writeFileSync(f, JSON.stringify([{ id: "r", url: "https://h.example" }]));
    expect(resolveSources({ dirs: [], config: f }).map((x) => x.id)).toEqual(["r"]);
    const cwd = process.cwd();
    try {
      process.chdir(tmp.path);
      expect(resolveSources({ dirs: [] }).map((x) => x.id)).toEqual([]);
      mkdirSync(join(tmp.path, ".parity"), { recursive: true });
      expect(resolveSources({ dirs: [] }).map((x) => x.id)).toEqual(["default"]);
      writeFileSync(f, "[]");
      expect(resolveSources({ dirs: [], config: f })).toEqual([]);
    } finally {
      process.chdir(cwd);
    }
  });
  it("starts with no migration, for the first one to come from the form", async () => {
    const hub = await startHub({ migrations: [], port: 0 });
    try {
      const res = await fetch(`${hub.url}/api/migrations`);
      expect(res.status).toBe(200);
      expect(JSON.stringify(await res.json())).not.toContain('"id"');
    } finally {
      await hub.close();
    }
  });
  it("a config plus a --dir are both served, and nothing keeps the id `default` among several", () => {
    const f = join(tmp.path, "hub.json");
    writeFileSync(f, JSON.stringify([{ id: "r", url: "https://h.example" }]));
    const s = resolveSources({ dirs: [join(tmp.path, "repo", ".parity")], config: f });
    expect(s.map((x) => x.id)).toEqual(["r", "main"]);
  });
});
