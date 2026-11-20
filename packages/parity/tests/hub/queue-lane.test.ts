import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { queueSync } from "../../src/commands/queue.ts";
import { cards } from "../../src/hub/data.ts";
import { mergedSeen, setGhRunner } from "../../src/hub/pr-state.ts";
import { deriveLane, prNumbers } from "../../src/hub/queue.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";
import { queueOf as mergedQueue } from "../../src/hub/queue-overlay.ts";

afterEach(() => setGhRunner());

const P = (state: "open" | "draft" | "merged" | "closed" | "unknown", mergedAt?: string) => ({
  state,
  mergedAt,
});
const card = (
  status: "todo" | "in_progress" | "in_review" | "done" | "deferred",
  reason?: string,
) => ({ status, reason });

describe("deriveLane", () => {
  const table = [
    ["merged", [P("merged", "2026-01-02")], card("todo"), "done"],
    ["open", [P("open")], card("todo"), "in_review"],
    ["draft", [P("draft")], card("in_review"), "in_progress"],
    ["closed unmerged", [P("closed")], card("in_review"), "todo"],
    ["no PR evidence", [], card("in_progress"), "in_progress"],
    ["gh could not answer", [P("unknown")], card("in_progress"), "in_progress"],
    ["all of several merged", [P("merged"), P("merged"), P("merged")], card("in_review"), "done"],
    ["one of several open", [P("merged"), P("open"), P("merged")], card("done"), "in_review"],
    ["merged + superseded closed", [P("merged"), P("closed")], card("todo"), "done"],
    ["one of several unreadable", [P("merged"), P("unknown")], card("in_review"), "in_review"],
    [
      "deferred with reason after merge",
      [P("merged")],
      card("deferred", "waits for client"),
      "deferred",
    ],
    ["deferred without reason", [P("merged")], card("deferred"), "done"],
    ["newer open PR on a merged card", [P("merged"), P("open")], card("done"), "in_review"],
    ["done is never demoted by a closed PR", [P("closed")], card("done"), "done"],
    ["deferred with reason survives an open PR", [P("open")], card("deferred", "later"), "deferred"],
    ["deferred with reason survives a draft PR", [P("draft")], card("deferred", "later"), "deferred"],
    ["deferred without reason follows an open PR", [P("open")], card("deferred"), "in_review"],
  ] as const;
  it("has cases (floor)", () => expect(table.length).toBeGreaterThan(10));
  it.each(table)("%s", (_n, prs, c, want) => {
    expect(deriveLane(c, [...prs]).status).toBe(want);
  });
  it("closed unmerged carries the note; the merge time is the latest one", () => {
    expect(deriveLane(card("in_review"), [P("closed")]).note).toBe("PR closed without merge");
    expect(
      deriveLane(card("todo"), [P("merged", "2026-01-01"), P("merged", "2026-01-03")]).mergedAt,
    ).toBe("2026-01-03");
  });
  it("reads every number of a multi-PR card", () => {
    expect(prNumbers("67,68, #69")).toEqual([67, 68, 69]);
    expect(prNumbers("follow-up of 12")).toEqual([]);
    expect(prNumbers("https://github.com/o/r/pull/12", "o/r")).toEqual([12]);
    expect(prNumbers("https://github.com/x/y/pull/12", "o/r")).toEqual([]);
    expect(prNumbers(undefined)).toEqual([]);
  });
});

const gh =
  (states: Record<string, { state: string; isDraft?: boolean; mergedAt?: string }>) =>
  async (args: string[]) => {
    const v = states[args[2] as string];
    if (!v) throw new Error("gh down");
    return JSON.stringify(v);
  };
function fixture(queue: unknown[], extra: Record<string, unknown> = {}) {
  const tmp = makeTmpDir("queue-lane");
  mkdirSync(tmp.path, { recursive: true });
  writeFileSync(
    join(tmp.path, "migration.json"),
    JSON.stringify({ phase: "triage", target: { repo: "o/r" }, queue, ...extra }),
  );
  return tmp;
}
const events = (dir: string) => {
  try {
    return readFileSync(join(dir, "events.jsonl"), "utf8")
      .split("\n")
      .filter(Boolean)
      .map((l) => JSON.parse(l));
  } catch {
    return [];
  }
};
const queueOf = (dir: string) =>
  mergedQueue(dir, JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"))) as any;

describe("hub CARDS follows the PRs", () => {
  it("a merged PR sits in done and the lagging status stays visible", async () => {
    setGhRunner(
      gh({
        "63": { state: "MERGED", mergedAt: "2026-01-02T00:00:00Z" },
        "64": { state: "OPEN", isDraft: true },
      }),
    );
    const tmp = fixture([
      { id: "A", title: "a", status: "todo", pr: "63" },
      { id: "B", title: "b", status: "todo", pr: "64" },
      { id: "C", title: "c", status: "in_review" },
    ]);
    cards(tmp.path);
    await new Promise((r) => setTimeout(r, 30));
    const q = cards(tmp.path).queue as Array<Record<string, unknown>>;
    expect(q.map((c) => c.status)).toEqual(["done", "in_progress", "in_review"]);
    expect(q[0]).toMatchObject({
      queueStatus: "todo",
      prState: "merged",
      prAt: "2026-01-02T00:00:00Z",
    });
    expect(q[2]?.queueStatus).toBeUndefined();
    tmp.cleanup();
  });
  it("a merge the hook recorded counts while gh is down", () => {
    setGhRunner(gh({}));
    const tmp = fixture([{ id: "A", title: "a", status: "in_review", pr: "5" }]);
    writeFileSync(
      join(tmp.path, "events.jsonl"),
      `${JSON.stringify({ ts: "2026-01-01T00:00:00Z", type: "pr-merged", pr: 5 })}\n`,
    );
    expect(cards(tmp.path).queue[0]?.status).toBe("done");
    tmp.cleanup();
  });
});

describe("parity queue sync", () => {
  const rows = () => [
    { id: "A", title: "a", status: "in_review", pr: "63" },
    { id: "M", title: "multi", status: "in_review", pr: "67,68" },
    { id: "D", title: "d", status: "deferred", reason: "client call", pr: "70" },
    { id: "X", title: "x", status: "in_review", pr: "71" },
    { id: "N", title: "no pr", status: "in_progress" },
    "CLOSED 2026-01-01: legacy text",
  ];
  const states = {
    "63": { state: "MERGED", mergedAt: "2026-01-02T00:00:00Z" },
    "67": { state: "MERGED", mergedAt: "2026-01-02T00:00:00Z" },
    "68": { state: "MERGED", mergedAt: "2026-01-03T00:00:00Z" },
    "70": { state: "MERGED", mergedAt: "2026-01-02T00:00:00Z" },
    "71": { state: "CLOSED" },
  };

  it("moves cards, emits events, keeps deferred, is idempotent", async () => {
    setGhRunner(gh(states));
    const tmp = fixture(rows(), { currentPage: "/keep-me" });
    const dir = tmp.path;
    writeFileSync(join(dir, "inbox.jsonl"), `${JSON.stringify({ id: "A", text: "owner task" })}\n`);
    const { changes } = await queueSync(dir);
    expect(changes.map((c) => `${c.card}:${c.to}`)).toEqual(["A:done", "M:done", "X:todo"]);
    const q = queueOf(dir);
    expect(q[0]).toMatchObject({
      status: "done",
      prState: "merged",
      mergedAt: "2026-01-02T00:00:00Z",
    });
    expect(q[2].status).toBe("deferred");
    expect(q[3]).toMatchObject({ status: "todo", note: "PR closed without merge" });
    expect(q[4].status).toBe("in_progress");
    expect(q[5]).toBe("CLOSED 2026-01-01: legacy text");
    expect(JSON.parse(readFileSync(join(dir, "migration.json"), "utf8")).currentPage).toBe(
      "/keep-me",
    );
    const ev = events(dir);
    expect(ev.filter((e) => e.type === "status")).toHaveLength(3);
    expect(ev.find((e) => e.type === "status")).toMatchObject({
      kind: "queue",
      by: "queue-sync",
      from: "in_review",
      to: "done",
    });
    expect(ev.filter((e) => e.type === "task-status")).toMatchObject([
      { task: "A", status: "done" },
    ]);
    const before = readFileSync(join(dir, "migration.json"), "utf8");
    expect((await queueSync(dir)).changes).toEqual([]);
    expect(readFileSync(join(dir, "migration.json"), "utf8")).toBe(before);
    expect(events(dir)).toHaveLength(ev.length);
    tmp.cleanup();
  });

  it("dry-run writes nothing; gh failing changes nothing", async () => {
    setGhRunner(gh(states));
    const tmp = fixture(rows());
    const before = readFileSync(join(tmp.path, "migration.json"), "utf8");
    expect((await queueSync(tmp.path, { dryRun: true })).changes.length).toBe(3);
    expect(readFileSync(join(tmp.path, "migration.json"), "utf8")).toBe(before);
    // this used to read pr-state.json: a dry run wrote the PR-state cache, which is what the test must not allow
    expect(existsSync(join(tmp.path, "pr-state.json"))).toBe(false);
    tmp.cleanup();
    // a fresh dir has no cache (merged/closed are kept on disk for good), so gh down means no move
    const cold = fixture(rows());
    setGhRunner(gh({}));
    expect((await queueSync(cold.path)).changes).toEqual([]);
    expect(events(cold.path)).toEqual([]);
    cold.cleanup();
  });
});

describe("queue sync: what it must not touch, and what it clears", () => {
  it("legacy rows with free text get no PR from the text; done is not reopened; deferral keeps an open PR", async () => {
    const asked: string[] = [];
    setGhRunner(async (args) => {
      asked.push(args[2] as string);
      return JSON.stringify({ state: args[2] === "31" ? "CLOSED" : "OPEN" });
    });
    const tmp = fixture([
      { card: "R5-A fixed by PR #31 (merged d3bff38); follow-up of #32" },
      { card: "CLOSED 2026-11-17: R5 fixed by PR #31" },
      { id: "D", title: "d", status: "deferred", reason: "client call", pr: "40" },
      { id: "Z", title: "z", status: "done", pr: "31" },
      { id: "P", title: "p", status: "in_review", pr: "follow-up of 12" },
    ]);
    const { changes } = await queueSync(tmp.path);
    expect(changes).toEqual([]);
    expect(new Set(asked)).toEqual(new Set(["31", "40"])); // never 12, 32 or text-derived numbers
    const q = queueOf(tmp.path);
    expect(q[2]).toMatchObject({ status: "deferred", prState: "open" });
    expect(q[3]).toMatchObject({ status: "done", prState: "closed" });
    expect(q[0]).toEqual({ card: "R5-A fixed by PR #31 (merged d3bff38); follow-up of #32" });
    expect(q[4].status).toBe("in_review");
    tmp.cleanup();
  });

  it("the closed-without-merge note is cleared when a new PR appears; other notes stay", async () => {
    setGhRunner(gh({ "8": { state: "OPEN" }, "9": { state: "OPEN" } }));
    const tmp = fixture([
      { id: "A", title: "a", status: "todo", pr: "8", note: "PR closed without merge" },
      { id: "B", title: "b", status: "todo", pr: "9", note: "owner asked for mobile first" },
    ]);
    await queueSync(tmp.path);
    const q = queueOf(tmp.path);
    expect(q[0]).toMatchObject({ status: "in_review" });
    expect(q[0]).not.toHaveProperty("note");
    expect(q[1].note).toBe("owner asked for mobile first");
    tmp.cleanup();
  });

  it("only open/unknown PRs are asked again: merged is permanent on disk, open lives for the TTL", async () => {
    let calls: string[] = [];
    const states: Record<string, object> = { "1": { state: "MERGED", mergedAt: "2026-01-01T00:00:00Z" }, "2": { state: "OPEN" } };
    const mk = () => async (args: string[]) => {
      if (args[1] === "list") return "[]"; // the run's PR listing, not a card's PR
      calls.push(args[2] as string);
      return JSON.stringify(states[args[2] as string]);
    };
    setGhRunner(mk());
    const tmp = fixture([
      { id: "A", title: "a", status: "todo", pr: "1" },
      { id: "B", title: "b", status: "todo", pr: "2" },
    ]);
    await queueSync(tmp.path);
    expect(calls.sort()).toEqual(["1", "2"]);
    // a new process (memory empty): merged comes from disk, open is still fresh
    calls = [];
    setGhRunner(mk());
    await queueSync(tmp.path);
    expect(calls).toEqual([]);
    // the open entry ages past the TTL: only it is asked
    const f = join(tmp.path, "pr-state.json");
    const c = JSON.parse(readFileSync(f, "utf8"));
    c.prs["1"].at = 0;
    c.prs["2"].at = Date.now() - 10 * 60_000;
    writeFileSync(f, JSON.stringify(c));
    setGhRunner(mk());
    await queueSync(tmp.path);
    expect(calls).toEqual(["2"]);
    expect(JSON.parse(readFileSync(f, "utf8")).syncedAt).toBeGreaterThan(0);
    tmp.cleanup();
  });
});

describe("mergedSeen reads the log incrementally", () => {
  it("picks up appended merges, survives a torn line and a truncated file", () => {
    const tmp = makeTmpDir("merged-seen");
    mkdirSync(tmp.path, { recursive: true });
    const f = join(tmp.path, "events.jsonl");
    const line = (o: object) => `${JSON.stringify({ ts: "2026-01-01T00:00:00Z", ...o })}\n`;
    writeFileSync(f, line({ type: "pr-merged", pr: 5 }) + line({ type: "other", pr: 6 }));
    expect([...mergedSeen(tmp.path)]).toEqual([5]);
    appendFileSync(f, `${line({ type: "pr-merged", pr: 7 })}{"type":"pr-merged","pr":`);
    expect([...mergedSeen(tmp.path)].sort()).toEqual([5, 7]);
    appendFileSync(f, `8,"ts":"x"}\n`);
    expect([...mergedSeen(tmp.path)].sort()).toEqual([5, 7, 8]);
    writeFileSync(f, line({ type: "pr-merged", pr: 9 }));
    expect([...mergedSeen(tmp.path)]).toEqual([9]);
    tmp.cleanup();
  });
});
