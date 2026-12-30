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
import { CredentialLocked, credentialBox } from "../../src/server/credential-box.ts";
import { SUBSCRIPTION_REFUSED, createOrgAccounts } from "../../src/server/hub-accounts.ts";
import { type HubOptions, startHub } from "../../src/server/hub.ts";
import { Browser } from "../helpers/browser.ts";
import { fakeStudio } from "../helpers/fake-studio.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const A = { id: "org_a", slug: "acme", name: "Acme" };
const B = { id: "org_b", slug: "store-b", name: "Store B" };
const KEY_A = "sk-ant-api03-RECOGNIZABLE-OF-A-0001";
const KEY_B = "sk-ant-api03-RECOGNIZABLE-OF-B-0002";
const POOL = "sk-ant-oat01-RECOGNIZABLE-OF-OPERATOR";
const ALL_SECRETS = [KEY_A, KEY_B, POOL];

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
        expect(u.origin).toBe("https://api.anthropic.com");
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
      res.writeHead(keyStatus).end(JSON.stringify({ echo: req.headers["x-api-key"] }));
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
    const kinds = /org-accounts\(\?:\\\/\(([a-z|]+)\)/.exec(src)?.[1]?.split("|") ?? [];
    const routes = ["", ...kinds.flatMap((k) => [`/${k}`, `/${k}/ID`])];
    const methods = ["GET", "POST", "PUT", "PATCH", "DELETE"];
    expect(kinds).toEqual(["accounts", "login", "import", "probe"]);
    expect(routes.length * methods.length).toBe(45);

    await start();
    const b = await as(B, "owner");
    expect((await add(b, "of-b", KEY_B)).status).toBe(200);
    const bDir = dirWith("of-b");
    const snapshot = () => files(bDir).map((f) => [f, readFileSync(f, "utf8")]);
    const before = snapshot();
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
      expect(walked).toBe(45);
      if (role === "admin") {
        expect(await ask("DELETE", "/accounts/of-b")).toEqual([
          404,
          '{"error":"conta desconhecida"}',
        ]);
        expect((await ask("POST", "/probe/of-b"))[0]).toBe(404);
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
    for (const k of ["CLAUDE_CODE_OAUTH_TOKEN", "PARITY_CLAUDE_TOKEN_DIR", "PARITY_HUB_URL"])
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
    await add(await as(B, "admin"), "of-b", KEY_B); // another organization's does not count
    expect(await launch("shop")).toEqual([409, expect.stringContaining("API key")]);
    expect(launched).toEqual([]);
    await add(boss, "main", KEY_A);
    expect(await launch("shop")).toEqual([200, undefined]);
    expect(launched[0]?.ANTHROPIC_API_KEY).toBe(KEY_A);
  });

  it("the general chat runs on it too", async () => {
    const out = join(tmp.path, "child-env");
    const bin = join(tmp.path, "claude");
    writeFileSync(
      bin,
      `#!/bin/sh\nprintf '%s' "$ANTHROPIC_API_KEY" | shasum -a 256 > '${out}'\nenv | grep -c '^CLAUDE_CODE_OAUTH_TOKEN=' >> '${out}'\n`,
      { mode: 0o755 },
    );
    vi.stubEnv("PARITY_CLAUDE_BIN", bin);
    vi.stubEnv("CLAUDE_CODE_OAUTH_TOKEN", "the-machine's-own-login");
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
    expect((await boss.write("/api/chat", "POST", { text: "oi" })).status).toBe(200);
    await vi.waitFor(() => expect(existsSync(join(tmp.path, "chat", "exit"))).toBe(true));
    const { createHash } = await import("node:crypto");
    const [hash, oauth] = readFileSync(out, "utf8").trim().split("\n") as [string, string];
    expect(hash).toContain(createHash("sha256").update(KEY_A).digest("hex"));
    expect(oauth).toBe("0");
  });

  it("without sign-in nothing changed: the pool, a subscription token, launching with no credential", async () => {
    await start({ signIn: undefined });
    const h = {
      authorization: "Bearer hub-token-1234",
      "x-parity-admin": "admin-token-1234",
      "content-type": "application/json",
    };
    const call = (method: string, path: string, body?: unknown) =>
      fetch(`${hub.url}${path}`, { method, headers: h, body: body === undefined ? undefined : JSON.stringify(body) });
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
