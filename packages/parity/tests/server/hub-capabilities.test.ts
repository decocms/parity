import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { startHub } from "../../src/server/hub.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const TOKEN = "hub-token";
const ADMIN = "admin-token";
type Item = { kind: string; name: string; capability: string; reason: string; part?: string };

describe("hub: the capabilities editor", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let h: Awaited<ReturnType<typeof startHub>>;
  const dir = (id: string) => join(tmp.path, id, ".parity");
  const file = (id: string) => join(dir(id), "capabilities.json");
  const call = async (method: string, path: string, body?: unknown, admin?: string) => {
    const r = await fetch(`${h.url}${path}`, {
      method,
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...(admin ? { "x-parity-admin": admin } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: r.status, body: await r.json() };
  };
  const names = (items: Item[], kind: string) => items.filter((i) => i.kind === kind).map((i) => i.name);

  beforeEach(async () => {
    tmp = makeTmpDir("hub-capabilities-");
    for (const [id, state] of [["store-a", { siteProfile: "commerce" }], ["store-b", { siteProfile: "content" }], ["store-c", {}]] as const) {
      mkdirSync(dir(id), { recursive: true });
      writeFileSync(join(dir(id), "migration.json"), JSON.stringify(state));
    }
    writeFileSync(join(dir("store-c"), "intake.json"), JSON.stringify({ accounts: { loginTest: "none" } }));
    h = await startHub({ port: 0, token: TOKEN, uiDir: "", adminToken: ADMIN, migrations: ["store-a", "store-b", "store-c"].map((id) => ({ id, dir: dir(id) })) });
  });
  afterEach(async () => {
    await h.close();
    tmp.cleanup();
  });

  it("saving needs the admin token, logs who changed it, and stays in its own migration", async () => {
    const change = { enabled: { perf: false }, reason: "measured by another team" };
    expect((await call("PUT", "/m/store-a/api/capabilities", change)).status).toBe(403);
    expect((await call("PUT", "/m/store-a/api/capabilities", change, "wrong")).status).toBe(403);
    expect(existsSync(file("store-a"))).toBe(false);

    expect((await call("PUT", "/m/store-a/api/capabilities", change, ADMIN)).status).toBe(200);
    const events = readFileSync(join(dir("store-a"), "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
    expect(events.filter((e) => e.type === "capabilities-changed")).toEqual([
      expect.objectContaining({ by: "hub", from: expect.objectContaining({ perf: true }), to: expect.objectContaining({ perf: false, login: true }) }),
    ]);

    const a = (await call("GET", "/m/store-a/api/capabilities")).body;
    const b = (await call("GET", "/m/store-b/api/capabilities")).body;
    const of = (v: { capabilities: Array<{ id: string }> }, id: string) => v.capabilities.find((c) => c.id === id);
    expect(a).toMatchObject({ state: "valid", updatedBy: "hub", siteProfile: "commerce" });
    expect(of(a, "perf")).toMatchObject({ enabled: false, source: "file", reason: "measured by another team" });
    expect(b).toMatchObject({ state: "none", inForce: true, siteProfile: "content" });
    expect(of(b, "perf")).toMatchObject({ enabled: true, source: "default" });
    expect(of(b, "login")).toMatchObject({ enabled: false, source: "default", reason: "siteProfile: content" });
    expect(existsSync(file("store-b"))).toBe(false);
  });

  it("the preview names what stops and what comes back, each with its reason, and writes nothing", async () => {
    const off = (await call("POST", "/m/store-a/api/capabilities/preview", { enabled: { "purchase-journey": false }, reason: "no cart yet" })).body as { stops: Item[]; starts: Item[] };
    expect(names(off.stops, "check")).toEqual(expect.arrayContaining(["purchase-journey-flow", "checkout-panels"]));
    expect(off.stops.find((i) => i.name === "datalayer-diff")?.part).toBe("e-commerce events");
    expect(names(off.stops, "flow")).toContain("checkout");
    expect(names(off.stops, "readiness")).toEqual(["checkout", "purchase-journey"]);
    expect(off.stops.every((i) => i.reason === "no cart yet")).toBe(true);
    expect(off.starts).toEqual([]);

    const on = (await call("POST", "/m/store-b/api/capabilities/preview", { enabled: { catalog: true } })).body as { stops: Item[]; starts: Item[] };
    expect(names(on.starts, "agent")).toEqual(["catalog-migrator"]);
    expect(on.stops).toEqual([]);
    expect(existsSync(file("store-a")) || existsSync(file("store-b"))).toBe(false);
  });

  it("the first save puts ignored defaults in force, and the preview says so", async () => {
    expect((await call("GET", "/m/store-c/api/capabilities")).body).toMatchObject({ state: "none", inForce: false });
    const p = (await call("POST", "/m/store-c/api/capabilities/preview", { enabled: { perf: false }, reason: "later" })).body as { stops: Item[] };
    expect(new Set(p.stops.map((i) => i.capability))).toEqual(new Set(["perf", "login"]));
  });

  it("refuses a malformed change (400) and never stores it", async () => {
    const bad = [{}, { enabled: [] }, { enabled: {} }, { enabled: { perf: "no" } }, { enabled: { checkout: true } }, { enabled: { perf: false } }, { enabled: { perf: false }, reason: 1 }, null];
    for (const body of bad) {
      expect((await call("PUT", "/m/store-a/api/capabilities", body, ADMIN)).status, JSON.stringify(body)).toBe(400);
      expect((await call("POST", "/m/store-a/api/capabilities/preview", body)).status, JSON.stringify(body)).toBe(400);
    }
    expect(existsSync(file("store-a"))).toBe(false);
  });

  it("an invalid file is an error with no states, and is never replaced", async () => {
    writeFileSync(file("store-a"), '{"enabled":{"checkout":true}}');
    const r = (await call("GET", "/m/store-a/api/capabilities")).body;
    expect(r).toMatchObject({ state: "invalid", file: "capabilities.json" });
    expect(r.capabilities).toBeUndefined();
    const change = { enabled: { perf: false }, reason: "x" };
    for (const res of [await call("PUT", "/m/store-a/api/capabilities", change, ADMIN), await call("POST", "/m/store-a/api/capabilities/preview", change)]) {
      expect(res.status).toBe(409);
      expect(res.body.error).toContain("Fix or remove the file first");
      expect(JSON.stringify(res.body)).not.toContain(tmp.path);
    }
    expect(readFileSync(file("store-a"), "utf8")).toBe('{"enabled":{"checkout":true}}');
    const ready = (await call("GET", "/m/store-a/api/readiness")).body;
    expect(ready).toMatchObject({ ready: false, items: [{ id: "capabilities", status: "unknown" }] });
    expect(JSON.stringify(ready)).not.toContain(tmp.path);
  });

  it.each(["intake.json", "migration.json"])("an unreadable %s is never offered for removal: it holds the migration's record", async (name) => {
    writeFileSync(join(dir("store-a"), name), "{ not json");
    expect((await call("GET", "/m/store-a/api/capabilities")).body).toMatchObject({ state: "invalid", file: name });
    const change = { enabled: { perf: false }, reason: "x" };
    for (const res of [await call("PUT", "/m/store-a/api/capabilities", change, ADMIN), await call("POST", "/m/store-a/api/capabilities/preview", change)]) {
      expect(res.status).toBe(409);
      expect(res.body.error).toContain(`${name} is invalid`);
      expect(res.body.error).not.toMatch(/remove|delete/i);
    }
  });

  it("says it can be edited only where its preview and save answer: never through another hub", async () => {
    const central = await startHub({ port: 0, token: TOKEN, uiDir: "", adminToken: ADMIN, migrations: [{ id: "far", url: `${h.url}/m/store-a`, token: TOKEN }, { id: "near", dir: dir("store-b") }] });
    try {
      const read = async (id: string) => (await fetch(`${central.url}/m/${id}/api/capabilities`, { headers: { authorization: `Bearer ${TOKEN}` } })).json();
      expect(await read("near")).toMatchObject({ state: "none", canEdit: true });
      expect(await read("far")).toMatchObject({ state: "none", siteProfile: "commerce", canEdit: false });
      const preview = await fetch(`${central.url}/m/far/api/capabilities/preview`, { method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" }, body: '{"enabled":{"perf":true}}' });
      expect(preview.status).toBe(404);
    } finally {
      await central.close();
    }
  });

  it("go-live lists what is off as excluded with its reason, never among the judged items", async () => {
    const r = (await call("GET", "/m/store-b/api/readiness")).body;
    const excluded = r.excluded.map((x: { id: string }) => x.id);
    expect(excluded).toEqual(["login", "checkout"]);
    expect(r.excluded.every((x: { reason: string }) => x.reason.includes("siteProfile: content"))).toBe(true);
    expect(r.items.length).toBeGreaterThan(5);
    expect(r.items.filter((i: { id: string }) => excluded.includes(i.id))).toEqual([]);
  });
});
