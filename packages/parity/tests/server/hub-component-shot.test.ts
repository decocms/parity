import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readEvents } from "../../src/hub/data.ts";
import { startHub } from "../../src/server/hub.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { waitFor } from "../helpers/wait-for.ts";

const TOKEN = "hub-token";
const ADMIN = "admin-token";

describe("hub: a component's pictures", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  let h: Awaited<ReturnType<typeof startHub>>;
  beforeEach(async () => {
    tmp = makeTmpDir("hub-cshot-");
    dir = join(tmp.path, ".parity");
    mkdirSync(join(dir, "hub-shots"), { recursive: true });
    // No migration branch: "Fotografar agora" answers at once and its picture says why there is none.
    writeFileSync(join(dir, "migration.json"), JSON.stringify({ phase: "porting" }));
    writeFileSync(
      join(dir, "migration-plan.json"),
      JSON.stringify({
        ...{ url: "https://shop.example.com", timestamp: "2026-01-01T00:00:00.000Z" },
        ...{
          source: { kind: "live-only", label: "x", dir: null, notes: [] },
          target: { name: "tanstack-deco" },
        },
        pages: [{ path: "/", kind: "home", status: "code", components: ["AcmeHeader"] }],
        components: [
          {
            name: "AcmeHeader",
            role: "x",
            scope: "global",
            origin: "both",
            status: "done",
            selector: "header",
          },
        ],
      }),
    );
    writeFileSync(join(dir, "hub-shots", "c-d-1-1-cand-mobile.jpg"), "jpeg-bytes");
    writeFileSync(join(dir, "hub-shots", "c-d-1-1-cand-mobile.png"), "not ours");
    writeFileSync(join(dir, "hub-shots", "notes.jpg"), "private");
    h = await startHub({
      port: 0,
      token: TOKEN,
      uiDir: "",
      adminToken: ADMIN,
      migrations: [{ id: "alpha", dir }],
      settingsFile: join(tmp.path, "hub-settings.json"),
    });
  });
  afterEach(async () => {
    await h.close();
    tmp.cleanup();
  });
  const call = (
    p: string,
    init: { method?: string; body?: unknown; admin?: string; token?: string | null } = {},
  ) =>
    fetch(`${h.url}${p}`, {
      method: init.method ?? "GET",
      headers: {
        ...(init.token === null ? {} : { authorization: `Bearer ${init.token ?? TOKEN}` }),
        "content-type": "application/json",
        ...(init.admin ? { "x-parity-admin": init.admin } : {}),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });

  it("serves a picture by its name, behind the same gate as every shot", async () => {
    const ok = await call("/hub-shots/c-d-1-1-cand-mobile.jpg");
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toBe("image/jpeg");
    expect(await ok.text()).toBe("jpeg-bytes");
    expect((await call("/hub-shots/c-d-1-1-cand-mobile.jpg", { token: null })).status).toBe(401);
  });

  it("refuses every name outside the pattern", async () => {
    const names = [
      "c-d-1-1-cand-mobile.png",
      "notes.jpg",
      "c-..%2Fmigration.json",
      "..%2Fhub-shots%2Fc-x.jpg",
      "c-a.b.jpg",
      "C-x.jpg",
    ];
    expect(names.length).toBe(6);
    for (const n of names) expect((await call(`/hub-shots/${n}`)).status, n).toBe(404);
  });

  it("takes a picture by hand only with the admin token, of a component the plan has", async () => {
    const body = { component: "AcmeHeader" };
    expect((await call("/api/component-shot", { method: "POST", body })).status).toBe(403);
    expect(
      (await call("/api/component-shot", { method: "POST", body, admin: "wrong" })).status,
    ).toBe(403);
    expect(
      (
        await call("/api/component-shot", {
          method: "POST",
          body: { component: "Nope" },
          admin: ADMIN,
        })
      ).status,
    ).toBe(404);
    expect(readEvents(dir).filter((e) => e.type.startsWith("component-shot"))).toEqual([]);

    const r = await call("/api/component-shot", { method: "POST", body, admin: ADMIN });
    expect(r.status).toBe(202);
    const { id } = await r.json();
    expect(readEvents(dir).find((e) => e.type === "component-shot-start")).toMatchObject({
      id,
      component: "AcmeHeader",
      by: "hub admin token",
    });
    // No branch to photograph: each viewport says so, and the card stops saying it is being taken.
    await waitFor(
      () => readEvents(dir).filter((e) => e.type === "component-shot" && e.id === id).length === 2,
    );
    for (const e of readEvents(dir).filter((x) => x.type === "component-shot"))
      expect(e).toMatchObject({ why: "no-branch", side: "cand" });
    const card = await (await call("/api/card?name=AcmeHeader")).json();
    expect(card).toMatchObject({ shooting: false });
    expect(card.shots).toHaveLength(2);
  });
});
