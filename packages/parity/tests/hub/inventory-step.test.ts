import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { storeInventoryCommand } from "../../src/commands/store-inventory.ts";
import { readJsonl } from "../../src/hub/data.ts";
import { inventoryView, runInventory } from "../../src/hub/inventory-step.ts";
import type { Inventory } from "../../src/migrate/inventory.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

let tmp: ReturnType<typeof makeTmpDir>;
afterEach(() => tmp?.cleanup());

const CONFIRMED = { mode: "autonomous", confirmedAt: "2026-12-01T00:00:00.000Z" };
function migration(state: object, intake?: object) {
  tmp = makeTmpDir();
  const dir = join(tmp.path, ".parity");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "migration.json"), JSON.stringify({ autonomy: CONFIRMED, ...state }));
  if (intake) writeFileSync(join(dir, "intake.json"), JSON.stringify(intake));
  return dir;
}
const inv = (over: Partial<Inventory> = {}): Inventory =>
  ({
    version: 1,
    prod: "https://acme.example.com",
    startedAt: "x",
    finishedAt: "y",
    platform: null,
    status: "complete",
    bounds: {},
    sitemaps: { found: 1, read: 1, failed: [], urls: 3 },
    kinds: {},
    outOfScope: 0,
    routesTotal: 3,
    routes: [],
    templates: [
      {
        id: "home-1",
        kind: "home",
        sections: ["header"],
        viewportOnly: [],
        count: 1,
        examples: ["/"],
        members: ["/"],
        of: { routes: 1, read: 1 },
      },
    ],
    sections: [{ id: "header", templates: ["home-1"], repeats: 1 }],
    attention: [],
    apps: [],
    ...over,
  }) as Inventory;
const ends = (dir: string) =>
  readJsonl(join(dir, "events.jsonl")).filter((e) => e.type === "inventory-end");

describe("the hub's inventory step", () => {
  it("reads the launch's production URL, writes inventory.json and ends complete", async () => {
    const dir = migration({}, { site: { prodUrl: "https://acme.example.com" } });
    const asked: string[] = [];
    const out = await runInventory(
      { dir },
      {
        crawl: async (o) => {
          asked.push(o.prod);
          return { ok: true, inventory: inv() };
        },
      },
    );
    expect(asked).toEqual(["https://acme.example.com"]);
    expect(out).toMatchObject({ status: "complete", routes: 3, templates: 1 });
    expect(JSON.parse(readFileSync(join(dir, "inventory.json"), "utf8")).prod).toBe(
      "https://acme.example.com",
    );
    expect(ends(dir)).toMatchObject([{ status: "complete" }]);
  });

  it("apps nothing classifies end in ONE question for the store, named in the step's end (#1067)", async () => {
    const dir = migration(
      { autonomy: { ...CONFIRMED, decisions: "owner" } },
      {
        site: { prodUrl: "https://acme.example.com" },
      },
    );
    const app = (vendor: string, name: string) => ({
      vendor,
      name,
      major: 1,
      origin: "third-party" as const,
      sections: ["header"],
      templates: ["home-1"],
      decision: null,
    });
    const crawl = async () => ({
      ok: true as const,
      inventory: inv({
        apps: [app("chatco", "chat"), app("quizco", "quiz")],
        appsRead: { state: "read" },
      }),
    });
    const out = await runInventory({ dir }, { crawl });
    expect(out).toMatchObject({ status: "complete", apps: { asked: "q-inventory-apps-1" } });
    const questions = readJsonl(join(dir, "questions.jsonl"));
    expect(questions.length).toBe(1);
    expect(questions[0]?.question).toContain("chatco.chat@1.x, quizco.quiz@1.x");
    // Run again: the open question stands, no second one.
    expect(await runInventory({ dir }, { crawl })).toMatchObject({
      apps: { open: "q-inventory-apps-1" },
    });
    expect(readJsonl(join(dir, "questions.jsonl")).length).toBe(1);
  });

  it("a partial one says the bound and what it left", async () => {
    const dir = migration({ source: { prodUrl: "https://acme.example.com" } });
    const out = await runInventory(
      { dir },
      {
        crawl: async () => ({
          ok: true,
          inventory: inv({
            status: "partial",
            partial: { reason: "the time bound (600s)", left: 12 },
          }),
        }),
      },
    );
    expect(out).toMatchObject({ status: "partial", left: 12 });
    expect(out.reason).toContain("the time bound (600s) stopped it with 12 requests left");
  });

  it("nothing read fails with the reason and keeps the last good inventory", async () => {
    const dir = migration({ source: { prodUrl: "https://acme.example.com" } });
    writeFileSync(join(dir, "inventory.json"), JSON.stringify(inv()));
    const out = await runInventory(
      { dir },
      { crawl: async () => ({ ok: false, error: "no route could be read" }) },
    );
    expect(out).toEqual({ status: "failed", reason: "no route could be read" });
    expect(JSON.parse(readFileSync(join(dir, "inventory.json"), "utf8")).templates).toHaveLength(1);
  });

  it("no production: a design is skipped, anything else fails; an unconfirmed contract never starts it", async () => {
    let dir = migration({}, { source: { design: { file: "x.fig" } } });
    const crawl = async () => {
      throw new Error("must not crawl");
    };
    expect((await runInventory({ dir }, { crawl })).status).toBe("skipped");
    tmp.cleanup();
    dir = migration({});
    expect(await runInventory({ dir }, { crawl })).toMatchObject({
      status: "failed",
      reason: expect.stringContaining("no production URL"),
    });
    tmp.cleanup();
    dir = migration({ autonomy: {}, source: { prodUrl: "https://acme.example.com" } });
    expect((await runInventory({ dir }, { crawl })).reason).toContain("did not start");
    expect(existsSync(join(dir, "inventory.json"))).toBe(false);
  });
});

describe("parity inventory --progress", () => {
  it("no inventory is not measured: exit 2, never 0%", async () => {
    const dir = migration({});
    const lines: string[] = [];
    expect(
      await storeInventoryCommand({ dir, progress: true }, { log: (s) => lines.push(s) }),
    ).toBe(2);
    expect(lines.join("\n")).toContain("store: not measured");
    expect(inventoryView(dir).inventory).toBeNull();
  });

  it("with an inventory and a plan: measured, exit 0", async () => {
    const dir = migration({});
    writeFileSync(join(dir, "inventory.json"), JSON.stringify(inv()));
    writeFileSync(
      join(dir, "migration-plan.json"),
      JSON.stringify({
        url: "https://acme.example.com",
        timestamp: "x",
        source: { kind: "live-only", label: "", dir: null, notes: [] },
        target: { name: null },
        pages: [{ path: "/", kind: "home" }],
        components: [
          {
            name: "header",
            role: "x",
            scope: "global",
            origin: "live",
            status: "done",
            file: null,
          },
        ],
      }),
    );
    const lines: string[] = [];
    expect(
      await storeInventoryCommand(
        { dir, progress: true, json: true },
        { log: (s) => lines.push(s) },
      ),
    ).toBe(0);
    expect(JSON.parse(lines[0] as string).progress).toMatchObject({
      measured: true,
      store: { pct: 100 },
    });
  });
});
