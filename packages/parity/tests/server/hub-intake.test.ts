import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { LaunchOptions } from "../../src/intake/launch.ts";
import { fleetDirectoryFromEnv, webDirectory } from "../../src/intake/site-directory.ts";
import { startHub } from "../../src/server/hub.ts";
import { runRunLoop } from "../../src/hub/run-loop.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

// A launch that starts the run starts no real loop here: one that runs until the hub stops it.
vi.mock("../../src/hub/run-loop.ts", async (original) => ({
  ...(await original<typeof import("../../src/hub/run-loop.ts")>()),
  runRunLoop: vi.fn((o: { signal: AbortSignal }) => new Promise((done) => o.signal.addEventListener("abort", () => done({ end: "paused", why: "stopped", reason: "stopped", questions: [], decisions: [], runId: "r" })))),
}));
vi.mock("../../src/commands/loop-page.ts", async (original) => ({
  ...(await original<typeof import("../../src/commands/loop-page.ts")>()),
  runPageLoopIn: vi.fn(() => new Promise(() => {})),
}));

const TOKEN = "hub-token";
const ADMIN = "admin-token";
const intake = { site: { prodUrl: "https://shop.example.com", brand: "Shop Example" }, kind: "framework" };

describe("hub: the new-migration wizard backend", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let a: string;
  let h: Awaited<ReturnType<typeof startHub>>;
  let launched: LaunchOptions[];
  const auth = { authorization: `Bearer ${TOKEN}` };
  const call = (p: string, init: { method?: string; admin?: string; body?: unknown } = {}) =>
    fetch(`${h.url}${p}`, {
      method: init.method ?? (init.body ? "POST" : "GET"),
      headers: { ...auth, "content-type": "application/json", ...(init.admin ? { "x-parity-admin": init.admin } : {}) },
      body: init.body ? JSON.stringify(init.body) : undefined,
    });

  const start = async (extra: Record<string, unknown> = {}) => {
    h = await startHub({
      port: 0,
      token: TOKEN,
      uiDir: "",
      migrations: [{ id: "alpha", dir: a }, { id: "bravo", dir: a }],
      draftsDir: join(tmp.path, "drafts"),
      launchRoot: join(tmp.path, "launch"),
      configPath: join(tmp.path, "hub.json"),
      directories: [{ provider: "fleet", search: async (q) => (q.startsWith("sh") ? [{ provider: "fleet", site: "shop-example", host: "shop.example.com" }] : []) }],
      launcher: async (o) => {
        launched.push(o);
        const targetDir = join(tmp.path, "launch", "shop-example", "target");
        mkdirSync(join(targetDir, ".parity"), { recursive: true });
        writeFileSync(join(targetDir, ".parity", "migration.json"), JSON.stringify({ phase: "discovery" }));
        writeFileSync(join(targetDir, ".parity", "intake.json"), JSON.stringify(o.intake));
        return { plan: { slug: "shop-example", dir: "", session: "migration-shop-example", sourceDir: "", targetDir, intake: o.intake as never, steps: [] }, migrate: o.conductor === "hub" ? "hub" : "sent" };
      },
      ...extra,
    });
  };
  beforeEach(() => {
    tmp = makeTmpDir("hub-intake-");
    a = join(tmp.path, "a", ".parity");
    mkdirSync(a, { recursive: true });
    launched = [];
  });
  afterEach(async () => {
    vi.unstubAllEnvs();
    await h?.close();
    tmp.cleanup();
  });

  it("every wizard route needs the hub token", async () => {
    await start({ adminToken: ADMIN });
    for (const p of ["/api/intake/schema", "/api/intake/targets", "/api/intake/capabilities", "/api/intake/sites?q=sh"]) {
      expect((await fetch(`${h.url}${p}`)).status, p).toBe(401);
    }
    expect((await fetch(`${h.url}/api/intake/launch`, { method: "POST", headers: { "x-parity-admin": ADMIN, "content-type": "application/json" }, body: JSON.stringify({ intake }) })).status).toBe(401);
  });

  it("serves the schema, targets, validation, detection input checks and the site search", async () => {
    await start();
    expect((await (await call("/api/intake/schema")).json()).type).toBe("object");
    const targets = await (await call("/api/intake/targets")).json();
    expect(targets.length).toBeGreaterThan(1); // a floor
    expect(targets[0]).toHaveProperty("platformLogin");
    expect(await (await call("/api/intake/validate", { body: { site: { prodUrl: "not a url" } } })).json()).toMatchObject({ ok: false });
    expect((await call("/api/intake/detect?url=file:///etc/passwd")).status).toBe(400);
    const sites = await (await call("/api/intake/sites?q=shop")).json();
    expect(sites.entries[0]).toMatchObject({ provider: "fleet", site: "shop-example" });
    const typed = await (await call("/api/intake/sites?q=https://www.acme.com.br/x")).json();
    expect(typed.entries[0]).toMatchObject({ provider: "web", host: "www.acme.com.br" });
  });

  it("gaps say what discovery will still ask", async () => {
    await start();
    const r = await (await call("/api/intake/gaps", { body: { intake } })).json();
    expect(r.gaps.sendContract).toBe(true);
    expect(r.gaps.ask.length).toBeGreaterThan(0);
    expect((await call("/api/intake/gaps", { body: { intake: { site: {} } } })).status).toBe(400);
  });

  it("a draft is written under the drafts directory only, whatever it is named", async () => {
    await start();
    const r = await (await call("/api/intake/draft", { body: { intake, name: "../../../etc/evil" } })).json();
    expect(r.path.startsWith(join(tmp.path, "drafts"))).toBe(true);
    expect(readdirSync(join(tmp.path, "drafts"))).toEqual(["etc-evil.intake.json"]);
    expect(JSON.parse(readFileSync(r.path, "utf8")).site.prodUrl).toBe("https://shop.example.com");
    expect((await call("/api/intake/draft", { body: { intake: { site: {} } } })).status).toBe(400);
    expect(readdirSync(join(tmp.path, "drafts"))).toHaveLength(1); // the invalid one wrote nothing
  });

  describe("launching is privileged", () => {
    it("is off without an admin token, and says how to turn it on", async () => {
      await start();
      expect((await (await call("/api/intake/capabilities")).json()).launch).toBe(false);
      const r = await call("/api/intake/launch", { body: { intake }, admin: ADMIN });
      expect(r.status).toBe(403);
      expect((await r.json()).error).toContain("--admin-token");
      expect(launched).toEqual([]);
    });
    it("the hub token alone, a wrong admin token or none cannot launch", async () => {
      await start({ adminToken: ADMIN });
      expect((await call("/api/intake/capabilities").then((r) => r.json())).launch).toBe(true);
      for (const admin of [undefined, "nope", TOKEN]) {
        expect((await call("/api/intake/launch", { body: { intake }, admin })).status, String(admin)).toBe(403);
      }
      expect(launched).toEqual([]);
    });
    it("refuses to start when the admin token is the hub token", async () => {
      await expect(startHub({ port: 0, token: TOKEN, adminToken: TOKEN, uiDir: "", dir: a })).rejects.toThrow(/differ/);
    });
    it("with the admin token it launches, the migration joins the home and survives in the config", async () => {
      await start({ adminToken: ADMIN });
      const r = await call("/api/intake/launch", { body: { intake, confirmAs: "Jonas" }, admin: ADMIN });
      expect(r.status).toBe(200);
      // Without sign-in the hub conducts it too (#907): no terminal session is named.
      const body = await r.json();
      expect(body).toMatchObject({ id: "shop-example", conductor: "hub" });
      expect(body.session).toBeUndefined();
      expect(launched[0]).toMatchObject({ conductor: "hub", confirmAs: "Jonas", root: join(tmp.path, "launch") });
      const ids = (await (await call("/api/migrations")).json()).map((c: { id: string }) => c.id);
      expect(ids).toContain("shop-example");
      expect((await call("/m/shop-example/api/hub")).status).toBe(200);
      expect(JSON.parse(readFileSync(join(tmp.path, "hub.json"), "utf8"))[0]).toMatchObject({ id: "shop-example" });
    });
    it("the plugin conducts it only when the launch asks for it by name", async () => {
      await start({ adminToken: ADMIN });
      const r = await call("/api/intake/launch", { body: { intake, conductor: "plugin" }, admin: ADMIN });
      expect(await r.json()).toMatchObject({ conductor: "plugin", session: "migration-shop-example", migrate: "sent" });
      await call("/api/intake/launch", { body: { intake, conductor: "tmux" }, admin: ADMIN });
      expect(launched.map((o) => o.conductor)).toEqual(["plugin", "hub"]);
    });
    it("an invalid intake or a launcher failure launches nothing and registers nothing", async () => {
      await start({ adminToken: ADMIN });
      expect((await call("/api/intake/launch", { body: { intake: { site: {} } }, admin: ADMIN })).status).toBe(400);
      await h.close();
      await start({ adminToken: ADMIN, launcher: async () => { throw new Error("tmux session migration-x already exists"); } });
      const r = await call("/api/intake/launch", { body: { intake }, admin: ADMIN });
      expect(r.status).toBe(409);
      expect((await r.json()).error).toContain("already exists");
      expect(existsSync(join(tmp.path, "hub.json"))).toBe(false);
    });
    it("start: true without sign-in: launched, confirmed by the admin token whatever the body names, and the run started", async () => {
      vi.stubEnv("PARITY_WORKER", "");
      await start({ adminToken: ADMIN });
      // The machine's own logins are invisible to the hub: nothing is claimed about them.
      expect((await (await call("/api/intake/capabilities")).json()).blocked).toBeUndefined();
      const store = { ...intake, kind: "storefront-replatform", source: { codeAccess: "none" }, target: { id: "faststore-v4" } };
      const r = await call("/api/intake/launch", { body: { intake: store, start: true, confirmAs: "someone else" }, admin: ADMIN });
      expect(await r.json()).toMatchObject({ id: "shop-example", conductor: "hub", started: true });
      expect(launched[0]).toMatchObject({ conductor: "hub", confirmAs: "hub admin token" });
      const dir = join(tmp.path, "launch", "shop-example", "target", ".parity");
      expect(JSON.parse(readFileSync(join(dir, "migration.json"), "utf8")).autonomy).toMatchObject({ mode: "autonomous", confirmedBy: { who: "hub admin token" } });
      expect(vi.mocked(runRunLoop).mock.calls.at(-1)?.[0]).toMatchObject({ dir });
      // The run it started is the one the overview reads, without a restart.
      expect(await (await call("/m/shop-example/api/loop/run")).json()).toMatchObject({ inHub: true });
    });
    it("a launched migration has the hub's machine price without a restart, as one read from hub.json", async () => {
      vi.stubEnv("PARITY_MACHINE_PRICES", "");
      await start({ adminToken: ADMIN, machinePrices: '{"local":{"usdPerHour":1}}' });
      await call("/api/intake/launch", { body: { intake }, admin: ADMIN });
      writeFileSync(
        join(tmp.path, "launch", "shop-example", "target", ".parity", "events.jsonl"),
        `${JSON.stringify({ ts: "2026-01-01T01:00:00Z", type: "span", kind: "task", ms: 3_600_000, workerKind: "local" })}\n`,
      );
      expect((await (await call("/m/shop-example/api/cost")).json()).total.machine).toMatchObject({ price: "set", usd: 1 });
    });
    it("start: true whose contract cannot be confirmed: the migration exists, nothing runs, and the answer says why", async () => {
      await start({ adminToken: ADMIN });
      const calls = vi.mocked(runRunLoop).mock.calls.length;
      // No word about the source code: the one item no default may stand for.
      const r = await call("/api/intake/launch", { body: { intake, start: true }, admin: ADMIN });
      expect(r.status).toBe(200);
      expect(await r.json()).toMatchObject({ id: "shop-example", started: false, step: "contract", error: expect.stringContaining("source") });
      expect(vi.mocked(runRunLoop).mock.calls.length).toBe(calls);
      expect((await call("/m/shop-example/api/hub")).status).toBe(200);
    });
    it("start: true with the plugin asked by name: its session is the start, and one that never took the command says what to do", async () => {
      await start({ adminToken: ADMIN });
      const sent = await (await call("/api/intake/launch", { body: { intake, start: true, conductor: "plugin" }, admin: ADMIN })).json();
      expect(sent).toMatchObject({ conductor: "plugin", started: true });
      expect(launched[0]?.confirmAs).toBe("hub admin token");
      await h.close();
      await start({
        adminToken: ADMIN,
        launcher: async (o: LaunchOptions) => {
          const targetDir = join(tmp.path, "launch", "shop-example", "target");
          mkdirSync(join(targetDir, ".parity"), { recursive: true });
          return { plan: { slug: "shop-example", dir: "", session: "migration-shop-example", sourceDir: "", targetDir, intake: o.intake as never, steps: [] }, migrate: "pane-not-idle" };
        },
      });
      const idle = await call("/api/intake/launch", { body: { intake, start: true, conductor: "plugin" }, admin: ADMIN });
      expect(await idle.json()).toMatchObject({ id: "shop-example", started: false, step: "run", error: expect.stringContaining("migration-shop-example") });
    });
    it("without start, the launch is as it was: the body's name, no confirmation, no run", async () => {
      await start({ adminToken: ADMIN });
      const calls = vi.mocked(runRunLoop).mock.calls.length;
      const plain = await (await call("/api/intake/launch", { body: { intake, confirmAs: "Jonas" }, admin: ADMIN })).json();
      expect(plain.started).toBeUndefined();
      expect(launched[0]?.confirmAs).toBe("Jonas");
      expect(vi.mocked(runRunLoop).mock.calls.length).toBe(calls);
    });
  });
});

describe("site directories", () => {
  const html = (t: string) => `<html><head><title>${t}</title></head></html>`;
  it("web: probes the brand's domains, offers hits as guesses with their title, and nothing for a URL", async () => {
    const f = vi.fn(async (u: string | URL | Request) => {
      const url = String(u);
      return url.includes(".com.br")
        ? ({ ok: true, url, text: async () => html("Shop Example | Official store") } as Response)
        : ({ ok: false, url, text: async () => "" } as Response);
    });
    const dir = webDirectory(f as never);
    const out = await dir.search("Shop Example");
    expect(out).toEqual([{ provider: "web", brand: "Shop Example", host: "www.shopexample.com.br", title: "Shop Example | Official store", guess: true }]);
    expect(await dir.search("https://x.com")).toEqual([]);
    expect(await dir.search("a")).toEqual([]);
    expect(f).toHaveBeenCalledTimes(2); // the URL and the 1-char brand made no request
  });
  it("web: a host that does not answer is simply absent", async () => {
    const f = vi.fn(async () => { throw new Error("ENOTFOUND"); });
    expect(await webDirectory(f as never).search("nobody")).toEqual([]);
  });
  it("fleet: disabled without credentials, filtered by the query with them", async () => {
    expect(fleetDirectoryFromEnv({})).toBeNull();
    expect(fleetDirectoryFromEnv({ PARITY_FLEET_URL: "https://cp.example" })).toBeNull();
    const f = vi.fn(async () => ({ ok: true, json: async () => ({ result: { content: [{ text: JSON.stringify([{ name: "shop-example", domains: ["shop.example.com"], org: "acme" }, { name: "other", domains: ["o.example.com"] }]) }] } }) }) as Response);
    const dir = fleetDirectoryFromEnv({ PARITY_FLEET_URL: "https://cp.example", PARITY_FLEET_TOKEN: "t" }, f as never);
    expect(await dir?.search("shop")).toEqual([{ provider: "fleet", site: "shop-example", host: "shop.example.com", org: "acme" }]);
    const call = (f.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect((call.headers as Record<string, string>).authorization).toBe("Bearer t");
  });
});

describe("hub: raising the round budget", () => {
  it("needs the admin token: the hub token alone is refused, and nothing is written", async () => {
    const tmp = makeTmpDir("hub-budget-");
    const dir = join(tmp.path, ".parity");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "migration.json"), JSON.stringify({ budget: { fixRounds: 10, used: 10 } }));
    const h = await startHub({ port: 0, token: TOKEN, uiDir: "", adminToken: ADMIN, migrations: [{ id: "alpha", dir }] });
    const post = (admin?: string, body: unknown = { fixRounds: 14, reason: "r" }) =>
      fetch(`${h.url}/api/budget`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...(admin ? { "x-parity-admin": admin } : {}) },
        body: JSON.stringify(body),
      });
    try {
      expect((await post()).status).toBe(403);
      expect((await post("wrong")).status).toBe(403);
      expect(existsSync(join(dir, "inbox.jsonl"))).toBe(false);
      expect((await post(ADMIN, { fixRounds: 10 })).status).toBe(400);
      const ok = await post(ADMIN);
      expect(ok.status).toBe(200);
      expect(JSON.parse(readFileSync(join(dir, "inbox.jsonl"), "utf8").trim())).toMatchObject({ kind: "budget", fixRounds: 14 });
      const overview = await (await fetch(`${h.url}/api/readiness`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
      expect(overview.ready).toBe(false);
    } finally {
      await h.close();
      tmp.cleanup();
    }
  });
});

describe("hub: deciding a store's app (#1067)", () => {
  it("is the owner's: 403 without the admin token, a reason to leave out, and kept beside the rest of the state", async () => {
    const tmp = makeTmpDir("hub-apps-");
    const dir = join(tmp.path, ".parity");
    mkdirSync(dir, { recursive: true });
    const file = join(dir, "migration.json");
    writeFileSync(file, JSON.stringify({ round: 3 }));
    const footer = { vendor: "acme", name: "footer", major: 1, origin: "own", sections: [], pages: ["/"], evidence: [] };
    writeFileSync(join(dir, "inventory.json"), JSON.stringify({ sections: [], templates: [], apps: [footer], appsRead: { state: "read" } }));
    const h = await startHub({ port: 0, token: TOKEN, uiDir: "", adminToken: ADMIN, migrations: [{ id: "alpha", dir }] });
    const post = (body: unknown, admin?: string) =>
      fetch(`${h.url}/api/inventory/app`, {
        method: "POST",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...(admin ? { "x-parity-admin": admin } : {}) },
        body: JSON.stringify(body),
      });
    const out = { app: "acme.footer@1.x", decision: "leave-out" };
    try {
      expect((await post({ ...out, reason: "r" })).status).toBe(403);
      expect((await post(out, ADMIN)).status).toBe(400);
      expect((await post({ ...out, app: "acme.gone@1.x", reason: "r" }, ADMIN)).status).toBe(400);
      expect(JSON.parse(readFileSync(file, "utf8"))).toEqual({ round: 3 });
      expect((await post({ ...out, reason: "retired" }, ADMIN)).status).toBe(200);
      expect(JSON.parse(readFileSync(file, "utf8"))).toMatchObject({ round: 3, decisions: [{ ...out, why: "retired", delegated: false, by: "hub" }] });
    } finally {
      await h.close();
      tmp.cleanup();
    }
  });
});
