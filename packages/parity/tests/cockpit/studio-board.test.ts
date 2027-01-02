import { describe, expect, it } from "vitest";
import type { HubEvent } from "../../../cockpit/src/lib/fold.ts";
import type { LibComponent, OwnerTask } from "../../../cockpit/src/lib/hub.ts";
import { applyFilters, badgeRepeatsStatus, buildCards, emptyFilters, groupByLane, laneOf, prBadge } from "../../../cockpit/src/lib/studio-board.ts";
import { S } from "../../../cockpit/src/lib/strings.ts";
import { LANE_TO_STUDIO } from "../../src/board/studio.ts";

const lib = (name: string, status: string, over: Partial<LibComponent> = {}): LibComponent => ({
  name, scope: "page", status, disposition: "build", liveType: null, selector: null, pages: ["/"], verdict: null, verifiedAt: null, inUse: true, reach: null, ...over,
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
    tasks: [task("1", "sent"), task("2", "deferred", { reason: "needs fixture" }), task("3", "in-progress", { agent: "parity:fixer" }), task("4", "done", { pr: 9 }), task("5", "dropped"), task("6", "sent", { component: "C" })],
    hunter: [{ title: "login impossible", severity: "high", from: "hunter round 7" }, { severity: "low" }],
    // B, D and G have an agent on them, C an open owner task, A nothing: only A stays off the board.
    events: [
      ...["B", "D", "G"].map((c) => ({ ts: "2026-01-01T00:00:30Z", type: "agent-start", id: `s-${c}`, agent: `parity:w${c}`, component: c })),
      ...events,
    ],
  });
  const lane = (cards: ReturnType<typeof buildCards>, id: string) => cards.find((c) => c.id === id)?.lane;

  it("cards from components, owner tasks and hunter findings land in the right lanes", () => {
    const cards = buildCards(input());
    expect(cards.find((c) => c.id === "c:A")).toBeUndefined(); // inventory, not work: the Components view has it
    expect(lane(cards, "c:B")).toBe("in_progress");
    expect(lane(cards, "c:C")).toBe("done");
    expect(lane(cards, "t:1")).toBe("todo");
    expect(lane(cards, "t:2")).toBe("triage");
    expect(lane(cards, "t:3")).toBe("in_progress");
    expect(cards.find((c) => c.id === "t:4")).toMatchObject({ lane: "done", badge: "PR", badgeText: "#9" });
    expect(cards.find((c) => c.id === "t:5")?.hidden).toBe(true); // dropped
    expect(cards.find((c) => c.id === "t:5")?.status).toBe("skipped"); // chip says Dispensado, not Na fila
    const deferred = cards.find((c) => c.id === "t:2")!;
    expect(badgeRepeatsStatus(deferred)).toBe(true); // one Adiado chip, the reason on its tooltip
    expect(badgeRepeatsStatus({ badge: "PR", status: "deferred" })).toBe(false);
    const h = cards.filter((c) => c.kind === "hunter");
    expect(h).toHaveLength(1); // the finding with no card text is not a card
    expect(h[0]).toMatchObject({ lane: "triage", priority: "high" });
  });

  it("a component with no agent and no open finding is not a card; a failed check or a finding that names it is", () => {
    const base = { ...input(), library: [lib("Alpha", "pending"), lib("Bravo", "done"), lib("Charlie", "pending")], tasks: [], events: [] };
    expect(buildCards(base).filter((c) => c.kind === "component")).toEqual([]);
    const withWork = buildCards({ ...base, verified: new Map([["Bravo", "fail" as const]]), hunter: [{ title: "charlie hero is cropped", severity: "high" }] });
    expect(withWork.filter((c) => c.kind === "component").map((c) => c.title).sort()).toEqual(["Bravo", "Charlie"]);
  });

  it("a card says how much it matters only where the record does: a component and an unrated finding say nothing", () => {
    const cards = buildCards({ ...input(), hunter: [{ title: "a", severity: "critical" }, { title: "b" }, { title: "c", severity: "odd" }] });
    expect(cards.filter((c) => c.kind === "hunter").map((c) => c.priority)).toEqual(["urgent", undefined, undefined]);
    const components = cards.filter((c) => c.kind === "component");
    expect(components.length).toBeGreaterThan(0); // floor
    expect(components.every((c) => c.priority === undefined)).toBe(true);
    expect([S.board.rated("hunter", S.board.priority.urgent), S.board.rated("task", S.board.priority.high)]).toEqual(["Gravidade crítica", "Prioridade alta"]);
  });

  it("a hunter card the queue marks closed sits in Done, so the lane is not empty once work closed", () => {
    const cards = buildCards({ ...input(), hunter: [{ title: "fixed thing", status: "done", pr: "31" }] });
    expect(cards.find((c) => c.kind === "hunter")?.lane).toBe("done");
  });

  it("queue statuses map to lanes", () => {
    const lane = (status: string) => buildCards({ ...input(), hunter: [{ title: "x", status }] }).find((c) => c.kind === "hunter")?.lane;
    expect([lane("in_progress"), lane("in_review"), lane("deferred"), lane("todo")]).toEqual(["in_progress", "in_review", "triage", "triage"]);
  });

  it("status events move a card, and an agent on it becomes its assignee", () => {
    const cards = buildCards(input([
      { ts: "2026-01-01T00:00:40Z", type: "agent-start", id: "a", agent: "parity:porter", component: "A" },
      ev("2026-01-01T00:01:00Z", { name: "A", from: "pending", to: "partial", by: "porter" }),
      { ts: "2026-01-01T00:02:00Z", type: "agent-start", id: "x", agent: "parity:porter", component: "B" },
    ]));
    expect(lane(cards, "c:A")).toBe("in_progress");
    expect(cards.find((c) => c.id === "c:A")?.by).toBe("porter");
    expect(cards.find((c) => c.id === "c:B")?.agents).toEqual(["parity:wB", "parity:porter"]);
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
      expect(applyFilters(cards, { ...emptyFilters(), agent: "fixer" }).map((c) => c.id)).toEqual(["t:3"]); // the filter value is the agent key: `parity:fixer` and `fixer` are one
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
    expect(by.in_progress.map((c) => c.id)).toEqual(["t:3", "c:A", "c:B", "c:G"]);
    expect(by.triage.map((c) => c.priority)).toEqual(["high", "high"]); // hunter high, deferred task high
    expect(Object.keys(by)).toEqual(["triage", "todo", "in_progress", "in_review", "done"]);
  });
});

describe("PR badge", () => {
  const now = Date.parse("2026-01-01T01:00:00Z");
  it("is coloured by the PR state and the tooltip says what it means", () => {
    const states = ["open", "draft", "merged", "closed", "unknown"] as const;
    const cls = states.map((prState) => prBadge({ prState, badgeText: "#58", prAt: "2026-01-01T00:29:00Z" }, now).cls);
    expect(new Set(cls).size).toBe(5);
    expect(prBadge({ prState: "merged", badgeText: "#58", prAt: "2026-01-01T00:29:00Z" }, now).title).toBe("PR #58 · mergeado há 31m");
    expect(prBadge({ badgeText: "#58" }, now).title).toContain("desconhecido");
  });
  it("reaches the board card from the queue, and an owner task borrows the state of the same PR", () => {
    const cards = buildCards({
      library: [], verified: new Map(), events: [],
      tasks: [task("a", "done", { pr: 58 })],
      hunter: [{ id: "B1", title: "x", status: "done", pr: "58", prState: "merged", prUrl: "https://github.com/o/r/pull/58" }],
    });
    expect(cards.map((c) => [c.kind, c.prState, c.prUrl])).toEqual([
      ["task", "merged", "https://github.com/o/r/pull/58"],
      ["hunter", "merged", "https://github.com/o/r/pull/58"],
    ]);
  });
});
