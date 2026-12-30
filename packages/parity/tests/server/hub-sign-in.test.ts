import { mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { OWNER_WRITE_TOOLS, hubTools } from "../../src/hub/tools.ts";
import { isAdminRole, secureOrigin } from "../../src/server/hub-sign-in.ts";
import { isHubCookie, isLoopback } from "../../src/server/hub-util.ts";
import { type HubOptions, startHub } from "../../src/server/hub.ts";
import { fakeStudio } from "../helpers/fake-studio.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const TOKEN = "hub-token-1234";
const ADMIN = "admin-token-1234";
const MIN = 60_000;

/** The least a browser does: keeps cookies (dropping expired ones) and never follows a redirect by itself. Remembers all it received. */
class Browser {
  jar = new Map<string, string>();
  setCookies: string[] = [];
  received = "";
  constructor(readonly origin: string) {}
  async go(path: string, init: RequestInit & { headers?: Record<string, string> } = {}) {
    const url = new URL(path, this.origin);
    const r = await fetch(url, {
      ...init,
      redirect: "manual",
      headers: {
        ...(url.origin === this.origin
          ? { cookie: [...this.jar].map(([k, v]) => `${k}=${v}`).join("; ") }
          : {}),
        ...init.headers,
      },
    });
    if (url.origin === this.origin) {
      for (const c of r.headers.getSetCookie()) {
        this.setCookies.push(c);
        const [k, v] = (c.split(";")[0] as string).split("=") as [string, string];
        if (/Max-Age=0/.test(c)) this.jar.delete(k);
        else this.jar.set(k, v);
      }
      if (!r.headers.get("content-type")?.includes("event-stream"))
        this.received += `${JSON.stringify([...r.headers])}${await r.clone().text()}`;
    }
    return r;
  }
  write(path: string, method = "POST", body: unknown = {}) {
    return this.go(path, {
      method,
      headers: { origin: this.origin, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  }
  /** /auth/login, then Studio, and the callback URL it sends back; not opened yet. */
  async askStudio(ret = "/"): Promise<string> {
    const a = await this.go(`/auth/login?return=${encodeURIComponent(ret)}`);
    const b = await this.go(a.headers.get("location") as string);
    return b.headers.get("location") as string;
  }
  async signIn(ret?: string) {
    return (await this.go(await this.askStudio(ret))).headers.get("location");
  }
  session = async () => (await this.go("/auth/session")).json();
}

describe("hub: sign in with Studio", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  let studio: Awaited<ReturnType<typeof fakeStudio>>;
  let hub: Awaited<ReturnType<typeof startHub>>;
  let clock: number;
  let logged: string[];
  let b: Browser;
  const start = async (
    o: Partial<HubOptions> = {},
    signIn: Partial<NonNullable<HubOptions["signIn"]>> = {},
  ) => {
    hub = await startHub({
      port: 0,
      token: TOKEN,
      adminToken: ADMIN,
      uiDir: join(tmp.path, "ui"),
      migrations: [{ id: "alpha", dir }],
      chatDir: join(tmp.path, "chat"),
      chatStateFile: join(tmp.path, "chat.json"),
      notifyFile: join(tmp.path, "notified.json"),
      draftsDir: join(tmp.path, "drafts"),
      settingsFile: join(tmp.path, "hub-settings.json"),
      signIn: {
        org: "org_example",
        studioUrl: studio.url,
        admins: ["ana@example.com"],
        stateFile: join(tmp.path, "sign-in.json"),
        now: () => clock,
        ...signIn,
      },
      ...o,
    });
    b = new Browser(hub.url);
  };
  beforeEach(async () => {
    tmp = makeTmpDir("hub-sign-in-");
    dir = join(tmp.path, ".parity");
    mkdirSync(join(tmp.path, "ui", "assets"), { recursive: true });
    mkdirSync(dir);
    writeFileSync(join(tmp.path, "ui", "index.html"), "<html>APP</html>");
    writeFileSync(join(tmp.path, "ui", "assets", "app-1.js"), "1");
    writeFileSync(
      join(dir, "migration.json"),
      JSON.stringify({ phase: "fix", round: 1, source: { prodUrl: "https://www.example.com" } }),
    );
    writeFileSync(
      join(dir, "events.jsonl"),
      `${JSON.stringify({ ts: "2026-01-01T00:00:00Z", type: "loop-start" })}\n`,
    );
    clock = Date.now();
    logged = [];
    for (const k of ["log", "error", "warn", "info"] as const)
      vi.spyOn(console, k).mockImplementation((...a) => void logged.push(a.join(" ")));
    studio = await fakeStudio();
  });
  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    await hub?.close();
    await studio.close();
    tmp.cleanup();
  });

  it("signs in, says who is there, serves the migration, signs out", async () => {
    await start();
    expect(await b.session()).toEqual({ signIn: true, why: "none" });
    expect((await b.go("/api/hub")).status).toBe(401);
    expect(await b.signIn("/m/alpha/?v=board#card=1")).toBe(`${hub.url}/m/alpha/?v=board#card=1`);
    expect(await b.session()).toEqual({
      signIn: true,
      person: {
        id: "user_ana",
        name: "Ana",
        email: "ana@example.com",
        org: { id: "org_example", slug: "acme", name: "Acme" },
        admin: true,
        operator: true,
      },
    });
    expect((await b.go("/api/hub")).status).toBe(200);
    expect(studio.authorizeParams?.get("scope")).toBe("openid profile email offline_access");

    expect((await b.go("/auth/logout", { method: "POST" })).status).toBe(403); // no Origin
    expect((await b.go("/api/hub")).status).toBe(200);
    const stolen = new Map(b.jar);
    expect((await b.write("/auth/logout")).status).toBe(200);
    b.jar = stolen; // the cookie someone kept is worth nothing
    expect((await b.go("/api/hub")).status).toBe(401);
    await vi.waitFor(() => expect(studio.revoked).toHaveLength(1));
  });

  it("sets the cookies as tight as the flow allows, and __Host- with Secure on https", async () => {
    await start();
    await b.signIn();
    const session = b.setCookies.find((c) => c.startsWith("parity_hub_session=")) ?? "";
    const login = b.setCookies.find((c) => c.startsWith("parity_hub_login=")) ?? "";
    expect(session).toMatch(/; HttpOnly; SameSite=Strict; Path=\/; Max-Age=604800$/);
    expect(login).toMatch(/; HttpOnly; SameSite=Lax; Path=\/; Max-Age=600$/);
    await hub.close();
    await start({ publicUrl: "https://hub.example.com" });
    // The public address by its Host header, as a tunnel delivers it.
    const cookie = await new Promise<string>((done, fail) =>
      request(`${hub.url}/auth/login`, { headers: { host: "hub.example.com" } }, (r) =>
        done(String(r.headers["set-cookie"])),
      )
        .on("error", fail)
        .end(),
    );
    expect(cookie).toMatch(
      /^__Host-parity_hub_login=.*; HttpOnly; SameSite=Lax; Path=\/; Max-Age=600; Secure$/,
    );
    expect(studio.registrations).toBe(2); // the redirect moved: a new registration, not the stored one
  });

  it("registers once, keeps the registration 0600, and reuses it after a restart", async () => {
    await start();
    const other = new Browser(hub.url);
    await Promise.all([b.signIn(), other.signIn()]);
    expect(studio.registrations).toBe(1);
    const file = join(tmp.path, "sign-in.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(Object.keys(JSON.parse(readFileSync(file, "utf8"))).sort()).toEqual([
      "clientId",
      "issuer",
      "redirectUri",
    ]);
    const port = Number(new URL(hub.url).port);
    await hub.close();
    await start({ port });
    await fetch(hub.url).catch(() => {}); // the pool's socket to the hub that just closed
    await b.signIn();
    expect(studio.registrations).toBe(1);
  });

  it("refuses a wrong state, another browser's state, and a callback used twice", async () => {
    await start();
    const failed = `${hub.url}/?auth=failed`;
    const cb = await b.askStudio();
    const wrong = new URL(cb);
    wrong.searchParams.set("state", "x");
    expect((await b.go(wrong.href)).headers.get("location")).toBe(failed);
    // An attacker's callback opened in the victim's browser: the login cookie is not there.
    const victim = new Browser(hub.url);
    expect((await victim.go(cb)).headers.get("location")).toBe(failed);
    await victim.askStudio();
    expect((await victim.go(cb)).headers.get("location")).toBe(failed);
    expect((await victim.session()).person).toBeUndefined();
    // Neither attempt burned the real one.
    const login = new Map(b.jar);
    expect((await b.go(cb)).headers.get("location")).toBe(`${hub.url}/`);
    const asked = studio.tokenCalls;
    const replay = new Browser(hub.url);
    replay.jar = login;
    expect((await replay.go(cb)).headers.get("location")).toBe(failed);
    expect(studio.tokenCalls).toBe(asked); // refused here, without relying on Studio to refuse the code
    expect((await replay.session()).person).toBeUndefined();
  });

  it("refuses an expired login and an answer from another issuer", async () => {
    await start();
    const cb = await b.askStudio();
    clock += 11 * MIN;
    expect((await b.go(cb)).headers.get("location")).toBe(`${hub.url}/?auth=failed`);
    for (const iss of ["https://evil.example", null]) {
      const u = new URL(await b.askStudio());
      if (iss) u.searchParams.set("iss", iss);
      else u.searchParams.delete("iss");
      expect((await b.go(u.href)).headers.get("location")).toBe(`${hub.url}/?auth=failed`);
    }
  });

  it("never leaves its own origin after signing in", async () => {
    await start();
    const bad = [
      "https://evil.example/",
      "//evil.example",
      "/\\evil.example",
      "/\t/evil.example",
      "javascript:alert(1)",
      "/auth/login",
      "",
    ];
    for (const r of bad) expect(await b.signIn(r), r).toBe(`${hub.url}/`);
    expect(new URL((await b.signIn("/.//evil.example")) as string).origin).toBe(hub.url);
  });

  it("someone outside the organization gets nothing, even an admin by e-mail", async () => {
    await start();
    studio.orgs = [{ id: "org_other", slug: "acme", name: "Acme", role: "owner" }];
    expect(await b.signIn()).toBe(`${hub.url}/?auth=not-member`);
    expect(b.jar.size).toBe(0);
    expect((await b.go("/api/hub")).status).toBe(401);
    await vi.waitFor(() => expect(studio.revoked).toHaveLength(1));
  });

  it("a removed member is out within 5 minutes, and says why until signing in again", async () => {
    await start();
    await b.signIn();
    studio.orgs = [];
    clock += 3 * MIN;
    expect((await b.go("/api/hub")).status).toBe(200);
    expect(studio.orgCalls).toBe(1); // not asked on every request
    clock += 2 * MIN;
    const r = await b.go("/api/hub");
    expect([r.status, (await r.json()).code]).toEqual([403, "not-member"]);
    expect(await b.session()).toEqual({ signIn: true, why: "not-member" });
    // Coming back to the org takes a new sign-in, not a lucky retry.
    studio.orgs = [{ id: "org_example", slug: "acme", name: "Acme" }];
    clock += 10 * MIN;
    expect((await b.go("/api/hub")).status).toBe(403);
    await b.signIn();
    expect((await b.go("/api/hub")).status).toBe(200);
  });

  it("with Studio down the last confirmation holds until it is 5 minutes old, then nobody is in", async () => {
    await start();
    await b.signIn();
    studio.down = true;
    clock += 5 * MIN - 1000;
    expect((await b.go("/api/hub")).status).toBe(200);
    clock += 1000;
    const r = await b.go("/api/hub");
    expect([r.status, (await r.json()).code]).toEqual([503, "unreachable"]);
    expect(await b.session()).toEqual({ signIn: true, why: "unreachable" });
    const other = new Browser(hub.url);
    expect((await other.go("/auth/login")).headers.get("location")).toBe(
      `${hub.url}/?auth=unreachable`,
    );
    // Back up: the same session goes on, no new sign-in.
    studio.down = false;
    clock += 6000;
    expect((await b.go("/api/hub")).status).toBe(200);
  });

  it("an answer that is not a list is no answer, never 'not a member' and never a pass", async () => {
    await start();
    await b.signIn();
    for (const raw of [{}, { organizations: null }, { organizations: { id: "org_example" } }, []]) {
      studio.orgsRaw = raw;
      clock += 6 * MIN;
      expect((await b.go("/api/hub")).status, JSON.stringify(raw)).toBe(503);
    }
    studio.orgsRaw = undefined;
    clock += 6000;
    expect((await b.go("/api/hub")).status).toBe(200);
  });

  it("a clock set back does not extend a confirmation", async () => {
    await start();
    await b.signIn();
    studio.orgs = [];
    clock -= 60 * MIN;
    expect((await b.go("/api/hub")).status).not.toBe(200);
  });

  it("many requests at once refresh the token once, so the rotated one survives", async () => {
    await start();
    await b.signIn();
    studio.delayMs = 30;
    clock += 61 * MIN;
    const all = await Promise.all(Array.from({ length: 12 }, () => b.go("/api/hub")));
    expect(all.map((r) => r.status)).toEqual(Array(12).fill(200));
    expect(studio.refreshes).toBe(1);
    clock += 61 * MIN;
    expect((await b.go("/api/hub")).status).toBe(200);
    expect(studio.refreshes).toBe(2);
    // An access token that died early is renewed too; a dead refresh token ends the session.
    studio.expireAccess();
    clock += 6 * MIN;
    expect((await b.go("/api/hub")).status).toBe(200);
    studio.revokeAll();
    clock += 6 * MIN;
    const r = await b.go("/api/hub");
    expect([r.status, (await r.json()).code]).toEqual([401, "ended"]);
  });

  it("never adopts a session id the browser brought, and signing in again ends the one before", async () => {
    await start();
    b.jar.set("parity_hub_session", "planted-by-someone");
    await b.signIn();
    const first = b.jar.get("parity_hub_session");
    expect(first).not.toBe("planted-by-someone");
    const planted = new Browser(hub.url);
    planted.jar.set("parity_hub_session", "planted-by-someone");
    expect((await planted.go("/api/hub")).status).toBe(401);
    await b.signIn();
    expect(b.jar.get("parity_hub_session")).not.toBe(first);
    planted.jar.set("parity_hub_session", first as string);
    expect((await planted.go("/api/hub")).status).toBe(401);
  });

  it("ends after 7 days however alive the Studio login is", async () => {
    await start();
    await b.signIn();
    clock += 7 * 24 * 60 * MIN;
    expect((await b.go("/api/hub")).status).toBe(401);
  });

  it("cuts an open event stream when the person is removed, and at sign-out", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    await start();
    for (const lose of [
      async () => {
        studio.orgs = [];
        clock += 4 * MIN + 1;
      },
      async () => void (await b.write("/auth/logout")),
    ]) {
      studio.orgs = [{ id: "org_example", slug: "acme", name: "Acme" }];
      await b.signIn();
      const s = await b.go("/events");
      expect(s.status).toBe(200);
      const over = (async () => {
        for await (const _ of s.body as unknown as AsyncIterable<Uint8Array>);
      })().then(
        () => "ended",
        () => "cut",
      );
      await lose();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await over).toBe("cut");
    }
  });

  it("no Studio token, code or verifier in any response, log line or file, and none opens the hub", async () => {
    await start();
    await b.signIn();
    clock += 61 * MIN;
    for (const p of ["/api/hub", "/auth/session", "/api/hub-settings", "/api/migrations"])
      await b.go(p);
    const live = studio.secrets.filter((t) => t.startsWith("access_"));
    studio.revokeAll();
    clock += 6 * MIN;
    await b.go("/api/hub");
    await b.go(`${hub.url}/auth/callback?code=x&state=y`);
    studio.down = true;
    await b.go("/auth/login");
    expect(studio.secrets.length).toBeGreaterThanOrEqual(5);
    const everything = `${b.received}\n${logged.join("\n")}\n${readFileSync(join(tmp.path, "sign-in.json"), "utf8")}${readFileSync(join(dir, "events.jsonl"), "utf8")}`;
    expect(everything).toContain("sign-in: could not start"); // the log was watched
    for (const s of studio.secrets) expect(everything).not.toContain(s);
    for (const t of live) {
      const c = new Browser(hub.url);
      c.jar.set("parity_hub_session", t);
      expect((await c.go("/api/hub", { headers: { authorization: `Bearer ${t}` } })).status).toBe(
        401,
      );
    }
  });

  it("a member reads and follows; an admin writes, as themselves; only the operator changes the hub", async () => {
    await start({}, { admins: ["user_boss"] });
    await b.signIn();
    expect((await b.session()).person).toMatchObject({ admin: false, operator: false });
    expect((await b.write("/api/tool/RUN_OVERVIEW")).status).toBe(200);
    const list = { allow: ["/lookbook/**"] };
    const no = await b.write("/api/routes", "PUT", list);
    expect([no.status, (await no.json()).code]).toEqual([403, "role"]);
    for (const t of OWNER_WRITE_TOOLS)
      expect((await b.write(`/api/tool/${t}`)).status, t).toBe(403);
    expect((await b.write("/api/tool/TASK%5FADD")).status).toBe(403);
    expect((await b.go("/api/intake/sites?q=acme")).status).toBe(403);
    // The admin token is not a way around the role.
    expect(
      (
        await b.go("/api/routes", {
          method: "PUT",
          headers: { origin: hub.url, "content-type": "application/json", "x-parity-admin": ADMIN },
          body: JSON.stringify(list),
        })
      ).status,
    ).toBe(403);

    // The role Studio does not send yet: used the day it comes, and it does not make an operator.
    studio.orgs = [{ id: "org_example", slug: "acme", name: "Acme", role: "billing,admin" }];
    await b.signIn();
    expect((await b.session()).person).toMatchObject({ admin: true, operator: false });
    expect((await b.write("/api/routes", "PUT", list)).status).toBe(200);
    expect(readFileSync(join(dir, "events.jsonl"), "utf8")).toContain('"by":"ana@example.com"');
    expect(
      (await b.write("/api/hub-settings", "PUT", { set: { prodUrl: "https://www.example.com" } }))
        .status,
    ).toBe(403);

    studio.user = { ...studio.user, sub: "user_boss" };
    await b.signIn();
    expect(
      (await b.write("/api/hub-settings", "PUT", { set: { prodUrl: "https://www.example.com" } }))
        .status,
    ).toBe(200);
  });

  it("an unverified e-mail does not match the admin list", async () => {
    await start();
    studio.user = { ...studio.user, email_verified: false };
    await b.signIn();
    expect((await b.session()).person.admin).toBe(false);
  });

  it("a write needs the hub's own Origin, whatever the content type", async () => {
    await start();
    await b.signIn();
    for (const origin of [
      undefined,
      "null",
      "https://evil.example",
      hub.url.replace("127.0.0.1", "localhost"),
    ]) {
      for (const p of [
        "/api/hub-settings/test-notify",
        "/api/tool/TASK_ADD",
        "/api/hub-accounts/machines",
        "/mcp",
      ]) {
        const r = await b.go(p, {
          method: "POST",
          headers: { "content-type": "text/plain", ...(origin ? { origin } : {}) },
          body: "{}",
        });
        expect(r.status, `${origin} ${p}`).toBe(403);
      }
    }
  });

  it("refuses the proxy and gives no other answer the right to run script", async () => {
    await start();
    await b.signIn();
    for (const p of [
      "/proxy?url=https%3A%2F%2Fwww.example.com%2F",
      "/p/https/www.example.com/",
      "/m/alpha/proxy?url=https://www.example.com/",
      "/m/alpha/p/https/www.example.com/app.js",
    ]) {
      const r = await b.go(p);
      expect([r.status, (await r.json()).code], p).toEqual([403, "proxy"]);
    }
    expect((await b.go("/api/hub")).headers.get("content-security-policy")).toContain("sandbox");
    expect((await b.go("/")).headers.get("content-security-policy")).toContain("script-src 'self'");
  });

  it("answers at one address: a page elsewhere is sent there, a call is refused", async () => {
    await start();
    const elsewhere = hub.url.replace("127.0.0.1", "localhost");
    const page = await fetch(`${elsewhere}/m/alpha/?v=board`, { redirect: "manual" });
    expect(page.headers.get("location")).toBe(`${hub.url}/m/alpha/?v=board`);
    expect((await fetch(`${elsewhere}/api/hub`)).status).toBe(403);
    // A machine finds the hub at any address; its own credential is still what counts.
    const lease = await fetch(`${elsewhere}/api/claude-accounts/lease`, {
      method: "POST",
      body: "{}",
    });
    expect([lease.status, (await lease.json()).error]).toEqual([
      401,
      expect.stringContaining("machine credential"),
    ]);
  });

  it("refuses to start half configured", async () => {
    await expect(start({ host: "0.0.0.0" })).rejects.toThrow("--public-url");
    await expect(start({ publicUrl: "http://192.0.2.1:4400" })).rejects.toThrow("must be https");
    await expect(start({}, { studioUrl: "http://studio.example.com" })).rejects.toThrow(
      "must be https",
    );
    await expect(start({ access: { team: "t", aud: "a" } })).rejects.toThrow("cannot be combined");
  });

  // ---- every route -----------------------------------------------------------------------------
  // The hub has no route table: the paths are read out of the files that match them, so a route added
  // tomorrow is walked without anyone remembering to. The ones matched by a pattern are sampled by
  // hand, and the number of patterns is pinned: a new one fails here until it has a sample.
  const FILES = [
    "hub.ts",
    "hub-migration.ts",
    "cockpit.ts",
    "cockpit-api.ts",
    "intake-routes.ts",
    "hub-sign-in.ts",
  ];
  const source = FILES.map((f) =>
    readFileSync(join(import.meta.dirname, "../../src/server", f), "utf8"),
  ).join("\n");
  const literal = new Set([
    ...[...source.matchAll(/(?:path|rest|pathname)(?:\.startsWith\(| === )"(\/[\w./-]*)"/g)].map(
      (m) => m[1] as string,
    ),
    ...[...source.matchAll(/case "(\/[\w./-]+)"/g)].map((m) => m[1] as string),
    ...[...source.matchAll(/"(?:GET|POST) (?!only)([a-z]+)"/g)].map((m) => `/api/intake/${m[1]}`),
    ...[...source.matchAll(/"(?:GET|POST) (\/auth\/[a-z]+)"/g)].map((m) => m[1] as string),
  ]);
  const patterns = [
    ...source.matchAll(/\/(?:\\.|[^/\n])+\/\.(?:exec|test)\((?:path|rest)\)|path\.match\(/g),
  ];
  const sampled = [
    "/api/claude-accounts/lease",
    "/api/claude-accounts/report",
    "/api/chat/bot",
    "/api/migrations",
    "/api/migrations/archived",
    "/api/hub-settings",
    "/api/hub-settings/test-notify",
    "/api/hub-settings/test-chat",
    "/api/hub-chat",
    "/api/hub-chat/alpha",
    "/api/hub-accounts",
    "/api/hub-accounts/machines",
    "/api/hub-accounts/machines/local",
    "/api/hub-accounts/accounts/x",
    "/api/hub-accounts/login",
    "/api/hub-accounts/import",
    "/api/hub-accounts/probe/x",
    "/api/chat/say",
    "/hub-shots/s-abc.png",
    "/p/https/www.example.com/x",
    "/api/tasks/x",
    "/api/tasks/x/retry",
    "/api/tasks/x/stop",
    "/api/tasks/x/pr",
    "/api/tasks/x/prod.png",
    "/api/tool/TASK_ADD",
    "/api/tool/RUN_OVERVIEW",
    "/api/rounds/1",
    "/api/design/pages",
    "/api/design/frame",
    "/assets/app-1.js",
    "/no-such-route",
  ];
  const routes = [...new Set([...literal, ...sampled])];
  const EXEMPT: Record<string, string> = {
    "/manifest.webmanifest": "a constant",
    "/auth/login": "the way in",
    "/auth/callback": "the way in",
    "/auth/session": "says who is signed in; without a session, only that nobody is",
    "/auth/logout": "the way out; does nothing without a session",
    "/auth/": "404",
    "/api/claude-accounts/lease": "a machine's own credential",
    "/api/claude-accounts/report": "a machine's own credential",
    "/api/chat/bot": "deco.chat's signature",
  };
  /** GET only: the app's shell and bundle, the same for everyone. */
  const SHELL = ["/", "/index.html", "/new", "/chat", "/settings", "/assets/app-1.js"];

  it("no route answers without a session, whatever old credential comes with the request", async () => {
    expect(literal.size).toBeGreaterThanOrEqual(65);
    expect(patterns.length).toBe(21);
    expect(routes.length).toBeGreaterThanOrEqual(90);
    await start();
    const { createHash } = await import("node:crypto");
    const old = {
      authorization: `Bearer ${TOKEN}`,
      "x-parity-admin": ADMIN,
      "cf-access-jwt-assertion": "a.b.c",
      origin: hub.url,
      cookie: `parity_hub=${createHash("sha256").update(TOKEN).digest("hex")}; parity_hub_session=guess`,
    };
    let walked = 0;
    for (const p of routes) {
      if (EXEMPT[p]) continue;
      for (const prefix of ["", "/m/alpha"]) {
        for (const method of ["GET", "POST", "PUT", "DELETE"]) {
          const at = `${method} ${prefix}${p}`;
          const r = await fetch(`${hub.url}${prefix}${p}?token=${TOKEN}`, {
            method,
            headers: old,
            redirect: "manual",
            ...(method === "GET" ? {} : { body: "{}" }),
          });
          const text = await r.text();
          walked++;
          if (
            method === "GET" &&
            SHELL.includes(p) &&
            !(prefix && ["/new", "/chat", "/settings"].includes(p))
          )
            expect(["<html>APP</html>", "1"], at).toContain(text);
          else expect([r.status, JSON.parse(text).code], at).toEqual([401, "ended"]);
        }
      }
    }
    expect(walked).toBeGreaterThanOrEqual(640);
  });

  it("a member's writes are refused on every route but the listed reads", async () => {
    await start({}, { admins: [] });
    await b.signIn();
    const may = new Set(["/api/routes/preview", "/api/tool/RUN_OVERVIEW", "/api/tool/CARDS"]);
    let walked = 0;
    for (const p of routes) {
      if (EXEMPT[p]) continue;
      for (const method of ["POST", "PUT", "DELETE"]) {
        if (method === "POST" && may.has(p)) continue;
        const r = await b.write(p, method);
        walked++;
        expect(r.status, `${method} ${p}`).toBe(403);
      }
    }
    expect(walked).toBeGreaterThanOrEqual(240);
  });

  it("every tool is classified: a new one that writes must join OWNER_WRITE_TOOLS", () => {
    const names = hubTools({ planDir: dir, output: dir }, "web")
      .filter((t) => !t.writes)
      .map((t) => t.name);
    expect(names.length).toBeGreaterThan(20);
    const src = readFileSync(join(import.meta.dirname, "../../src/hub/tools.ts"), "utf8");
    const writers = [...src.matchAll(/name: "([A-Z_]+)"[\s\S]*?(?=\n {4}\{\n {6}name:|\n {2}\];)/g)]
      .filter((m) => /addTask\(|answerQuestion\(|appendFile|writeFile/.test(m[0]))
      .map((m) => m[1]);
    expect(writers.sort()).toEqual([...OWNER_WRITE_TOOLS].sort());
  });
});

describe("hub without sign-in", () => {
  it("is what it was: open on loopback, and it says there is no sign-in", async () => {
    const tmp = makeTmpDir("hub-no-sign-in-");
    const h = await startHub({ port: 0, uiDir: "", dir: tmp.path });
    try {
      expect(await (await fetch(`${h.url}/auth/session`)).json()).toEqual({ signIn: false });
      expect((await fetch(`${h.url}/api/hub`)).status).toBe(200);
      expect((await fetch(`${h.url}/auth/login`)).status).toBe(404);
    } finally {
      await h.close();
      tmp.cleanup();
    }
  });
});

describe("the small rules", () => {
  it("roles, loopback names and hub cookies", () => {
    expect(["owner", "admin", "member,admin", "custom, owner"].map(isAdminRole)).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(
      [undefined, "", "member", "administrator", "billing-admin", "Admin"].map(isAdminRole),
    ).toEqual([false, false, false, false, false, false]);
    expect(["127.0.0.1", "127.1.2.3", "localhost", "::1"].map(isLoopback)).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(["127.example.com", "127.0.0.1.example.com", "0.0.0.0"].map(isLoopback)).toEqual([
      false,
      false,
      false,
    ]);
    expect(() => secureOrigin("http://127.example.com", "x")).toThrow();
    expect(
      ["parity_hub=a", "parity_hub_session=a", "__Host-parity_hub_session=a"].map(isHubCookie),
    ).toEqual([true, true, true]);
    expect(["cart=a", "xparity_hub=a", "parity_hubris=a"].map(isHubCookie)).toEqual([
      false,
      false,
      false,
    ]);
  });
});
