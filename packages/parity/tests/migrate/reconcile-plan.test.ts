import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { planReconcileCommand } from "../../src/commands/plan.ts";
import { type MigrationPlan, loadPlan, savePlan } from "../../src/migrate/plan.ts";
import { type EvidenceInputs, proposeEvidenceMoves, proposePlanMoves } from "../../src/migrate/reconcile-plan.ts";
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

describe("proposeEvidenceMoves", () => {
  const plan = () =>
    ({
      ...fixture(),
      pages: [
        { path: "/", kind: "home", status: "done", components: ["Ported", "Flagged", "Failed", "Queued", "Hunted", "Lonely", "Fine"] },
        { path: "/p", kind: "pdp", status: "pending", components: ["Fine", "NoFile"] },
      ],
      components: [
        comp("Ported", "pending"), comp("Flagged", "pending"), comp("Failed", "pending", { verified: { at: "t", verdict: "fail", against: "prod" } }),
        comp("Queued", "pending"), comp("Hunted", "pending"), comp("Lonely", "pending"), comp("Fine", "pending"),
        comp("NoFile", "pending"), comp("Decided", "as-is"), comp("Done", "done"),
      ],
    }) as MigrationPlan;
  const names = ["Ported", "Flagged", "Failed", "Queued", "Hunted", "Lonely", "Fine", "Decided", "Done"];
  const inputs = (over: Partial<EvidenceInputs> = {}): EvidenceInputs => ({
    targetFiles: new Map(names.map((n) => [n.toLowerCase(), `src/sections/${n}.tsx`])),
    state: { phase: "triage" },
    events: [],
    issues: [{ check: "fixed-style-parity", summary: "Flagged: header misaligned" }],
    queue: ["R1-A Queued shelf broken (open)", "R0-B Ported CLOSED"],
    known: [{ id: "k-1", status: "open", title: "Hunted arrows dead" }, { id: "k-2", status: "fixed", title: "Ported was bad" }],
    ...over,
  });
  const run = (over?: Partial<EvidenceInputs>) => proposeEvidenceMoves(plan(), inputs(over), new Set());
  const to = (r: ReturnType<typeof run>, n: string) => r.moves.find((m) => m.name === n)?.to;
  const why = (r: ReturnType<typeof run>, n: string) => r.held.find((h) => h.name === n)?.why;

  it("ported + closed page + no finding -> done; floor: it moved something", () => {
    const r = run();
    expect(r.moves.length).toBeGreaterThan(0);
    expect(to(r, "Ported")).toBe("done");
    expect(r.moves.filter((m) => m.name === "Ported")).toHaveLength(1);
  });
  it("holds with a labelled reason per blocker, but still marks ported -> partial", () => {
    const r = run();
    expect(why(r, "Flagged")).toMatch(/open finding: fixed-style-parity/);
    expect(why(r, "Failed")).toMatch(/verification: fail/);
    expect(why(r, "Queued")).toMatch(/queue card/);
    expect(why(r, "Hunted")).toMatch(/hunter item: k-1/);
    expect(to(r, "Flagged")).toBe("partial");
    expect(to(r, "Fine")).toBe("done");
    expect(why(r, "NoFile")).toBe("no target file");
  });
  it("false positive: no page appearance and no measurement -> partial, never done", () => {
    const p = plan();
    p.pages[0]!.components = [];
    p.pages[1]!.components = [];
    const r = proposeEvidenceMoves(p, inputs(), new Set());
    expect(r.moves.length).toBeGreaterThan(0);
    expect(r.moves.every((m) => m.to === "partial")).toBe(true);
    expect(why(r, "Ported")).toMatch(/not measured/);
  });
  it("false positive: no closing report -> not done", () => {
    const r = run({ issues: null });
    expect(to(r, "Ported")).toBe("partial");
    expect(why(r, "Ported")).toMatch(/no closing report/);
  });
  it("on a page that is not closed -> partial with that reason", () => {
    const p = plan();
    p.pages[0]!.status = "pending";
    const r = proposeEvidenceMoves(p, inputs(), new Set());
    expect(why(r, "Ported")).toBe("not on any closed page");
  });
  it("no target repo or build not green -> nothing moves", () => {
    expect(run({ targetFiles: null }).moves).toEqual([]);
    const r = run({ state: { phase: "porting" } });
    expect(r.moves).toEqual([]);
    expect(why(r, "Ported")).toMatch(/build not recorded green/);
  });
  it("build green is also read from a phase-change event", () => {
    expect(to(run({ state: { phase: "porting" }, events: [{ type: "phase-change", phase: "content" }] }), "Ported")).toBe("done");
  });
  it("never touches as-is / done rows", () => {
    const r = run();
    expect(r.moves.find((m) => m.name === "Decided" || m.name === "Done")).toBeUndefined();
    expect(r.held.find((h) => h.name === "Decided" || h.name === "Done")).toBeUndefined();
  });
  it("does not re-judge rows an event rule already moved", () => {
    expect(proposeEvidenceMoves(plan(), inputs(), new Set(["ported"])).moves.find((m) => m.name === "Ported")).toBeUndefined();
  });
});
