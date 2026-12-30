import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startHub } from "../../src/server/hub.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const TOKEN = "hub-token";
const ADMIN = "admin-token";

describe("hub: the run contract (#966 a)", () => {
  // Its own settings file: the default one is the machine's, which may hold an admin token.
  const setup = async (adminToken?: string) => {
    const tmp = makeTmpDir("hub-contract-");
    const dir = join(tmp.path, ".parity");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "migration.json"), JSON.stringify({ phase: "discovery" }));
    writeFileSync(
      join(dir, "intake.json"),
      JSON.stringify({
        site: { prodUrl: "https://www.example.com" },
        source: { codeAccess: "repo", repo: "acme/store" },
        budget: { fixRounds: 3 },
      }),
    );
    const h = await startHub({
      port: 0,
      token: TOKEN,
      uiDir: "",
      adminToken,
      migrations: [{ id: "alpha", dir }],
      settingsFile: join(tmp.path, "hub-settings.json"),
    });
    const call = (method: string, p: string, body?: unknown, admin?: string) =>
      fetch(`${h.url}${p}`, {
        method,
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/json",
          ...(admin ? { "x-parity-admin": admin } : {}),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    const autonomy = () => JSON.parse(readFileSync(join(dir, "migration.json"), "utf8")).autonomy;
    return { tmp, h, call, autonomy };
  };

  it("anyone with the hub token reads it; only the admin token confirms it, once, what was shown", async () => {
    const { tmp, h, call, autonomy } = await setup(ADMIN);
    try {
      const v = await (await call("GET", "/api/contract")).json();
      expect(v).toMatchObject({ state: "unconfirmed", open: [], canConfirm: true });
      expect(v.items.find((i: { item: string }) => i.item === "fix-rounds")).toMatchObject({
        value: 3,
        from: "intake",
      });

      expect((await call("POST", "/api/contract/confirm", { revision: v.revision })).status).toBe(
        403,
      );
      expect(
        (await call("POST", "/api/contract/confirm", { revision: v.revision }, "wrong")).status,
      ).toBe(403);
      expect(
        (await call("POST", "/api/contract/confirm", { revision: "stale" }, ADMIN)).status,
      ).toBe(409);
      expect(autonomy()).toBeUndefined();

      const ok = await call("POST", "/api/contract/confirm", { revision: v.revision }, ADMIN);
      expect(ok.status).toBe(200);
      expect(await ok.json()).toMatchObject({ state: "confirmed", canConfirm: false });
      expect(autonomy()).toMatchObject({
        mode: "autonomous",
        confirmedBy: { who: "hub admin token" },
      });
      expect(
        (await call("POST", "/api/contract/confirm", { revision: v.revision }, ADMIN)).status,
      ).toBe(409);
    } finally {
      await h.close();
      tmp.cleanup();
    }
  });

  it("a hub with no admin token shows it read-only and confirms nothing", async () => {
    const { tmp, h, call, autonomy } = await setup();
    try {
      const v = await (await call("GET", "/api/contract")).json();
      expect(v.canConfirm).toBe(false);
      expect(
        (await call("POST", "/api/contract/confirm", { revision: v.revision }, ADMIN)).status,
      ).toBe(403);
      expect(autonomy()).toBeUndefined();
    } finally {
      await h.close();
      tmp.cleanup();
    }
  });

  it("is read-only through another hub, which forwards no confirmation and no run loop", async () => {
    const { tmp, h, call, autonomy } = await setup(ADMIN);
    const central = await startHub({
      port: 0,
      token: TOKEN,
      uiDir: "",
      adminToken: ADMIN,
      migrations: [{ id: "far", url: `${h.url}/m/alpha`, token: TOKEN }],
      settingsFile: join(tmp.path, "central-settings.json"),
    });
    const far = (p: string, init: RequestInit = {}) =>
      fetch(`${central.url}/m/far${p}`, {
        ...init,
        headers: {
          authorization: `Bearer ${TOKEN}`,
          "content-type": "application/json",
          "x-parity-admin": ADMIN,
        },
      });
    try {
      expect(await (await call("GET", "/api/contract")).json()).toMatchObject({ canConfirm: true });
      const v = await (await far("/api/contract")).json();
      expect(v).toMatchObject({ state: "unconfirmed", canConfirm: false });
      const body = JSON.stringify({ revision: v.revision });
      expect((await far("/api/contract/confirm", { method: "POST", body })).status).toBe(404);
      expect(autonomy()).toBeUndefined();
      // The run loop needs no header: its state is not forwarded at all, so the screen has no button to draw.
      expect((await far("/api/loop/run")).status).toBe(409);
    } finally {
      await central.close();
      await h.close();
      tmp.cleanup();
    }
  });
});
