import { execFileSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { type Server, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetMachineSettings } from "../../src/hub/org-git.ts";
import { unpublishedRead } from "../../src/hub/unpublished.ts";
import { CredentialLocked, credentialBox } from "../../src/server/credential-box.ts";
import { SUBSCRIPTION_REFUSED, createOrgAccounts } from "../../src/server/hub-accounts.ts";
import { type HubOptions, startHub } from "../../src/server/hub.ts";
import { TOOL_KINDS, type ToolKind } from "../../src/server/org-tools.ts";
import { Browser } from "../helpers/browser.ts";
import { fakeStudio } from "../helpers/fake-studio.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const A = { id: "org_a", slug: "acme", name: "Acme" };
const B = { id: "org_b", slug: "store-b", name: "Store B" };
const KEY_A = "sk-ant-api03-RECOGNIZABLE-OF-A-0001";
const KEY_B = "sk-ant-api03-RECOGNIZABLE-OF-B-0002";
const POOL = "sk-ant-oat01-RECOGNIZABLE-OF-OPERATOR";
/** A JWT, as a VTEX session token is, that expires at `exp`. */
const jwt = (exp: number, who = "a") =>
  ["head", JSON.stringify({ exp, who }), `RECOGNIZABLE-OF-${who}`]
    .map((x) => Buffer.from(x).toString("base64url"))
    .join(".");
const TOOL_BODY: Record<ToolKind, Record<string, string>> = {
  github: { token: "github_pat_RECOGNIZABLE_OF_A" },
  "vtex-cms": { token: jwt(4e9), account: "acme", store: "faststore" },
  nuvemshop: { token: "nuvem-RECOGNIZABLE-OF-A", store: "1234567" },
};
const GH_B = "github_pat_RECOGNIZABLE_OF_B";
const ALL_SECRETS = [
  KEY_A,
  KEY_B,
  POOL,
  GH_B,
  ...Object.values(TOOL_BODY).map((b) => b.token as string),
];

let tmp: ReturnType<typeof makeTmpDir>;
beforeEach(() => {
  tmp = makeTmpDir("hub-org-accounts-");
});
afterEach(() => tmp.cleanup());

const files = (dir: string): string[] =>
  existsSync(dir)
    ? readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
        e.isDirectory() ? files(join(dir, e.name)) : e.isFile() ? [join(dir, e.name)] : [],
      )
    : [];
/** A secret in the clear, or merely encoded. */
const holds = (text: string, secret: string) =>
  [
    secret,
    encodeURIComponent(secret),
    Buffer.from(secret).toString("base64").replace(/=+$/, ""),
    Buffer.from(secret).toString("base64url"),
    Buffer.from(secret).toString("hex"),
  ].some((x) => text.includes(x));

describe("the credential box", () => {
  const paths = () => ({ dir: join(tmp.path, "sealed"), keyFile: join(tmp.path, "k", "the.key") });

  it("opens only for the organization and the name it was sealed for", () => {
    const box = credentialBox(paths());
    const sealed = box.seal(A.id, "main", KEY_A);
    expect(box.open(A.id, "main", sealed)).toBe(KEY_A);
    expect(box.seal(A.id, "main", KEY_A)).not.toBe(sealed); // a nonce is never reused
    expect(holds(sealed, KEY_A)).toBe(false);
    expect(statSync(paths().keyFile).mode & 0o777).toBe(0o600);
    expect(() => box.open(B.id, "main", sealed)).toThrow(CredentialLocked);
    expect(() => box.open(A.id, "other", sealed)).toThrow(CredentialLocked);
    // The two names cannot be shifted into each other.
    expect(() => box.open(`${A.id}","main`, "", sealed)).toThrow(CredentialLocked);
  });

  it("a value does not open as another kind, and one sealed before there were kinds still opens", () => {
    const box = credentialBox(paths());
    const sealed = box.seal(A.id, "main", KEY_A, "github");
    expect(box.open(A.id, "main", sealed, "github")).toBe(KEY_A);
    for (const kind of [undefined, "vtex-cms"])
      expect(() => box.open(A.id, "main", sealed, kind)).toThrow(CredentialLocked);
    // Written by the code of #955, not by this one.
    const old =
      "v1.zTFo-HihLM7Ald9NmU2dDFBRWBTl2BUQoFIyJ2SwLR2FWPxBrEtCOKB7KFKwAB78AMu3s1IpRlUDzYrfXDj5";
    const before = credentialBox({ dir: join(tmp.path, "old"), key: "ab".repeat(32) });
    expect(before.open(A.id, "main", old)).toBe(KEY_A);
    expect(() => before.open(A.id, "main", old, "github")).toThrow(CredentialLocked);
  });

  it("refuses every changed byte, a cut value and plain text", () => {
    const box = credentialBox(paths());
    const raw = Buffer.from(box.seal(A.id, "main", KEY_A).slice(3), "base64url");
    expect(raw.length).toBe(12 + 16 + KEY_A.length);
    for (let i = 0; i < raw.length; i++) {
      const bad = Buffer.from(raw);
      bad[i] = (bad[i] as number) ^ 1;
      expect(() => box.open(A.id, "main", `v1.${bad.toString("base64url")}`), `byte ${i}`).toThrow(
        CredentialLocked,
      );
    }
    for (const s of ["", "v1.", `v1.${raw.subarray(0, 28).toString("base64url")}`, KEY_A])
      expect(() => box.open(A.id, "main", s)).toThrow(CredentialLocked);
  });

  it("a lost, wrong, malformed or readable key opens and seals nothing, and none is made in its place", () => {
    const p = paths();
    const first = credentialBox(p);
    expect(first.problem()).toBeNull(); // nothing yet is not a problem
    const sealed = first.seal(A.id, "main", KEY_A);
    const good = readFileSync(p.keyFile, "utf8");
    const refused = (o: Parameters<typeof credentialBox>[0], why: RegExp) => {
      const box = credentialBox(o);
      expect(() => box.open(A.id, "main", sealed)).toThrow(why);
      expect(() => box.seal(A.id, "new", KEY_A)).toThrow(why);
      expect(box.problem()).toMatch(why);
    };
    refused({ ...p, key: "ab".repeat(32) }, /não é a que as cifrou/);
    refused({ ...p, key: "a passphrase" }, /32 bytes/);
    refused({ ...p, key: "" }, /32 bytes/); // set but empty is not "unset"
    chmodSync(p.keyFile, 0o644);
    refused(p, /0600/);
    rmSync(p.keyFile);
    refused(p, /não está mais aqui/);
    expect(existsSync(p.keyFile)).toBe(false);
    // The same key from the environment, in either spelling, is the way back.
    const hex = good.trim();
    for (const key of [hex, Buffer.from(hex, "hex").toString("base64")])
      expect(credentialBox({ dir: p.dir, key }).open(A.id, "main", sealed)).toBe(KEY_A);
  });

  it("with nowhere to keep a key it refuses", () => {
    expect(() => credentialBox({ dir: join(tmp.path, "x") }).seal(A.id, "m", KEY_A)).toThrow(
      /falta a chave/,
    );
  });
});

describe("hub: an organization's Claude credentials", () => {
  let studio: Awaited<ReturnType<typeof fakeStudio>>;
  let hub: Awaited<ReturnType<typeof startHub>>;
  let anthropic: Server;
  let sent: Array<{ origin: string; headers: Record<string, string> }>;
  let asked: Array<{ method?: string; url?: string; key: unknown; body: string }>;
  let keyStatus: number;
  let clock: number;
  let logged: string[];
  let launched: Array<Record<string, string | undefined> | undefined>;
  const dirs = {} as Record<"alpha" | "bravo", string>;
  const browsers: Browser[] = [];

  const start = async (o: Partial<HubOptions> = {}) => {
    const { port } = anthropic.address() as AddressInfo;
    hub = await startHub({
      port: 0,
      token: "hub-token-1234",
      adminToken: "admin-token-1234",
      uiDir: "",
      migrations: [
        { id: "alpha", dir: dirs.alpha, orgId: A.id },
        { id: "bravo", dir: dirs.bravo, orgId: B.id },
      ],
      chatDir: join(tmp.path, "chat"),
      chatStateFile: join(tmp.path, "chat.json"),
      notifyFile: join(tmp.path, "notified.json"),
      draftsDir: join(tmp.path, "drafts"),
      settingsFile: join(tmp.path, "hub-settings.json"),
      configPath: join(tmp.path, "hub.json"),
      accountsDir: join(tmp.path, "accounts"),
      credentialsKeyFile: join(tmp.path, "credentials.key"),
      // The real address goes nowhere from here: whatever is called lands on the fake.
      accountsFetch: ((url: string, init: RequestInit) => {
        const u = new URL(url);
        sent.push({ origin: u.origin, headers: init.headers as Record<string, string> });
        expect(init.redirect).toBe("error");
        return fetch(`http://127.0.0.1:${port}${u.pathname}${u.search}`, init);
      }) as typeof fetch,
      logins: {
        start: () => Promise.reject(new Error("no sign-in may start")),
        finish: () => Promise.reject(new Error("no sign-in may finish")),
        cancel: () => {},
      } as never,
      launcher: async (l) => {
        launched.push(l.env);
        const targetDir = join(tmp.path, "launched", l.name as string);
        const plan = { slug: l.name as string, dir: "", session: "s", sourceDir: "", targetDir };
        return { plan: { ...plan, intake: l.intake as never, steps: [] }, migrate: "sent" };
      },
      signIn: {
        org: `${A.id},${B.id}`,
        studioUrl: studio.url,
        admins: ["user_boss"],
        now: () => clock,
      },
      ...o,
    });
  };
  /** Someone of `org` with `role`; `sub` user_boss is the hub's operator. */
  const as = async (org: typeof A, role: string, sub = `user_${org.slug}`) => {
    studio.user = { ...studio.user, sub, email: `${sub}@example.com` };
    studio.orgs = [{ ...org, role }];
    const b = new Browser(hub.url);
    browsers.push(b);
    await b.signIn();
    expect((await b.session()).person?.org.id).toBe(org.id);
    return b;
  };
  const add = (b: Browser, label: string, token: string, more = {}) =>
    b.write("/api/org-accounts", "POST", { label, token, ...more });
  const labels = async (b: Browser) =>
    (await (await b.go("/api/org-accounts")).json()).accounts.map(
      (a: { label: string }) => a.label,
    );
  const store = () =>
    createOrgAccounts({
      dir: join(tmp.path, "accounts"),
      keyFile: join(tmp.path, "credentials.key"),
    });
  const orgDirs = () => {
    const root = join(tmp.path, "accounts", ".orgs");
    return readdirSync(root, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => join(root, e.name));
  };
  const dirWith = (label: string) => orgDirs().find((d) => existsSync(join(d, label))) as string;

  beforeEach(async () => {
    for (const id of ["alpha", "bravo"] as const) {
      dirs[id] = join(tmp.path, id, ".parity");
      mkdirSync(dirs[id], { recursive: true });
      writeFileSync(join(dirs[id], "migration.json"), JSON.stringify({ phase: "fix" }));
      writeFileSync(join(dirs[id], "events.jsonl"), "");
    }
    // The operator's account, from before there were organizations.
    mkdirSync(join(tmp.path, "accounts"));
    writeFileSync(join(tmp.path, "accounts", "operator-acct"), `${POOL}\n`, { mode: 0o600 });
    clock = Date.now();
    asked = [];
    sent = [];
    logged = [];
    launched = [];
    browsers.length = 0;
    keyStatus = 200;
    for (const k of ["log", "error", "warn", "info"] as const)
      vi.spyOn(console, k).mockImplementation((...a) => void logged.push(a.join(" ")));
    studio = await fakeStudio();
    anthropic = createServer(async (req, res) => {
      let body = "";
      for await (const c of req) body += c;
      asked.push({ method: req.method, url: req.url, key: req.headers["x-api-key"], body });
      // An error body that echoes the key: the worst an upstream can do.
      res.writeHead(keyStatus).end(JSON.stringify({ echo: req.headers }));
    });
    await new Promise<void>((done) => anthropic.listen(0, "127.0.0.1", done));
  });
  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    await hub?.close();
    await studio.close();
    anthropic.closeAllConnections();
    await new Promise((done) => anthropic.close(done));
    // Whatever each test did: no secret in an answer, a header, a log line, or any file but the operator's own.
    const seen = { responses: browsers.map((b) => b.received).join("\n"), logs: logged.join("\n") };
    for (const secret of ALL_SECRETS) {
      for (const [where, text] of Object.entries(seen))
        expect(holds(text, secret), where).toBe(false);
      for (const f of files(tmp.path)) {
        if (secret === POOL && f.endsWith("operator-acct")) continue;
        expect(holds(readFileSync(f, "utf8"), secret), f).toBe(false);
      }
    }
  });

  it("an admin adds, checks and removes; the check runs no model; a member sees no control", async () => {
    await start();
    const admin = await as(A, "admin");
    expect(await (await admin.go("/api/org-accounts")).json()).toMatchObject({
      configured: true,
      canWrite: true,
      accounts: [],
    });
    const r = await add(admin, "main", KEY_A);
    expect([r.status, (await r.json()).accounts[0]]).toMatchObject([
      200,
      { label: "main", source: "apiKey", type: "api", live: null },
    ]);
    expect((await add(admin, "main", KEY_A)).status).toBe(409);

    const checked = await admin.write("/api/org-accounts/probe/main");
    expect((await checked.json()).accounts[0].live).toMatchObject({ invalid: false, fresh: true });
    expect(asked).toEqual([{ method: "GET", url: "/v1/models?limit=1", key: KEY_A, body: "" }]);
    expect(sent[0]?.origin).toBe("https://api.anthropic.com");

    const member = await as(A, "member", "user_member");
    const seen = await (await member.go("/api/org-accounts")).json();
    expect([seen.canWrite, seen.accounts.length]).toEqual([false, 1]);
    for (const [method, path] of [
      ["POST", ""],
      ["POST", "/probe/main"],
      ["DELETE", "/accounts/main"],
    ])
      expect((await member.write(`/api/org-accounts${path}`, method)).status).toBe(403);
    expect(await labels(admin)).toEqual(["main"]);

    expect((await admin.write("/api/org-accounts/accounts/main", "DELETE")).status).toBe(200);
    expect(await labels(admin)).toEqual([]);
    expect(files(orgDirs()[0] as string).some((f) => f.endsWith("/main"))).toBe(false);
  });

  it("walks every credential route as A with B's name forged everywhere: B's does not exist and does not change", async () => {
    // Read out of the hub, so a route added to it is walked or fails here.
    const src = readFileSync(join(import.meta.dirname, "../../src/server/hub.ts"), "utf8");
    const found = /org-accounts\(\?:\\\/\(([a-z|-]+)\)\)\?\(\?:\\\/\(([a-z|]+)\)/.exec(src);
    const [tools, kinds] = [found?.[1]?.split("|") ?? [], found?.[2]?.split("|") ?? []];
    expect(tools).toEqual([...TOOL_KINDS]);
    const routes = ["", ...tools.map((t) => `/${t}`)].flatMap((t) => [
      t,
      ...kinds.flatMap((k) => [`${t}/${k}`, `${t}/${k}/ID`]),
    ]);
    const methods = ["GET", "POST", "PUT", "PATCH", "DELETE"];
    expect(kinds).toEqual(["accounts", "login", "import", "probe"]);
    expect(routes.length * methods.length).toBe(180);

    await start();
    const b = await as(B, "owner");
    expect((await add(b, "of-b", KEY_B)).status).toBe(200);
    for (const t of TOOL_KINDS) {
      const body = { ...TOOL_BODY[t], token: GH_B, label: "of-b" };
      expect((await b.write(`/api/org-accounts/${t}`, "POST", body)).status).toBe(200);
    }
    const bDir = dirWith("of-b");
    const snapshot = () => files(bDir).map((f) => [f, readFileSync(f, "utf8")]);
    const before = snapshot();
    expect(before.filter(([f]) => f?.endsWith("/of-b")).length).toBe(4);
    const poolFile = () => readFileSync(join(tmp.path, "accounts", "operator-acct"), "utf8");

    for (const [role, sub] of [
      ["member", "user_m"],
      ["admin", "user_a"],
      ["member", "user_boss"],
    ] as const) {
      const a = await as(A, role, sub);
      let walked = 0;
      const ask = async (method: string, path: string) => {
        const r = await a.go(`/api/org-accounts${path}?org=${B.id}&orgId=${B.id}`, {
          method,
          headers: {
            origin: hub.url,
            "content-type": "application/json",
            "x-parity-page-org": a.page as string, // the page's true one, or nothing below is reached
            "x-org-id": B.id,
            "x-parity-org": B.id,
          },
          ...(method === "GET"
            ? {}
            : { body: JSON.stringify({ org: B.id, orgId: B.id, person: { org: B } }) }),
        });
        return [r.status, await r.text()];
      };
      for (const route of routes) {
        for (const method of methods) {
          const at = `${role} ${method} ${route}`;
          const theirs = await ask(method, route.replace("ID", "of-b"));
          expect(theirs, at).toEqual(await ask(method, route.replace("ID", "never-was")));
          expect(theirs[1], at).not.toContain("of-b");
          for (const pool of [await ask(method, route.replace("ID", "operator-acct"))]) {
            expect(pool, at).toEqual(theirs);
            expect(pool[1], at).not.toContain("operator-acct");
          }
          walked++;
        }
      }
      expect(walked).toBe(180);
      if (role === "admin") {
        expect(await ask("DELETE", "/accounts/of-b")).toEqual([
          404,
          '{"error":"conta desconhecida"}',
        ]);
        for (const t of ["", ...tools.map((x) => `/${x}`)]) {
          expect((await ask("POST", `${t}/probe/of-b`))[0]).toBe(404);
          expect((await ask("DELETE", `${t}/accounts/of-b`))[0]).toBe(404);
        }
      }
    }
    expect(snapshot()).toEqual(before);
    expect(poolFile()).toBe(`${POOL}\n`);
    expect(asked).toEqual([]);
  });

  it("the owner of a new one is the session's organization, whatever the request claims", async () => {
    await start();
    const [a, b] = [await as(A, "admin"), await as(B, "admin")];
    const r = await a.go(`/api/org-accounts?org=${B.id}`, {
      method: "POST",
      headers: {
        origin: hub.url,
        "content-type": "application/json",
        "x-parity-page-org": a.page as string,
        "x-org-id": B.id,
      },
      body: JSON.stringify({ label: "same", token: KEY_A, org: B.id, orgId: B.id, dir: "../x" }),
    });
    expect(r.status).toBe(200);
    expect([await labels(a), await labels(b)]).toEqual([["same"], []]);
    // The same name in the other organization is free: a "taken" would tell it is used.
    expect((await add(b, "same", KEY_B)).status).toBe(200);
    const [forA, forB] = [store().credentialFor(A.id), store().credentialFor(B.id)];
    expect(forA).toMatchObject({ env: { ANTHROPIC_API_KEY: KEY_A } });
    expect(forB).toMatchObject({ env: { ANTHROPIC_API_KEY: KEY_B } });
    expect((await a.write("/api/org-accounts/accounts/same", "DELETE")).status).toBe(200);
    expect([await labels(a), await labels(b)]).toEqual([[], ["same"]]);
  });

  it("a subscription is refused by the server, with the reason, by every way in", async () => {
    await start();
    const boss = await as(A, "owner", "user_boss"); // even the hub's operator, for an organization
    const tries: Array<[string, unknown]> = [
      ["", { label: "x", token: POOL }],
      ["", { label: "x", token: POOL, source: "token" }],
      ["", { label: "x", token: POOL, source: "apiKey" }],
      ["", { label: "x", token: POOL, source: "login" }],
      ["", { label: "x", token: KEY_A, source: "token" }],
      ["/login", { label: "x", type: "max5x" }],
      ["/login/abc", { code: "123" }],
      ["/import", { label: "x" }],
    ];
    for (const [path, body] of tries) {
      const r = await boss.write(`/api/org-accounts${path}`, "POST", body);
      expect([r.status, (await r.json()).error], path).toEqual([403, SUBSCRIPTION_REFUSED]);
    }
    expect(SUBSCRIPTION_REFUSED).toContain("Anthropic");
    expect(await labels(boss)).toEqual([]);
  });

  it("the operator's own organization may add a subscription; every other is refused, and so is it once the hub says no", async () => {
    await start({ subscriptionOrg: A.id });
    const a = await as(A, "admin");
    const b = await as(B, "admin");
    const view = async (x: Browser) =>
      (await (await x.go("/api/org-accounts")).json()).subscription;
    expect([await view(a), await view(b)]).toEqual([true, undefined]);
    // The form sends one field: the token says what it is.
    const r = await add(a, "mine", POOL, { source: "apiKey" });
    expect([r.status, (await r.json()).accounts[0].source]).toEqual([200, "token"]);
    expect((await add(a, "key", KEY_A, { source: "apiKey" })).status).toBe(200);
    const no = await add(b, "mine", POOL, { source: "apiKey" });
    expect([no.status, (await no.json()).error]).toEqual([403, SUBSCRIPTION_REFUSED]);
    expect((await a.write("/api/org-accounts/accounts/key", "DELETE")).status).toBe(200);
    // Its share and its hours are this organization's admins' to set: a member reads, another finds no such name.
    const rules = { cap5h: 40, window: { days: [1], from: "00:00", to: "06:00", tz: "UTC" } };
    const member = await as(A, "member", "user_member");
    const put = (x: Browser) => x.write("/api/org-accounts/accounts/mine", "PUT", rules);
    expect([(await put(member)).status, (await put(b)).status]).toEqual([403, 404]);
    const set = await put(a);
    expect([set.status, (await set.json()).accounts[0]]).toMatchObject([200, rules]);
    expect((await a.write("/api/org-accounts/accounts/mine", "PUT", { cap5h: 100, window: null })).status).toBe(200);
    // So is the margin before the limit, and nothing else of the pool's settings.
    const margin = (x: Browser, body: unknown) => x.write("/api/org-accounts", "PUT", body);
    expect((await margin(member, { marginPct: 10 })).status).toBe(403);
    const saved = await margin(a, { marginPct: 10, allowances: { pro: null } });
    expect([saved.status, await saved.json()]).toMatchObject([200, { marginPct: 10 }]);
    expect((await (await b.go("/api/org-accounts")).json()).marginPct).toBe(0);
    expect((await margin(a, { marginPct: 100 })).status).toBe(400);
    expect((await a.write("/api/org-accounts/github", "PUT", { marginPct: 10 })).status).toBe(405);
    expect((await margin(a, { marginPct: 0 })).status).toBe(200);

    const given = (subscriptionOrg?: string) =>
      createOrgAccounts({
        dir: join(tmp.path, "accounts"),
        keyFile: join(tmp.path, "credentials.key"),
        subscriptionOrg,
      });
    expect(given(A.id).credentialFor(A.id)).toMatchObject({
      label: "mine",
      env: { CLAUDE_CODE_OAUTH_TOKEN: POOL, ANTHROPIC_API_KEY: undefined },
    });
    for (const other of [undefined, "", B.id])
      expect(given(other).credentialFor(A.id)).toEqual({
        error: expect.stringContaining("só aceita API key"),
      });
    // Checked with its own header, never as an API key: that would answer 401 and take a good one out.
    expect((await a.write("/api/org-accounts/probe/mine", "POST")).status).toBe(200);
    expect(asked.at(-1)).toMatchObject({ method: "POST", key: undefined });
  });

  it("the operator's organization signs in with a Claude account from the hub; another cannot start or finish one", async () => {
    const calls: string[] = [];
    await start({
      subscriptionOrg: A.id,
      logins: {
        start: async () => ({ id: `login${calls.push("start")}`, url: "https://claude.ai/oauth/authorize?x=1" }),
        finish: async (id: string, code: string) => {
          calls.push(`finish ${id}`);
          return code === "good" ? { token: POOL } : { error: "OAuth error" };
        },
        cancel: (id: string) => void calls.push(`cancel ${id}`),
      },
    });
    const a = await as(A, "admin");
    const b = await as(B, "admin");
    const member = await as(A, "member", "user_member");
    const post = (x: Browser, path: string, body: unknown = {}) => x.write(`/api/org-accounts/login${path}`, "POST", body);

    expect((await post(a, "", { label: "bad name" })).status).toBe(400);
    expect((await post(b, "", { label: "mine" })).status).toBe(403);
    expect((await post(member, "", { label: "mine" })).status).toBe(403);
    expect(calls).toEqual([]);

    const s = await (await post(a, "", { label: "mine" })).json();
    expect(s.login).toEqual({ id: "login1", url: "https://claude.ai/oauth/authorize?x=1" });
    expect((await post(b, "/login1", { code: "good" })).status).toBe(403);
    // The operator's own accounts are another store: a sign-in does not end in the one it was not started for.
    const boss = await as(A, "owner", "user_boss");
    expect((await boss.write("/api/hub-accounts/login/login1", "POST", { code: "good" })).status).toBe(404);
    expect(calls).toEqual(["start"]);

    const done = await post(a, "/login1", { code: "good" });
    expect([done.status, (await done.json()).accounts[0]]).toMatchObject([200, { label: "mine", source: "login" }]);
    const given = createOrgAccounts({
      dir: join(tmp.path, "accounts"),
      keyFile: join(tmp.path, "credentials.key"),
      subscriptionOrg: A.id,
    });
    expect(given.credentialFor(A.id)).toMatchObject({ label: "mine", env: { CLAUDE_CODE_OAUTH_TOKEN: POOL } });

    // A refused code adds nothing, and giving up ends it.
    await post(a, "", { label: "other" });
    expect((await post(a, "/login3", { code: "bad" })).status).toBe(400);
    expect((await a.write("/api/org-accounts/login/login3", "DELETE")).status).toBe(200);
    expect(calls.at(-1)).toBe("cancel login3");
    expect(await labels(a)).toEqual(["mine"]);
  });

  it("a refused key says so and is not handed out; an unclear answer decides nothing", async () => {
    await start();
    const a = await as(A, "admin");
    await add(a, "main", KEY_A);
    for (const s of [403, 429, 500, 302]) {
      keyStatus = s;
      expect((await a.write("/api/org-accounts/probe/main")).status, `${s}`).toBe(502);
    }
    expect((await (await a.go("/api/org-accounts")).json()).accounts[0].live).toBeNull();
    expect(store().credentialFor(A.id)).toHaveProperty("env");
    keyStatus = 401;
    const r = await (await a.write("/api/org-accounts/probe/main")).json();
    expect(r.accounts[0].live).toMatchObject({ invalid: true });
    expect(store().credentialFor(A.id)).toEqual({ error: expect.stringContaining("recusou") });
    expect((await add(a, "second", KEY_A)).status).toBe(200);
    expect(store().credentialFor(A.id)).toMatchObject({ label: "second" });
  });

  it("one function gives an organization its own credential or says what is missing", async () => {
    await start();
    const b = await as(B, "admin");
    await add(b, "main", KEY_B);
    const got = store();
    for (const org of [A.id, "", undefined, `${B.id} `, "../org_b", "org_nowhere"])
      expect(got.credentialFor(org), String(org)).toEqual({ error: expect.any(String) });
    expect(got.credentialFor(A.id)).toEqual({ error: expect.stringContaining("API key") });
    const { env } = got.credentialFor(B.id) as { env: Record<string, string | undefined> };
    expect(env.ANTHROPIC_API_KEY).toBe(KEY_B);
    // Present and undefined: what would pay instead is taken out of the child's environment.
    for (const k of ["CLAUDE_CODE_OAUTH_TOKEN", "PARITY_CLAUDE_TOKEN_DIR", "PARITY_HUB_URL", "OPENROUTER_API_KEY"])
      expect(Object.keys(env)).toContain(k);
    expect(Object.values(env).filter(Boolean)).toEqual([KEY_B]);
  });

  it("a value changed on disk, or moved to another record or organization, is refused", async () => {
    await start();
    const [a, b] = [await as(A, "admin"), await as(B, "admin")];
    await add(a, "main", KEY_A);
    await add(b, "of-b", KEY_B);
    const [da, db] = [dirWith("main"), dirWith("of-b")];
    const own = readFileSync(join(da, "main"), "utf8");
    const refused = async (label: string) => {
      const c = store().credentialFor(A.id);
      expect(c).toEqual({ error: expect.stringContaining("não abre") });
      const r = await a.write(`/api/org-accounts/probe/${label}`);
      expect([r.status, asked]).toEqual([503, []]);
    };
    copyFileSync(join(db, "of-b"), join(da, "main")); // B's, under A's record
    await refused("main");
    copyFileSync(join(db, "of-b"), join(da, "of-b")); // with its own name too
    await refused("of-b");
    rmSync(join(da, "of-b"));
    writeFileSync(
      join(da, "main"),
      own.replace(/.(?=\n$)/, (c) => (c === "A" ? "Q" : "A")),
    );
    await refused("main");
    writeFileSync(join(da, "main"), own);
    expect(store().credentialFor(A.id)).toHaveProperty("env");
  });

  it("a lost key stops everything and the hub says it at start; nothing is written in the clear", async () => {
    await start();
    await add(await as(A, "admin"), "main", KEY_A);
    await hub.close();
    rmSync(join(tmp.path, "credentials.key"));
    await start();
    expect(logged.join("\n")).toContain("não está mais aqui");
    const a = await as(A, "admin");
    for (const r of [await add(a, "new", KEY_A), await a.write("/api/org-accounts/probe/main")])
      expect([r.status, (await r.json()).error]).toEqual([
        503,
        expect.stringContaining("bloqueadas"),
      ]);
    expect(await labels(a)).toEqual(["main"]);
    expect(existsSync(join(tmp.path, "credentials.key"))).toBe(false);
    // Removing needs no key.
    expect((await a.write("/api/org-accounts/accounts/main", "DELETE")).status).toBe(200);
  });

  const addTool = (b: Browser, kind: ToolKind, label: string, more = {}) =>
    b.write(`/api/org-accounts/${kind}`, "POST", { label, ...TOOL_BODY[kind], ...more });

  it("each tool: an admin adds, checks with a GET and removes; a member sees names; no value comes back", async () => {
    const CHECKS: Record<ToolKind, [string, string, string]> = {
      github: ["https://api.github.com", "/rate_limit", "authorization"],
      "vtex-cms": [
        "https://acme.myvtex.com",
        "/api/content-platform/manage/acme/stores?page=1&pageSize=50",
        "authorization",
      ],
      nuvemshop: ["https://api.nuvemshop.com.br", "/v1/1234567/store", "authentication"],
    };
    expect(TOOL_KINDS.length).toBe(3);
    await start();
    const member = await as(A, "member", "user_member");
    const admin = await as(A, "admin");
    for (const kind of TOOL_KINDS) {
      const base = `/api/org-accounts/${kind}`;
      const list = async (b: Browser) => (await b.go(base)).json();
      expect((await addTool(admin, kind, "main")).status, kind).toBe(200);
      expect((await addTool(admin, kind, "main")).status, kind).toBe(409);
      const seen = await list(member);
      expect([seen.canWrite, seen.accounts.map((a: { label: string }) => a.label)]).toEqual([
        false,
        ["main"],
      ]);
      for (const [method, path] of [
        ["POST", ""],
        ["POST", "/probe/main"],
        ["DELETE", "/accounts/main"],
      ])
        expect((await member.write(`${base}${path}`, method)).status, kind).toBe(403);

      const [origin, url, header] = CHECKS[kind];
      [asked, sent] = [[], []];
      for (const [status, invalid] of [
        [500, undefined],
        [403, undefined],
        [401, true],
      ] as const) {
        keyStatus = status;
        const r = await admin.write(`${base}/probe/main`);
        expect(r.status, `${kind} ${status}`).toBe(status === 401 ? 200 : 502);
        expect((await list(admin)).accounts[0].live?.invalid).toBe(invalid);
      }
      expect(asked.map((x) => [x.method, x.url, x.body])).toEqual(Array(3).fill(["GET", url, ""]));
      expect(sent[0]?.origin).toBe(origin);
      expect(sent[0]?.headers[header]).toMatch(
        new RegExp(`^bearer ${TOOL_BODY[kind].token}$`, "i"),
      );
      // Refused is said, and not handed out.
      expect(store().toolsFor(A.id, { [kind]: true })).toEqual({
        error: expect.stringContaining("recusou"),
      });
      expect((await admin.write(`${base}/accounts/main`, "DELETE")).status).toBe(200);
      expect((await list(admin)).accounts).toEqual([]);
    }
    expect(await labels(admin)).toEqual([]); // a tool's is never taken for a Claude key
  });

  it("a tool's fields are validated, and the answer never repeats what was sent", async () => {
    await start();
    const a = await as(A, "admin");
    const bad: Array<[ToolKind, Record<string, unknown>, RegExp]> = [
      ["github", { token: "short" }, /^token/],
      ["github", { token: `${GH_B}\u0000` }, /^token/],
      ["github", { token: [GH_B] }, /^token/],
      ["vtex-cms", { account: `${GH_B}.example.com/` }, /^account/],
      ["vtex-cms", { account: "acme.example.com" }, /^account/],
      ["vtex-cms", { store: undefined }, /^store/],
      ["nuvemshop", { store: "../1" }, /^store/],
    ];
    for (const [kind, more, why] of bad) {
      const r = await addTool(a, kind, "x", more);
      expect([r.status, (await r.json()).error]).toEqual([400, expect.stringMatching(why)]);
    }
    expect(files(join(tmp.path, "accounts", ".orgs"))).toEqual([]);
  });

  it("one function hands the tools out as a child's environment, or says all that is missing", async () => {
    await start();
    const [a, b] = [await as(A, "admin"), await as(B, "admin")];
    await addTool(b, "github", "of-b", { token: GH_B });
    const got = store();
    const error = (org: string | undefined, want: Parameters<typeof got.toolsFor>[1]) => {
      const r = got.toolsFor(org, want);
      return "error" in r ? r.error : `no error: ${Object.keys(r.env)}`;
    };
    for (const org of [undefined, "", "org_nowhere", `${B.id} `, "../org_b"])
      expect(error(org, { github: true }), String(org)).toMatch(/credencial/);
    expect(error(A.id, { github: true, nuvemshop: true })).toMatch(/GitHub.*Nuvemshop/);
    expect(error(A.id, { github: "of-b" })).toBe(
      error(A.id, { github: "of-c" }).replace("of-c", "of-b"),
    );

    for (const kind of TOOL_KINDS) await addTool(a, kind, "main");
    const all = got.toolsFor(A.id, { github: true, "vtex-cms": true, nuvemshop: "main" });
    expect(all).toMatchObject({
      env: {
        GH_TOKEN: TOOL_BODY.github.token,
        VTEX_CMS_TOKEN: TOOL_BODY["vtex-cms"].token,
        VTEX_CMS_ACCOUNT: "acme",
        VTEX_CMS_STORE: "faststore",
        NUVEMSHOP_ADMIN_TOKEN: TOOL_BODY.nuvemshop.token,
        NUVEMSHOP_STORE_ID: "1234567",
      },
    });
    // What was not asked for is taken out too: present and undefined, not left to the parent's.
    const { env } = got.toolsFor(A.id, { github: true }) as { env: Record<string, unknown> };
    const gone = Object.keys(env).filter((k) => env[k] === undefined);
    expect(gone).toEqual(
      expect.arrayContaining([
        "GITHUB_TOKEN",
        "GH_ENTERPRISE_TOKEN",
        "SSH_AUTH_SOCK",
        "PARITY_CMS_TOKEN",
        "PARITY_CMS_ACCOUNT",
        "NUVEMSHOP_ADMIN_TOKEN",
      ]),
    );

    // Without a token at all, `vtex-cms` opens the session saved on the machine.
    expect(env.VTEX_CMS_TOKEN).toBe("not-granted");
    expect(got.toolsFor(A.id, { github: true })).toMatchObject({
      secrets: { GH_TOKEN: TOOL_BODY.github.token },
    });

    // Two stores: choosing one would write to the wrong one.
    await addTool(a, "vtex-cms", "store-b", { account: "store-b" });
    expect(error(A.id, { "vtex-cms": true })).toMatch(/main, store-b.*diga qual/);
    expect(got.toolsFor(A.id, { "vtex-cms": "store-b" })).toMatchObject({
      env: { VTEX_CMS_ACCOUNT: "store-b" },
    });
    // An expired session is not one.
    await addTool(a, "vtex-cms", "old", { token: jwt(1_000_000_000) });
    expect(error(A.id, { "vtex-cms": "old" })).toContain("expirou");
  });

  it("a value moved to another kind on disk is refused, and so is every kind without the key", async () => {
    await start();
    const a = await as(A, "admin");
    await add(a, "claude", KEY_A);
    await addTool(a, "github", "main");
    const dir = dirWith("claude");
    mkdirSync(join(dir, ".nuvemshop"));
    copyFileSync(join(dir, ".github", "main"), join(dir, ".nuvemshop", "main"));
    copyFileSync(join(dir, ".github", "main"), join(dir, "main"));
    rmSync(join(dir, "claude"));
    for (const r of [store().toolsFor(A.id, { nuvemshop: true }), store().credentialFor(A.id)])
      expect(r).toEqual({ error: expect.stringContaining("não abre") });
    expect((await a.write("/api/org-accounts/nuvemshop/probe/main")).status).toBe(503);
    expect(statSync(join(dir, ".github", "main")).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, ".github")).mode & 0o777).toBe(0o700);
    rmSync(join(tmp.path, "credentials.key"));
    expect((await addTool(a, "github", "new")).status).toBe(503);
    expect(store().toolsFor(A.id, { github: true })).toEqual({
      error: expect.stringContaining("bloqueadas"),
    });
    expect(sent).toEqual([]);
  });

  it("the launched session and the general chat read none of the machine's git and gh files", async () => {
    await start();
    const a = await as(A, "admin");
    await addTool(a, "github", "main");
    const home = join(tmp.path, "home");
    mkdirSync(join(home, "gh"), { recursive: true });
    writeFileSync(join(home, "gh", "hosts.yml"), "github.com:\n  oauth_token: the-operators\n");
    writeFileSync(
      join(home, ".gitconfig"),
      '[user]\n\tname = Operator\n[url "https://mirror.example.com/"]\n\tinsteadOf = https://github.com/\n',
    );
    vi.stubEnv("HOME", home);
    vi.stubEnv("GH_CONFIG_DIR", join(home, "gh"));
    vi.stubEnv("GIT_CONFIG_NOSYSTEM", "1");
    forgetMachineSettings();
    try {
      const t = store().sessionTools(A.id) as { env: Record<string, string | undefined> };
      expect(t.env.GH_TOKEN).toBe(TOOL_BODY.github.token);
      expect(t.env.GH_CONFIG_DIR?.startsWith(home)).toBe(true);
      expect(t.env.GH_CONFIG_DIR).not.toBe(join(home, "gh"));
      expect(readdirSync(t.env.GH_CONFIG_DIR as string)).toEqual([]);
      // As the session runs: the hub's environment, then what the hub hands it (general-chat.ts, launch.ts).
      const env = Object.fromEntries(
        Object.entries({ ...process.env, ...t.env }).filter(([, v]) => v !== undefined),
      );
      const settings = execFileSync("git", ["config", "--list"], {
        cwd: tmp.path,
        env,
        encoding: "utf8",
      });
      expect(settings).toContain("user.name=Operator"); // the author is kept: the file was read
      expect(settings).not.toContain("mirror.example.com");
    } finally {
      vi.unstubAllEnvs();
      forgetMachineSettings();
    }
  });

  it("git in that child uses the organization's token, and never the machine's helper or SSH", async () => {
    await start();
    const a = await as(A, "admin");
    await addTool(a, "github", "main");
    const home = join(tmp.path, "home");
    const bin = join(tmp.path, "bin");
    mkdirSync(home);
    mkdirSync(bin);
    const operator = "!printf 'username=op\\npassword=the-operators\\n'";
    // The machine's own: a general helper, and the one `gh auth setup-git` writes by address.
    writeFileSync(
      join(home, ".gitconfig"),
      `[credential]\n\thelper = "${operator}"\n[credential "https://github.com"]\n\thelper = "${operator}"\n`,
    );
    // `gh auth git-credential`, as gh does it: from GH_TOKEN.
    writeFileSync(
      join(bin, "gh"),
      "#!/bin/sh\nprintf 'username=x-access-token\\npassword=%s\\n' \"$GH_TOKEN\"\n",
      { mode: 0o755 },
    );
    const machine = {
      PATH: `${bin}:${process.env.PATH}`,
      HOME: home,
      GIT_CONFIG_NOSYSTEM: "1",
      GH_TOKEN: "the-operators",
    };
    const git = (env: Record<string, string | undefined>, args: string[], input = "") =>
      execFileSync("git", args, {
        env: { ...machine, ...env },
        cwd: tmp.path,
        input,
        encoding: "utf8",
        stdio: ["pipe", "pipe", "ignore"],
      });
    const fill = (env: Record<string, string | undefined>, host = "github.com") =>
      git(env, ["credential", "fill"], `protocol=https\nhost=${host}\n\n`);
    const child = (want: Parameters<ReturnType<typeof store>["toolsFor"]>[1]) =>
      (store().toolsFor(A.id, want) as { env: Record<string, string | undefined> }).env;

    expect(fill({ GIT_TERMINAL_PROMPT: "0" })).toContain("password=the-operators"); // the trap is real
    const env = child({ github: true });
    expect(fill(env)).toContain(`password=${TOOL_BODY.github.token}`);
    expect(() => fill(env, "git.example.com")).toThrow();
    expect(() => fill(child({}))).toThrow(); // not asked for: nobody answers
    // The user in the address is what makes git ask the helper before curl reads the machine's ~/.netrc.
    for (const url of [
      "git@github.com:acme/shop.git",
      "ssh://git@github.com/acme/shop.git",
      "https://github.com/acme/shop.git",
    ]) {
      const to = (e: typeof env) => git(e, ["ls-remote", "--get-url", url]).trim();
      expect(to(env)).toBe("https://x-access-token@github.com/acme/shop.git");
      expect(to(child({}))).toBe("https://github.com/acme/shop.git");
    }
    // Any other host over SSH would be the machine's key: `ssh` is not even run.
    const ran = join(tmp.path, "ssh-ran");
    writeFileSync(join(bin, "ssh"), `#!/bin/sh\ntouch '${ran}'\nexit 1\n`, { mode: 0o755 });
    const remote = ["ls-remote", "git@git.example.com:acme/shop.git"];
    expect(() => git(env, remote)).toThrow();
    expect(existsSync(ran)).toBe(false);
    expect(() => git({}, remote)).toThrow();
    expect(existsSync(ran)).toBe(true);
  });

  it("the operator's accounts stay the operator's: not shown to an organization, and a machine's lease gives nothing else", async () => {
    await start();
    const a = await as(A, "admin");
    await add(a, "main", KEY_A);
    expect((await a.go("/api/hub-accounts")).status).toBe(403);
    const boss = await as(A, "member", "user_boss");
    const pool = await (await boss.go("/api/hub-accounts")).json();
    expect(pool.accounts.map((x: { label: string }) => x.label)).toEqual(["operator-acct"]);
    const { credential } = await (
      await boss.write("/api/hub-accounts/machines", "POST", { name: "m1" })
    ).json();
    const lease = async () => {
      const r = await fetch(`${hub.url}/api/claude-accounts/lease`, {
        method: "POST",
        headers: { authorization: `Bearer ${credential}` },
        body: JSON.stringify({ role: "porter", org: A.id }),
      });
      return [r.status, (await r.json()).label];
    };
    expect(await lease()).toEqual([200, "operator-acct"]);
    expect((await boss.write("/api/hub-accounts/accounts/operator-acct", "DELETE")).status).toBe(
      200,
    );
    expect(await lease()).toEqual([503, undefined]); // never A's instead
  });

  it("a launch runs on the organization's credential, and does not start without one", async () => {
    await start();
    const boss = await as(A, "member", "user_boss");
    const launch = async (name: string) => {
      const r = await boss.write("/api/intake/launch", "POST", {
        name,
        intake: { kind: "framework", site: { prodUrl: "https://shop.example.com" } },
      });
      return [r.status, (await r.json()).error];
    };
    const b = await as(B, "admin");
    await add(b, "of-b", KEY_B); // another organization's does not count
    await addTool(b, "github", "of-b", { token: GH_B });
    expect(await launch("shop")).toEqual([409, expect.stringContaining("API key")]);
    expect(launched).toEqual([]);
    await add(boss, "main", KEY_A);
    // Its clones and its session run `git` and `gh`: without the organization's GitHub, not the machine's.
    expect(await launch("shop")).toEqual([409, expect.stringContaining("GitHub")]);
    expect(launched).toEqual([]);
    await addTool(boss, "github", "main");
    await addTool(boss, "nuvemshop", "main");
    expect(await launch("shop")).toEqual([200, undefined]);
    expect(launched[0]).toMatchObject({
      ANTHROPIC_API_KEY: KEY_A,
      GH_TOKEN: TOOL_BODY.github.token,
      NUVEMSHOP_ADMIN_TOKEN: TOOL_BODY.nuvemshop.token,
      // Present and undefined: unset in the session, never left to the machine's.
      GITHUB_TOKEN: undefined,
      SSH_AUTH_SOCK: undefined,
      VTEX_CMS_TOKEN: "not-granted",
    });
    expect(Object.keys(launched[0] ?? {})).toContain("SSH_AUTH_SOCK");
    expect(JSON.stringify(launched)).not.toContain(GH_B);
  });

  it("the board's PR lookups of each organization's migration ask GitHub as that organization", async () => {
    const bin = join(tmp.path, "fake-bin");
    const seen = join(tmp.path, "gh-seen");
    mkdirSync(bin);
    mkdirSync(seen);
    writeFileSync(
      join(bin, "gh"),
      `#!/bin/sh
env > '${seen}'/"$$"
echo '{}'
`,
      { mode: 0o755 },
    );
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    vi.stubEnv("GH_TOKEN", "gho_RECOGNIZABLE_OF_THE_OPERATOR");
    vi.stubEnv("SSH_AUTH_SOCK", "/tmp/operator-agent");
    for (const [id, n] of [
      ["alpha", 41],
      ["bravo", 42],
    ] as const)
      writeFileSync(
        join(dirs[id], "migration.json"),
        JSON.stringify({
          phase: "fix",
          target: { repo: `acme/${id}` },
          queue: [{ title: "card", pr: String(n) }],
        }),
      );
    await start();
    const [a, b] = [await as(A, "admin"), await as(B, "admin")];
    await addTool(a, "github", "main");
    await addTool(b, "github", "of-b", { token: GH_B });
    const ran = () => readdirSync(seen).map((f) => readFileSync(join(seen, f), "utf8"));
    expect((await a.go("/m/alpha/api/card?name=card")).status).toBe(200);
    expect((await b.go("/m/bravo/api/card?name=card")).status).toBe(200);
    const envs = ran();
    expect(envs).toHaveLength(2); // one lookup each: the assertions below compare something
    const of = (token: string) => envs.filter((e) => e.includes(`GH_TOKEN=${token}\n`));
    expect(of(TOOL_BODY.github.token as string)).toHaveLength(1);
    expect(of(GH_B)).toHaveLength(1);
    for (const e of envs) expect(e).not.toMatch(/OF_THE_OPERATOR|SSH_AUTH_SOCK/);

    // An organization without one: the lookup fails, and no `gh` runs on the machine's login instead.
    rmSync(seen, { recursive: true });
    mkdirSync(seen);
    expect((await b.write("/api/org-accounts/github/accounts/of-b", "DELETE")).status).toBe(200);
    writeFileSync(
      join(dirs.bravo, "migration.json"),
      JSON.stringify({
        phase: "fix",
        target: { repo: "acme/bravo" },
        queue: [{ title: "card", pr: "43" }],
      }),
    );
    expect((await b.go("/m/bravo/api/card?name=card")).status).toBe(200);
    expect(ran()).toEqual([]);
  });

  it("the webhook's poll asks GitHub as the migration's organization, never as the machine", async () => {
    const bin = join(tmp.path, "fake-bin");
    const seen = join(tmp.path, "gh-seen");
    mkdirSync(bin);
    mkdirSync(seen);
    writeFileSync(join(bin, "gh"), `#!/bin/sh\nenv > '${seen}'/"$$"\necho '{}'\n`, { mode: 0o755 });
    vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
    vi.stubEnv("GH_TOKEN", "gho_RECOGNIZABLE_OF_THE_OPERATOR");
    // A clean worktree with a commit no remote has, whose branch has a PR: what makes a poll ask GitHub.
    for (const id of ["alpha", "bravo"] as const) {
      const target = join(tmp.path, "targets", id);
      const wt = join(target, ".parity", "worktrees", "fix-card");
      mkdirSync(target, { recursive: true });
      const g = (...a: string[]) =>
        execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.com", ...a], {
          cwd: target,
        });
      g("init", "-q");
      g("commit", "-q", "--allow-empty", "-m", "work");
      g("worktree", "add", "-q", "-b", "fix-card", wt);
      writeFileSync(
        join(dirs[id], "migration.json"),
        JSON.stringify({
          phase: "fix",
          target: { repo: `acme/${id}`, dir: target },
          gates: { card: { branch: "fix-card", pr: 51 } },
        }),
      );
    }
    const only = (id: "alpha" | "bravo", org: typeof A): Partial<HubOptions> => ({
      migrations: [{ id, dir: dirs[id], orgId: org.id }],
      signIn: { org: org.id, studioUrl: studio.url, admins: ["user_boss"], now: () => clock },
    });
    const ran = () => readdirSync(seen).map((f) => readFileSync(join(seen, f), "utf8"));
    const polled = (id: "alpha" | "bravo") =>
      vi.waitFor(
        () => {
          expect(existsSync(join(tmp.path, `${id}-notified.json`))).toBe(true);
          expect(unpublishedRead(dirs[id]).readAt).not.toBeNull();
        },
        { timeout: 8_000, interval: 50 },
      );
    const polling = (id: "alpha" | "bravo") => ({
      notifyUrl: "https://hooks.example.com/x",
      notifyPost: async () => true,
      notifyFile: join(tmp.path, `${id}-notified.json`),
    });

    // No GitHub credential: the worktree is read, and no `gh` starts.
    await start({ ...only("alpha", A), ...polling("alpha") });
    await polled("alpha");
    expect(unpublishedRead(dirs.alpha).items).toHaveLength(1);
    await hub.close();
    expect(ran()).toEqual([]);

    // Added on a hub without this migration: a page load there would read the worktree first, and the poll would not.
    await start({ ...only("bravo", B), migrations: [{ id: "x", dir: dirs.alpha, orgId: B.id }] });
    await addTool(await as(B, "admin"), "github", "of-b", { token: GH_B });
    await hub.close();
    await start({ ...only("bravo", B), ...polling("bravo") });
    await polled("bravo");
    await vi.waitFor(() => expect(ran().join()).toContain("PATH="), { timeout: 8_000 });
    expect(ran()).toHaveLength(1); // of both polls: a late `gh` of the first one would show here
    expect(ran()[0]).toContain(`GH_TOKEN=${GH_B}\n`);
    expect(ran()[0]).not.toContain("OF_THE_OPERATOR");
    rmSync(seen, { recursive: true }); // it holds the token the checks after each test look for on disk
  });

  it("the general chat runs on it too", async () => {
    const out = join(tmp.path, "child-env");
    const bin = join(tmp.path, "claude");
    writeFileSync(
      bin,
      `#!/bin/sh\nprintf '%s' "$ANTHROPIC_API_KEY" | shasum -a 256 > '${out}'\nenv | grep -c '^CLAUDE_CODE_OAUTH_TOKEN=' >> '${out}'\nprintf '%s' "$GH_TOKEN" | shasum -a 256 >> '${out}'\nenv | grep -c '^SSH_AUTH_SOCK=' >> '${out}'\n`,
      { mode: 0o755 },
    );
    vi.stubEnv("PARITY_CLAUDE_BIN", bin);
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "the-machine's-own-login");
    vi.stubEnv("GH_TOKEN", "gho_RECOGNIZABLE_OF_THE_OPERATOR");
    vi.stubEnv("SSH_AUTH_SOCK", "/tmp/operator-agent");
    await start({
      signIn: { org: A.id, studioUrl: studio.url, admins: ["user_boss"], now: () => clock },
    });
    const boss = await as(A, "member", "user_boss");
    const refused = await boss.write("/api/chat", "POST", { text: "oi" });
    expect([refused.status, (await refused.json()).error]).toEqual([
      409,
      expect.stringContaining("API key"),
    ]);
    expect(existsSync(join(tmp.path, "chat"))).toBe(false);
    await add(boss, "main", KEY_A);
    const noGithub = await boss.write("/api/chat", "POST", { text: "oi" });
    expect([noGithub.status, (await noGithub.json()).error]).toEqual([
      409,
      expect.stringContaining("GitHub"),
    ]);
    expect(existsSync(join(tmp.path, "chat"))).toBe(false);
    await addTool(boss, "github", "main");
    expect((await boss.write("/api/chat", "POST", { text: "oi" })).status).toBe(200);
    await vi.waitFor(() => expect(existsSync(join(tmp.path, "chat", "exit"))).toBe(true));
    const { createHash } = await import("node:crypto");
    const [hash, oauth, gh, ssh] = readFileSync(out, "utf8").trim().split("\n") as string[];
    expect(hash).toContain(createHash("sha256").update(KEY_A).digest("hex"));
    expect(oauth).toBe("0");
    expect(gh).toContain(
      createHash("sha256")
        .update(TOOL_BODY.github.token as string)
        .digest("hex"),
    );
    expect(ssh).toBe("0");
  });

  it("without sign-in nothing changed: the pool, a subscription token, launching with no credential", async () => {
    await start({ signIn: undefined });
    const h = {
      authorization: "Bearer hub-token-1234",
      "x-parity-admin": "admin-token-1234",
      "content-type": "application/json",
    };
    const call = (method: string, path: string, body?: unknown) =>
      fetch(`${hub.url}${path}`, {
        method,
        headers: h,
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const r = await call("POST", "/api/hub-accounts", { label: "sub", token: `${POOL}-2` });
    expect(r.status).toBe(200);
    // Plain, in the pool's own layout: the hooks on this machine read these files.
    expect(readFileSync(join(tmp.path, "accounts", "sub"), "utf8")).toBe(`${POOL}-2\n`);
    rmSync(join(tmp.path, "accounts", "sub"));
    for (const [method, path] of [
      ["GET", ""],
      ["POST", ""],
      ["POST", "/login"],
      ["DELETE", "/accounts/x"],
      ["GET", "/github"],
      ["POST", "/github"],
      ["DELETE", "/github/accounts/x"],
    ] as const)
      expect((await call(method, `/api/org-accounts${path}`)).status, method + path).toBe(404);
    const launch = await call("POST", "/api/intake/launch", {
      name: "shop",
      intake: { kind: "framework", site: { prodUrl: "https://shop.example.com" } },
    });
    expect([launch.status, launched]).toEqual([200, [undefined]]);
    expect(existsSync(join(tmp.path, "accounts", ".orgs"))).toBe(false);
    expect(existsSync(join(tmp.path, "credentials.key"))).toBe(false);
  });
});
