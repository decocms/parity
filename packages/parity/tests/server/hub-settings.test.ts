import { mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { redactUrl, startNotifier } from "../../src/hub/notify.ts";
import { startHub } from "../../src/server/hub.ts";
import { SETTING_KEYS, createSettings } from "../../src/server/hub-settings.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const TOKEN = "hub-token-aaaaaaaa";
const ADMIN = "admin-token-bbbbbbbb";
const HOOK = "https://hooks.example.com/services/SECRET-WEBHOOK-PATH";
const NEW_TOKEN = "rotated-token-cccccccc";
const NEW_ADMIN = "rotated-admin-dddddddd";
const SECRETS = [TOKEN, ADMIN, HOOK, "SECRET-WEBHOOK-PATH", NEW_TOKEN, NEW_ADMIN];

describe("settings store", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let file: string;
  beforeEach(() => {
    tmp = makeTmpDir("hub-settings-");
    file = join(tmp.path, "cfg", "hub-settings.json");
  });
  afterEach(() => tmp.cleanup());

  it("flag > env > file > nothing, and a given key is locked: the file cannot override it", () => {
    mkdirSync(join(tmp.path, "cfg"), { recursive: true });
    writeFileSync(file, JSON.stringify({ publicUrl: "https://file.example.com", notifyUrl: HOOK, candUrl: "https://c.example.com" }));
    const s = createSettings({
      file,
      given: { publicUrl: { value: "https://flag.example.com", source: "flag" }, notifyUrl: { value: "https://env.example.com/h", source: "env" } },
    });
    expect(s.get("publicUrl")).toBe("https://flag.example.com");
    expect(s.source("publicUrl")).toBe("flag");
    expect(s.source("notifyUrl")).toBe("env");
    expect(s.get("candUrl")).toBe("https://c.example.com");
    expect(s.source("candUrl")).toBe("file");
    expect(s.source("prodUrl")).toBeNull(); // nothing anywhere: unset, not ""
    const r = s.apply({ set: { publicUrl: "https://other.example.com" } });
    expect(r).toMatchObject({ ok: false, status: 409 });
    expect(JSON.parse(readFileSync(file, "utf8")).publicUrl).toBe("https://file.example.com"); // untouched
  });

  it("the view covers every key (floor) and never carries a secret's value", () => {
    const s = createSettings({ file, given: { token: { value: TOKEN, source: "env" } } });
    s.apply({ set: { notifyUrl: HOOK, publicUrl: "https://hub.example.com" } });
    const v = s.view();
    expect(v).toHaveLength(SETTING_KEYS.length);
    expect(v).toHaveLength(13);
    expect(JSON.stringify(v)).not.toContain(TOKEN);
    expect(JSON.stringify(v)).not.toContain("SECRET-WEBHOOK-PATH");
    expect(v.find((k) => k.key === "notifyUrl")).toEqual({ key: "notifyUrl", secret: true, set: true, source: "file", locked: false });
    expect(v.find((k) => k.key === "token")).toMatchObject({ set: true, source: "env", locked: true });
    expect(v.find((k) => k.key === "publicUrl")?.value).toBe("https://hub.example.com"); // not a secret
  });

  it("writes atomically with mode 0600 and leaves no temp file", () => {
    const s = createSettings({ file });
    expect(s.apply({ set: { notifyUrl: HOOK } })).toMatchObject({ ok: true });
    expect(statSync(file).mode & 0o777).toBe(0o600);
    const left = readdirSync(join(tmp.path, "cfg"));
    expect(left).toEqual(["hub-settings.json"]);
    s.apply({ set: { publicUrl: "https://hub.example.com" } });
    expect(statSync(file).mode & 0o777).toBe(0o600);
  });

  it("an empty or invalid value is a visible error that never echoes what was typed", () => {
    const s = createSettings({ file });
    const cases: Array<[Record<string, unknown>, RegExp]> = [
      [{ notifyUrl: "" }, /vazio/],
      [{ notifyUrl: "   " }, /vazio/],
      [{ notifyUrl: "not a url SECRET-TYPED" }, /URL válida/],
      [{ publicUrl: "ftp://x.example.com" }, /http\(s\)/],
      [{ token: "short" }, /8 caracteres/],
      [{ adminToken: "has space in it SECRET-TYPED" }, /espaços/],
      [{ token: 12 }, /texto/],
    ];
    expect(cases.length).toBeGreaterThan(5);
    for (const [set, re] of cases) {
      const r = s.apply({ set });
      expect(r.ok).toBe(false);
      if (!r.ok) {
        expect(r.status).toBe(400);
        expect(r.error).toMatch(re);
        expect(r.error).not.toContain("SECRET-TYPED");
      }
    }
    expect(s.apply({ set: {} })).toMatchObject({ ok: false, error: "nada para alterar" });
  });

  it("the new token must differ from the other one, judged on the effective pair (flag included)", () => {
    const s = createSettings({ file, given: { adminToken: { value: ADMIN, source: "flag" } } });
    expect(s.apply({ set: { token: ADMIN } })).toMatchObject({ ok: false, status: 400 });
    expect(s.apply({ set: { token: NEW_TOKEN } })).toMatchObject({ ok: true });
    const f = createSettings({ file: join(tmp.path, "other.json") });
    expect(f.apply({ set: { token: NEW_TOKEN } })).toMatchObject({ ok: true });
    expect(f.apply({ set: { adminToken: NEW_TOKEN } })).toMatchObject({ ok: false });
  });

  it("with no file nothing can be written", () => {
    expect(createSettings({}).apply({ set: { publicUrl: "https://hub.example.com" } })).toMatchObject({ ok: false, status: 409 });
  });
});

describe("the notifier picks the webhook up live", () => {
  it("idle without a URL, announces once one is set, and stops when it is removed", async () => {
    const tmp = makeTmpDir("notify-live-");
    try {
      const hook: { url?: string } = {};
      const posted: string[] = [];
      const polls = { n: 0 };
      const stop = startNotifier({
        url: () => hook.url,
        file: join(tmp.path, "sent.json"),
        link: () => null,
        everyMs: 15,
        poll: async () => {
          polls.n++;
          return [{ id: "m", name: "M", questions: [{ id: "q1", question: "ok?" }], runState: { status: "running" } }];
        },
        post: async (u) => {
          posted.push(u);
          return true;
        },
      });
      await new Promise((r) => setTimeout(r, 80));
      expect(posted).toHaveLength(0);
      expect(polls.n).toBe(0); // no webhook: it does not even poll
      hook.url = "https://hooks.example.com/live";
      await vi.waitFor(() => expect(posted.length).toBeGreaterThan(0));
      expect(posted[0]).toBe("https://hooks.example.com/live");
      stop();
    } finally {
      tmp.cleanup();
    }
  });

  it("a failure message never carries the webhook URL", () => {
    expect(redactUrl(`Failed to parse URL from ${HOOK}`, HOOK)).toBe("Failed to parse URL from <webhook>");
    expect(redactUrl("boom", undefined)).toBe("boom");
  });
});

describe("the settings API", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let hub: Awaited<ReturnType<typeof startHub>>;
  let file: string;
  let posts: Array<{ url: string; body: string }>;
  let postOk = true;
  const logged: string[] = [];

  const start = async (over: Record<string, unknown> = {}) => {
    const dir = join(tmp.path, "mig", ".parity");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "migration.json"), JSON.stringify({ phase: "fix", source: { prodUrl: "https://p.example.com/" } }));
    hub = await startHub({
      dir,
      port: 0,
      uiDir: "",
      token: TOKEN,
      adminToken: ADMIN,
      settingsFile: file,
      notifyFile: join(tmp.path, "notified.json"),
      notifyPost: async (url, body) => {
        posts.push({ url, body });
        return postOk;
      },
      ...over,
    });
  };
  const call = async (method: string, path: string, opt: { token?: string; admin?: string; body?: unknown } = {}) => {
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (opt.token) headers.authorization = `Bearer ${opt.token}`;
    if (opt.admin) headers["x-parity-admin"] = opt.admin;
    const r = await fetch(`${hub.url}${path}`, { method, headers, body: opt.body === undefined ? undefined : JSON.stringify(opt.body) });
    const text = await r.text();
    logged.push(text); // every response body is grepped for a secret at the end of the test
    return { status: r.status, text, json: () => JSON.parse(text), headers: r.headers };
  };

  beforeEach(() => {
    tmp = makeTmpDir("hub-settings-api-");
    file = join(tmp.path, "cfg", "hub-settings.json");
    posts = [];
    postOk = true;
    logged.length = 0;
    for (const m of ["log", "error", "warn", "info"] as const) {
      vi.spyOn(console, m).mockImplementation((...a: unknown[]) => void logged.push(a.map(String).join(" ")));
    }
  });
  afterEach(async () => {
    // Nothing the API answered, and nothing logged, may contain a secret value.
    expect(logged.length).toBeGreaterThan(0); // floor: the grep below had something to read
    for (const s of SECRETS) for (const l of logged) expect(l, `leaked ${s.slice(0, 6)}…`).not.toContain(s);
    vi.restoreAllMocks();
    await hub?.close();
    tmp.cleanup();
  });

  it("reading needs the hub token; a write needs the admin token (no token 401, hub token 403, admin 200)", async () => {
    await start();
    expect((await call("GET", "/api/hub-settings")).status).toBe(401);
    expect((await call("PUT", "/api/hub-settings", { body: { set: { publicUrl: "https://hub.example.com" } } })).status).toBe(401);
    expect((await call("GET", "/api/hub-settings", { token: TOKEN })).status).toBe(200);
    const denied = await call("PUT", "/api/hub-settings", { token: TOKEN, body: { set: { publicUrl: "https://hub.example.com" } } });
    expect(denied.status).toBe(403);
    expect(denied.json().error).toContain("admin token");
    const wrong = await call("PUT", "/api/hub-settings", { token: TOKEN, admin: "nope-nope-nope", body: { set: { publicUrl: "https://hub.example.com" } } });
    expect(wrong.status).toBe(403);
    const ok = await call("PUT", "/api/hub-settings", { token: TOKEN, admin: ADMIN, body: { set: { publicUrl: "https://hub.example.com" } } });
    expect(ok.status).toBe(200);
    expect(ok.json().keys.find((k: { key: string }) => k.key === "publicUrl").value).toBe("https://hub.example.com");
    expect(JSON.parse(readFileSync(file, "utf8")).publicUrl).toBe("https://hub.example.com");
  });

  it("the admin token alone through Cf-Access is not enough: no header, no write", async () => {
    await start();
    const r = await call("PUT", "/api/hub-settings", { token: TOKEN, body: { set: { publicUrl: "https://hub.example.com" } } });
    expect(r.status).toBe(403);
  });

  it("without an admin token configured, settings are read-only and say how to turn writes on", async () => {
    await start({ adminToken: undefined });
    const v = await call("GET", "/api/hub-settings", { token: TOKEN });
    expect(v.json()).toMatchObject({ adminConfigured: false, canWrite: false });
    const w = await call("PUT", "/api/hub-settings", { token: TOKEN, admin: ADMIN, body: { set: { publicUrl: "https://hub.example.com" } } });
    expect(w.status).toBe(403);
    expect(w.json().error).toContain("admin token");
  });

  it("a secret is write-only: set, then only {set, source} comes back, in every response", async () => {
    await start();
    const put = await call("PUT", "/api/hub-settings", { token: TOKEN, admin: ADMIN, body: { set: { notifyUrl: HOOK } } });
    expect(put.status).toBe(200);
    for (const r of [put, await call("GET", "/api/hub-settings", { token: TOKEN })]) {
      const keys = r.json().keys as Array<{ key: string; secret: boolean; set: boolean; source: string | null; value?: string }>;
      expect(keys).toHaveLength(13); // floor: all thirteen keys are listed
      const hook = keys.find((k) => k.key === "notifyUrl");
      expect(hook).toEqual({ key: "notifyUrl", secret: true, set: true, source: "file", locked: false });
      for (const k of keys.filter((x) => x.secret)) expect(k.value).toBeUndefined();
    }
    // A bad value: a visible error that does not echo it.
    const bad = await call("PUT", "/api/hub-settings", { token: TOKEN, admin: ADMIN, body: { set: { notifyUrl: "SECRET-WEBHOOK-PATH not a url" } } });
    expect(bad.status).toBe(400);
    expect(bad.json().error).toBeTruthy();
    const empty = await call("PUT", "/api/hub-settings", { token: TOKEN, admin: ADMIN, body: { set: { notifyUrl: "" } } });
    expect(empty.status).toBe(400);
  });

  it("a key given by flag or env is read-only and the file cannot override it", async () => {
    mkdirSync(join(tmp.path, "cfg"), { recursive: true });
    writeFileSync(file, JSON.stringify({ notifyUrl: "https://file.example.com/h", publicUrl: "https://file.example.com" }));
    await start({ notifyUrl: HOOK, settingsGiven: { notifyUrl: "env" }, publicUrl: undefined });
    const v = (await call("GET", "/api/hub-settings", { token: TOKEN })).json().keys;
    expect(v.find((k: { key: string }) => k.key === "notifyUrl")).toMatchObject({ set: true, source: "env", locked: true });
    expect(v.find((k: { key: string }) => k.key === "publicUrl")).toMatchObject({ source: "file", locked: false });
    const r = await call("PUT", "/api/hub-settings", { token: TOKEN, admin: ADMIN, body: { set: { notifyUrl: "https://elsewhere.example.com/h" } } });
    expect(r.status).toBe(409);
    expect(r.json().error).toContain("env");
    // The test message goes where the PROCESS says, not where the file says.
    await call("POST", "/api/hub-settings/test-notify", { token: TOKEN, admin: ADMIN });
    expect(posts.map((p) => p.url)).toEqual([HOOK]);
  });

  it("'Testar' sends one message through the notifier's post, and needs the admin token", async () => {
    await start();
    expect((await call("POST", "/api/hub-settings/test-notify", { token: TOKEN, admin: ADMIN })).status).toBe(409); // no webhook yet
    await call("PUT", "/api/hub-settings", { token: TOKEN, admin: ADMIN, body: { set: { notifyUrl: HOOK } } });
    expect((await call("POST", "/api/hub-settings/test-notify", { token: TOKEN })).status).toBe(403);
    expect(posts).toHaveLength(0);
    const ok = await call("POST", "/api/hub-settings/test-notify", { token: TOKEN, admin: ADMIN });
    expect(ok.status).toBe(200);
    expect(posts).toHaveLength(1);
    expect(posts[0]?.url).toBe(HOOK);
    expect(JSON.parse(posts[0]?.body ?? "{}")).toMatchObject({ text: expect.stringContaining("teste") });
    postOk = false;
    const fail = await call("POST", "/api/hub-settings/test-notify", { token: TOKEN, admin: ADMIN });
    expect(fail.status).toBe(502);
    expect(fail.text).not.toContain("SECRET-WEBHOOK-PATH");
  });

  /** Tokens live in the file, not on the command line: that is the case this page exists for. */
  const startWithFileTokens = async () => {
    mkdirSync(join(tmp.path, "cfg"), { recursive: true });
    writeFileSync(file, JSON.stringify({ token: TOKEN, adminToken: ADMIN }));
    await start({ token: undefined, adminToken: undefined });
  };

  it("machine prices: refused when malformed, and /api/cost prices with what the page saved, at once (#1072)", async () => {
    await start();
    const dir = join(tmp.path, "mig", ".parity");
    writeFileSync(
      join(dir, "events.jsonl"),
      [
        { ts: "2026-12-01T10:00:00.000Z", type: "span-start", spanId: "a", kind: "task", task: "t", worker: "w", workerKind: "local" },
        { ts: "2026-12-01T12:00:00.000Z", type: "span-stop", spanId: "a", kind: "task", result: "done", ms: 7_200_000 },
      ]
        .map((e) => JSON.stringify(e))
        .join("\n"),
    );
    const before = (await call("GET", "/api/cost", { token: TOKEN })).json();
    expect(before.total.machine).toMatchObject({ seconds: 7200, usd: null, price: "not set" });
    const bad = await call("PUT", "/api/hub-settings", { token: TOKEN, admin: ADMIN, body: { set: { machinePrices: '{"local":{"watts":100}}' } } });
    expect(bad.status).toBe(400);
    expect(bad.json().error).toMatch(/needs usdPerHour, or watts and usdPerKwh/);
    const put = await call("PUT", "/api/hub-settings", { token: TOKEN, admin: ADMIN, body: { set: { machinePrices: '{"local": {"usdPerHour": 0.5}}' } } });
    expect(put.status).toBe(200);
    const after = (await call("GET", "/api/cost", { token: TOKEN })).json();
    expect(after.total.machine).toMatchObject({ seconds: 7200, usd: 1, price: "set" });
    expect((await call("GET", "/api/cost?by=nope", { token: TOKEN })).status).toBe(400);
  });

  it("a token given by flag cannot be rotated from the page (it would not survive a restart)", async () => {
    await start();
    const r = await call("PUT", "/api/hub-settings", { token: TOKEN, admin: ADMIN, body: { set: { token: NEW_TOKEN } } });
    expect(r.status).toBe(409);
    expect((await call("GET", "/api/hub-settings", { token: TOKEN })).status).toBe(200); // unchanged
  });

  it("rotating the token takes effect at once, keeps the rotating browser in, and the new one must differ from the admin's", async () => {
    await startWithFileTokens();
    const same = await call("PUT", "/api/hub-settings", { token: TOKEN, admin: ADMIN, body: { set: { token: ADMIN } } });
    expect(same.status).toBe(400);
    const r = await call("PUT", "/api/hub-settings", { token: TOKEN, admin: ADMIN, body: { set: { token: NEW_TOKEN } } });
    expect(r.status).toBe(200);
    expect(r.headers.get("set-cookie")).toMatch(/^parity_hub=[0-9a-f]{64};.*HttpOnly/);
    expect((await call("GET", "/api/hub-settings", { token: TOKEN })).status).toBe(401); // the old token is dead
    expect((await call("GET", "/api/hub-settings", { token: NEW_TOKEN })).status).toBe(200);
  });

  it("a loopback hub that trusts Access cannot clear its token from the page (startup refuses that state too)", async () => {
    mkdirSync(join(tmp.path, "cfg"), { recursive: true });
    writeFileSync(file, JSON.stringify({ token: TOKEN, adminToken: ADMIN }));
    await start({ token: undefined, adminToken: undefined, access: { team: "t", aud: "a", jwks: async () => ({ keys: [] }) } });
    const r = await call("PUT", "/api/hub-settings", { token: TOKEN, admin: ADMIN, body: { clear: ["token"] } });
    expect(r.status).toBe(400);
    expect(r.text).toContain("--trust-access");
    expect(JSON.parse(readFileSync(file, "utf8")).token).toBe(TOKEN); // the file still has it
    expect((await call("GET", "/api/hub-settings", { token: TOKEN })).status).toBe(200); // and the hub still wants it
  });

  it("rotating the admin token takes effect at once; the old one stops working", async () => {
    await startWithFileTokens();
    const r = await call("PUT", "/api/hub-settings", { token: TOKEN, admin: ADMIN, body: { set: { adminToken: NEW_ADMIN } } });
    expect(r.status).toBe(200);
    expect((await call("PUT", "/api/hub-settings", { token: TOKEN, admin: ADMIN, body: { set: { publicUrl: "https://hub.example.com" } } })).status).toBe(403);
    expect((await call("PUT", "/api/hub-settings", { token: TOKEN, admin: NEW_ADMIN, body: { set: { publicUrl: "https://hub.example.com" } } })).status).toBe(200);
  });

  it("a hub with no settings file persists nothing, and a started hub reads the file it finds", async () => {
    await start({ settingsFile: undefined });
    const r = await call("PUT", "/api/hub-settings", { token: TOKEN, admin: ADMIN, body: { set: { publicUrl: "https://hub.example.com" } } });
    expect(r.status).toBe(409);
    await hub.close();
    mkdirSync(join(tmp.path, "cfg"), { recursive: true });
    writeFileSync(file, JSON.stringify({ publicUrl: "https://from-file.example.com" }));
    await start();
    const v = (await call("GET", "/api/hub-settings", { token: TOKEN })).json().keys;
    expect(v.find((k: { key: string }) => k.key === "publicUrl").value).toBe("https://from-file.example.com");
  });
});
