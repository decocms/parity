import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { startHub } from "../../src/server/hub.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const TOKEN = "hub-token";

describe("hub: the plan as the board's cards (#908)", () => {
  it("GET /api/loop/run?view=board lists the plan; without it the run loop's view is unchanged", async () => {
    const tmp = makeTmpDir("hub-plan-board-");
    const dir = join(tmp.path, ".parity");
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, "migration.json"),
      JSON.stringify({
        phase: "porting",
        autonomy: { mode: "autonomous", confirmedAt: "2027-01-01T00:00:00Z" },
      }),
    );
    writeFileSync(
      join(dir, "migration-plan.json"),
      JSON.stringify({
        url: "https://www.example.com",
        timestamp: "2027-01-01T00:00:00.000Z",
        source: { kind: "live-only", label: "Live only", dir: null },
        target: { name: "faststore-v4" },
        pages: [{ path: "/", kind: "home", status: "pending", components: ["Hero"] }],
        components: [
          { name: "Header", role: "header", scope: "global", status: "pending" },
          { name: "Hero", role: "hero", scope: "page", status: "pending" },
        ],
      }),
    );
    writeFileSync(join(dir, "events.jsonl"), "");
    const h = await startHub({
      port: 0,
      token: TOKEN,
      uiDir: "",
      migrations: [{ id: "alpha", dir }],
      settingsFile: join(tmp.path, "hub-settings.json"),
    });
    const get = (p: string) =>
      fetch(`${h.url}/m/alpha${p}`, { headers: { authorization: `Bearer ${TOKEN}` } });
    try {
      const r = await get("/api/loop/run?view=board");
      expect(r.status).toBe(200);
      const b = await r.json();
      const ids = b.cards.map((c: { id: string }) => c.id);
      expect(ids.length).toBeGreaterThan(8);
      expect(ids).toEqual(
        expect.arrayContaining([
          "component:Header",
          "component:Hero",
          "page:/:measure",
          "page:/:qa",
          "step:go-live",
        ]),
      );
      expect(ids.indexOf("component:Header")).toBeLessThan(ids.indexOf("component:Hero"));
      expect(b.porting).toMatchObject({ done: 0, total: 2 });
      expect(await (await get("/api/loop/run")).json()).toMatchObject({
        state: "idle",
        inHub: false,
      });
    } finally {
      await h.close();
      tmp.cleanup();
    }
  });
});
