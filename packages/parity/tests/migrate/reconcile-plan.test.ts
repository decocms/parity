import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { planReconcileCommand } from "../../src/commands/plan.ts";
import { type MigrationPlan, loadPlan, savePlan } from "../../src/migrate/plan.ts";
import { proposePlanMoves } from "../../src/migrate/reconcile-plan.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const comp = (name: string, status: string, extra = {}) =>
  ({ name, role: "section", scope: "page", origin: "both", status, file: null, ...extra }) as never;

function fixture(): MigrationPlan {
  return {
    url: "https://shop.example",
    timestamp: "2026-11-18T00:00:00.000Z",
    source: { kind: "deco-fresh", label: "x", dir: "/r", notes: [] },
    target: { name: "tanstack-deco" },
    pages: [
      { path: "/", kind: "home", status: "pending", components: ["Hero", "Footer"] },
      { path: "/ajuda/faq", kind: "content", status: "pending", components: [] },
      { path: "/ajuda/x", kind: "content", status: "pending", components: [] },
      { path: "/s?q=a", kind: "search", status: "pending", components: [] },
      { path: "/old", kind: "content", status: "skipped" },
    ],
    components: [
      comp("Hero", "pending"),
      comp("Footer", "as-is"), // human-set: must survive its page closing
      comp("Gallery", "pending"),
      comp("Shelf", "pending", { verified: { at: "t", verdict: "pass", against: "prod" } }),
      comp("Cart", "pending"),
      comp("Banner", "pending"),
      comp("Old", "done"),
    ],
  } as MigrationPlan;
}
const state = { pagesClosed: [{ page: "/" }, { page: "/ajuda/*" }, { page: "/old" }] };
const events = [
  { type: "commit", component: "gallery", pr: 5, qa: "pass" },
  { type: "commit", component: "cart", merged: "abc123" },
  { type: "decision", component: "Banner", text: "upgrade: ahead of prod", why: "owner" },
];

describe("proposePlanMoves", () => {
  const moves = proposePlanMoves(fixture(), state, events);
  const to = (n: string) => moves.find((m) => m.name === n)?.to;

  it("has a floor: the fixture must produce moves or every assertion below is vacuous", () => {
    expect(moves.length).toBeGreaterThanOrEqual(7);
  });
  it("closes pages from migration.json, incl. globs, not by query-stripped prefix", () => {
    expect(to("/")).toBe("done");
    expect(to("/ajuda/faq")).toBe("done");
    expect(to("/ajuda/x")).toBe("done");
    expect(to("/s?q=a")).toBeUndefined();
    expect(to("/old")).toBeUndefined(); // skipped stays skipped
  });
  it("moves components from closed pages, merged+approved, merged-only and verified", () => {
    expect(to("Hero")).toBe("done");
    expect(to("Gallery")).toBe("done");
    expect(to("Cart")).toBe("partial");
    expect(to("Shelf")).toBe("done");
    expect(to("Banner")).toBe("upgrade");
  });
  it("never touches a human-set as-is or an already-done row", () => {
    expect(to("Footer")).toBeUndefined();
    expect(to("Old")).toBeUndefined();
  });
  it("never downgrades done to partial", () => {
    const p = fixture();
    p.components[4] = comp("Cart", "done");
    expect(proposePlanMoves(p, {}, events).find((m) => m.name === "Cart")).toBeUndefined();
  });
  it("says nothing when there is no evidence", () => {
    expect(proposePlanMoves(fixture(), {}, [])).toEqual([
      expect.objectContaining({ name: "Shelf", to: "done" }),
    ]);
  });
});

describe("parity plan reconcile", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  beforeEach(() => {
    tmp = makeTmpDir();
    savePlan(tmp.path, fixture());
    writeFileSync(join(tmp.path, "migration.json"), JSON.stringify(state));
    writeFileSync(join(tmp.path, "events.jsonl"), `${events.map((e) => JSON.stringify(e)).join("\n")}\n`);
    vi.spyOn(console, "log").mockImplementation(() => {});
  });
  afterEach(() => {
    tmp.cleanup();
    vi.restoreAllMocks();
  });

  it("dry-run writes nothing", () => {
    const before = readFileSync(join(tmp.path, "migration-plan.json"), "utf8");
    expect(planReconcileCommand(tmp.path, {})).toBe(0);
    expect(readFileSync(join(tmp.path, "migration-plan.json"), "utf8")).toBe(before);
    expect(() => readFileSync(join(tmp.path, "events.jsonl"), "utf8")).not.toThrow();
    expect(readFileSync(join(tmp.path, "events.jsonl"), "utf8")).not.toContain('"type":"status"');
  });

  it("--apply writes through the setters and fires status events", () => {
    planReconcileCommand(tmp.path, { apply: true });
    const plan = loadPlan(tmp.path)!;
    expect(plan.pages.find((p) => p.path === "/")?.status).toBe("done");
    expect(plan.components.find((c) => c.name === "Hero")?.status).toBe("done");
    expect(plan.components.find((c) => c.name === "Footer")?.status).toBe("as-is");
    const log = readFileSync(join(tmp.path, "events.jsonl"), "utf8");
    expect(log).toContain('"type":"status"');
    expect(log).toContain('"by":"reconcile"');
  });
});
