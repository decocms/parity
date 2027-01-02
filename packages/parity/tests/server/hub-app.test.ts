import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startHub } from "../../src/server/hub.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const TOKEN = "app-token";

/** A throwaway upstream that echoes what it was asked and who asked. */
function upstream(name: string): Promise<{ server: Server; origin: string; seen: string[] }> {
  const seen: string[] = [];
  const server = createServer((req, res) => {
    seen.push(`${req.headers.cookie ?? ""}|${req.headers.authorization ?? ""}`);
    if (req.url?.startsWith("/redirect")) {
      res.writeHead(302, { location: `${process.env.TEST_REDIRECT_TO}/secret` }).end();
      return;
    }
    res.writeHead(200, { "content-type": "text/html" });
    res.end(`<html><head></head><body>${name}</body></html>`);
  });
  return new Promise((ready) =>
    server.listen(0, "127.0.0.1", () =>
      ready({ server, origin: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen }),
    ),
  );
}

describe("parity hub serves the cockpit app", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  let ui: string;
  let handle: Awaited<ReturnType<typeof startHub>> | null = null;
  const servers: Server[] = [];
  let prod: Awaited<ReturnType<typeof upstream>>;
  let cand: Awaited<ReturnType<typeof upstream>>;
  let other: Awaited<ReturnType<typeof upstream>>;

  beforeEach(async () => {
    tmp = makeTmpDir("hub-app-");
    dir = join(tmp.path, ".parity");
    ui = join(tmp.path, "ui");
    mkdirSync(dir);
    mkdirSync(join(ui, "assets"), { recursive: true });
    writeFileSync(join(ui, "index.html"), "<html><body>COCKPIT-APP</body></html>");
    writeFileSync(join(ui, "assets", "app-abc.js"), "console.log(1)");
    writeFileSync(join(tmp.path, "secret.txt"), "outside the ui dir");
    writeFileSync(join(dir, "migration.json"), JSON.stringify({ phase: "fix", round: 2 }));
    writeFileSync(
      join(dir, "events.jsonl"),
      `${JSON.stringify({ ts: "2026-01-01T00:00:00Z", type: "loop-start" })}\n`,
    );
    for (const u of [(prod = await upstream("PROD")), (cand = await upstream("CAND")), (other = await upstream("INTERNAL"))]) {
      servers.push(u.server);
    }
  });
  afterEach(async () => {
    await handle?.close();
    handle = null;
    for (const s of servers.splice(0)) await new Promise((r) => s.close(r));
    tmp.cleanup();
  });

  const start = async (o: { token?: string } = { token: TOKEN }) => {
    handle = await startHub({ dir, port: 0, uiDir: ui, prodUrl: prod.origin, candUrl: cand.origin, ...o });
    return handle.url;
  };
  const bearer = { authorization: `Bearer ${TOKEN}` };
  const proxy = (url: string, target: string, headers: Record<string, string> = bearer) =>
    fetch(`${url}/proxy?url=${encodeURIComponent(target)}`, { headers });

  it("serves the built app at / and its assets, and the lite page at /lite", async () => {
    const url = await start();
    const index = await fetch(`${url}/`, { headers: bearer });
    expect(await index.text()).toContain("COCKPIT-APP");
    expect(index.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
    expect(await (await fetch(`${url}/assets/app-abc.js`, { headers: bearer })).text()).toBe("console.log(1)");
    const lite = await (await fetch(`${url}/lite`, { headers: bearer })).text();
    expect(lite).toContain("parity hub");
    // Where a person answers without the app: a client's note is shown with its question.
    expect(lite).toContain("q.untrusted_client_note");
  });

  it("does not serve files outside the app directory", async () => {
    const url = await start();
    for (const p of ["/../secret.txt", "/%2e%2e/secret.txt", "/assets/../../secret.txt", "/migration.json"]) {
      const r = await fetch(`${url}${p}`, { headers: bearer });
      expect(await r.text()).not.toContain("outside the ui dir");
      expect(r.status).toBe(404);
    }
  });

  it("without a cockpit build, / falls back to the lite page", async () => {
    const url = await start({ token: TOKEN, uiDir: "" } as never);
    expect(await (await fetch(`${url}/`, { headers: bearer })).text()).toContain("parity hub");
  });

  it("answers 401 on every route without the token, /proxy and the SSE included", async () => {
    const url = await start();
    const paths = [
      "/",
      "/lite",
      "/assets/app-abc.js",
      "/api/context",
      "/api/board",
      "/api/overview",
      "/api/events",
      "/events",
      "/api/stream",
      `/proxy?url=${encodeURIComponent(prod.origin)}`,
    ];
    for (const p of paths) expect((await fetch(`${url}${p}`)).status, p).toBe(401);
    expect(prod.seen).toEqual([]); // the unauthenticated proxy call never reached the upstream
    const sse = await fetch(`${url}/events`, { headers: bearer });
    expect(sse.status).toBe(200);
    expect(sse.headers.get("content-type")).toContain("text/event-stream");
    await sse.body?.cancel();
  });

  describe("/proxy", () => {
    it("fetches the prod and candidate hosts", async () => {
      const url = await start();
      expect(await (await proxy(url, `${prod.origin}/`)).text()).toContain("PROD");
      expect(await (await proxy(url, `${cand.origin}/x`)).text()).toContain("CAND");
    });
    it("refuses every other host, including loopback services and other schemes", async () => {
      const url = await start();
      for (const t of [other.origin, "http://169.254.169.254/latest/meta-data", "http://localhost:1/", "file:///etc/passwd"]) {
        expect((await proxy(url, t)).status, t).toBe(t.startsWith("file") ? 400 : 403);
      }
      expect(other.seen).toEqual([]);
    });
    it("refuses a redirect from an allowed host to another one", async () => {
      process.env.TEST_REDIRECT_TO = other.origin;
      const url = await start();
      const r = await proxy(url, `${prod.origin}/redirect`);
      expect(r.status).toBe(403);
      expect(await r.text()).not.toContain("INTERNAL");
    });
    it("never forwards the hub's cookie or bearer token to the site", async () => {
      const url = await start();
      await proxy(url, `${prod.origin}/`);
      expect(prod.seen).toEqual(["|"]);
    });
    it("with no candidate configured, only prod is reachable", async () => {
      const url = await start({ token: TOKEN, candUrl: undefined } as never);
      expect((await proxy(url, `${prod.origin}/`)).status).toBe(200);
      expect((await proxy(url, `${cand.origin}/`)).status).toBe(403);
    });
  });

  describe("/api/shot and /api/hub", () => {
    const post = (url: string, body: unknown, headers: Record<string, string> = bearer) =>
      fetch(`${url}/api/shot`, {
        method: "POST",
        headers: { ...headers, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
    it("401 without the token", async () => {
      const url = await start();
      expect((await post(url, {}, {})).status).toBe(401);
      expect((await fetch(`${url}/api/hub`)).status).toBe(401);
      expect((await fetch(`${url}/hub-shots/s-x.png`)).status).toBe(401);
    });
    it("takes no screenshot of a host outside the allow-list, nor with a bad viewport", async () => {
      const url = await start();
      const ok = { url: `${prod.origin}/` };
      expect((await post(url, { prod: ok, cand: { url: other.origin }, viewport: "desktop" })).status).toBe(400);
      expect((await post(url, { prod: ok, cand: { url: `${cand.origin}/` }, viewport: "huge" })).status).toBe(400);
      expect((await post(url, { prod: ok, viewport: "desktop" })).status).toBe(400);
      expect(other.seen).toEqual([]);
      expect(existsSync(join(dir, "hub-shots"))).toBe(false);
    });
    it("serves only s-*.png from hub-shots, by name", async () => {
      mkdirSync(join(dir, "hub-shots"));
      writeFileSync(join(dir, "hub-shots", "s-ok.png"), "png-bytes");
      writeFileSync(join(dir, "hub-shots", "notes.txt"), "private");
      const url = await start();
      expect(await (await fetch(`${url}/hub-shots/s-ok.png`, { headers: bearer })).text()).toBe("png-bytes");
      expect((await fetch(`${url}/hub-shots/notes.txt`, { headers: bearer })).status).toBe(404);
      expect((await fetch(`${url}/hub-shots/..%2Fmigration.json`, { headers: bearer })).status).toBe(404);
    });
    it("/api/hub answers with the run position", async () => {
      const url = await start();
      const o = await (await fetch(`${url}/api/hub`, { headers: bearer })).json();
      expect(o.phases.find((p: { state: string }) => p.state === "current")?.id).toBe("fix");
      expect(Array.isArray(o.summaries)).toBe(true);
    });
  });

  describe("routes", () => {
    it("answers the read routes the app calls", async () => {
      const url = await start();
      const get = async (p: string) => (await fetch(`${url}${p}`, { headers: bearer })).json();
      // `writes: false` is what keeps every plan-write control out of the hub's app.
      expect(await get("/api/context")).toEqual({ prodUrl: prod.origin, candUrl: cand.origin, hasPlan: false, writes: false });
      expect((await get("/api/state")).phase).toBe("fix");
      expect(await get("/api/events")).toHaveLength(1);
      expect(await get("/api/embeddable?url=x")).toEqual({ embed: false });
      expect(await get("/api/components")).toEqual([]);
    });
    it("/api/overview carries the plan's progress", async () => {
      writeFileSync(
        join(dir, "migration-plan.json"),
        JSON.stringify({
          url: prod.origin,
          timestamp: "2026-01-01T00:00:00Z",
          source: { kind: "deco-fresh" },
          target: { name: "tanstack-deco" },
          pages: [{ path: "/", kind: "home", status: "pending", components: ["Header"] }],
          components: [{ name: "Header", scope: "global", status: "done" }],
        }),
      );
      const url = await start();
      const o = await (await fetch(`${url}/api/overview`, { headers: bearer })).json();
      expect(o.progress.components.total).toBe(1);
      expect(o.progress.pages.total).toBe(1);
    });
    it("does not expose any route that writes the plan, runs a job or spawns an agent", async () => {
      const readDir = (f: string) => (existsSync(join(dir, f)) ? readFileSync(join(dir, f), "utf8") : null);
      const state = readDir("migration.json");
      const url = await start();
      const writes: Array<[string, string]> = [
        ["POST", "/api/tasks"],
        ["POST", "/api/tasks/abc/retry"],
        ["POST", "/api/tasks/abc/stop"],
        ["POST", "/api/tasks/abc/pr"],
        ["POST", "/api/plan/component"],
        ["POST", "/api/plan/component/selector"],
        ["POST", "/api/plan/page"],
        ["POST", "/api/coverage/waive"],
        ["POST", "/api/reindex"],
        ["GET", "/api/jobs/reindex"],
        ["POST", "/api/settings"],
        ["GET", "/api/settings"],
        ["GET", "/api/tasks"],
        ["POST", "/api/notes"],
        ["POST", "/api/events"],
        ["PUT", "/api/board"],
      ];
      for (const [method, p] of writes) {
        const r = await fetch(`${url}${p}`, {
          method,
          headers: { ...bearer, "content-type": "application/json" },
          body: method === "GET" ? undefined : JSON.stringify({ name: "x", status: "done", text: "x" }),
        });
        expect(r.status, `${method} ${p}`).toBe(404);
      }
      expect(readDir("migration.json")).toBe(state);
      expect(existsSync(join(dir, "migration-plan.json"))).toBe(false);
      expect(existsSync(join(dir, "inbox.jsonl"))).toBe(false);
      expect(existsSync(join(dir, "jobs"))).toBe(false);
    });
    it("takes a task with its context into the inbox, and nothing else", async () => {
      const url = await start();
      const r = await fetch(`${url}/api/tool/TASK_ADD`, {
        method: "POST",
        headers: { ...bearer, "content-type": "application/json" },
        body: JSON.stringify({
          text: "the header is 4px short",
          component: "Header",
          page: "/",
          selector: "header.main",
          side: "cand",
          viewport: "mobile",
          screenshot: "hub-shots/s-1.png",
        }),
      });
      expect(r.status).toBe(200);
      const line = JSON.parse(readFileSync(join(dir, "inbox.jsonl"), "utf8").trim());
      expect(line).toMatchObject({
        text: "the header is 4px short",
        component: "Header",
        page: "/",
        selector: "header.main",
        side: "cand",
        viewport: "mobile",
        screenshot: "hub-shots/s-1.png",
        from: "owner",
        via: "web",
      });
    });
    it("refuses a screenshot path that is not a hub shot", async () => {
      const url = await start();
      const r = await fetch(`${url}/api/tool/TASK_ADD`, {
        method: "POST",
        headers: { ...bearer, "content-type": "application/json" },
        body: JSON.stringify({ text: "x", screenshot: "../../etc/passwd" }),
      });
      expect(JSON.stringify(await r.json())).toContain("hub-shots");
      expect(existsSync(join(dir, "inbox.jsonl"))).toBe(false);
    });
  });

  // `parity cockpit` is this server with `writes` on the source: same app, same reads, plus the
  // cockpit's write routes and the legacy page, on loopback only.
  describe("served as parity cockpit (writes on)", () => {
    const plan = () =>
      writeFileSync(
        join(dir, "migration-plan.json"),
        JSON.stringify({
          url: prod.origin,
          timestamp: "2026-01-01T00:00:00Z",
          source: { kind: "deco-fresh" },
          target: { name: "tanstack-deco" },
          pages: [{ path: "/", kind: "home", status: "pending", components: ["Header"] }],
          components: [{ name: "Header", scope: "global", status: "pending" }],
        }),
      );
    const cockpit = async (host?: string) => {
      handle = await startHub({
        host,
        port: 0,
        uiDir: ui,
        migrations: [{ id: "default", dir, prodUrl: prod.origin, candUrl: cand.origin, writes: true }],
      });
      return handle.url;
    };
    const json = { "content-type": "application/json" };

    it("refuses a non-loopback bind, token or not", async () => {
      await expect(cockpit("0.0.0.0")).rejects.toThrow(/loopback only/);
      await expect(
        startHub({ host: "0.0.0.0", token: TOKEN, port: 0, uiDir: ui, migrations: [{ id: "default", dir, writes: true }] }),
      ).rejects.toThrow(/loopback only/);
    });

    it("serves the same app, says writes in /api/context, and links the legacy page", async () => {
      const url = await cockpit();
      expect(await (await fetch(`${url}/`)).text()).toContain("COCKPIT-APP");
      const ctx = await (await fetch(`${url}/api/context`)).json();
      expect(ctx).toMatchObject({ writes: true, legacy: "/legacy", planDir: dir });
      const legacy = await fetch(`${url}/legacy`);
      expect(await legacy.text()).toContain("<title>parity cockpit</title>");
      expect(legacy.headers.get("content-security-policy")).toContain("frame-src 'self'");
    });

    it("sets a component status through the same write the CLI uses, and emits the event", async () => {
      plan();
      const url = await cockpit();
      const r = await fetch(`${url}/api/plan/component`, {
        method: "POST",
        headers: json,
        body: JSON.stringify({ name: "Header", status: "as-is", note: "prod's spacing is a known bug" }),
      });
      expect(r.status).toBe(200);
      const saved = JSON.parse(readFileSync(join(dir, "migration-plan.json"), "utf8"));
      expect(saved.components[0].status).toBe("as-is");
      expect(readFileSync(join(dir, "events.jsonl"), "utf8")).toContain('"to":"as-is"');
      // The hub's read routes still answer on the same server.
      const comps = await (await fetch(`${url}/api/components`)).json();
      expect(comps[0]).toMatchObject({ name: "Header", status: "as-is" });
    });

    it("waives an uncovered page as the owner (never delegated), and the coverage read lists it as waived", async () => {
      plan();
      const url = await cockpit();
      const before = await (await fetch(`${url}/api/coverage`)).json();
      expect(before.pages).toMatchObject({ total: 1, unseen: 1, waived: 0 });
      const r = await fetch(`${url}/api/coverage/waive`, { method: "POST", headers: json, body: JSON.stringify({ path: "/", reason: "home is a redirect on prod" }) });
      expect(r.status).toBe(200);
      const after = await (await fetch(`${url}/api/coverage`)).json();
      expect(after.pages).toMatchObject({ total: 1, covered: 0, unseen: 0, waived: 1 });
      expect(after.pages.rows[0].waived).toMatchObject({ why: "home is a redirect on prod", delegated: false, by: "cockpit" });
      const empty = await fetch(`${url}/api/coverage/waive`, { method: "POST", headers: json, body: JSON.stringify({ path: "/" }) });
      expect(empty.status).toBeGreaterThanOrEqual(400);
    });

    it("refuses a cross-origin write", async () => {
      plan();
      const url = await cockpit();
      const r = await fetch(`${url}/api/plan/component`, {
        method: "POST",
        headers: { ...json, origin: "http://evil.example" },
        body: JSON.stringify({ name: "Header", status: "done" }),
      });
      expect(r.status).toBe(403);
      expect(JSON.parse(readFileSync(join(dir, "migration-plan.json"), "utf8")).components[0].status).toBe("pending");
    });
  });
});
