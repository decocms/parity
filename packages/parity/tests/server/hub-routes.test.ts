import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startHub } from "../../src/server/hub.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const TOKEN = "hub-token";
const ADMIN = "admin-token";

describe("hub: the route allow-list editor", () => {
  // Its own settings file: the default one is the machine's, which may hold an admin token.
  const setup = async (adminToken: string | null = ADMIN) => {
    const tmp = makeTmpDir("hub-routes-");
    const dir = join(tmp.path, ".parity");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "migration.json"), JSON.stringify({ phase: "porting" }));
    writeFileSync(
      join(dir, "migration-plan.json"),
      JSON.stringify({ pages: [{ path: "/lookbook/a" }, { path: "/brand-x" }] }),
    );
    const h = await startHub({ port: 0, token: TOKEN, uiDir: "", adminToken: adminToken ?? undefined, migrations: [{ id: "alpha", dir }], settingsFile: join(tmp.path, "hub-settings.json") });
    const call = (method: string, p: string, body?: unknown, admin?: string) =>
      fetch(`${h.url}${p}`, {
        method,
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...(admin ? { "x-parity-admin": admin } : {}) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    return { tmp, dir, h, call };
  };

  it("absent file reads as state none; saving needs the admin token and logs routes-changed", async () => {
    const { tmp, dir, h, call } = await setup();
    try {
      // The page reads without the admin token (it sends it only with the save): the editor must open anyway.
      const none = await (await call("GET", "/api/routes")).json();
      expect(none).toMatchObject({ state: "none", canEdit: true });

      const list = { allow: ["/lookbook", "/lookbook/**"] };
      expect((await call("PUT", "/api/routes", list)).status).toBe(403);
      expect((await call("PUT", "/api/routes", list, "wrong")).status).toBe(403);
      expect(existsSync(join(dir, "routes.json"))).toBe(false);

      const ok = await call("PUT", "/api/routes", list, ADMIN);
      expect(ok.status).toBe(200);
      expect((await ok.json()).preview.plan).toEqual({ in: ["/lookbook/a"], out: ["/brand-x"] });
      const ev = readFileSync(join(dir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(ev.filter((e) => e.type === "routes-changed")).toEqual([
        expect.objectContaining({ by: "hub", from: null, to: { allow: ["/lookbook", "/lookbook/**"], deny: [] } }),
      ]);

      const read = await (await call("GET", "/api/routes")).json();
      expect(read).toMatchObject({ state: "valid", canEdit: true, scope: { allow: ["/lookbook", "/lookbook/**"] } });
    } finally {
      await h.close();
      tmp.cleanup();
    }
  });

  it("refuses an empty or malformed list (400) and never stores it", async () => {
    const { tmp, dir, h, call } = await setup();
    try {
      for (const body of [{ allow: [] }, { allow: ["lookbook"] }, { allow: "/x" }, { deny: ["/x"] }]) {
        expect((await call("PUT", "/api/routes", body, ADMIN)).status, JSON.stringify(body)).toBe(400);
      }
      expect(existsSync(join(dir, "routes.json"))).toBe(false);
    } finally {
      await h.close();
      tmp.cleanup();
    }
  });

  it("a corrupt file is reported as invalid, never as none", async () => {
    const { tmp, dir, h, call } = await setup();
    try {
      writeFileSync(join(dir, "routes.json"), '{"allow":[]}');
      const r = await (await call("GET", "/api/routes")).json();
      expect(r.state).toBe("invalid");
      expect(r.reason).toBeTruthy();
    } finally {
      await h.close();
      tmp.cleanup();
    }
  });

  it("preview of a draft needs only the hub token and writes nothing", async () => {
    const { tmp, dir, h, call } = await setup();
    try {
      const r = await call("POST", "/api/routes/preview", { allow: ["/brand-x"] });
      expect(r.status).toBe(200);
      expect((await r.json()).preview.plan).toEqual({ in: ["/brand-x"], out: ["/lookbook/a"] });
      expect(existsSync(join(dir, "routes.json"))).toBe(false);
    } finally {
      await h.close();
      tmp.cleanup();
    }
  });

  it("is read-only on a hub with no admin token: nothing there could take the save", async () => {
    const { tmp, dir, h, call } = await setup(null);
    try {
      expect(await (await call("GET", "/api/routes")).json()).toMatchObject({ state: "none", canEdit: false });
      expect((await call("PUT", "/api/routes", { allow: ["/x"] }, ADMIN)).status).toBe(403);
      expect(existsSync(join(dir, "routes.json"))).toBe(false);
    } finally {
      await h.close();
      tmp.cleanup();
    }
  });

  it("is read-only through another hub, which forwards no change, and editable on its own", async () => {
    const { tmp, dir, h, call } = await setup();
    const central = await startHub({ port: 0, token: TOKEN, uiDir: "", adminToken: ADMIN, migrations: [{ id: "far", url: `${h.url}/m/alpha`, token: TOKEN }] });
    try {
      expect(await (await call("GET", "/m/alpha/api/routes")).json()).toMatchObject({ canEdit: true });
      const far = await fetch(`${central.url}/m/far/api/routes`, { headers: { authorization: `Bearer ${TOKEN}` } });
      expect(await far.json()).toMatchObject({ state: "none", canEdit: false });
      const save = await fetch(`${central.url}/m/far/api/routes`, {
        method: "PUT",
        headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", "x-parity-admin": ADMIN },
        body: JSON.stringify({ allow: ["/x"] }),
      });
      expect(save.status).toBe(404);
      expect(existsSync(join(dir, "routes.json"))).toBe(false);
    } finally {
      await central.close();
      await h.close();
      tmp.cleanup();
    }
  });
});
