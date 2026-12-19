import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createServer, request } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runPageLoopIn } from "../../src/commands/loop-page.ts";
import { signEvent } from "../../src/hub/chat-bot.ts";
import { askOwner } from "../../src/hub/dispatch-approval.ts";
import { runRunLoop } from "../../src/hub/run-loop.ts";
import { OWNER_WRITE_TOOLS, hubTools } from "../../src/hub/tools.ts";
import { parkQuestion, readQuestions } from "../../src/questions.ts";
import { createOrgAccounts } from "../../src/server/hub-accounts.ts";
import { loadHubConfig } from "../../src/server/hub-config.ts";
import { isAdminRole, secureOrigin } from "../../src/server/hub-sign-in.ts";
import { isHubCookie, isLoopback } from "../../src/server/hub-util.ts";
import { type HubOptions, startHub } from "../../src/server/hub.ts";
import { Browser } from "../helpers/browser.ts";
import { fakeStudio } from "../helpers/fake-studio.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

// No page loop runs here: only what the hub starts one with.
vi.mock("../../src/commands/loop-page.ts", async (original) => ({
  ...(await original<typeof import("../../src/commands/loop-page.ts")>()),
  runPageLoopIn: vi.fn(() => new Promise(() => {})),
}));

// Nor a run loop: one that runs until it is paused, and says so in its end.
vi.mock("../../src/hub/run-loop.ts", async (original) => ({
  ...(await original<typeof import("../../src/hub/run-loop.ts")>()),
  runRunLoop: vi.fn(
    (o: { signal: AbortSignal }) =>
      new Promise((done) =>
        o.signal.addEventListener("abort", () =>
          done({
            end: "paused",
            why: "stopped",
            reason: String(o.signal.reason),
            questions: [],
            decisions: [],
            runId: "r",
          }),
        ),
      ),
  ),
}));

const TOKEN = "hub-token-1234";
const ADMIN = "admin-token-1234";
const MIN = 60_000;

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
      migrations: [{ id: "alpha", dir, orgId: "org_example" }],
      chatDir: join(tmp.path, "chat"),
      chatStateFile: join(tmp.path, "chat.json"),
      notifyFile: join(tmp.path, "notified.json"),
      draftsDir: join(tmp.path, "drafts"),
      settingsFile: join(tmp.path, "hub-settings.json"),
      accountsDir: join(tmp.path, "accounts"),
      credentialsKeyFile: join(tmp.path, "credentials.key"),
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
        orgs: [{ id: "org_example", slug: "acme", name: "Acme" }],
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

  it("only an owner of the organization confirms the run contract, as themselves (#966 a)", async () => {
    writeFileSync(
      join(dir, "intake.json"),
      JSON.stringify({
        site: { prodUrl: "https://www.example.com" },
        source: { codeAccess: "none" },
        target: { id: "tanstack-deco" },
      }),
    );
    await start({}, { admins: [] });
    await b.signIn();
    expect((await b.session()).person).toMatchObject({ admin: false });
    const shown = await (await b.go("/api/contract")).json();
    expect(shown).toMatchObject({ state: "unconfirmed", open: [], canConfirm: false });
    const no = await b.write("/api/contract/confirm", "POST", { revision: shown.revision });
    expect([no.status, (await no.json()).code]).toEqual([403, "role"]);
    // The admin token is not a way around the role.
    const token = await b.go("/api/contract/confirm", {
      method: "POST",
      headers: { origin: hub.url, "content-type": "application/json", "x-parity-admin": ADMIN },
      body: JSON.stringify({ revision: shown.revision }),
    });
    expect(token.status).toBe(403);
    expect(JSON.parse(readFileSync(join(dir, "migration.json"), "utf8")).autonomy).toBeUndefined();

    studio.orgs = [{ id: "org_example", slug: "acme", name: "Acme", role: "owner" }];
    await b.signIn();
    const yes = await b.write("/api/contract/confirm", "POST", { revision: shown.revision });
    expect(yes.status).toBe(200);
    expect(JSON.parse(readFileSync(join(dir, "migration.json"), "utf8")).autonomy).toMatchObject({
      mode: "autonomous",
      confirmedBy: { who: "ana@example.com" },
    });
    expect(
      (await b.write("/api/contract/confirm", "POST", { revision: shown.revision })).status,
    ).toBe(409);
  });

  it("a member reads and follows; an admin writes, as themselves; only the operator changes the hub", async () => {
    await start({}, { admins: ["user_boss"] });
    await b.signIn();
    expect((await b.session()).person).toMatchObject({ admin: false, operator: false });
    expect((await b.write("/api/tool/RUN_OVERVIEW")).status).toBe(200);
    const list = { allow: ["/lookbook/**"] };
    const no = await b.write("/api/routes", "PUT", list);
    expect([no.status, (await no.json()).code]).toEqual([403, "role"]);
    const caps = { enabled: { perf: false }, reason: "later" };
    expect((await b.write("/api/capabilities/preview", "POST", caps)).status).toBe(200);
    expect((await b.write("/api/capabilities", "PUT", caps)).status).toBe(403);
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
    expect((await b.write("/api/capabilities", "PUT", caps)).status).toBe(200);
    expect(JSON.parse(readFileSync(join(dir, "capabilities.json"), "utf8")).updatedBy).toBe(
      "ana@example.com",
    );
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
      "/m/alpha/api/pane?url=https://www.example.com/",
    ]) {
      const r = await b.go(p);
      const refused = await r.json();
      expect([r.status, refused.code], p).toEqual([403, "proxy"]);
      expect(refused.error).toContain("--compare-url");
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
  const PATTERNS = 30;
  const sampled = [
    "/api/claude-accounts/lease",
    "/api/claude-accounts/report",
    "/api/chat/bot",
    "/api/worker/join",
    `/api/worker/relay/${"a".repeat(32)}/v1/messages`,
    "/api/migrations",
    "/api/migrations/archived",
    "/api/hub-settings",
    "/api/hub-settings/test-notify",
    "/api/hub-settings/test-chat",
    "/api/hub-settings/chat-room",
    "/api/hub-chat",
    "/api/hub-chat/alpha",
    "/api/hub-accounts",
    "/api/hub-accounts/machines",
    "/api/hub-accounts/machines/local",
    "/api/hub-accounts/accounts/x",
    "/api/hub-accounts/login",
    "/api/hub-accounts/import",
    "/api/hub-accounts/probe/x",
    "/api/org-accounts",
    "/api/org-accounts/accounts/x",
    "/api/org-accounts/login",
    "/api/org-accounts/import",
    "/api/org-accounts/probe/x",
    "/api/org-accounts/github",
    "/api/org-accounts/vtex-cms/accounts/x",
    "/api/org-accounts/nuvemshop/probe/x",
    "/api/store-source",
    "/api/store-source/rows",
    "/api/store-source/test",
    "/api/chat/say",
    "/api/live/say",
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
    "/api/measure-now/report/m-1/report.html",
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
    "/auth/org": "checks the session itself (tested below)",
    "/auth/": "404",
    "/api/claude-accounts/lease": "a machine's own credential",
    "/api/claude-accounts/report": "a machine's own credential",
    "/api/chat/bot": "deco.chat's signature",
    // A joined worker's doors (#1071): its machine credential, and its lease's relay token.
    "/api/worker/join": "a machine's own credential",
    [`/api/worker/relay/${"a".repeat(32)}/v1/messages`]: "a lease's relay token",
  };
  /** GET only: the app's shell and bundle, the same for everyone. */
  const SHELL = ["/", "/index.html", "/new", "/chat", "/settings", "/assets/app-1.js"];

  it("no route answers without a session, whatever old credential comes with the request", async () => {
    expect(literal.size).toBeGreaterThanOrEqual(65);
    expect(patterns.length).toBe(PATTERNS);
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

  it("no route exists at the compared sites' address, signed in or not, whatever credential comes along", async () => {
    expect(literal.size).toBeGreaterThanOrEqual(65);
    expect(literal).toContain("/api/pane");
    expect(patterns.length).toBe(PATTERNS);
    expect(routes.length).toBeGreaterThanOrEqual(90);
    const probe = createServer();
    await new Promise<void>((r) => probe.listen(0, "127.0.0.1", r));
    const { port } = probe.address() as AddressInfo;
    await new Promise((r) => probe.close(r));
    await start({ port, compareUrl: `http://localhost:${port}` });
    await b.signIn();
    const at = (method: string, path: string, host: string) =>
      new Promise<string>((done, fail) => {
        const req = request(`${hub.url}${path}`, {
          method,
          headers: {
            host,
            // The session itself: a browser does not send it here, and it must not matter if one did.
            cookie: [...b.jar].map(([k, v]) => `${k}=${v}`).join("; "),
            authorization: `Bearer ${TOKEN}`,
            "x-parity-admin": ADMIN,
            origin: `http://${host}`,
            "sec-fetch-site": "same-origin",
          },
        });
        req.on("error", fail).on("response", async (r) => {
          let text = "";
          for await (const c of r) text += c;
          done(`${r.statusCode} ${text}`);
        });
        req.end();
      });
    expect(await at("GET", "/api/hub", `127.0.0.1:${port}`)).toMatch(/^200 /); // the credentials are good ones
    let walked = 0;
    // `EXEMPT` too: the ways in and the machine doors are the hub's.
    for (const p of routes) {
      for (const prefix of ["", "/m/alpha", `/c/${"0".repeat(32)}`]) {
        // Only a pane's own two shapes get as far as asking for its cookie.
        const pane = prefix.startsWith("/c/") && /^\/(?:proxy$|p\/.)/.test(p);
        for (const method of ["GET", "HEAD", "POST", "PUT", "DELETE"]) {
          const got = await at(method, `${prefix}${p}`, `localhost:${port}`);
          if (pane) expect(got, `${method} ${prefix}${p}`).toMatch(/^403 /);
          else
            expect(got, `${method} ${prefix}${p}`).toBe(
              method === "HEAD" ? "404 " : "404 not found",
            );
          walked++;
        }
      }
    }
    expect(walked).toBeGreaterThanOrEqual(90 * 15);
  }, 60_000);

  it("a member's writes are refused on every route but the listed reads", async () => {
    await start({}, { admins: [] });
    await b.signIn();
    const may = new Set([
      "/api/routes/preview",
      "/api/capabilities/preview",
      "/api/tool/RUN_OVERVIEW",
      "/api/tool/CARDS",
    ]);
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

  // ---- organizations -----------------------------------------------------------------------------
  const A = { id: "org_example", slug: "acme", name: "Acme" };
  const B = { id: "org_b", slug: "store-b", name: "Store B" };
  const SECRET = "only-store-b-knows";
  const BOTH = "org_example,org_b";
  /** `alpha` is A's, `zebra` is B's (and full of SECRET), `ghost` and the remote `far` have no owner. */
  const several = () => {
    const make = (name: string, mark: string) => {
      const d = join(tmp.path, name, ".parity");
      mkdirSync(join(d, "rounds"), { recursive: true });
      mkdirSync(join(d, "hub-shots"), { recursive: true });
      const run = join(tmp.path, name, "parity-output", "runs", "run-1");
      mkdirSync(run, { recursive: true });
      writeFileSync(join(run, "report.json"), JSON.stringify({ id: mark }));
      // The agent can write this file, and it comes with a clone: its orgId is worth nothing.
      writeFileSync(
        join(d, "migration.json"),
        JSON.stringify({
          phase: mark,
          orgId: A.id,
          source: { prodUrl: `https://${mark}.example.com` },
        }),
      );
      writeFileSync(join(d, "events.jsonl"), `${event(mark)}\n`);
      writeFileSync(join(d, "rounds", "1.md"), mark);
      writeFileSync(join(d, "hub-shots", "s-abc.png"), mark);
      parkQuestion(d, {
        code: "agent",
        kind: "judgement",
        question: `which ${mark}?`,
        applied: "x",
        blocks: "cart",
        phase: "fix",
      });
      return d;
    };
    writeFileSync(
      join(dir, "migration.json"),
      JSON.stringify({
        phase: "own-of-alpha",
        orgId: B.id,
        source: { prodUrl: "https://own-of-alpha.example.com" },
      }),
    );
    parkQuestion(dir, {
      code: "agent",
      kind: "judgement",
      question: "which own-of-alpha?",
      applied: "x",
      blocks: "cart",
      phase: "fix",
    });
    return [
      { id: "alpha", name: "Alpha", dir, orgId: A.id },
      { id: "zebra", name: `Zebra ${SECRET}`, dir: make(SECRET, SECRET), orgId: B.id },
      { id: "oldz", name: SECRET, dir: make(`${SECRET}-2`, SECRET), orgId: B.id, archived: true },
      { id: "ghost", name: "Ghost", dir: make("ghost", `${SECRET}-ghost`) },
      { id: "far", name: SECRET, url: "http://127.0.0.1:9" },
    ];
  };
  /** The agents of an organization only start on its own credentials: Claude's, and GitHub's for their `git` and `gh`. */
  const giveKey = async () => {
    expect(
      (
        await b.write("/api/org-accounts", "POST", {
          label: "main",
          token: "sk-ant-api03-not-a-real-key",
        })
      ).status,
    ).toBe(200);
    expect(
      (
        await b.write("/api/org-accounts/github", "POST", {
          label: "main",
          token: "github_pat_EXAMPLE_ONLY",
        })
      ).status,
    ).toBe(200);
  };
  const event = (type: string) => JSON.stringify({ ts: "2026-01-01T00:00:00Z", type });
  const FORGED = {
    query: `orgId=${B.id}&org=${B.id}&migration=zebra`,
    headers: { "x-org-id": B.id, "x-orgid": B.id, "x-parity-org": B.id },
    body: { orgId: B.id, org: B.id, migration: "zebra", person: { org: B } },
  };
  /** Each kind of person in A: Studio's organizations list and the hub's `--admins`. */
  const PEOPLE = {
    member: [[A], ["user_boss"]],
    admin: [[{ ...A, role: "admin" }], ["user_boss"]],
    operator: [[A], ["user_ana"]],
  } as const;
  /** node:http and not fetch, which opens a connection per request here: thousands of them exhaust the machine's ports. */
  const ask = (method: string, path: string) =>
    new Promise<{ status?: number; headers: string; body: string }>((done, fail) => {
      const body = method === "GET" || method === "HEAD" ? "" : JSON.stringify(FORGED.body);
      const req = request(`${hub.url}${path}?${FORGED.query}`, {
        method,
        headers: {
          cookie: [...b.jar].map(([k, v]) => `${k}=${v}`).join("; "),
          origin: hub.url,
          "content-type": "application/json",
          "content-length": body.length,
          ...(b.page ? { "x-parity-page-org": b.page } : {}),
          ...FORGED.headers,
        },
      });
      req.on("error", fail).on("response", async (r) => {
        const { date: _, ...rest } = r.headers;
        const a = { status: r.statusCode, headers: JSON.stringify(rest), body: "" };
        if (rest["content-type"]?.includes("event-stream")) req.on("error", () => {}).destroy();
        else for await (const c of r) a.body += c;
        done(a);
      });
      req.end(body);
    });

  it("a heatmap (#1244): A's own is served, B's answers as a migration that does not exist, signed out is a 401", async () => {
    const all = several();
    // Both sides measured `/` on mobile: the one difference between alpha and zebra is whose it is.
    for (const [d, mark] of [
      [dir, "own-of-alpha"],
      [join(tmp.path, SECRET, ".parity"), SECRET],
    ] as const) {
      const runDir = join(d, "..", "parity-output", "runs", `run-${mark}`);
      mkdirSync(join(runDir, "screenshots"), { recursive: true });
      writeFileSync(join(runDir, "screenshots", "heatmap-aaa-mobile-diff.png"), mark);
      writeFileSync(
        join(runDir, "report.json"),
        JSON.stringify({
          id: mark,
          timestamp: "2026-01-01T00:00:00Z",
          visualDiff: {
            results: [
              {
                pagePath: "/",
                viewport: "mobile",
                pctDiff: 2,
                heatmapPath: "heatmap-aaa-mobile-diff.png",
              },
            ],
          },
        }),
      );
    }
    const qs = "/api/heatmap?page=/&viewport=mobile";
    await start({ migrations: all }, { org: BOTH });
    expect((await b.go(`/m/alpha${qs}`)).status).toBe(401);
    studio.orgs = [A];
    await b.signIn();
    // `b.go`, not `ask`: this route needs its own query, and `ask` appends the forged one.
    const read = async (at: string) => {
      const r = await b.go(`${at}${qs}&${FORGED.query}`, { headers: FORGED.headers });
      return {
        status: r.status,
        type: r.headers.get("content-type"),
        run: r.headers.get("x-parity-run"),
        body: await r.text(),
      };
    };
    expect(await read("/m/alpha")).toMatchObject({
      status: 200,
      type: "image/png",
      run: "run-own-of-alpha",
      body: "own-of-alpha",
    });
    const none = await read("/m/nope");
    expect(none.status).toBe(404);
    const others = ["zebra", "oldz", "ghost"];
    expect(others).toHaveLength(3);
    for (const id of others) {
      const theirs = await read(`/m/${id}`);
      expect(theirs, id).toEqual(none);
      expect(JSON.stringify(theirs), id).not.toContain(SECRET);
    }
  });

  it("an approval: a member reads it, the server refuses their answer, an admin's carries their name, another organization's is a 404", async () => {
    await start({ migrations: several() }, { org: BOTH, admins: ["user_boss"] });
    const ask = (d: string) =>
      askOwner(d, {
        verdict: { action: "deploy", reason: "a deploy" },
        tool: "Bash",
        cwd: "",
        input: { command: "wrangler deploy" },
        agent: "fixer",
        task: "fix/7",
        blocks: "7",
      }) as { id: string };
    const { id } = ask(dir);
    const theirs = join(tmp.path, SECRET, ".parity");
    ask(theirs);
    studio.orgs = [A];
    await b.signIn();
    b.page = A.id;
    const view = await (await b.go("/m/alpha/api/approvals")).json();
    expect(view.items).toMatchObject([{ id, status: "pending" }]);
    const { revision } = view.items[0];
    const send = (body: object, at = "alpha") =>
      b.write(`/m/${at}/api/tool/ANSWER_QUESTION`, "POST", body);
    const no = await send({ id, answer: "approve", revision });
    expect([no.status, (await no.json()).code]).toEqual([403, "role"]);
    expect(readQuestions(dir).find((q) => q.id === id)?.status).toBe("open");

    studio.orgs = [{ ...A, role: "admin" }];
    await b.signIn();
    expect((await b.go("/m/zebra/api/approvals")).status).toBe(404);
    expect((await send({ id, answer: "approve", revision }, "zebra")).status).toBe(404);
    expect(readQuestions(theirs).filter((q) => q.status !== "open")).toEqual([]);

    // Two at once: one is recorded, the other is told, and both then read the same decision.
    const both = await Promise.all(
      ["approve", "deny"].map(async (answer) => (await send({ id, answer, revision })).json()),
    );
    expect(both.filter((r) => r.isError)).toHaveLength(1);
    expect(both.find((r) => r.isError).content[0].text).toContain("already answered");
    const after = await (await b.go("/m/alpha/api/approvals")).json();
    expect(after.items).toMatchObject([
      { id, decision: { by: "person", name: "ana@example.com", via: "hub" } },
    ]);
    // A person's answer carries the hub's seal, and the screen says a yes is only that (#905).
    expect(after.sealed).toBe(true);
    expect(readQuestions(dir).find((q) => q.id === id)?.seal).toMatch(/^v1\.[\w-]+\.[\w-]+$/);
    // The loop that can take it runs in the hub, started by an admin, on a page of the plan.
    const loop = await b.write("/m/alpha/api/loop/page", "POST", { page: "/nowhere" });
    expect([loop.status, (await loop.json()).error]).toEqual([
      404,
      "the plan has no page /nowhere",
    ]);
    studio.orgs = [A];
    await b.signIn();
    const member = await b.write("/m/alpha/api/loop/page", "POST", { page: "/" });
    expect([member.status, (await member.json()).code]).toEqual([403, "role"]);
  });

  it("the tools of every migration add up only the person's own organization's (#1081)", async () => {
    const migrations = several();
    for (const m of migrations)
      if ("dir" in m && m.dir) {
        const line = (o: object) => `${JSON.stringify({ ts: "2026-01-01T00:00:01Z", ...o })}\n`;
        appendFileSync(
          join(m.dir, "events.jsonl"),
          line({ type: "agent-start", agent: "parity:fixer", id: "d-1", source: "dispatch" }),
        );
        mkdirSync(join(m.dir, "steps"), { recursive: true });
        writeFileSync(
          join(m.dir, "steps", "d-1.jsonl"),
          line({
            dispatchId: "d-1",
            seq: 1,
            type: "tool-start",
            toolUseId: "t",
            toolName: "Bash",
            input: { command: "parity probe --json" },
          }),
        );
      }
    await start({ migrations }, { org: BOTH });
    studio.orgs = [A];
    await b.signIn();
    b.page = A.id;
    const all = await b.go("/api/tools/all");
    const text = await all.text();
    expect(all.status).toBe(200);
    expect(JSON.parse(text).sources.map((x: { migration: string }) => x.migration)).toEqual([
      "alpha",
    ]);
    expect(text).not.toContain("zebra");
    expect(text).not.toContain(SECRET);
  });

  it("a page is one loop however its slashes are typed, under the plan's own path", async () => {
    await start({ migrations: several() }, { org: BOTH, admins: ["user_boss"] });
    writeFileSync(join(dir, "migration-plan.json"), JSON.stringify({ pages: [{ path: "/x" }] }));
    const store = createOrgAccounts({
      dir: join(tmp.path, "accounts"),
      keyFile: join(tmp.path, "credentials.key"),
    });
    const token = "sk-ant-api03-EXAMPLE";
    expect(store.of(A.id).addAccount({ label: "main", token }).status).toBe(200);
    studio.orgs = [{ ...A, role: "admin" }];
    await b.signIn();
    b.page = A.id;
    const loop = (page: string) => b.write("/m/alpha/api/loop/page", "POST", { page });
    // Without the organization's GitHub no page can be finished: said before the page is claimed.
    const bare = await loop("/x");
    expect([bare.status, (await bare.json()).error]).toEqual([
      409,
      expect.stringContaining("GitHub"),
    ]);
    const gh = { label: "gh", token: "github_pat_EXAMPLE_ONLY" };
    expect(store.of(A.id, "github").addAccount(gh).status).toBe(200);
    // A worker this machine cannot run is said in the answer, not after a 202 on stderr.
    vi.stubEnv("PARITY_WORKER", "remote");
    const refused = await loop("/x");
    expect([refused.status, (await refused.json()).error]).toEqual([
      409,
      expect.stringContaining("local (the default) or container"),
    ]);
    expect(vi.mocked(runPageLoopIn)).not.toHaveBeenCalled();
    vi.stubEnv("PARITY_WORKER", "");
    const first = await loop("/x/");
    expect([first.status, await first.json()]).toEqual([202, { started: "/x" }]);
    for (const again of ["/x", "/x/", "x"]) expect((await loop(again)).status, again).toBe(409);
    expect(vi.mocked(runPageLoopIn).mock.calls.map((c) => c[1])).toEqual(["/x"]);
  });

  it("an admin starts and pauses the run loop in the hub, on the organization's credentials, after the contract", async () => {
    await start({ migrations: several() }, { org: BOTH, admins: ["user_boss"] });
    const store = createOrgAccounts({
      dir: join(tmp.path, "accounts"),
      keyFile: join(tmp.path, "credentials.key"),
    });
    expect(store.of(A.id).addAccount({ label: "main", token: "sk-ant-api03-EXAMPLE" }).status).toBe(
      200,
    );
    expect(
      store.of(A.id, "github").addAccount({ label: "gh", token: "github_pat_EXAMPLE_ONLY" }).status,
    ).toBe(200);
    studio.orgs = [{ ...A, role: "admin" }];
    await b.signIn();
    b.page = A.id;
    const run = async (action: "start" | "pause", at = "alpha") => {
      const r = await b.write(`/m/${at}/api/loop/run/${action}`, "POST", {});
      return [r.status, await r.json()];
    };
    const view = async () => (await b.go("/m/alpha/api/loop/run")).json();
    expect(await view()).toMatchObject({
      state: "idle",
      refusal: expect.stringContaining("not confirmed"),
    });
    // The contract gate's reason, word for word, and nothing started.
    expect(await run("start")).toEqual([
      409,
      { error: expect.stringContaining("the run contract is not confirmed") },
    ]);
    expect(vi.mocked(runRunLoop)).not.toHaveBeenCalled();
    const state = JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"));
    writeFileSync(
      join(dir, "migration.json"),
      JSON.stringify({
        ...state,
        autonomy: { mode: "autonomous", confirmedAt: "2026-01-01T00:00:00Z" },
      }),
    );
    // A plugin session that still lives in its pane conducts it: the hub does not start beside it.
    const tmux = join(tmp.path, "tmux");
    writeFileSync(tmux, "#!/bin/sh\necho %7\n", { mode: 0o755 });
    vi.stubEnv("PARITY_TMUX_BIN", tmux);
    writeFileSync(
      join(dir, "pane.json"),
      JSON.stringify({ pane: "%7", ts: "2026-01-01T00:00:00Z" }),
    );
    expect(await run("start")).toEqual([409, { error: expect.stringContaining("tmux pane %7") }]);
    writeFileSync(tmux, "#!/bin/sh\nexit 1\n", { mode: 0o755 });

    expect((await run("start", "zebra"))[0]).toBe(404);
    // Before its first step: the machine's own steps would run, and it would fail at porting.
    vi.stubEnv("PARITY_WORKER", "remote");
    expect(await run("start")).toEqual([
      409,
      { error: expect.stringContaining("local (the default) or container") },
    ]);
    expect(vi.mocked(runRunLoop)).not.toHaveBeenCalled();
    vi.stubEnv("PARITY_WORKER", "");
    expect(await run("start")).toEqual([202, { started: "alpha" }]);
    expect(await run("start")).toEqual([409, { error: "the run loop already runs in this hub" }]);
    expect(vi.mocked(runRunLoop)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(runRunLoop).mock.calls[0]?.[0]).toMatchObject({ dir });
    // Its pages and its steps run in this process, where a person's yes can be checked.
    const deps = vi.mocked(runRunLoop).mock.calls[0]?.[1];
    expect(Object.keys(deps ?? {}).sort()).toEqual(["page", "preflight", "steps"]);
    expect(Object.keys(deps?.steps ?? {}).sort()).toEqual([
      "baseline",
      "catalog",
      "client-notes",
      "content",
      "conventions",
      "discovery",
      "drift-now",
      "final-measure",
      "framework-upgrade",
      "go-live",
      "go-live-sources",
      "golden",
      "golden-again",
      "inventory",
      "nav-strategy",
      "owner-tasks",
      "perf-optimization",
      "plan",
      "porting",
      "scaffold",
      "target-repo",
      "template",
      "transpile",
      "verification",
      "workflows",
    ]);
    expect(await view()).toMatchObject({ inHub: true });

    studio.orgs = [A];
    await b.signIn();
    expect((await run("pause"))[0]).toBe(403);
    studio.orgs = [{ ...A, role: "admin" }];
    await b.signIn();
    expect(await run("pause")).toEqual([202, { pausing: "alpha" }]);
    const signal = (vi.mocked(runRunLoop).mock.calls[0]?.[0] as { signal: AbortSignal }).signal;
    expect(signal.aborted).toBe(true);
    expect(String(signal.reason)).toContain("paused in the hub by");
    await vi.waitFor(async () => expect((await view()).inHub).toBe(false));
    vi.unstubAllEnvs();
  });

  for (const [who, [orgs, admins]] of Object.entries(PEOPLE)) {
    it(`another organization's migration is one that does not exist, on every route (${who} of A)`, async () => {
      expect(literal.size).toBeGreaterThanOrEqual(65);
      expect(patterns.length).toBe(PATTERNS);
      expect(routes.length).toBeGreaterThanOrEqual(90);
      await start({ migrations: several() }, { org: BOTH, admins: [...admins] });
      studio.orgs = [...orgs];
      await b.signIn();
      expect((await b.go("/m/alpha/api/hub")).status).toBe(200); // the prefix itself works
      let walked = 0;
      for (const route of ["", ...routes]) {
        for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]) {
          const none = await ask(method, `/m/nope${route}`);
          // deco.chat's door and a joined worker's are before the sign-in, and answer a request that is not theirs before
          // they look at the id (a GET is a 405, a POST without its credential a 401); still the same answer for both.
          if (route !== "/api/chat/bot" && route !== "/api/worker/join")
            expect(none.status, `${method} ${route}`).toBe(404);
          for (const id of ["zebra", "oldz", "ghost", "far"]) {
            if (id !== "zebra" && method !== "GET") continue;
            expect(await ask(method, `/m/${id}${route}`), `${method} /m/${id}${route}`).toEqual(
              none,
            );
            walked++;
          }
        }
      }
      expect(walked).toBeGreaterThanOrEqual(90 * 9);
    }, 60_000);

    it(`no unscoped route says anything of another organization, whatever the request claims (${who} of A)`, async () => {
      await start({ migrations: several() }, { org: BOTH, admins: [...admins] });
      studio.orgs = [...orgs];
      await b.signIn();
      let walked = 0;
      let own = 0;
      for (const prefix of ["", "/m/alpha"]) {
        for (const route of routes) {
          if (EXEMPT[route]) continue;
          for (const method of ["GET", "POST", "PUT", "DELETE"]) {
            const r = await ask(method, `${prefix}${route}`);
            walked++;
            const text = r.headers + r.body;
            expect(text, `${method} ${prefix}${route}`).not.toContain(SECRET);
            if (text.includes("own-of-alpha")) own++;
          }
        }
      }
      expect(walked).toBeGreaterThanOrEqual(640);
      expect(own).toBeGreaterThanOrEqual(10); // it was reading a migration, not refusals only
      const cards = JSON.parse((await ask("GET", "/api/migrations")).body) as Array<{ id: string }>;
      expect(cards.map((c) => c.id)).toEqual(["alpha"]);
      const all = await (await b.go("/api/migrations?archived=1")).json();
      expect(all.map((c: { id: string }) => c.id)).toEqual(["alpha"]);
      expect(await (await b.go("/api/migrations/archived")).json()).toEqual({ count: 0 });
    }, 60_000);
  }

  it("a migration named in a body or a last path segment is looked up in the same view", async () => {
    await start({ migrations: several() }, { org: BOTH });
    await b.signIn();
    const tool = async (name: string, args: unknown) =>
      (
        await b.write("/mcp", "POST", {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name, arguments: args },
        })
      ).text();
    expect(await tool("MIGRATIONS_LIST", {})).toContain("own-of-alpha");
    expect(await tool("MIGRATIONS_LIST", {})).not.toContain(SECRET);
    // A's only one, so it needs no id although the hub holds more.
    expect(await tool("MIGRATION_STATE", {})).toContain("own-of-alpha");
    for (const id of ["zebra", "oldz", "ghost", "far"]) {
      const as = (s: string) => s.replaceAll(id, "nope");
      expect(as(await tool("MIGRATION_STATE", { migration: id })), id).toBe(
        await tool("MIGRATION_STATE", { migration: "nope" }),
      );
      const put = async (x: string) =>
        (await b.write(`/api/hub-chat/${x}`, "PUT", { mention: ["ana"] })).text();
      expect(as(await put(id)), id).toBe(await put("nope"));
    }
    expect((await b.write("/api/hub-chat/alpha", "PUT", { mention: ["ana"] })).status).toBe(200);
    // A run id is a name, not a path into the neighbour's reports.
    const up = `../../${SECRET}/parity-output/runs/run-1`;
    for (const text of [
      await tool("RUN_REPORT", { runId: up }),
      await (await b.write("/api/tool/RUN_REPORT", "POST", { runId: up })).text(),
    ])
      expect(text).toContain(`Run not found: ${up}`);
  });

  it("A's event stream never carries an event of B, and switching organization cuts it", async () => {
    const all = several();
    await start({ migrations: all }, { org: BOTH });
    studio.orgs = [B, A]; // Studio's order does not matter: the hub's does
    await b.signIn();
    expect((await b.session()).person).toMatchObject({ org: A, orgs: [A, B] });
    const streams = await Promise.all(["/events", "/m/alpha/api/stream"].map((p) => b.go(p)));
    const got = ["", ""];
    const over = streams.map(async (s, i) => {
      try {
        for await (const c of s.body as unknown as AsyncIterable<Uint8Array>)
          got[i] += Buffer.from(c).toString();
        return "ended";
      } catch {
        return "cut";
      }
    });
    appendFileSync(join((all[1] as { dir: string }).dir, "events.jsonl"), `${event(SECRET)}\n`);
    await new Promise((r) => setTimeout(r, 50));
    appendFileSync(join(dir, "events.jsonl"), `${event("after-b")}\n`);
    await vi.waitFor(() => {
      for (const g of got) expect(g).toContain("after-b");
    }, 5_000);
    for (const g of got) expect(g).not.toContain(SECRET);

    expect((await b.go("/auth/org", { method: "POST", body: `{"org":"${B.id}"}` })).status).toBe(
      403,
    ); // no Origin
    const unknown = [];
    for (const org of ["org_nowhere", "", null, { id: B.id }, [B.id]]) {
      const r = await b.write("/auth/org", "POST", { org });
      unknown.push([r.status, await r.text()]);
    }
    expect(unknown).toEqual(Array(5).fill([404, '{"error":"not found"}']));
    expect((await new Browser(hub.url).write("/auth/org", "POST", { org: B.id })).status).toBe(401);
    expect((await b.session()).person.org).toEqual(A);

    expect((await b.write("/auth/org", "POST", { org: B.id })).status).toBe(200);
    expect(await Promise.all(over)).toEqual(["cut", "cut"]);
    expect((await b.session()).person).toMatchObject({ org: B, orgs: [A, B] });
    expect((await b.go("/m/alpha/api/hub")).status).toBe(404);
    expect(await (await b.go("/m/zebra/api/hub")).text()).toContain(SECRET);
    const [z] = await (await b.go("/api/migrations/archived")).json().then((j) => [j.count]);
    expect(z).toBe(1);
  });

  it("a page loaded in one organization does nothing in another, on every route", async () => {
    expect(literal.size).toBeGreaterThanOrEqual(65);
    expect(patterns.length).toBe(PATTERNS);
    expect(routes.length).toBeGreaterThanOrEqual(90);
    const all = several();
    const theirs = (all[1] as { dir: string }).dir;
    await start({ migrations: all }, { org: BOTH });
    studio.orgs = [A, B];
    await b.signIn();
    const task = async (path: string) => {
      const r = await b.write(path, "POST", { text: "fix the header" });
      return [r.status, (await r.json()).code];
    };
    const inbox = () => existsSync(join(theirs, "inbox.jsonl"));
    expect(await task("/api/tool/TASK_ADD")).toEqual([200, undefined]); // A's own, unscoped
    // Another tab: the session moves, this page stays what it was.
    const tab = new Browser(hub.url);
    tab.jar = b.jar;
    expect((await tab.write("/auth/org", "POST", { org: B.id })).status).toBe(200);
    expect([b.page, tab.page]).toEqual([A.id, B.id]);

    // What it would reach now is B's: `/` and, by an address it could have, `/m/zebra`.
    const files = () => readdirSync(theirs, { recursive: true }).sort();
    const before = files();
    const changes = (route: string, method: string) =>
      method !== "GET" &&
      !(
        method === "POST" &&
        (route === "/api/routes/preview" ||
          route === "/api/capabilities/preview" ||
          (route.startsWith("/api/tool/") && !OWNER_WRITE_TOOLS.has(route.slice(10))))
      );
    const seen = { stale: 0, silent: 0 };
    for (const page of [A.id, undefined]) {
      b.page = page;
      for (const prefix of ["", "/m/zebra"]) {
        for (const route of routes) {
          if (EXEMPT[route]) continue;
          for (const method of ["GET", "POST", "PUT", "PATCH", "DELETE"]) {
            // A page that says nothing (an image, the event stream) may read; `/mcp` is not a page.
            if (!page && (!changes(route, method) || route === "/mcp")) continue;
            const at = `${page} ${method} ${prefix}${route}`;
            const r = await ask(method, `${prefix}${route}`);
            expect(r.headers + r.body, at).not.toContain(SECRET);
            const refusal = `${r.status} ${JSON.parse(r.body).code}`;
            // The first two are refused to every organization, before the guard.
            expect(["403 proxy", "403 chat", "409 org-changed"], at).toContain(refusal);
            if (refusal.startsWith("403")) continue;
            seen[page ? "stale" : "silent"]++;
          }
        }
      }
    }
    expect(seen.stale).toBeGreaterThanOrEqual(80 * 2 * 5);
    expect(seen.silent).toBeGreaterThanOrEqual(80 * 2 * 3);
    expect(files()).toEqual(before);

    // The value only refuses: naming B from A's session does not reach B either.
    expect(inbox()).toBe(false);
    await b.go("/auth/org", {
      method: "POST",
      headers: { origin: hub.url },
      body: JSON.stringify({ org: A.id }),
    });
    b.page = B.id;
    expect(await task("/api/tool/TASK_ADD")).toEqual([409, "org-changed"]);
    expect(await task("/m/zebra/api/tool/TASK_ADD")).toEqual([404, "not-found"]);
    expect(inbox()).toBe(false);
    // Reloaded, the page works, and in the organization it is in.
    expect((await tab.write("/auth/org", "POST", { org: B.id })).status).toBe(200);
    expect(await task("/api/tool/TASK_ADD")).toEqual([200, undefined]);
    expect(await task("/m/zebra/api/tool/TASK_ADD")).toEqual([200, undefined]);
    expect(inbox()).toBe(true);
  }, 60_000);

  it("a hub of one organization takes a write that does not say its page, and refuses a wrong one", async () => {
    await start();
    await b.signIn();
    for (const [page, status] of [
      [undefined, 200],
      ["org_example", 200],
      ["org_b", 409],
      ["", 409],
    ] as const) {
      const r = await b.go("/api/tool/TASK_ADD", {
        method: "POST",
        headers: {
          origin: hub.url,
          "content-type": "application/json",
          ...(page === undefined ? {} : { "x-parity-page-org": page }),
        },
        body: '{"text":"fix the header"}',
      });
      expect(r.status, `${page}`).toBe(status);
    }
  });

  it("the page without a bundle says its organization too, and no image stays in the browser's cache", async () => {
    await start({ migrations: several() }, { org: BOTH });
    studio.orgs = [A, B];
    await b.signIn();
    expect(await (await b.go("/lite")).text()).toContain('<html lang="en" data-org="org_example">');
    const run = join(tmp.path, "parity-output", "runs", "run-1");
    const file = "scenario-home.png";
    mkdirSync(join(run, "screenshots"), { recursive: true });
    writeFileSync(join(run, "screenshots", file), "png");
    writeFileSync(
      join(run, "report.json"),
      JSON.stringify({ id: "run-1", scenarioRun: { captures: [{ screenshotPath: file }] } }),
    );
    const r = await b.go(`/api/scenarios/shot?run=run-1&file=${file}`);
    expect([r.status, r.headers.get("cache-control")]).toEqual([200, "no-store"]);
  });

  it("the role is the active organization's, and an organization that was not offered cannot be entered", async () => {
    await start({ migrations: several() }, { org: BOTH, admins: [] });
    studio.orgs = [
      { ...A, role: "admin" },
      { ...B, role: "member" },
    ];
    await b.signIn();
    expect((await b.session()).person.admin).toBe(true);
    await b.write("/auth/org", "POST", { org: B.id });
    expect((await b.session()).person.admin).toBe(false);
    expect((await b.write("/m/zebra/api/budget")).status).toBe(403);
    // Someone in A only, on a hub that serves both.
    studio.orgs = [A];
    await b.signIn();
    expect((await b.session()).person.orgs).toEqual([A]);
    expect((await b.write("/auth/org", "POST", { org: B.id })).status).toBe(404);
  });

  it("removed from the active organization mid-session: out within 5 minutes, never moved to the other", async () => {
    await start({ migrations: several() }, { org: BOTH });
    studio.orgs = [A, B];
    await b.signIn();
    // From the other one: the session goes on, and that door closes.
    studio.orgs = [A];
    clock += 5 * MIN;
    expect((await b.go("/m/alpha/api/hub")).status).toBe(200);
    expect((await b.write("/auth/org", "POST", { org: B.id })).status).toBe(404);
    studio.orgs = [B];
    clock += 5 * MIN;
    for (const p of ["/m/alpha/api/hub", "/m/zebra/api/hub", "/api/migrations"]) {
      const r = await b.go(p);
      expect([r.status, (await r.json()).code], p).toEqual([403, "not-member"]);
    }
    expect((await b.write("/auth/org", "POST", { org: B.id })).status).toBe(401);
    await b.signIn();
    expect((await b.session()).person.org).toEqual(B);
    expect((await b.go("/m/alpha/api/hub")).status).toBe(404);
  });

  it("a launched migration belongs to the session's organization, whatever the request says", async () => {
    const configPath = join(tmp.path, "hub.json");
    const launch = async (slug: string) => {
      const r = await b.go(`/api/intake/launch?${FORGED.query}`, {
        method: "POST",
        headers: {
          origin: hub.url,
          "content-type": "application/json",
          "x-parity-page-org": b.page as string,
          ...FORGED.headers,
        },
        body: JSON.stringify({
          ...FORGED.body,
          name: slug,
          intake: {
            ...FORGED.body,
            kind: "framework",
            site: { prodUrl: "https://shop.example.com", brand: "Shop", orgId: B.id },
          },
        }),
      });
      expect(r.status, await r.clone().text()).toBe(200);
      return (await r.json()).id;
    };
    const options: Partial<HubOptions> = {
      configPath,
      launcher: async (o) => {
        const targetDir = join(tmp.path, "launched", o.name as string);
        mkdirSync(join(targetDir, ".parity"), { recursive: true });
        writeFileSync(
          join(targetDir, ".parity", "migration.json"),
          JSON.stringify({ orgId: B.id }),
        );
        return {
          plan: {
            slug: o.name as string,
            dir: "",
            session: "s",
            sourceDir: "",
            targetDir,
            intake: o.intake as never,
            steps: [],
          },
          migrate: "sent",
        };
      },
    };
    await start({ ...options, migrations: several() }, { org: BOTH });
    await b.signIn();
    await giveKey();
    expect(await launch("shop")).toBe("shop");
    // A name another organization has is not refused (that would tell) and never answers with its id.
    expect(await launch("zebra")).toBe("zebra-2");
    const ids = async () =>
      (await (await b.go("/api/migrations")).json()).map((c: { id: string }) => c.id).sort();
    expect(await ids()).toEqual(["alpha", "shop", "zebra-2"]);
    const saved = loadHubConfig(configPath);
    expect(saved.map((s) => [s.id, s.orgId])).toEqual([
      ["shop", A.id],
      ["zebra-2", A.id],
    ]);
    // After a restart the owner is the config's, and the other organization still sees none of it.
    await hub.close();
    await start({ ...options, migrations: saved }, { org: BOTH });
    await b.signIn();
    expect(await ids()).toEqual(["shop", "zebra-2"]);
    studio.orgs = [B];
    await b.signIn();
    expect(await ids()).toEqual([]);
  });

  it("one click (start: true) launches, confirms the contract as the person and starts the run; a later step that fails leaves the migration and says what", async () => {
    let gate: (() => void) | null = null;
    const launcher: HubOptions["launcher"] = async (o) => {
      // The first launch waits here until the test lets it go: a double click arrives meanwhile.
      if (gate === null) await new Promise<void>((go) => (gate = go));
      const targetDir = join(tmp.path, "launched", o.name as string);
      mkdirSync(join(targetDir, ".parity"), { recursive: true });
      writeFileSync(join(targetDir, ".parity", "intake.json"), JSON.stringify(o.intake));
      return {
        plan: {
          slug: o.name as string,
          dir: "",
          session: "s",
          sourceDir: "",
          targetDir,
          intake: o.intake as never,
          steps: [],
        },
        migrate: "hub",
      };
    };
    await start({ launcher, migrations: several() }, { org: BOTH });
    await b.signIn();
    await giveKey();
    const store = {
      kind: "storefront-replatform",
      site: { prodUrl: "https://www.acme.com.br", brand: "acme" },
      source: { codeAccess: "none" },
      target: { id: "faststore-v4" },
      autonomy: { mode: "autonomous", confirmedBy: { who: "forged", at: "2026-01-01T00:00:00Z" } },
    };
    const launch = (name: string, intake: unknown = store) =>
      b
        .write("/api/intake/launch", "POST", {
          intake,
          name,
          start: true,
          confirmAs: "someone else",
        })
        .then(async (r) => [r.status, await r.json()] as const);

    const first = launch("acme");
    while (gate === null) await new Promise((r) => setTimeout(r, 5));
    // The same store again while the first still runs: refused, and nothing launched twice.
    expect(await launch("acme")).toEqual([
      409,
      { error: "acme is being launched already", code: "launching" },
    ]);
    (gate as unknown as () => void)();
    const [status, body] = await first;
    expect([status, body]).toMatchObject([200, { id: "acme", conductor: "hub", started: true }]);
    // Confirmed as the person of the request, never as a name in the body.
    const state = JSON.parse(
      readFileSync(join(tmp.path, "launched", "acme", ".parity", "migration.json"), "utf8"),
    );
    expect(state.autonomy).toMatchObject({
      mode: "autonomous",
      confirmedBy: { who: "ana@example.com" },
    });
    expect(vi.mocked(runRunLoop).mock.calls.at(-1)?.[0]).toMatchObject({
      dir: join(tmp.path, "launched", "acme", ".parity"),
    });
    // The run it started is the one the overview shows: the migration is on this machine's list without a restart.
    expect(await (await b.go("/m/acme/api/loop/run")).json()).toMatchObject({ inHub: true });

    // The contract cannot be confirmed (a backend swap names no backend): the migration exists, the step says why.
    const swap = await launch("swap", {
      ...store,
      kind: "commerce-backend-swap",
      site: { prodUrl: "https://swap.example.com" },
    });
    expect(swap).toMatchObject([
      200,
      {
        id: "swap",
        started: false,
        step: "contract",
        error: expect.stringContaining("target-commerce"),
      },
    ]);
    expect((await b.go("/m/swap/api/hub")).status).toBe(200);

    // The run cannot start on this machine's worker: confirmed, created, and the reason is the run's own.
    vi.stubEnv("PARITY_WORKER", "remote");
    const calls = vi.mocked(runRunLoop).mock.calls.length;
    const worker = await launch("worker", {
      ...store,
      site: { prodUrl: "https://worker.example.com" },
    });
    vi.stubEnv("PARITY_WORKER", "");
    expect(worker).toMatchObject([
      200,
      {
        id: "worker",
        started: false,
        step: "run",
        error: expect.stringContaining("local (the default) or container"),
      },
    ]);
    expect(vi.mocked(runRunLoop).mock.calls.length).toBe(calls);
    expect(
      JSON.parse(
        readFileSync(join(tmp.path, "launched", "worker", ".parity", "migration.json"), "utf8"),
      ).autonomy.confirmedAt,
    ).toBeTruthy();
  });

  it("tells the operator, and only the operator, that the local worker runs several organizations as one OS user", async () => {
    const said = vi.spyOn(console, "error").mockImplementation(() => {});
    const shared = async () => (await (await b.go("/api/hub-settings")).json()).sharedMachine;
    studio.orgs = [{ ...A, role: "owner" }];
    try {
      await start({ migrations: several() }, { org: BOTH, admins: ["user_boss"] });
      expect(said.mock.calls.flat().join("\n")).toContain(
        "2 organizations have migrations on this machine",
      );
      await b.signIn();
      expect(await shared()).toBeUndefined(); // an org's admin is not the machine's operator
      studio.user = { ...studio.user, sub: "user_boss" };
      await b.signIn();
      expect(await shared()).toContain("PARITY_WORKER=container");
      // Each task in its own container: nothing to warn of.
      vi.stubEnv("PARITY_WORKER", "container");
      expect(await shared()).toBeUndefined();
      vi.unstubAllEnvs();
      // One organization on this machine (B's `zebra`, an orphan and a remote): the same as before.
      await hub.close();
      said.mockClear();
      await start({ migrations: several().slice(1) }, { org: BOTH, admins: ["user_boss"] });
      await b.signIn();
      expect(await shared()).toBeUndefined();
      expect(said.mock.calls.flat().join("\n")).not.toContain("organizations have migrations");
    } finally {
      said.mockRestore();
    }
  });

  it("a machine registered by name belongs to the organization of the person who registered it", async () => {
    await start();
    await b.signIn();
    const add = async (body: object) => {
      const r = await b.go("/api/hub-accounts/machines", {
        method: "POST",
        headers: { "content-type": "application/json", origin: hub.url },
        body: JSON.stringify(body),
      });
      expect(r.status).toBe(200);
      return (await r.json()).credential as string;
    };
    const joining = async (credential: string) =>
      (
        await fetch(`${hub.url}/m/alpha/api/worker/join`, {
          method: "POST",
          headers: { authorization: `Bearer ${credential}` },
          body: "{}",
        })
      ).status;
    // Past the door: 409, no run to work for here. At the door: 401.
    expect(await joining(await add({ name: "pc" }))).toBe(409);
    expect(await joining(await add({ name: "pc-b", org: B.id }))).toBe(401);
  });

  it("what is one for the whole hub is the operator's, and the general chat is off with several organizations", async () => {
    const WHOLE = [
      "GET /api/chat",
      "POST /api/chat",
      "GET /api/hub-accounts",
      "POST /api/hub-accounts/machines",
      "GET /api/intake/sites",
      "GET /api/intake/capabilities",
      "POST /api/intake/draft",
      "POST /api/intake/design",
      "POST /api/intake/launch",
    ];
    const settings = async () => (await b.go("/api/hub-settings")).json();
    const given = { prodUrl: `https://${SECRET}.example.com`, chatRoom: SECRET };
    await start({ migrations: several(), ...given }, { org: BOTH, admins: ["user_boss"] });
    studio.orgs = [{ ...A, role: "owner" }];
    await b.signIn();
    for (const at of [...WHOLE, "GET /m/alpha/api/chat"]) {
      const [method, path] = at.split(" ") as [string, string];
      const r = await ask(method, path);
      expect([r.status, JSON.parse(r.body).code], at).toEqual([403, "operator"]);
    }
    expect((await b.go("/api/capacity")).status).toBe(200); // A has one migration: this is its own
    const theirs = await settings();
    expect(theirs.unowned).toBeUndefined();
    expect(theirs.keys.find((k: { key: string }) => k.key === "prodUrl")).toMatchObject({
      set: true,
    });
    expect(JSON.stringify(theirs)).not.toContain(SECRET);
    // An organization with nothing yet: the machine at the hub's own directory is not theirs to read.
    await hub.close();
    await start({ migrations: several().slice(1), ...given }, { org: BOTH, admins: ["user_boss"] });
    await b.signIn();
    expect(await (await b.go("/api/migrations")).json()).toEqual([]);
    expect((await b.go("/api/capacity")).status).toBe(403);

    studio.user = { ...studio.user, sub: "user_boss" };
    await b.signIn();
    expect((await b.go("/api/capacity")).status).toBe(200);
    expect((await settings()).unowned).toEqual(["ghost", "far"]);
    expect((await b.go("/api/hub-accounts")).status).toBe(200);
    const chat = await b.go("/api/chat");
    expect([chat.status, (await chat.json()).code]).toEqual([403, "chat"]);
    for (const t of ["test-notify", "test-chat"]) {
      const r = await b.write(`/api/hub-settings/${t}`);
      expect([r.status, (await r.json()).error]).toEqual([
        409,
        expect.stringContaining("mais de uma organização"),
      ]);
    }
    await hub.close();
    await start({ migrations: several() }, { admins: ["user_boss"] });
    await b.signIn();
    expect((await b.go("/api/chat")).status).toBe(200);
    // On for one organization, and told only of that one's migrations.
    vi.stubEnv("PARITY_CLAUDE_BIN", "true");
    await giveKey();
    expect((await b.write("/api/chat", "POST", { text: "oi" })).status).toBe(200);
    vi.unstubAllEnvs();
    const told = readFileSync(join(tmp.path, "chat", "system.txt"), "utf8");
    expect(told).toContain("id alpha");
    expect(told).not.toContain(SECRET);
    await vi.waitFor(() => expect(existsSync(join(tmp.path, "chat", "exit"))).toBe(true));
  });

  it("a remote hub's migration has the owner this hub's config gives it, or none", async () => {
    const file = join(tmp.path, "hub.json");
    const url = "http://127.0.0.1:9";
    writeFileSync(
      file,
      JSON.stringify([
        { id: "r1", url, orgId: A.id },
        { id: "r2", url, orgId: B.id },
        { id: "r3", url },
      ]),
    );
    await start({ migrations: loadHubConfig(file) }, { org: BOTH });
    await b.signIn();
    const cards = await (await b.go("/api/migrations")).json();
    expect(cards.map((c: { id: string }) => c.id)).toEqual(["r1"]);
  });

  it("the webhook, the chat room and the default URLs reach one organization's migrations, and none when there are several", async () => {
    const posted: string[] = [];
    const said: string[] = [];
    const chat = {
      chatUrl: "https://chat.example.com",
      chatRoom: "room",
      chatBotId: "bot",
      chatBotToken: "bot-token-1",
      chatSigningSecret: "signing-secret",
    };
    const options: Partial<HubOptions> = {
      ...chat,
      migrations: several(),
      notifyUrl: "https://hooks.example.com/x",
      candUrl: "https://default-cand.example.com",
      notifyPost: async (_url, body) => Boolean(posted.push(body)),
      chatFetch: async (_url, init) => {
        said.push(init.body);
        return {
          status: 200,
          headers: { get: () => null },
          json: async () => ({ ok: true, id: said.length, thread: "th" }),
        };
      },
    };
    const mention = async (id: string) => {
      const body = JSON.stringify({
        event_id: id,
        type: "message",
        message: { id: 900, text: "@parity oi", from: { kind: "person", name: "Ana" } },
      });
      const ts = String(Math.floor(Date.now() / 1000));
      const r = await fetch(`${hub.url}/api/chat/bot`, {
        method: "POST",
        headers: {
          "x-deco-timestamp": ts,
          "x-deco-signature": signEvent(chat.chatSigningSecret, ts, body),
        },
        body,
      });
      expect(r.status).toBe(200);
      await vi.waitFor(() => expect(said.join()).toMatch(/Não sei de qual|Não há migrações/));
    };
    const say = async (d: string) =>
      (await b.write("/api/chat/say", "POST", { dir: d, text: "oi" })).status;
    // The machine prices too, also when they come from the hub's own environment.
    options.machinePrices = '{"local":{"usdPerHour":1}}';
    vi.stubEnv("PARITY_MACHINE_PRICES", options.machinePrices);
    appendFileSync(
      join(dir, "events.jsonl"),
      `${JSON.stringify({ ts: "2026-01-01T01:00:00Z", type: "span", kind: "task", ms: 3_600_000, workerKind: "local" })}\n`,
    );
    const machine = async () => (await (await b.go("/api/cost")).json()).total.machine;
    await start(options);
    await mention("e1");
    await vi.waitFor(() => expect(posted.join()).toContain("own-of-alpha"));
    expect(said.join()).toContain("Alpha");
    expect(`${posted}${said}`).not.toContain(SECRET);
    await b.signIn();
    expect((await (await b.go("/api/context")).json()).candUrl).toBe(options.candUrl);
    expect(await machine()).toMatchObject({ price: "set", usd: 1 });
    expect(await say(join(tmp.path, SECRET, ".parity"))).toBe(404);
    expect(await say(dir)).not.toBe(404);

    await hub.close();
    posted.length = 0;
    said.length = 0;
    for (const f of ["notified.json", "chat.json"]) rmSync(join(tmp.path, f), { force: true });
    await start(options, { org: BOTH });
    await mention("e2");
    await b.signIn();
    expect((await (await b.go("/api/context")).json()).candUrl).toBeNull();
    expect(await machine()).toMatchObject({ price: "not set", seconds: 3600 });
    expect(await say(dir)).toBe(404);
    expect(said.join()).toContain("Não há migrações");
    expect(posted).toEqual([]);
  });

  it("refuses an empty organization list and one directory with two owners", async () => {
    await expect(start({}, { org: " , " })).rejects.toThrow("at least one organization");
    const twice = [A.id, B.id].map((orgId, i) => ({ id: `m${i}`, dir, orgId }));
    await expect(start({ migrations: twice })).rejects.toThrow("belongs to one organization");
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
  it("an orgId in the config changes nothing: everything is served, owned or not", async () => {
    const tmp = makeTmpDir("hub-no-sign-in-");
    const migrations = [{ id: "a", orgId: "org_a" }, { id: "b", orgId: "org_b" }, { id: "c" }].map(
      (m) => ({ ...m, dir: tmp.path }),
    );
    const h = await startHub({ port: 0, uiDir: "", migrations });
    try {
      const cards = await (await fetch(`${h.url}/api/migrations`)).json();
      expect(cards.map((c: { id: string }) => c.id).sort()).toEqual(["a", "b", "c"]);
      for (const { id } of migrations)
        expect((await fetch(`${h.url}/m/${id}/api/hub`)).status).toBe(200);
      const settings = await (await fetch(`${h.url}/api/hub-settings`)).json();
      expect(settings.unowned).toBeUndefined();
      // Two orgIds, but nobody signs in: one person's machine, and nothing to warn of.
      expect(settings.sharedMachine).toBeUndefined();
      const write = await fetch(`${h.url}/m/a/api/tool/TASK_ADD`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-parity-page-org": "org_b" },
        body: '{"text":"fix the header"}',
      });
      expect(write.status).toBe(200);
    } finally {
      await h.close();
      tmp.cleanup();
    }
  });

  it("an admin token starts and pauses the run loop in the hub, on the machine's logins (#907)", async () => {
    const tmp = makeTmpDir("hub-no-sign-in-");
    const dir = join(tmp.path, ".parity");
    mkdirSync(dir);
    writeFileSync(join(dir, "migration.json"), JSON.stringify({ phase: "discovery" }));
    vi.mocked(runRunLoop).mockClear();
    const ADMIN = "admin-token-1234";
    const run = async (h: { url: string }, action: "start" | "pause", admin?: string) => {
      const r = await fetch(`${h.url}/m/m/api/loop/run/${action}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          ...(admin ? { "x-parity-admin": admin } : {}),
        },
        body: "{}",
      });
      return [r.status, await r.json()];
    };
    const off = await startHub({ port: 0, uiDir: "", migrations: [{ id: "m", dir }] });
    let h: Awaited<ReturnType<typeof startHub>> | undefined;
    try {
      expect(await run(off, "start", ADMIN)).toEqual([
        403,
        { error: expect.stringContaining("--admin-token") },
      ]);
      await off.close();
      h = await startHub({ port: 0, uiDir: "", adminToken: ADMIN, migrations: [{ id: "m", dir }] });
      for (const admin of [undefined, "nope"])
        expect((await run(h, "start", admin))[0], String(admin)).toBe(403);
      expect(await run(h, "start", ADMIN)).toEqual([
        409,
        { error: expect.stringContaining("the run contract is not confirmed") },
      ]);
      writeFileSync(
        join(dir, "migration.json"),
        JSON.stringify({
          phase: "discovery",
          autonomy: { mode: "autonomous", confirmedAt: "2026-01-01T00:00:00Z" },
        }),
      );
      // A migration the plugin conducts stays with it: its live pane refuses the start, with or without sign-in.
      const tmux = join(tmp.path, "tmux");
      writeFileSync(tmux, "#!/bin/sh\necho %7\n", { mode: 0o755 });
      vi.stubEnv("PARITY_TMUX_BIN", tmux);
      writeFileSync(
        join(dir, "pane.json"),
        JSON.stringify({ pane: "%7", ts: "2026-01-01T00:00:00Z" }),
      );
      expect(await run(h, "start", ADMIN)).toEqual([
        409,
        { error: expect.stringContaining("tmux pane %7") },
      ]);
      expect(vi.mocked(runRunLoop)).not.toHaveBeenCalled();
      writeFileSync(tmux, "#!/bin/sh\nexit 1\n", { mode: 0o755 });
      // No organization's credential is asked for: there is none without sign-in.
      expect(await run(h, "start", ADMIN)).toEqual([202, { started: "m" }]);
      expect(vi.mocked(runRunLoop)).toHaveBeenCalledTimes(1);
      expect(vi.mocked(runRunLoop).mock.calls[0]?.[0]).toMatchObject({ dir });
      expect((await (await fetch(`${h.url}/m/m/api/loop/run`)).json()).inHub).toBe(true);
      expect((await run(h, "pause"))[0]).toBe(403);
      expect(await run(h, "pause", ADMIN)).toEqual([202, { pausing: "m" }]);
      const signal = (vi.mocked(runRunLoop).mock.calls[0]?.[0] as { signal: AbortSignal }).signal;
      expect(signal.aborted).toBe(true);
    } finally {
      vi.unstubAllEnvs();
      await off.close().catch(() => {});
      await h?.close();
      tmp.cleanup();
    }
  });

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
