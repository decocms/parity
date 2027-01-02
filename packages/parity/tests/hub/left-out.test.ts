import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { readEvents } from "../../src/hub/data.ts";
import { addCards, leftToOwner, sayLeftOut } from "../../src/hub/page-loop-record.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

describe("what a triage left out", () => {
  let tmp: ReturnType<typeof makeTmpDir>;
  beforeEach(() => {
    tmp = makeTmpDir("left-out-");
    put("migration.json", { queue: [] });
    put("migration-plan.json", { pages: [{ path: "/" }, { path: "/p" }], components: [] });
  });
  afterEach(() => tmp.cleanup());
  const put = (name: string, v: unknown) => writeFileSync(join(tmp.path, name), JSON.stringify(v));
  const triage = (round: number, said: object) => {
    mkdirSync(join(tmp.path, `r${round}`), { recursive: true });
    put(`r${round}/triage.json`, { issues: [], ...said });
    return join(tmp.path, `r${round}`, "triage.json");
  };
  const events = () => readEvents(tmp.path).filter((e) => e.type === "findings-left-out");

  it("is one event with each item's page and reason, bounded, and only what is new later", () => {
    const first = {
      deferred: [{ page: "/p", reason: "another page" }, "polish: no title on a field"],
      blocked: "is the banner as-is?",
    };
    sayLeftOut(tmp.path, triage(1, first), "/", 1);
    sayLeftOut(tmp.path, triage(2, first), "/", 2);
    expect(events()).toMatchObject([
      {
        ...{ page: "/", round: 1, count: 3 },
        items: [
          { kind: "deferred", page: "/p", reason: "another page" },
          { kind: "deferred", reason: "polish: no title on a field" },
          { kind: "blocked", reason: "is the banner as-is?" },
        ],
      },
      // Asked again is said again, with its round: the page's question carries it.
      { round: 2, count: 1, items: [{ kind: "blocked", reason: "is the banner as-is?" }] },
    ]);
    expect(leftToOwner(readEvents(tmp.path), "/")).toEqual([
      { round: 1, reason: "is the banner as-is?" },
      { round: 2, reason: "is the banner as-is?" },
    ]);
    expect(leftToOwner(readEvents(tmp.path), "/p")).toEqual([]);
    const many = Array.from({ length: 30 }, (_, i) => `item ${i} ${"x".repeat(500)}`);
    const third = triage(3, { deferred: many });
    sayLeftOut(tmp.path, third, "/", 3);
    const items = events()[2]?.items as Array<{ reason: string }>;
    expect([events()[2]?.count, items.length, items[0]?.reason.length]).toEqual([30, 20, 240]);
    // The ten that had no room are said by the next filing that still has them.
    sayLeftOut(tmp.path, third, "/", 4);
    expect(events()[3]?.count).toBe(10);
  });

  it("questions asked again leave room for the new ones", () => {
    const ask = (from: number) => Array.from({ length: 25 }, (_, i) => `choice ${from + i}`);
    sayLeftOut(tmp.path, triage(1, { blocked: ask(0) }), "/", 1);
    sayLeftOut(tmp.path, triage(2, { blocked: ask(0) }), "/", 2);
    const said = leftToOwner(readEvents(tmp.path), "/").map((i) => i.reason);
    expect(new Set(said).size).toBe(25);
  });

  it("nothing left out is no event", () => {
    sayLeftOut(tmp.path, triage(1, { deferred: [] }), "/", 1);
    expect(events()).toEqual([]);
  });

  it("a linked page that answers 404 and is in no plan becomes one card of the page that links to it", () => {
    const dead = "/sale: answers 404 on the candidate, linked from the header";
    expect(addCards(tmp.path, triage(1, { deferred: [dead] }), "/", 1)).toEqual([
      "triage:unplanned:/sale",
    ]);
    const { queue } = JSON.parse(readFileSync(join(tmp.path, "migration.json"), "utf8"));
    expect(queue).toMatchObject([{ page: "/", status: "todo", round: 1, routeReason: dead }]);
    // Another page links to it too: the card is open.
    const again = triage(2, { deferred: [{ page: "/sale/", reason: "answers 404" }] });
    expect(addCards(tmp.path, again, "/p", 2)).toEqual([]);
    // It was closed, and the link is still dead.
    put("queue-sync.json", { cards: { "triage:unplanned:/sale": { status: "done" } } });
    expect(addCards(tmp.path, again, "/p", 2)).toEqual(["triage:unplanned:/sale@r2"]);
  });

  it("false positive: a page of the plan, one out of scope, and a defect that is no 404 make no card", () => {
    put("routes.json", { version: 1, allow: ["/", "/p", "/new"] });
    const deferred = [
      "/p: answers 404 on the candidate",
      "/blog: answers 404 on the candidate",
      "/new: its title is small",
      "the footer calls an API that answers 404",
    ];
    expect(addCards(tmp.path, triage(1, { deferred }), "/", 1)).toEqual([]);
    expect(addCards(tmp.path, triage(2, { deferred: ["/new: answers 404"] }), "/", 2)).toEqual([
      "triage:unplanned:/new",
    ]);
  });
});

it("a check's count with no names is a card for the triager, and no reason to hold for its reviewer", () => {
  const agent = (name: string) =>
    readFileSync(join(__dirname, "../../../../agents", `${name}.md`), "utf8").replace(/\s+/g, " ");
  expect(agent("triager")).toContain("**A count with no names is a finding.**");
  expect(agent("card-reviewer")).toContain("never hold it for the missing name");
});
