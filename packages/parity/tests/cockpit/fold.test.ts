import { describe, expect, it } from "vitest";
import { type HubEvent, boardColumns, foldActive } from "../../../cockpit/src/lib/fold.ts";

const base = [
  { name: "Header", status: "pending" },
  { name: "Footer", status: "done" },
  { name: "Banner", status: "partial" },
];
const ev = (ts: string, type: string, rest: Record<string, unknown> = {}): HubEvent => ({ ts, type, ...rest });
const col = (cols: ReturnType<typeof boardColumns>, s: string) => cols.find((c) => c.status === s)?.cards.map((c) => c.name);

describe("board fold", () => {
  it("starts from the plan's statuses", () => {
    const cols = boardColumns(base, []);
    expect(col(cols, "pending")).toEqual(["Header"]);
    expect(col(cols, "done")).toEqual(["Footer"]);
  });

  it("moves a card when a status event arrives, whatever the delivery order", () => {
    const events = [
      ev("2026-01-01T00:02:00Z", "status", { kind: "component", name: "Header", from: "partial", to: "done", by: "fixer" }),
      ev("2026-01-01T00:01:00Z", "status", { kind: "component", name: "Header", from: "pending", to: "partial", by: "porter" }),
    ];
    const cols = boardColumns(base, events);
    expect(col(cols, "done")?.sort()).toEqual(["Footer", "Header"]);
    expect(col(cols, "pending")).toEqual([]);
    expect(cols.find((c) => c.status === "done")?.cards.find((c) => c.name === "Header")?.by).toBe("fixer");
  });

  it("ignores page status events and unrelated events", () => {
    const cols = boardColumns(base, [
      ev("2026-01-01T00:01:00Z", "status", { kind: "page", name: "Header", to: "done" }),
      ev("2026-01-01T00:01:00Z", "work", {}),
    ]);
    expect(col(cols, "pending")).toEqual(["Header"]);
  });

  it("badges the agent that is on a card until it stops", () => {
    const start = ev("2026-01-01T00:01:00Z", "agent-start", { id: "a1", agent: "porter", component: "Banner" });
    expect(foldActive([start]).get("Banner")).toEqual(["porter"]);
    const stop = ev("2026-01-01T00:05:00Z", "agent-stop", { id: "a1" });
    expect(foldActive([start, stop]).size).toBe(0);
    expect(boardColumns(base, [start]).find((c) => c.status === "partial")?.cards[0]?.agents).toEqual(["porter"]);
  });

  it("an agent with no component badges nothing", () => {
    expect(foldActive([ev("2026-01-01T00:01:00Z", "agent-start", { id: "a2", agent: "qa" })]).size).toBe(0);
  });

  it("applies the page filter and still files an unknown card", () => {
    const events = [ev("2026-01-01T00:01:00Z", "status", { kind: "component", name: "New", to: "pending" })];
    const cols = boardColumns(base, events, (c) => c.name !== "Footer");
    expect(col(cols, "done")).toEqual([]);
    expect(col(cols, "pending")).toEqual(["Header", "New"]);
  });
});
