import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createTools } from "../../src/mcp/tools.ts";
import { loadPlan } from "../../src/migrate/plan.ts";
import type { ToolDef } from "../../src/mcp/rpc.ts";
import { at, figKiwi, g, pi, rectBlob, solid, zip } from "../design/fixture.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const PLAN = {
  url: "https://shop.example",
  timestamp: "2026-01-01T00:00:00.000Z",
  source: { kind: "live-only", label: "Live only", dir: null, notes: [] },
  target: { name: "faststore-v4" },
  pages: [
    { path: "/", kind: "home", status: "pending", components: ["Hero"] },
    { path: "/p", kind: "pdp", status: "code", components: [] },
  ],
  components: [
    {
      name: "Hero",
      role: "hero",
      scope: "page",
      origin: "live-only",
      status: "pending",
      file: null,
      selector: ".hero",
      reference: null,
      verified: null,
    },
  ],
};

describe("MCP tools", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  let tools: ToolDef[];
  const get = (name: string) => {
    const t = tools.find((x) => x.name === name);
    if (!t) throw new Error(`no tool ${name}`);
    return t;
  };
  const text = async (name: string, args: Record<string, unknown> = {}) => {
    const r = await get(name).handler(args);
    return { text: r.content.map((c) => ("text" in c ? c.text : `[${c.type}]`)).join("\n"), isError: Boolean(r.isError) };
  };

  beforeEach(() => {
    tmp = makeTmpDir("parity-mcp-");
    writeFileSync(join(tmp.path, "migration-plan.json"), JSON.stringify(PLAN));
    tools = createTools({ planDir: tmp.path, output: join(tmp.path, "out") });
  });
  afterEach(() => tmp.cleanup());

  it("exposes exactly the read tools (the design ones included) plus the four write verbs", () => {
    expect(tools.map((t) => t.name).sort()).toEqual([
      "DESIGN_NODE",
      "DESIGN_PAGES",
      "DESIGN_RENDER",
      "DESIGN_SEARCH",
      "DESIGN_TEXTS",
      "DESIGN_TOKENS",
      "LEARN_REPORT",
      "LEARN_WRITE",
      "MIGRATION_STATE",
      "PAGE_WORKSHEET",
      "PLAN_BOARD",
      "PLAN_STATUS",
      "RUN_LIST",
      "RUN_REPORT",
      "SET_PAGE_STATUS",
      "SET_PROVENANCE",
      "SET_STATUS",
      "TIME",
      "TOUCH",
    ]);
  });

  // Marking the mutating tools is what the read-only default hangs off. A tool
  // that writes and forgets the flag is silently callable by any client.
  it("marks every mutating tool as writing, and no read tool", () => {
    const writes = tools.filter((t) => t.writes).map((t) => t.name).sort();
    expect(writes).toEqual(["LEARN_WRITE", "SET_PAGE_STATUS", "SET_PROVENANCE", "SET_STATUS", "TOUCH"]);
  });

  it("reports plan status with the reuse and touch numbers", async () => {
    const { text: out } = await text("PLAN_STATUS");
    const parsed = JSON.parse(out);
    expect(parsed.target).toBe("faststore-v4");
    expect(parsed.provenance).toEqual({ library: 0, built: 0, unrecorded: 1 });
    expect(parsed.touches).toBe(0);
  });

  // "No plan" is the single most consequential state to get right: a survey
  // without one silently reports zero missing components, so the failure has to
  // say what to run instead of returning an empty board.
  it("explains a missing plan instead of returning an empty result", async () => {
    const empty = makeTmpDir("parity-mcp-empty-");
    try {
      const t = createTools({ planDir: empty.path, output: empty.path });
      const r = await t.find((x) => x.name === "PLAN_STATUS")!.handler({});
      expect(r.isError).toBe(true);
      expect((r.content[0] as { text: string }).text).toContain("parity migrate");
    } finally {
      empty.cleanup();
    }
  });

  it("returns a page worksheet and rejects an unknown path", async () => {
    const good = await text("PAGE_WORKSHEET", { path: "/" });
    expect(good.isError).toBe(false);
    expect(JSON.parse(good.text)).toHaveProperty("ready");

    const bad = await text("PAGE_WORKSHEET", { path: "/nope" });
    expect(bad.isError).toBe(true);
    expect(bad.text).toContain("no page at /nope");
  });

  it("requires the arguments its schema marks required", async () => {
    expect((await text("PAGE_WORKSHEET")).isError).toBe(true);
    expect((await text("TOUCH")).isError).toBe(true);
    expect((await text("SET_STATUS", { name: "Hero" })).isError).toBe(true);
  });

  it("says so when there is no migration.json rather than inventing state", async () => {
    const r = await text("MIGRATION_STATE");
    expect(r.isError).toBe(true);
    expect(r.text).toContain("no migration has been started");
  });

  it("reads migration.json when it exists", async () => {
    writeFileSync(join(tmp.path, "migration.json"), JSON.stringify({ phase: "triage", round: 2 }));
    const r = await text("MIGRATION_STATE");
    expect(JSON.parse(r.text)).toEqual({ phase: "triage", round: 2 });
  });

  it("reports a corrupt migration.json as an error, not a crash", async () => {
    writeFileSync(join(tmp.path, "migration.json"), "{ not json");
    const r = await text("MIGRATION_STATE");
    expect(r.isError).toBe(true);
    expect(r.text).toContain("not valid JSON");
  });

  it("says there are no runs rather than throwing", async () => {
    expect(JSON.parse((await text("RUN_LIST")).text)).toEqual([]);
    expect((await text("RUN_REPORT")).isError).toBe(true);
  });

  it("persists a status flip to disk", async () => {
    const r = await text("SET_STATUS", { name: "hero", status: "done" });
    expect(r.isError).toBe(false);
    expect(loadPlan(tmp.path)?.components[0]?.status).toBe("done");
  });

  it("validates the status vocabulary instead of writing anything", async () => {
    const r = await text("SET_STATUS", { name: "Hero", status: "finished" });
    expect(r.isError).toBe(true);
    expect(r.text).toContain("as-is");
    expect(loadPlan(tmp.path)?.components[0]?.status).toBe("pending");
  });

  it("persists a page status and a provenance", async () => {
    await text("SET_PAGE_STATUS", { path: "/p", status: "done" });
    await text("SET_PROVENANCE", { name: "Hero", provenance: "library" });
    const plan = loadPlan(tmp.path);
    expect(plan?.pages.find((p) => p.path === "/p")?.status).toBe("done");
    expect(plan?.components[0]?.provenance).toBe("library");
  });

  it("rejects a provenance outside the two values", async () => {
    expect((await text("SET_PROVENANCE", { name: "Hero", provenance: "borrowed" })).isError).toBe(
      true,
    );
  });

  it("counts touches cumulatively across calls", async () => {
    await text("TOUCH", { page: "/" });
    const second = await text("TOUCH", { page: "/" });
    expect(second.text).toContain("2 human touch(es)");
    expect(loadPlan(tmp.path)?.telemetry?.touches).toEqual({ "/": 2 });
  });

  // Each mutating tool reloads, mutates and saves rather than holding the plan
  // across calls. Without that, two writes in one session lose whichever
  // finished first.
  it("does not lose an earlier write when a later one lands", async () => {
    await text("SET_STATUS", { name: "Hero", status: "done" });
    await text("TOUCH", { page: "/" });
    const plan = loadPlan(tmp.path);
    expect(plan?.components[0]?.status).toBe("done");
    expect(plan?.telemetry?.touches).toEqual({ "/": 1 });
  });

  describe("DESIGN_* tools", () => {
    const names = ["DESIGN_PAGES", "DESIGN_NODE", "DESIGN_SEARCH", "DESIGN_TEXTS", "DESIGN_TOKENS", "DESIGN_RENDER"];

    it("are listed, read only", () => {
      for (const n of names) expect(get(n).writes, n).toBeFalsy();
    });

    it("a migration with no design fails naming the fix, never an empty list", async () => {
      for (const n of names) {
        const r = await get(n).handler({ id: "1:2" });
        expect(r.isError, n).toBe(true);
        expect((r.content[0] as { text: string }).text).toContain("parity design import");
      }
    });

    it("read the migration's .parity/design/source.fig; the render is image content", async () => {
      mkdirSync(join(tmp.path, "design"), { recursive: true });
      writeFileSync(
        join(tmp.path, "design", "source.fig"),
        zip({
          "canvas.fig": figKiwi(
            [
              { guid: g(0), type: "DOCUMENT" },
              { guid: g(1), parentIndex: pi(0, "a"), type: "CANVAS", name: "Home" },
              { guid: g(2), parentIndex: pi(1, "a"), type: "FRAME", name: "Hero", size: { x: 40, y: 20 }, transform: at(0, 0), fillPaints: [solid(1, 0, 0)] },
            ],
            [rectBlob(0, 0, 10, 10)],
          ),
        }),
      );
      const pages = JSON.parse(((await get("DESIGN_PAGES").handler({})).content[0] as { text: string }).text);
      expect(pages[0].frames[0]).toMatchObject({ name: "Hero", width: 40 });
      const hits = JSON.parse(((await get("DESIGN_SEARCH").handler({ query: "hero" })).content[0] as { text: string }).text);
      expect(hits.some((h: { name: string }) => h.name === "Hero")).toBe(true);
      const img = await get("DESIGN_RENDER").handler({ id: pages[0].frames[0].id, scale: 2 });
      expect(img.content[0]).toMatchObject({ type: "image", mimeType: "image/png" });
      expect((img.content[1] as { text: string }).text).toContain("80x40");
      expect((await get("DESIGN_NODE").handler({ id: "9:99" })).isError).toBe(true);
    });
  });
});
