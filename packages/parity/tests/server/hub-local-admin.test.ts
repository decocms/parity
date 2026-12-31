import { mkdirSync, writeFileSync } from "node:fs";
import { type IncomingMessage, type ServerResponse, createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createLocalAdmin } from "../../src/server/hub-local-admin.ts";
import { type HubOptions, startHub } from "../../src/server/hub.ts";
import { fakeStudio } from "../helpers/fake-studio.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

type Headers = Record<string, string>;

describe("hub: the admin's browser on this machine, by a one-time address", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  const hubs: Array<{ close(): Promise<void> }> = [];
  beforeEach(() => {
    tmp = makeTmpDir("hub-local-admin-");
    dir = join(tmp.path, ".parity");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "migration.json"), JSON.stringify({ phase: "discovery" }));
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    await Promise.all(hubs.splice(0).map((h) => h.close()));
    tmp.cleanup();
  });
  const start = async (o: Partial<HubOptions> = {}) => {
    const h = await startHub({
      port: 0,
      uiDir: "",
      localAdmin: true,
      settingsFile: join(tmp.path, "hub-settings.json"),
      migrations: [{ id: "m", dir }],
      ...o,
    });
    hubs.push(h);
    return h;
  };
  type Hub = Awaited<ReturnType<typeof start>>;
  /** node:http and not fetch: a browser sets Host, Origin and Cookie, and so does whoever pretends to be one. */
  const ask = (hub: Hub, at: string, headers: Headers = {}, method = "GET", body = "") =>
    new Promise<{ status: number; headers: IncomingMessage["headers"]; body: string }>((done, no) => {
      const u = new URL(at, hub.url);
      request({ host: hub.url.includes("localhost") ? "localhost" : "127.0.0.1", port: hub.port, path: u.pathname + u.search, method, headers: { host: u.host, ...headers } }, async (r) => {
        let text = "";
        for await (const c of r) text += c;
        done({ status: r.statusCode ?? 0, headers: r.headers, body: text });
      })
        .on("error", no)
        .end(body);
    });
  const enter = async (hub: Hub) => {
    const r = await ask(hub, hub.adminAddress as string);
    expect(r.status).toBe(302);
    const cookie = (r.headers["set-cookie"] ?? []).map((c) => c.split(";")[0]).join("; ");
    return { r, cookie, key: /^\/#admin=([\w-]{43})$/.exec(r.headers.location ?? "")?.[1] as string };
  };
  const save = (hub: Hub, headers: Headers) =>
    ask(hub, "/api/hub-settings", { "content-type": "application/json", ...headers }, "PUT", '{"set":{"publicUrl":"https://hub.example.com"}}');

  it("signs this browser in: the secret leaves the address, and a write from the hub's own page passes", async () => {
    const hub = await start();
    const { r, cookie, key } = await enter(hub);
    const secret = new URL(hub.adminAddress as string).searchParams.get("once") as string;
    expect(secret).toHaveLength(43);
    expect(JSON.stringify(r.headers)).not.toContain(secret);
    expect(r.headers["referrer-policy"]).toBe("no-referrer");
    expect(r.headers["clear-site-data"]).toBe('"storage"');
    expect(r.headers["set-cookie"]).toEqual([expect.stringMatching(new RegExp(`^parity_hub_admin_${hub.port}=[\\w-]{43}; HttpOnly; SameSite=Strict; Path=/$`))]);
    expect(JSON.parse((await ask(hub, "/auth/session", { cookie })).body)).toEqual({ signIn: false, admin: true });
    expect(JSON.parse((await ask(hub, "/api/intake/capabilities", { cookie })).body).launch).toBe(true);
    expect(JSON.parse((await ask(hub, "/api/hub-settings", { cookie })).body)).toMatchObject({ adminConfigured: true, canWrite: true });
    expect((await save(hub, { cookie, "x-parity-admin": key, origin: hub.url })).status).toBe(200);
    // Another browser of this hub is told nothing and can do nothing.
    expect(JSON.parse((await ask(hub, "/auth/session")).body)).toEqual({ signIn: false });
    expect((await save(hub, { origin: hub.url })).status).toBe(403);
  });

  it("the address works once, and not after 10 minutes", async () => {
    const hub = await start();
    expect((await ask(hub, "/admin/enter?once=wrong")).status).toBe(403);
    expect((await ask(hub, "/admin/enter")).status).toBe(403);
    await enter(hub);
    const again = await ask(hub, hub.adminAddress as string);
    expect(again.status).toBe(403);
    expect(again.headers["set-cookie"]).toBeUndefined();

    // A closed browser gets a new address from the running hub, and takes the first one's place.
    const first = hub.adminAddress;
    hub.adminAddress = hub.renewAdminAddress?.();
    expect(hub.adminAddress).not.toBe(first);
    expect((await ask(hub, first as string)).status).toBe(403);
    await enter(hub);

    for (const [after, status] of [
      [9 * 60_000, 302],
      [10 * 60_000, 403],
    ] as const) {
      let now = 0;
      const admin = createLocalAdmin(() => "http://127.0.0.1:4400", () => now);
      now = after;
      const url = new URL(admin.address());
      let got = 0;
      const res = {
        writeHead: (s: number) => {
          got = s;
          return res;
        },
        end: () => {},
      };
      admin.enter({ method: "GET", headers: { host: url.host } } as IncomingMessage, res as unknown as ServerResponse, url);
      expect(got).toBe(status);
    }
  });

  it("a write the cookie authorises needs the hub's own Origin: none, another port and another name are refused", async () => {
    const hub = await start();
    const { cookie, key } = await enter(hub);
    const ok = { cookie, "x-parity-admin": key };
    expect((await save(hub, ok)).status).toBe(403);
    for (const origin of [`http://127.0.0.1:${hub.port + 1}`, `http://localhost:${hub.port}`, "https://example.com", "null"])
      expect((await save(hub, { ...ok, origin })).status, origin).toBe(403);
    expect((await save(hub, { ...ok, origin: hub.url })).status).toBe(200);
  });

  it("half of the session opens nothing: the cookie also goes to other ports, the key is in the page's storage", async () => {
    const hub = await start();
    const { cookie, key } = await enter(hub);
    expect((await save(hub, { cookie, origin: hub.url })).status).toBe(403);
    expect((await save(hub, { cookie, "x-parity-admin": "session", origin: hub.url })).status).toBe(403);
    expect((await save(hub, { "x-parity-admin": key, origin: hub.url })).status).toBe(403);
    // Nor is the key handed to whoever brings the cookie.
    for (const at of ["/auth/session", "/api/hub-settings", "/api/intake/capabilities"]) expect((await ask(hub, at, { cookie })).body).not.toContain(key);
    // A page on another port of this host is the same site: the browser sends the cookie along.
    expect(JSON.parse((await ask(hub, "/auth/session", { cookie, "sec-fetch-site": "same-site" })).body)).toEqual({ signIn: false });
  });

  it("through a tunnel or a reverse proxy the address does not open, nor does the session work", async () => {
    // With a hub token the Host check of a loopback hub is off: this one has to stand by itself.
    const hub = await start({ token: "hub-token" });
    const bearer = { authorization: "Bearer hub-token" };
    const through: Headers[] = [{ host: "hub.example.com" }, { host: `localhost:${hub.port}` }, { "x-forwarded-for": "203.0.113.7" }, { forwarded: "for=203.0.113.7" }, { "x-real-ip": "203.0.113.7" }, { "cf-connecting-ip": "203.0.113.7" }];
    for (const h of through) expect((await ask(hub, hub.adminAddress as string, { ...bearer, ...h })).status, JSON.stringify(h)).toBe(403);
    // None of them spent it. The browser gets the hub token's cookie too: the terminal showed both.
    const { cookie, key } = await enter(hub);
    expect(cookie).toMatch(/parity_hub=\w{64}/);
    const ok = { cookie, "x-parity-admin": key };
    expect((await save(hub, { ...ok, origin: hub.url })).status).toBe(200);
    for (const h of through) expect((await save(hub, { ...ok, origin: `http://${h.host ?? new URL(hub.url).host}`, ...h })).status, JSON.stringify(h)).toBe(403);
  });

  it("is not offered off loopback, with sign-in, behind Access, or unasked", async () => {
    const studio = await fakeStudio();
    hubs.push(studio);
    const token = "hub-token";
    for (const o of [
      { host: "0.0.0.0", token },
      { host: "localhost" },
      { signIn: { org: "org_example", studioUrl: studio.url, stateFile: join(tmp.path, "sign-in.json") } },
      { access: { team: "acme", aud: "aud" }, token },
      { localAdmin: false },
    ] as Array<Partial<HubOptions>>) {
      const hub = await start(o);
      expect(hub.adminAddress).toBeUndefined();
      const r = await ask(hub, "/admin/enter?once=", { authorization: `Bearer ${token}` });
      expect(r.status).not.toBe(302);
      expect(r.headers["set-cookie"]).toBeUndefined();
    }
  });

  it("the admin token works as before, with and without the one-time sign-in", async () => {
    const hub = await start({ adminToken: "admin-token" });
    expect((await save(hub, { "x-parity-admin": "admin-token" })).status).toBe(200);
    expect((await save(hub, { "x-parity-admin": "wrong" })).status).toBe(403);
    await enter(hub);
    expect((await save(hub, { "x-parity-admin": "admin-token" })).status).toBe(200);
  });

  it("the compared sites, whose scripts an agent may have written, leave the origin where the session is", async () => {
    let seen: IncomingMessage["headers"] = {};
    const site = createServer((req, res) => {
      seen = req.headers;
      res.writeHead(200, { "content-type": "text/html" }).end("<html><head></head><body>loja</body></html>");
    });
    await new Promise<void>((r) => site.listen(0, "127.0.0.1", r));
    hubs.push({ close: () => new Promise((r) => site.close(() => r())) });
    const cand = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
    const hub = await start({ migrations: [{ id: "m", dir, candUrl: cand }] });
    const q = `url=${encodeURIComponent(`${cand}/`)}`;
    const direct = [`/proxy?${q}`, `/m/m/proxy?${q}`, `/p/http/${new URL(cand).host}/`];
    for (const at of direct) expect((await ask(hub, at)).status, at).toBe(200);

    const { cookie } = await enter(hub);
    // Also without the cookie: a tab opened by another site comes without it, and would have it a request later.
    for (const h of [{ cookie }, {}] as Headers[]) for (const at of direct) expect((await ask(hub, at, h)).status, at).toBe(403);
    expect((await ask(hub, "/api/hub", { cookie })).headers["content-security-policy"]).toMatch(/^sandbox/);
    // On the hub's other name there is no session, and the side by side is what it was.
    expect((await ask(hub, `http://localhost:${hub.port}${direct[0]}`)).status).toBe(200);

    expect((await ask(hub, `/api/pane?${q}`)).status).toBe(401);
    const to = (await ask(hub, `/api/pane?${q}`, { cookie, "sec-fetch-site": "same-origin" })).headers.location as string;
    expect(new URL(to).host).toMatch(new RegExp(`^\\w+\\.localhost:${hub.port}$`));
    const entered = await ask(hub, to);
    const pane = { cookie: `${entered.headers["set-cookie"]?.[0]?.split(";")[0]}; ${cookie}` };
    const page = await ask(hub, new URL(entered.headers.location as string, to).href, pane);
    expect([page.status, page.body]).toEqual([200, expect.stringContaining("loja")]);
    expect(String(seen.cookie)).not.toContain("parity_hub");
  });
});
