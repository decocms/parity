import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startHub } from "../../src/server/hub.ts";
import { LEASES_PER_MINUTE, createAccounts } from "../../src/server/hub-accounts.ts";
import { createLogins } from "../../src/server/hub-login.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const HUB_TOKEN = "hub-token-aaaaaaaa";
const ADMIN = "admin-token-bbbbbbbb";
// Recognisable and fake: a leak is greppable.
const TOK_A = "sk-ant-oat01-FAKEACCT-a-0000000000000000000";
const TOK_B = "sk-ant-oat01-FAKEACCT-b-1111111111111111111";
const TOK_NEW = "sk-ant-oat01-FAKEACCT-new-22222222222222222";
const TOK_LOGIN = "sk-ant-oat01-FAKEACCT-login-3333333333333333";
const TOK_IMPORT = "sk-ant-oat01-FAKEACCT-import-44444444444444";
const KEY_API = "sk-ant-api03-FAKEACCT-key-555555555555555555";

/**
 * A stand-in for `claude setup-token` with the same output shape the real one has under a PTY:
 * the link as an OSC 8 hyperlink, then the token once the right code arrives (ended by CR). The code
 * comes wrapped in bracketed-paste markers, which the real CLI drops, so this one does too.
 */
const FAKE_SETUP_TOKEN = [
  process.execPath,
  "-e",
  `process.stdout.write("Welcome\\x1b]8;id=ab1;https://claude.ai/oauth/authorize?code=true&state=s1\\x07open\\x1b]8;;\\x07\\r\\n");
   let buf = "";
   process.stdin.on("data", (b) => {
     buf += b;
     if (!buf.includes("\\r")) return;
     process.stdout.write(buf.replace(/\\x1b\\[20[01]~/g, "").trim() === "good-code-123" ? "\\x1b[1mtoken\\x1b[22m ${TOK_LOGIN}\\r\\n" : "OAuth error\\r\\n");
     process.exit(0);
   });`,
];

describe("the accounts API", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let hub: Awaited<ReturnType<typeof startHub>>;
  let acctDir: string;
  const bodies: string[] = [];

  const start = async (over: Record<string, unknown> = {}) => {
    const dir = join(tmp.path, "mig", ".parity");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "migration.json"), JSON.stringify({ phase: "fix" }));
    hub = await startHub({ dir, port: 0, uiDir: "", token: HUB_TOKEN, adminToken: ADMIN, settingsFile: join(tmp.path, "cfg", "hub-settings.json"), accountsDir: acctDir, localCredentialFile: join(tmp.path, "cfg", "machine-token"), ...over });
  };
  const call = async (method: string, path: string, o: { bearer?: string; admin?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (o.bearer) headers.authorization = `Bearer ${o.bearer}`;
    if (o.admin) headers["x-parity-admin"] = o.admin;
    const r = await fetch(`${hub.url}${path}`, { method, headers, body: o.body === undefined ? undefined : JSON.stringify(o.body) });
    const text = await r.text();
    return { status: r.status, text, json: () => JSON.parse(text) };
  };
  // A call that is never allowed to carry a token: every body it returns is kept and grepped at the end.
  const ui = async (method: string, path: string, o: { admin?: string; body?: unknown } = {}) => {
    const r = await call(method, path, { bearer: HUB_TOKEN, ...o });
    bodies.push(r.text);
    return r;
  };
  const add = (label: string, token: string, extra: Record<string, unknown> = {}) => ui("POST", "/api/hub-accounts", { admin: ADMIN, body: { label, token, ...extra } });
  const newMachine = async (name = "sandbox-1") => {
    const r = await ui("POST", "/api/hub-accounts/machines", { admin: ADMIN, body: { name } });
    return { id: r.json().machine.id as string, credential: r.json().credential as string };
  };
  const lease = (credential: string | undefined, body: unknown = { role: "orchestrator", model: "opus" }) => call("POST", "/api/claude-accounts/lease", { bearer: credential, body });

  beforeEach(async () => {
    tmp = makeTmpDir("hub-accounts-");
    acctDir = join(tmp.path, "cfg", "claude-accounts");
    bodies.length = 0;
    await start();
  });
  afterEach(async () => {
    // No response of the UI-facing routes ever held a token or a machine hash.
    for (const b of bodies) for (const secret of [TOK_A, TOK_B, TOK_NEW, TOK_LOGIN, TOK_IMPORT, KEY_API]) expect(b).not.toContain(secret);
    await hub.close();
    tmp.cleanup();
  });

  it("reads need the hub token; every write is admin-only (403 without it, 401 without the hub token)", async () => {
    expect((await call("GET", "/api/hub-accounts")).status).toBe(401);
    expect((await ui("GET", "/api/hub-accounts")).status).toBe(200);
    const w = { label: "acct-a", token: TOK_A };
    expect((await ui("POST", "/api/hub-accounts", { body: w })).status).toBe(403);
    expect((await ui("POST", "/api/hub-accounts", { admin: "wrong-admin-token", body: w })).status).toBe(403);
    expect((await ui("PUT", "/api/hub-accounts", { body: { marginPct: 5 } })).status).toBe(403);
    expect((await ui("PUT", "/api/hub-accounts/accounts/acct-a", { body: { parked: true } })).status).toBe(403);
    expect((await ui("DELETE", "/api/hub-accounts/accounts/acct-a")).status).toBe(403);
    expect((await ui("POST", "/api/hub-accounts/machines", { body: { name: "m" } })).status).toBe(403);
    expect((await ui("DELETE", "/api/hub-accounts/machines/abcd1234")).status).toBe(403);
    expect(existsSync(acctDir)).toBe(false); // nothing was written
  });

  it("without an admin token on the hub the screen is read-only and says so", async () => {
    await hub.close();
    await start({ adminToken: undefined });
    const v = (await ui("GET", "/api/hub-accounts")).json();
    expect(v.canWrite).toBe(false);
    expect((await ui("POST", "/api/hub-accounts", { admin: ADMIN, body: { label: "acct-a", token: TOK_A } })).status).toBe(403);
  });

  it("adds an account: token file 0600 in the hub's dir, metadata beside it without the token, never echoed", async () => {
    const r = await add("acct-a", TOK_A, { type: "max5x", roles: ["orchestrator"], window: { days: [1, 2], from: "22:00", to: "06:00", tz: "UTC" } });
    expect(r.status).toBe(200);
    expect(statSync(join(acctDir, "acct-a")).mode & 0o777).toBe(0o600);
    expect(statSync(acctDir).mode & 0o777).toBe(0o700);
    expect(readFileSync(join(acctDir, "acct-a"), "utf8").trim()).toBe(TOK_A);
    const meta = readFileSync(join(acctDir, ".accounts.json"), "utf8");
    expect(meta).not.toContain(TOK_A);
    expect(JSON.parse(meta).accounts["acct-a"]).toMatchObject({ type: "max5x", roles: ["orchestrator"], parked: false });
    const v = (await ui("GET", "/api/hub-accounts")).json();
    expect(v.configured).toBe(true);
    expect(v.canWrite).toBe(true);
    expect(v.accounts).toHaveLength(1);
    expect(v.accounts[0]).toMatchObject({ label: "acct-a", type: "max5x", state: "active", parked: false });
    expect(v.accounts[0].usage.estimated).toBe(true);
    expect(Object.keys(v.accounts[0])).not.toContain("token");
  });

  it("refuses bad input with a message that never repeats it", async () => {
    const bad: Array<[Record<string, unknown>, number]> = [
      [{ label: "has space", token: TOK_A }, 400],
      [{ label: "active", token: TOK_A }, 400],
      [{ label: "../x", token: TOK_A }, 400],
      [{ label: "acct-a", token: "short" }, 400],
      [{ label: "acct-a", token: `${TOK_A} with spaces` }, 400],
      [{ label: "acct-a", token: TOK_A, type: "gold" }, 400],
      [{ label: "acct-a", token: TOK_A, models: ["gpt"] }, 400],
      [{ label: "acct-a", token: TOK_A, window: { days: [1], from: "09:00", to: "09:00", tz: "UTC" } }, 400],
    ];
    for (const [b, status] of bad) {
      const r = await add(b.label as string, b.token as string, b);
      expect(r.status, JSON.stringify(b)).toBe(status);
      expect(r.text).not.toContain(String(b.token));
    }
    expect(bad.length).toBeGreaterThan(5);
    expect((await add("acct-a", TOK_A)).status).toBe(200);
    expect((await add("acct-a", TOK_B)).status).toBe(409); // never silently replaces
  });

  it("edits metadata, parks and unparks, rotates the token write-only, removes", async () => {
    await add("acct-a", TOK_A);
    await add("acct-b", TOK_B);
    expect((await ui("PUT", "/api/hub-accounts/accounts/acct-a", { admin: ADMIN, body: { parked: true, type: "pro" } })).status).toBe(200);
    let v = (await ui("GET", "/api/hub-accounts")).json();
    expect(v.accounts.find((a: { label: string }) => a.label === "acct-a")).toMatchObject({ parked: true, state: "parked", type: "pro" });
    await ui("PUT", "/api/hub-accounts/accounts/acct-a", { admin: ADMIN, body: { parked: false, window: null, token: TOK_NEW } });
    expect(readFileSync(join(acctDir, "acct-a"), "utf8").trim()).toBe(TOK_NEW);
    expect((await ui("PUT", "/api/hub-accounts/accounts/nope", { admin: ADMIN, body: {} })).status).toBe(404);
    expect((await ui("PUT", "/api/hub-accounts/accounts/acct-a", { admin: ADMIN, body: { token: "x" } })).status).toBe(400);
    expect((await ui("DELETE", "/api/hub-accounts/accounts/acct-a", { admin: ADMIN })).status).toBe(200);
    v = (await ui("GET", "/api/hub-accounts")).json();
    expect(v.accounts.map((a: { label: string }) => a.label)).toEqual(["acct-b"]);
    expect(JSON.parse(readFileSync(join(acctDir, ".accounts.json"), "utf8")).accounts["acct-a"]).toBeUndefined();
    expect(v.accounts[0].state).toBe("active"); // the active link moved to the one that is left
    expect((await ui("DELETE", "/api/hub-accounts/accounts/acct-a", { admin: ADMIN })).status).toBe(404);
  });

  it("the pool settings: margin and editable allowances, validated", async () => {
    expect((await ui("PUT", "/api/hub-accounts", { admin: ADMIN, body: { marginPct: 150 } })).status).toBe(400);
    expect((await ui("PUT", "/api/hub-accounts", { admin: ADMIN, body: { allowances: { gold: null } } })).status).toBe(400);
    const r = await ui("PUT", "/api/hub-accounts", { admin: ADMIN, body: { marginPct: 10, allowances: { pro: { fiveHour: 5, week: 50 }, team: null } } });
    expect(r.status).toBe(200);
    expect(r.json()).toMatchObject({ marginPct: 10, allowances: { pro: { fiveHour: 5, week: 50 }, team: null } });
    const back = await ui("PUT", "/api/hub-accounts", { admin: ADMIN, body: { allowances: { pro: "default" } } });
    expect(back.json().allowances.pro.fiveHour).toBeGreaterThan(5);
  });

  describe("machines", () => {
    it("a credential is shown once, stored only as a hash, revocable, with last-seen", async () => {
      await add("acct-a", TOK_A);
      const m = await newMachine();
      expect(m.credential).toMatch(/^pmt_[0-9a-f]{8}\./);
      const secret = m.credential.split(".")[1] as string;
      const file = readFileSync(join(acctDir, ".machines.json"), "utf8");
      expect(statSync(join(acctDir, ".machines.json")).mode & 0o777).toBe(0o600);
      expect(file).not.toContain(secret);
      expect(file).not.toContain(m.credential);
      expect(file).toContain(createHashHex(secret)); // SHA-256 of the secret
      const v = (await ui("GET", "/api/hub-accounts")).json();
      expect(v.machines).toHaveLength(1);
      expect(v.machines[0]).toMatchObject({ id: m.id, name: "sandbox-1" });
      expect(v.machines[0].lastSeen).toBeUndefined();
      expect(JSON.stringify(v)).not.toContain(secret);
      expect(JSON.stringify(v)).not.toContain("hash");
      expect((await lease(m.credential)).status).toBe(200);
      expect(((await ui("GET", "/api/hub-accounts")).json().machines[0] as { lastSeen?: string }).lastSeen).toBeTruthy();
      expect((await ui("DELETE", `/api/hub-accounts/machines/${m.id}`, { admin: ADMIN })).status).toBe(200);
      expect((await lease(m.credential)).status).toBe(401); // revoked
      expect(((await ui("GET", "/api/hub-accounts")).json().machines[0] as { revokedAt?: string }).revokedAt).toBeTruthy();
      expect((await ui("DELETE", "/api/hub-accounts/machines/ffffffff", { admin: ADMIN })).status).toBe(404);
      expect((await ui("POST", "/api/hub-accounts/machines", { admin: ADMIN, body: { name: "" } })).status).toBe(400);
    });

    it("lease and report refuse a missing, malformed, wrong or other machine's credential, and the hub token is not one", async () => {
      await add("acct-a", TOK_A);
      const m1 = await newMachine("one");
      const m2 = await newMachine("two");
      const forged = `pmt_${m1.id}.${m2.credential.split(".")[1]}`;
      for (const cred of [undefined, "", "garbage", `pmt_${m1.id}.short`, forged, `pmt_00000000.${"a".repeat(32)}`, HUB_TOKEN, ADMIN]) {
        const r = await lease(cred);
        expect(r.status, String(cred)).toBe(401);
        expect(r.text).not.toContain(TOK_A);
        const rep = await call("POST", "/api/claude-accounts/report", { bearer: cred, body: { label: "acct-a", event: "limited" } });
        expect(rep.status, String(cred)).toBe(401);
      }
      expect((await call("GET", "/api/claude-accounts/lease", { bearer: m1.credential })).status).toBe(405);
    });

    it("a token comes out of lease and of nothing else: not any UI read, not with the hub or admin token", async () => {
      await add("acct-a", TOK_A);
      const m = await newMachine();
      const got = await lease(m.credential);
      expect(got.json()).toEqual({ label: "acct-a", token: TOK_A, planType: "other" });
      const probes: Array<[string, string, { bearer?: string; admin?: string }]> = [
        ["GET", "/api/hub-accounts", { bearer: HUB_TOKEN, admin: ADMIN }],
        ["GET", "/api/hub-accounts/accounts/acct-a", { bearer: HUB_TOKEN, admin: ADMIN }],
        ["GET", "/api/hub-accounts/machines", { bearer: HUB_TOKEN, admin: ADMIN }],
        ["POST", "/api/claude-accounts/lease", { bearer: HUB_TOKEN, admin: ADMIN }],
        ["GET", "/api/claude-accounts/lease", { bearer: m.credential }],
        ["POST", "/api/claude-accounts/report", { bearer: m.credential }],
        ["GET", "/api/hub-settings", { bearer: HUB_TOKEN, admin: ADMIN }],
        ["GET", "/api/migrations", { bearer: HUB_TOKEN }],
      ];
      for (const [method, path, o] of probes) {
        const r = await call(method, path, o);
        expect(r.text, `${method} ${path}`).not.toContain(TOK_A);
      }
      // The audit and the usage files never hold one either.
      await call("POST", "/api/claude-accounts/report", { bearer: m.credential, body: { label: "acct-a", event: "ok", usage: { input: 5, output: 5 } } });
      for (const f of readdirSync(acctDir).filter((n) => n.startsWith(".") && !n.endsWith(".tmp"))) expect(readFileSync(join(acctDir, f), "utf8"), f).not.toContain(TOK_A);
    });

    it("the lease is audited: machine, label, role, time, no token", async () => {
      await add("acct-a", TOK_A);
      const m = await newMachine("builder-7");
      await lease(m.credential, { role: "reviewer", model: "claude-sonnet-4" });
      const lines = readFileSync(join(acctDir, ".audit.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      const l = lines.find((x) => x.event === "lease");
      expect(l).toMatchObject({ machine: m.id, name: "builder-7", label: "acct-a", role: "reviewer", model: "claude-sonnet-4" });
      expect(Date.parse(l.ts)).toBeGreaterThan(0);
      expect(JSON.stringify(lines)).not.toContain(TOK_A);
      expect(JSON.stringify(lines)).not.toContain(m.credential);
    });

    it("a limit seen by one machine takes the account out of rotation for every machine, and a longer block is kept", async () => {
      await add("acct-a", TOK_A);
      await add("acct-b", TOK_B);
      const m1 = await newMachine("one");
      const m2 = await newMachine("two");
      expect((await lease(m2.credential)).json().label).toBe("acct-a");
      expect((await lease(m1.credential)).json().label).toBe("acct-a"); // both hold it
      const resetAt = new Date(Date.now() + 3 * 3_600_000).toISOString();
      expect((await call("POST", "/api/claude-accounts/report", { bearer: m1.credential, body: { label: "acct-a", event: "limited", resetAt } })).status).toBe(200);
      expect((await lease(m2.credential)).json().label).toBe("acct-b"); // machine two, which saw nothing
      const v = (await ui("GET", "/api/hub-accounts")).json();
      expect(v.accounts.find((a: { label: string }) => a.label === "acct-a")).toMatchObject({ state: "limited", limitedUntil: resetAt });
      // a shorter report does not shorten it
      await call("POST", "/api/claude-accounts/report", { bearer: m2.credential, body: { label: "acct-a", event: "limited", resetAt: new Date(Date.now() + 60_000).toISOString() } });
      expect(JSON.parse(readFileSync(join(acctDir, ".limits.json"), "utf8")).limited["acct-a"]).toBe(resetAt);
      // everyone limited: a clear refusal that says when
      expect((await lease(m1.credential)).json().label).toBe("acct-b"); // m1 now holds acct-b
      await call("POST", "/api/claude-accounts/report", { bearer: m1.credential, body: { label: "acct-b", event: "limited" } });
      const none = await lease(m1.credential);
      expect(none.status).toBe(503);
      expect(none.json().earliestAt).toBeTruthy();
      expect(none.json().token).toBeUndefined();
      expect((await call("POST", "/api/claude-accounts/report", { bearer: m1.credential, body: { label: "nope", event: "ok" } })).status).toBe(404);
      expect((await call("POST", "/api/claude-accounts/report", { bearer: m1.credential, body: { label: "acct-a", event: "melted" } })).status).toBe(400);
    });

    it("the lease honours parked, role and model, and returns the plan type", async () => {
      await add("acct-a", TOK_A, { type: "max20x", roles: ["orchestrator"] });
      await add("acct-b", TOK_B, { type: "pro", models: ["haiku"] });
      const m = await newMachine();
      expect((await lease(m.credential, { role: "orchestrator", model: "opus" })).json()).toMatchObject({ label: "acct-a", planType: "max20x" });
      expect((await lease(m.credential, { role: "other", model: "claude-haiku-4-5" })).json()).toMatchObject({ label: "acct-b", planType: "pro" });
      expect((await lease(m.credential, { role: "other", model: "opus" })).status).toBe(503);
      await ui("PUT", "/api/hub-accounts/accounts/acct-a", { admin: ADMIN, body: { parked: true } });
      expect((await lease(m.credential, { role: "orchestrator", model: "opus" })).status).toBe(503);
    });

    it("usage is aggregated per account across machines, as an estimate", async () => {
      await add("acct-a", TOK_A, { type: "pro" });
      const m1 = await newMachine("one");
      const m2 = await newMachine("two");
      for (const m of [m1, m2]) await lease(m.credential);
      for (const m of [m1, m2]) await call("POST", "/api/claude-accounts/report", { bearer: m.credential, body: { label: "acct-a", event: "ok", model: "sonnet", usage: { input: 1000, output: 500, cacheWrite: 100 } } });
      const a = (await ui("GET", "/api/hub-accounts")).json().accounts[0];
      expect(a.usage).toMatchObject({ estimated: true, used5h: 3200, usedWeek: 3200, basis: "recent-rate" });
      expect(a.usage.pct5h).toBeCloseTo(3200 / 1_000_000);
      const lines = readFileSync(join(acctDir, ".usage.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(new Set(lines.map((l) => l.machine))).toEqual(new Set([m1.id, m2.id]));
    });

    it("'Usar nesta máquina': registers `local`, writes its credential to a 0600 file and answers without it; loopback gets no free pass", async () => {
      await add("acct-a", TOK_A);
      const file = join(tmp.path, "cfg", "machine-token");
      expect((await ui("POST", "/api/hub-accounts/machines/local")).status).toBe(403); // admin only
      expect((await lease(undefined)).status).toBe(401); // same host, still no credential: refused
      const r = await ui("POST", "/api/hub-accounts/machines/local", { admin: ADMIN });
      expect(r.status).toBe(200);
      expect(r.json().local).toEqual({ registered: true, available: true });
      expect(r.json().credential).toBeUndefined();
      expect(statSync(file).mode & 0o777).toBe(0o600);
      const cred = readFileSync(file, "utf8").trim();
      expect(cred).toMatch(/^pmt_[0-9a-f]{8}\./);
      expect(r.text).not.toContain(cred.split(".")[1] as string);
      expect((await lease(cred)).json().label).toBe("acct-a");
      const v = (await ui("GET", "/api/hub-accounts")).json();
      expect(v.machines.map((m: { name: string }) => m.name)).toEqual(["local"]);
      // pressing it again rotates: the old credential stops working
      await ui("POST", "/api/hub-accounts/machines/local", { admin: ADMIN });
      expect((await lease(cred)).status).toBe(401);
      const fresh = readFileSync(file, "utf8").trim();
      expect(fresh).not.toBe(cred);
      expect((await lease(fresh)).status).toBe(200);
      expect((await ui("GET", "/api/hub-accounts")).json().machines.filter((m: { revokedAt?: string }) => !m.revokedAt)).toHaveLength(1);
    });

    it("a replaced token, or a label removed and added again, starts clean: no inherited limit, trip or usage", async () => {
      await add("acct-a", TOK_A, { type: "pro" });
      const m = await newMachine();
      await lease(m.credential);
      const rep = (body: Record<string, unknown>) => call("POST", "/api/claude-accounts/report", { bearer: m.credential, body: { label: "acct-a", ...body } });
      await rep({ event: "ok", usage: { input: 900, output: 100 } });
      await rep({ event: "limited", resetAt: new Date(Date.now() + 3 * 3_600_000).toISOString() });
      expect((await lease(m.credential)).status).toBe(503);
      // new token for the same label: leasable at once, and the trip ladder is gone too
      await ui("PUT", "/api/hub-accounts/accounts/acct-a", { admin: ADMIN, body: { token: TOK_NEW } });
      expect((await lease(m.credential)).json().token).toBe(TOK_NEW);
      await rep({ event: "failed" });
      expect((await lease(m.credential)).status).toBe(503);
      await ui("PUT", "/api/hub-accounts/accounts/acct-a", { admin: ADMIN, body: { token: TOK_A } });
      const limits = JSON.parse(readFileSync(join(acctDir, ".limits.json"), "utf8"));
      expect(limits.limited["acct-a"]).toBeUndefined();
      expect(limits.trips["acct-a"]).toBeUndefined();
      // remove + re-add
      await rep({ event: "limited" });
      await ui("DELETE", "/api/hub-accounts/accounts/acct-a", { admin: ADMIN });
      await add("acct-a", TOK_B, { type: "pro" });
      const v = (await ui("GET", "/api/hub-accounts")).json().accounts[0];
      expect(v.state).not.toBe("limited");
      expect(v.usage.used5h).toBe(0); // the old usage rows were dropped
      expect((await lease(m.credential)).status).toBe(200);
    });

    it("a machine can report only an account it leased, and its scope (accounts, roles) is enforced by the hub", async () => {
      await add("acct-a", TOK_A);
      await add("acct-b", TOK_B);
      const scoped = (await ui("POST", "/api/hub-accounts/machines", { admin: ADMIN, body: { name: "scoped", labels: ["acct-b"], roles: ["other"] } })).json().credential as string;
      const open = await newMachine("open");
      // never leased acct-a: cannot take it out of rotation, and nothing changed
      const nope = await call("POST", "/api/claude-accounts/report", { bearer: scoped, body: { label: "acct-a", event: "limited" } });
      expect(nope.status).toBe(403);
      expect((await lease(open.credential)).json().label).toBe("acct-a");
      expect(existsSync(join(acctDir, ".limits.json")) ? JSON.parse(readFileSync(join(acctDir, ".limits.json"), "utf8")).limited["acct-a"] : undefined).toBeUndefined();
      // the role is the machine's scope, not the caller's choice
      expect((await lease(scoped, { role: "orchestrator", model: "opus" })).status).toBe(403);
      const got = await lease(scoped, { role: "other", model: "opus" });
      expect(got.json().label).toBe("acct-b"); // only its account, though acct-a is the active one
      expect((await call("POST", "/api/claude-accounts/report", { bearer: scoped, body: { label: "acct-b", event: "limited" } })).status).toBe(200);
      expect((await lease(scoped, { role: "other" })).status).toBe(503); // its only account is limited
      // changing a scope is admin-only and validated
      const id = (await ui("GET", "/api/hub-accounts")).json().machines.find((x: { name: string }) => x.name === "open").id;
      expect((await ui("PUT", `/api/hub-accounts/machines/${id}`, { body: { labels: ["acct-b"] } })).status).toBe(403);
      expect((await ui("PUT", `/api/hub-accounts/machines/${id}`, { admin: ADMIN, body: { labels: "acct-b" } })).status).toBe(400);
      expect((await ui("PUT", `/api/hub-accounts/machines/${id}`, { admin: ADMIN, body: { labels: ["acct-b"] } })).status).toBe(200);
      // acct-b is limited and acct-a is out of this machine's scope now: nothing to hand out
      expect((await lease(open.credential)).status).toBe(503);
    });

    it("rate-limits a machine's leases", async () => {
      await add("acct-a", TOK_A);
      const m = await newMachine();
      let last = 0;
      for (let i = 0; i <= LEASES_PER_MINUTE; i++) last = (await lease(m.credential)).status;
      expect(last).toBe(429);
      const other = await newMachine("other"); // per machine
      expect((await lease(other.credential)).status).toBe(200);
    });
  });

  it("refuses a foreign Origin and a rebinding Host on the account routes", async () => {
    await add("acct-a", TOK_A);
    const m = await newMachine();
    const raw = (path: string, headers: Record<string, string>, port = new URL(hub.url).port) =>
      new Promise<number>((done, fail) => {
        const r = httpRequest({ host: "127.0.0.1", port, path, method: "POST", headers: { "content-type": "application/json", ...headers } }, (res) => {
          res.resume();
          res.on("end", () => done(res.statusCode ?? 0));
        });
        r.on("error", fail);
        r.end("{}");
      });
    for (const path of ["/api/hub-accounts", "/api/claude-accounts/lease"]) {
      const auth = { authorization: `Bearer ${path.includes("claude-accounts") ? m.credential : HUB_TOKEN}`, "x-parity-admin": ADMIN };
      expect(await raw(path, { ...auth, origin: "https://example.org" }), `${path} origin`).toBe(403);
    }
    // Host: the DNS-rebinding defence applies to a hub with no token
    await hub.close();
    await start({ token: undefined });
    const m2 = (await newMachine("m2")).credential;
    for (const path of ["/api/hub-accounts", "/api/claude-accounts/lease"]) {
      expect(await raw(path, { host: "rebind.example.org", authorization: `Bearer ${m2}`, "x-parity-admin": ADMIN }), `${path} host`).toBe(403);
    }
  });

  it("signs in through `claude setup-token`: link out, code in, token straight to the pool", async () => {
    await hub.close();
    await start({ logins: createLogins({ command: FAKE_SETUP_TOKEN, waitMs: 5000 }) });
    // A taken or bad name is refused before anyone signs in.
    expect((await ui("POST", "/api/hub-accounts/login", { admin: ADMIN, body: { label: "bad name" } })).status).toBe(400);
    const s = await ui("POST", "/api/hub-accounts/login", { admin: ADMIN, body: { label: "via-login", type: "max5x" } });
    expect(s.status).toBe(200);
    const { id, url } = s.json().login;
    expect(url).toBe("https://claude.ai/oauth/authorize?code=true&state=s1");
    const r = await ui("POST", `/api/hub-accounts/login/${id}`, { admin: ADMIN, body: { code: "good-code-123" } });
    expect(r.status).toBe(200);
    const a = r.json().accounts.find((x: { label: string }) => x.label === "via-login");
    expect(a).toMatchObject({ type: "max5x", source: "login" });
    expect(readFileSync(join(acctDir, "via-login"), "utf8").trim()).toBe(TOK_LOGIN);
    expect(readFileSync(join(acctDir, ".accounts.json"), "utf8")).not.toContain(TOK_LOGIN);
    // The session is spent: the same id cannot be finished twice.
    expect((await ui("POST", `/api/hub-accounts/login/${id}`, { admin: ADMIN, body: { code: "good-code-123" } })).status).toBe(400);
  });

  it.skipIf(spawnSync("python3", ["-c", "import pty"]).status !== 0)("drives a real PTY: the relay types the code into a CLI that insists on a terminal", async () => {
    // A `claude` that, like the real one, refuses to run without a TTY.
    const bin = join(tmp.path, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "claude"), `#!${process.execPath}\nif (!process.stdin.isTTY) { console.error("not a tty"); process.exit(1); }\nprocess.stdin.setRawMode(true);\n${FAKE_SETUP_TOKEN[2]}`, { mode: 0o755 });
    const PATH = process.env.PATH;
    process.env.PATH = `${bin}:${PATH}`;
    try {
      const logins = createLogins({ waitMs: 10_000 });
      const s = await logins.start();
      expect(s).toMatchObject({ url: "https://claude.ai/oauth/authorize?code=true&state=s1" });
      const r = await logins.finish((s as { id: string }).id, "good-code-123");
      expect(r).toEqual({ token: TOK_LOGIN });
    } finally {
      process.env.PATH = PATH;
    }
  });

  it("a code Anthropic refuses adds nothing and says so", async () => {
    await hub.close();
    await start({ logins: createLogins({ command: FAKE_SETUP_TOKEN, waitMs: 5000 }) });
    const { id } = (await ui("POST", "/api/hub-accounts/login", { admin: ADMIN, body: { label: "nope" } })).json().login;
    const r = await ui("POST", `/api/hub-accounts/login/${id}`, { admin: ADMIN, body: { code: "wrong-code-123" } });
    expect(r.status).toBe(400);
    expect(existsSync(join(acctDir, "nope"))).toBe(false);
  });

  it("an API key goes in as plan api, and a key pasted as a token (or the reverse) is refused", async () => {
    expect((await add("k", KEY_API)).status).toBe(400);
    expect((await add("k", TOK_A, { source: "apiKey" })).status).toBe(400);
    const r = await add("k", KEY_API, { source: "apiKey", type: "pro" });
    expect(r.status).toBe(200);
    expect(r.json().accounts[0]).toMatchObject({ label: "k", type: "api", source: "apiKey" });
  });

  it("imports this computer's Claude Code login with its expiry, and refuses an expired one", async () => {
    await hub.close();
    let cred: { token: string; expiresAt: number | null } | null = { token: TOK_IMPORT, expiresAt: Date.now() + 3_600_000 };
    // The store under the hub reads through the option; startHub builds its own, so test the store directly.
    const store = createAccounts({ dir: acctDir, readLocalCredential: () => cred });
    const r = store.importLocal({ label: "mine", type: "max20x", token: "ignored-from-the-body-000000" });
    expect(r.status).toBe(200);
    const a = (store.view().body.accounts as Array<Record<string, unknown>>)[0];
    expect(a).toMatchObject({ label: "mine", source: "import", type: "max20x" });
    expect(Date.parse(a?.expiresAt as string)).toBeGreaterThan(Date.now());
    expect(readFileSync(join(acctDir, "mine"), "utf8").trim()).toBe(TOK_IMPORT);
    cred = { token: TOK_IMPORT, expiresAt: Date.now() - 1 };
    expect(store.importLocal({ label: "old" }).status).toBe(409);
    cred = null;
    expect(store.importLocal({ label: "none" }).status).toBe(404);
    await start();
  });

  it("shows when and on which machine each account was last handed out, never the token", async () => {
    await add("a", TOK_A);
    await add("b", TOK_B);
    const m = await newMachine("sandbox-9");
    expect((await lease(m.credential)).status).toBe(200);
    const v = (await ui("GET", "/api/hub-accounts")).json();
    const used = v.accounts.filter((x: { lastUsedAt: string | null }) => x.lastUsedAt);
    expect(used).toHaveLength(1);
    expect(used[0].lastMachine).toBe("sandbox-9");
    expect(v.accounts.find((x: { lastUsedAt: string | null }) => !x.lastUsedAt)).toBeDefined();
  });

  describe("probe: Anthropic's own rate-limit numbers", () => {
    const RESET = Math.floor(Date.now() / 1000) + 3600;
    const hdrs = (over: Record<string, string> = {}) => ({ "anthropic-ratelimit-unified-5h-utilization": "0.42", "anthropic-ratelimit-unified-5h-reset": String(RESET), "anthropic-ratelimit-unified-5h-status": "allowed", "anthropic-ratelimit-unified-7d-utilization": "0.1", "anthropic-ratelimit-unified-7d-reset": String(RESET + 86400), "anthropic-ratelimit-unified-7d-status": "allowed", "anthropic-ratelimit-unified-status": "allowed", "anthropic-ratelimit-unified-representative-claim": "five_hour", ...over });
    const setup = async (status: number, headers: Record<string, string>, clock = { t: Date.now() }) => {
      await hub.close();
      const seen: Array<{ auth: string | null; body: string }> = [];
      const probeFetch = (async (_u: string, init: RequestInit) => {
        seen.push({ auth: (init.headers as Record<string, string>).authorization ?? null, body: String(init.body) });
        return new Response("{}", { status, headers });
      }) as unknown as typeof fetch;
      const store = createAccounts({ dir: acctDir, probeFetch, now: () => clock.t });
      expect(store.addAccount({ label: "a", token: TOK_A, type: "other" }).status).toBe(200);
      return { store, seen, clock };
    };
    const live = (store: ReturnType<typeof createAccounts>) => (store.view().body.accounts as Array<{ live: Record<string, unknown> | null }>)[0]?.live;

    it("reads the 5h and week windows from a 429 too, and never writes the token anywhere", async () => {
      const { store, seen } = await setup(429, hdrs());
      expect((await store.probe("a")).status).toBe(200);
      expect(seen[0]?.auth).toBe(`Bearer ${TOK_A}`);
      expect(live(store)).toMatchObject({ fresh: true, invalid: false, claim: "five_hour", h5: { pct: 0.42, status: "allowed", resetAt: new Date(RESET * 1000).toISOString() }, d7: { pct: 0.1 } });
      for (const f of readdirSync(acctDir).filter((x) => x.startsWith("."))) expect(readFileSync(join(acctDir, f), "utf8"), f).not.toContain(TOK_A);
      expect(JSON.stringify(store.view())).not.toContain(TOK_A);
      await start();
    });

    it("a 401 is an invalid token", async () => {
      const { store } = await setup(401, {});
      await store.probe("a");
      expect(live(store)).toMatchObject({ invalid: true, h5: null, d7: null });
      await start();
    });

    it("an answer with no rate-limit headers is no data, never 0%", async () => {
      const { store } = await setup(200, {});
      await store.probe("a");
      expect(live(store)).toMatchObject({ invalid: false, h5: null, d7: null });
      await start();
    });

    it("a blank or garbage utilization is no data either", async () => {
      const { store } = await setup(200, hdrs({ "anthropic-ratelimit-unified-5h-utilization": "", "anthropic-ratelimit-unified-7d-utilization": "n/a" }));
      await store.probe("a");
      expect(live(store)).toMatchObject({ h5: null, d7: null });
      await start();
    });

    it("is throttled, goes stale, and an API key is not probed", async () => {
      const { store, seen, clock } = await setup(200, hdrs());
      await store.probe("a");
      expect(await store.probe("a")).toMatchObject({ status: 200, body: { cached: true } });
      expect(seen).toHaveLength(1);
      clock.t += 16 * 60_000;
      expect(live(store)).toMatchObject({ fresh: false });
      await store.probe("a");
      expect(seen).toHaveLength(2);
      expect(store.addAccount({ label: "k", token: KEY_API, source: "apiKey" }).status).toBe(200);
      expect((await store.probe("k")).status).toBe(409);
      expect((await store.probe("nope")).status).toBe(404);
      await start();
    });

    it("over HTTP: admin only", async () => {
      await add("a", TOK_A);
      expect((await ui("POST", "/api/hub-accounts/probe/a", { admin: undefined })).status).toBe(403);
      expect((await ui("POST", "/api/hub-accounts/probe")).status).toBe(405);
    });
  });

  it("the settings GET says whether the admin header was right, only when it was sent", async () => {
    expect((await ui("GET", "/api/hub-settings")).json().admin).toBeUndefined();
    expect((await ui("GET", "/api/hub-settings", { admin: ADMIN })).json().admin).toBe(true);
    expect((await ui("GET", "/api/hub-settings", { admin: "wrong-wrong-wrong" })).json().admin).toBe(false);
  });

  it("caps: 1-100 per account, 100 stores nothing, a bad value is refused", async () => {
    await add("a", TOK_A);
    expect((await ui("PUT", "/api/hub-accounts/accounts/a", { admin: ADMIN, body: { cap5h: 0 } })).status).toBe(400);
    expect((await ui("PUT", "/api/hub-accounts/accounts/a", { admin: ADMIN, body: { capWeek: 50.5 } })).status).toBe(400);
    const r = await ui("PUT", "/api/hub-accounts/accounts/a", { admin: ADMIN, body: { cap5h: 60, capWeek: 100 } });
    expect(r.json().accounts[0]).toMatchObject({ cap5h: 60, capWeek: 100 });
    const meta = JSON.parse(readFileSync(join(acctDir, ".accounts.json"), "utf8"));
    expect(meta.accounts.a).toMatchObject({ cap5h: 60 });
    expect(meta.accounts.a.capWeek).toBeUndefined();
  });

  it("a hub with no accounts dir cannot lease or write", async () => {
    await hub.close();
    await start({ accountsDir: undefined });
    expect((await ui("GET", "/api/hub-accounts")).json().configured).toBe(false);
    expect((await ui("POST", "/api/hub-accounts", { admin: ADMIN, body: { label: "acct-a", token: TOK_A } })).status).toBe(409);
    expect((await lease("pmt_00000000.aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa")).status).toBe(401);
  });
});

describe("the accounts store", () => {
  it("works from code with an injected clock: expiry of a limit brings an account back", () => {
    const tmp = makeTmpDir("hub-accounts-unit-");
    let t = Date.UTC(2026, 2, 4, 12);
    const s = createAccounts({ dir: join(tmp.path, "d"), now: () => t });
    s.addAccount({ label: "acct-a", token: TOK_A });
    const { credential } = s.createMachine({ name: "m" }).body as { credential: string };
    const m = s.authenticate(credential);
    expect(m).not.toBeNull();
    s.lease(m as NonNullable<typeof m>, {});
    s.report(m as NonNullable<typeof m>, { label: "acct-a", event: "limited", resetAt: new Date(t + 3_600_000).toISOString() });
    expect(s.lease(m as NonNullable<typeof m>, {}).status).toBe(503);
    t += 3_600_001;
    expect(s.lease(m as NonNullable<typeof m>, {}).body.label).toBe("acct-a");
    tmp.cleanup();
  });
});

import { createHash } from "node:crypto";
import { request as httpRequest } from "node:http";
const createHashHex = (s: string) => createHash("sha256").update(s).digest("hex");
