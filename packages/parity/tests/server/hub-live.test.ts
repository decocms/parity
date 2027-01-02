import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { liveReset } from "../../src/hub/component-live.ts";
import { readEvents } from "../../src/hub/data.ts";
import { startHub } from "../../src/server/hub.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const TOKEN = "hub-token";
const ADMIN = "admin-token";

describe("hub: the doors of the live preview", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let dir: string;
  let h: Awaited<ReturnType<typeof startHub>>;
  beforeEach(async () => {
    liveReset();
    tmp = makeTmpDir("hub-live-");
    dir = join(tmp.path, ".parity");
    mkdirSync(dir, { recursive: true });
    // No git remote: a start reaches the branch lookup and says there is none, which proves the gate let it in.
    writeFileSync(
      join(dir, "migration.json"),
      JSON.stringify({ phase: "porting", target: { branch: "parity/migration" } }),
    );
    writeFileSync(
      join(dir, "migration-plan.json"),
      JSON.stringify({
        ...{ url: "https://shop.example.com", timestamp: "2026-01-01T00:00:00.000Z" },
        source: { kind: "live-only", label: "x", dir: null, notes: [] },
        target: { name: "faststore-deco-file" },
        pages: [{ path: "/", kind: "home", status: "code", components: ["AcmeNewsletter"] }],
        components: [
          {
            name: "AcmeNewsletter",
            role: "x",
            scope: "global",
            origin: "both",
            status: "done",
            selector: "#newsletter",
          },
        ],
      }),
    );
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
    liveReset();
    tmp.cleanup();
  });
  const call = (p: string, init: { method?: string; body?: unknown; admin?: string } = {}) =>
    fetch(`${h.url}${p}`, {
      method: init.method ?? "GET",
      headers: {
        authorization: `Bearer ${TOKEN}`,
        "content-type": "application/json",
        ...(init.admin ? { "x-parity-admin": init.admin } : {}),
      },
      body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });

  it("opening, stopping and saying what is wrong are the admin's; reading is for whoever sees the run", async () => {
    const doors = [
      ["/api/live/start", { component: "AcmeNewsletter" }],
      ["/api/live/stop", {}],
      ["/api/live/say", { component: "AcmeNewsletter", verdict: "problem", text: "x" }],
    ] as const;
    expect(doors.length).toBe(3);
    for (const [p, body] of doors) {
      expect((await call(p, { method: "POST", body })).status, p).toBe(403);
      expect((await call(p, { method: "POST", body, admin: "wrong" })).status, p).toBe(403);
    }
    expect(readEvents(dir).filter((e) => e.type.startsWith("component-live"))).toEqual([]);
    const read = await call("/api/live?component=AcmeNewsletter");
    expect(read.status).toBe(200);
    expect(await read.json()).toMatchObject({
      component: { name: "AcmeNewsletter", selector: "#newsletter", pages: ["/"] },
    });
    const started = await call("/api/live/start", {
      method: "POST",
      body: { component: "AcmeNewsletter" },
      admin: ADMIN,
    });
    expect([started.status, (await started.json()).code]).toEqual([409, "no-branch"]);
    // The whole site is asked for by name; a start that lost its component is not one.
    const start = (body: unknown) => call("/api/live/start", { method: "POST", body, admin: ADMIN });
    expect((await (await start({ site: true })).json()).code).toBe("no-branch");
    expect((await start({})).status).toBe(400);
    expect(
      (await call("/api/live/start", { method: "POST", body: { component: "Nope" }, admin: ADMIN }))
        .status,
    ).toBe(404);
  });

  it("a problem said on the live screen reaches the run's inbox as the card's comment would", async () => {
    const r = await call("/api/live/say", {
      method: "POST",
      admin: ADMIN,
      body: {
        component: "AcmeNewsletter",
        verdict: "problem",
        text: "O campo de e-mail não aceita texto",
        width: 390,
        sha: "c".repeat(40),
        page: "/",
      },
    });
    expect(r.status).toBe(200);
    const lines = readFileSync(join(dir, "inbox.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatchObject({
      kind: "comment",
      component: "AcmeNewsletter",
      viewport: "390px",
      from: "owner",
      via: "web",
    });
    expect(readEvents(dir).find((e) => e.type === "component-live-said")).toMatchObject({
      by: "hub admin token",
      verdict: "problem",
    });
  });
});
