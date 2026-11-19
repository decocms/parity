import { describe, expect, it } from "vitest";
import { parseQueue, parseQueueItem } from "../../src/hub/queue.ts";

describe("parseQueueItem", () => {
  it("reads the CLOSED-prefixed free text as done, with its date, and never guesses a PR from the text", () => {
    const c = parseQueueItem({
      card: "CLOSED 2026-11-17: R5-A + R5-B fixed by PR #31 (merged d3bff38); sort reorders now",
    });
    expect(c).toMatchObject({ status: "done", closedAt: "2026-11-17" });
    expect(c?.pr).toBeUndefined();
    expect(parseQueueItem({ card: "follow-up of PR #12, see #13" })?.pr).toBeUndefined();
    expect(c?.title.startsWith("R5-A")).toBe(true);
  });

  it("defaults a plain free-text card to todo (an unreadable item never looks finished)", () => {
    expect(
      parseQueueItem({ card: "R5-A PLP sort does not reorder (category page)" }),
    ).toMatchObject({ status: "todo" });
    expect(parseQueueItem({ card: "Closed captions toggle is missing" })).toMatchObject({
      status: "todo",
    });
  });

  it("reads IN PROGRESS / WIP and a severity word", () => {
    expect(parseQueueItem({ card: "WIP: [HIGH] cart drawer does not open" })).toMatchObject({
      status: "in_progress",
      severity: "high",
    });
    expect(parseQueueItem({ card: "R6 IN PROGRESS high: footer links" })).toMatchObject({
      status: "in_progress",
      severity: "high",
    });
  });

  it("prefers structured fields over the text", () => {
    const c = parseQueueItem({
      id: "R7",
      title: "PDP gallery",
      status: "in_review",
      severity: "low",
      pr: "#40",
      page: "pdp",
    });
    expect(c).toMatchObject({
      id: "R7",
      title: "PDP gallery",
      status: "in_review",
      severity: "low",
      pr: "40",
      page: "pdp",
    });
    expect(parseQueueItem({ title: "CLOSED 2026-11-01: reopened", status: "todo" })?.status).toBe(
      "todo",
    );
  });

  it("reads kind, route and routeReason; an unknown kind is dropped, not guessed", () => {
    const route = [
      { step: "fixer", agent: "fixer", reason: "className only" },
      { step: "gate", reason: "mandatory" },
      { step: "deterministic", reason: "heatmap is the evidence" },
      { step: "merge", reason: "identical" },
    ];
    expect(
      parseQueueItem({
        title: "Header 25px",
        kind: "style",
        route,
        routeReason: "one component, CSS only",
      }),
    ).toMatchObject({
      kind: "style",
      route,
      routeReason: "one component, CSS only",
    });
    expect(parseQueueItem({ title: "x", kind: "cosmetic" })?.kind).toBeUndefined();
    expect(parseQueueItem({ title: "x" })?.route).toBeUndefined();
    expect(parseQueueItem({ title: "x", route: ["gate", { agent: "qa" }, null] })?.route).toEqual([
      { step: "gate" },
    ]);
  });

  it("drops what is not a card", () => {
    expect(parseQueue([null, 3, {}, { card: "x" }])).toHaveLength(1);
    expect(parseQueue(undefined)).toEqual([]);
  });
});
