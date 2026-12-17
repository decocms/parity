import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startHub } from "../../src/server/hub.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const TOKEN = "hub-token";
const ADMIN = "admin-token";

describe("hub: the route allow-list editor", () => {
  const setup = async () => {
    const tmp = makeTmpDir("hub-routes-");
    const dir = join(tmp.path, ".parity");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "migration.json"), JSON.stringify({ phase: "porting" }));
    writeFileSync(
      join(dir, "migration-plan.json"),
      JSON.stringify({ pages: [{ path: "/inspira/a" }, { path: "/electrolux" }] }),
    );
    const h = await startHub({ port: 0, token: TOKEN, uiDir: "", adminToken: ADMIN, migrations: [{ id: "alpha", dir }] });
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
      const none = await (await call("GET", "/api/routes")).json();
      expect(none).toMatchObject({ state: "none", canEdit: false });

      const list = { allow: ["/inspira", "/inspira/**"] };
      expect((await call("PUT", "/api/routes", list)).status).toBe(403);
      expect((await call("PUT", "/api/routes", list, "wrong")).status).toBe(403);
      expect(existsSync(join(dir, "routes.json"))).toBe(false);

      const ok = await call("PUT", "/api/routes", list, ADMIN);
      expect(ok.status).toBe(200);
      expect((await ok.json()).preview.plan).toEqual({ in: ["/inspira/a"], out: ["/electrolux"] });
      const ev = readFileSync(join(dir, "events.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      expect(ev.filter((e) => e.type === "routes-changed")).toEqual([
        expect.objectContaining({ by: "hub", from: null, to: { allow: ["/inspira", "/inspira/**"], deny: [] } }),
      ]);

      const read = await (await call("GET", "/api/routes", undefined, ADMIN)).json();
      expect(read).toMatchObject({ state: "valid", canEdit: true, scope: { allow: ["/inspira", "/inspira/**"] } });
    } finally {
      await h.close();
      tmp.cleanup();
    }
  });

  it("refuses an empty or malformed list (400) and never stores it", async () => {
    const { tmp, dir, h, call } = await setup();
    try {
      for (const body of [{ allow: [] }, { allow: ["inspira"] }, { allow: "/x" }, { deny: ["/x"] }]) {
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
      const r = await call("POST", "/api/routes/preview", { allow: ["/electrolux"] });
      expect(r.status).toBe(200);
      expect((await r.json()).preview.plan).toEqual({ in: ["/electrolux"], out: ["/inspira/a"] });
      expect(existsSync(join(dir, "routes.json"))).toBe(false);
    } finally {
      await h.close();
      tmp.cleanup();
    }
  });
});
