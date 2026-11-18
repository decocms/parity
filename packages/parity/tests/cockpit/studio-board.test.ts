import { describe, expect, it } from "vitest";
import type { HubEvent } from "../../../cockpit/src/lib/fold.ts";
import type { LibComponent, OwnerTask } from "../../../cockpit/src/lib/hub.ts";
import { applyFilters, buildCards, emptyFilters, groupByLane, laneOf } from "../../../cockpit/src/lib/studio-board.ts";
import { LANE_TO_STUDIO } from "../../src/board/studio.ts";

const lib = (name: string, status: string, over: Partial<LibComponent> = {}): LibComponent => ({
  name, scope: "page", status, disposition: "build", liveType: null, selector: null, pages: ["/"], ...over,
});
const task = (id: string, status: string, over: Partial<OwnerTask> = {}): OwnerTask => ({ id, ts: "2026-01-01T00:00:00Z", text: `task ${id}`, status, ...over });
const ev = (ts: string, rest: Record<string, unknown>): HubEvent => ({ ts, type: "status", kind: "component", ...rest });

describe("Studio board adapter", () => {
  it("the lanes are the statuses parity already mirrors pages with in Studio", () => {
    // If a lane were renamed here and not there, a card would mean one thing in each board.
    const mirrored = new Set(Object.values(LANE_TO_STUDIO).filter(Boolean));
    for (const l of ["triage", "todo", "in_progress", "in_review", "done"]) expect(mirrored.has(l as never)).toBe(true);
  });

  describe("laneOf", () => {
    it("pending waits, or is in progress once an agent is on it", () => {
      expect(laneOf("pending", null, false).lane).toBe("todo");
      expect(laneOf("pending", null, true).lane).toBe("in_progress");
      expect(laneOf("partial", null, false).lane).toBe("in_progress");
    });
    it("done is only done once measured: unverified waits in review, a failed check goes back", () => {
      expect(laneOf("done", null, false).lane).toBe("in_review");
      expect(laneOf("done", "inconclusive", false).lane).toBe("in_review");
      expect(laneOf("done", "pass", false)).toMatchObject({ lane: "done", badge: "verified" });
      expect(laneOf("done", "fail", false)).toMatchObject({ lane: "in_progress", badge: "failed" });
    });
    it("as-is and upgrade are decisions: done (or review for an unchecked upgrade), with the badge", () => {
      expect(laneOf("as-is", null, false)).toMatchObject({ lane: "done", badge: "as-is" });
      expect(laneOf("upgrade", "pass", false)).toMatchObject({ lane: "done", badge: "upgrade" });
      expect(laneOf("upgrade", null, false)).toMatchObject({ lane: "in_review", badge: "upgrade" });
    });
    it("skipped and vanished are hidden by default, not shown as done work", () => {
      expect(laneOf("skipped", null, false).hidden).toBe(true);
      expect(laneOf("vanished", null, false).hidden).toBe(true);
    });
  });

  const input = (events: HubEvent[] = []) => ({
    library: [lib("A", "pending"), lib("B", "partial"), lib("C", "done"), lib("D", "skipped", { pages: ["/x"] }), lib("G", "pending", { scope: "global", pages: ["/x"] })],
    verified: new Map<string, "pass" | "fail" | "inconclusive" | null>([["C", "pass"]]),
    tasks: [task("1", "sent"), task("2", "deferred", { reason: "needs fixture" }), task("3", "in-progress", { agent: "parity:fixer" }), task("4", "done", { pr: 9 }), task("5", "dropped")],
    hunter: [{ card: "login impossible", severity: "high", from: "hunter round 7" }, { severity: "low" }],
    events,
  });
  const lane = (cards: ReturnType<typeof buildCards>, id: string) => cards.find((c) => c.id === id)?.lane;

  it("cards from components, owner tasks and hunter findings land in the right lanes", () => {
    const cards = buildCards(input());
    expect(lane(cards, "c:A")).toBe("todo");
    expect(lane(cards, "c:B")).toBe("in_progress");
    expect(lane(cards, "c:C")).toBe("done");
    expect(lane(cards, "t:1")).toBe("todo");
    expect(lane(cards, "t:2")).toBe("triage");
    expect(lane(cards, "t:3")).toBe("in_progress");
    expect(cards.find((c) => c.id === "t:4")).toMatchObject({ lane: "done", badge: "PR", badgeText: "#9" });
    expect(cards.find((c) => c.id === "t:5")?.hidden).toBe(true); // dropped
    const h = cards.filter((c) => c.kind === "hunter");
    expect(h).toHaveLength(1); // the finding with no card text is not a card
    expect(h[0]).toMatchObject({ lane: "triage", priority: "high" });
  });

  it("status events move a card, and an agent on it becomes its assignee", () => {
    const cards = buildCards(input([
      ev("2026-01-01T00:01:00Z", { name: "A", from: "pending", to: "partial", by: "porter" }),
      { ts: "2026-01-01T00:02:00Z", type: "agent-start", id: "x", agent: "parity:porter", component: "B" },
    ]));
    expect(lane(cards, "c:A")).toBe("in_progress");
    expect(cards.find((c) => c.id === "c:A")?.by).toBe("porter");
    expect(cards.find((c) => c.id === "c:B")?.agents).toEqual(["parity:porter"]);
  });

  describe("filters", () => {
    const cards = buildCards(input());
    it("an empty filter shows everything except what is hidden by default", () => {
      const shown = applyFilters(cards, emptyFilters());
      expect(shown.some((c) => c.id === "c:D")).toBe(false);
      expect(shown.some((c) => c.id === "t:5")).toBe(false);
      expect(applyFilters(cards, { ...emptyFilters(), showHidden: true }).some((c) => c.id === "c:D")).toBe(true);
    });
    it("type, search, agent and page narrow it; a shared component survives a page filter", () => {
      expect(applyFilters(cards, { ...emptyFilters(), types: new Set(["hunter"]) }).every((c) => c.kind === "hunter")).toBe(true);
      expect(applyFilters(cards, { ...emptyFilters(), search: "LOGIN" }).map((c) => c.kind)).toEqual(["hunter"]);
      expect(applyFilters(cards, { ...emptyFilters(), agent: "parity:fixer" }).map((c) => c.id)).toEqual(["t:3"]);
      const onX = applyFilters(cards, { ...emptyFilters(), page: "/x" }).map((c) => c.id);
      expect(onX).toContain("c:G"); // global: on every page
      expect(onX).not.toContain("c:A"); // only on "/"
    });
    it("false positive: a filter that matches nothing is an empty board, not everything", () => {
      expect(applyFilters(cards, { ...emptyFilters(), search: "zzzz-nothing" })).toEqual([]);
    });
  });

  it("groups by lane with working cards first, then priority", () => {
    const by = groupByLane(buildCards(input([{ ts: "2026-01-01T00:02:00Z", type: "agent-start", id: "x", agent: "parity:porter", component: "A" }])));
    // worked-on cards first (the owner task is high priority), then the unworked partial one
    expect(by.in_progress.map((c) => c.id)).toEqual(["t:3", "c:A", "c:B"]);
    expect(by.triage.map((c) => c.priority)).toEqual(["high", "high"]); // hunter high, deferred task high
    expect(Object.keys(by)).toEqual(["triage", "todo", "in_progress", "in_review", "done"]);
  });
});
