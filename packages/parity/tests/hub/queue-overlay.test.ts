import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { queueSync } from "../../src/commands/queue.ts";
import { cards } from "../../src/hub/data.ts";
import { setGhRunner } from "../../src/hub/pr-state.ts";
import { diffOverlay, mergeQueue, patchOverlay, queueOf, readOverlay } from "../../src/hub/queue-overlay.ts";
// @ts-expect-error plain .mjs, no types
import { mergeQueue as hookMerge, patchOverlay as hookPatch } from "../../../../hooks/lib/queue-ops.mjs";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

afterEach(() => setGhRunner());

const queue = () => [
  { id: "B-1", title: "one", status: "todo", pr: null },
  { id: "B-2", title: "two", status: "todo", pr: "7" },
  { id: "free", title: "text", status: "todo", pr: "follow-up of the old one" },
];

describe("queue-sync overlay", () => {
  it("merges over the queue: pr unions, status wins, null drops, free-text pr is left alone", () => {
    const merged = mergeQueue(queue(), {
      "B-1": { pr: "12", status: "done", prState: "merged" },
      "B-2": { pr: "7,9", note: null },
      free: { pr: "3" },
    }) as Array<Record<string, unknown>>;
    expect(merged[0]).toMatchObject({ pr: "12", status: "done", prState: "merged" });
    expect(merged[1]?.pr).toBe("7,9");
    expect(merged[2]?.pr).toBe("follow-up of the old one");
    expect(mergeQueue(queue(), {})).toEqual(queue()); // no overlay: untouched
  });

  // One table, run against the package merge AND the hook's mirror (hooks/lib/queue-ops.mjs).
  const mergeTable: Array<[string, unknown[], Record<string, unknown>, Record<string, unknown>]> = [
    ["patch wins while migration.json is as it was", [{ id: "A", status: "todo" }], { A: { status: "done", was: { status: "todo" } } }, { status: "done" }],
    ["a later status edit in migration.json wins", [{ id: "A", status: "todo" }], { A: { status: "done", was: { status: "in_progress" } } }, { status: "todo" }],
    ["a later deferral wins", [{ id: "A", status: "deferred", reason: "r" }], { A: { status: "done", was: { status: "todo" } } }, { status: "deferred" }],
    ["a later note edit wins over a note drop", [{ id: "A", note: "mine" }], { A: { note: null, was: { note: "old" } } }, { note: "mine" }],
    ["a later pr edit replaces the linked one", [{ id: "A", pr: "9" }], { A: { pr: "7", was: { pr: null } } }, { pr: "9" }],
    ["pr unions while unedited", [{ id: "A", pr: "5" }], { A: { pr: "6", was: { pr: "5" } } }, { pr: "5,6" }],
    ["prUnlink removes a wrong link", [{ id: "A", pr: "5" }], { A: { pr: "5,6", prUnlink: [6] } }, { pr: "5" }],
    ["legacy patch without was still overrides", [{ id: "A", status: "todo" }], { A: { status: "done" } }, { status: "done" }],
  ];
  it("an observed row joins the queue until the base has one of that id: no duplicate, base wins (pkg and hook)", () => {
    const ov = { "V8-X": { observed: { id: "V8-X", title: "t", status: "in_progress", from: "observed" }, pr: "9" } };
    for (const fn of [mergeQueue, hookMerge as typeof mergeQueue]) {
      const a = fn([{ id: "A", status: "todo" }], ov as never) as Array<Record<string, unknown>>;
      expect(a.map((r) => r.id)).toEqual(["A", "V8-X"]);
      expect(a[1]).toMatchObject({ from: "observed", pr: "9" });
      const b = fn([{ id: "A", status: "todo" }, { id: "v8-x", title: "real", status: "todo" }], ov as never) as Array<Record<string, unknown>>;
      expect(b.length).toBe(2);
      expect(b[1]).not.toHaveProperty("observed");
    }
  });

  it("recency table: the same answers from the package and the hook's mirror", () => {
    expect(mergeTable.length).toBeGreaterThan(5);
    for (const [name, q, ov, want] of mergeTable)
      for (const [who, fn] of [["pkg", mergeQueue], ["hook", hookMerge as typeof mergeQueue]] as const)
        expect((fn(q, ov as never) as Array<Record<string, unknown>>)[0], `${who}: ${name}`).toMatchObject(want);
  });

  it("diffOverlay records what migration.json held (`was`) and patchOverlay keeps the first-known per field fresh", () => {
    const raw = [{ id: "A", status: "todo" }];
    const after = [{ id: "A", status: "done" }];
    expect(diffOverlay([{ id: "A", status: "todo" }], after, raw)).toEqual({ A: { status: "done", was: { status: "todo" } } });
  });

  it("diffOverlay captures only what changed, patchOverlay accumulates per card", () => {
    const tmp = makeTmpDir("overlay");
    mkdirSync(tmp.path, { recursive: true });
    const before = JSON.parse(JSON.stringify(queue()));
    const after = queue();
    (after[0] as Record<string, unknown>).pr = "12";
    patchOverlay(tmp.path, diffOverlay(before, after));
    patchOverlay(tmp.path, { "B-1": { status: "done" } });
    expect(readOverlay(tmp.path)).toEqual({ "B-1": { pr: "12", status: "done" } });
    expect(existsSync(join(tmp.path, "migration.json"))).toBe(false);
    tmp.cleanup();
  });

  it("both writers keep the keys they do not own (the `board` record standalone QA writes next to `cards`)", () => {
    for (const [who, patch] of [["pkg", patchOverlay], ["hook", hookPatch]] as const) {
      const tmp = makeTmpDir("overlay-keys");
      const board = { source: "studio", syncedAt: "2026-12-21T00:00:00.000Z", ok: true, read: 3 };
      writeFileSync(join(tmp.path, "queue-sync.json"), JSON.stringify({ cards: { "B-1": { pr: "12" } }, board }));
      (patch as (d: string, p: unknown) => void)(tmp.path, { "B-1": { status: "done" } });
      const f = JSON.parse(readFileSync(join(tmp.path, "queue-sync.json"), "utf8"));
      expect(f.board, who).toEqual(board);
      expect(f.cards["B-1"], who).toEqual({ pr: "12", status: "done" });
      tmp.cleanup();
    }
  });

  it("a link survives the orchestrator's whole-state write, and the hub shows the merged card as done", async () => {
    const tmp = makeTmpDir("overlay-sync");
    mkdirSync(tmp.path, { recursive: true });
    const dir = tmp.path;
    const state = { phase: "triage", target: { repo: "o/r" }, queue: queue().slice(0, 1) };
    writeFileSync(join(dir, "migration.json"), JSON.stringify(state));
    writeFileSync(join(dir, "events.jsonl"), `${JSON.stringify({ ts: "2026-01-01T00:00:00Z", type: "phase-change" })}\n`);
    setGhRunner(async (args: string[]) =>
      args[1] === "list"
        ? JSON.stringify([{ number: 12, title: "fix B-1: thing", headRefName: "fwup/b-1", state: "MERGED", mergedAt: "2026-01-02T00:00:00Z" }])
        : JSON.stringify({ state: "MERGED", mergedAt: "2026-01-02T00:00:00Z" }),
    );
    await queueSync(dir);
    // sync wrote the overlay and left migration.json alone
    expect(JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"))).toEqual(state);
    expect(readOverlay(dir)["B-1"]).toMatchObject({ pr: "12" });

    // the orchestrator's once-per-cycle write: its stale in-memory queue, `pr: null`
    writeFileSync(join(dir, "migration.json"), JSON.stringify({ ...state, round: 3 }));
    expect((queueOf(dir, JSON.parse(readFileSync(join(dir, "migration.json"), "utf8")))[0] as { pr: string }).pr).toBe("12");

    cards(dir);
    await new Promise((r) => setTimeout(r, 30));
    expect(cards(dir).queue[0]).toMatchObject({ status: "done", pr: "12" });
    tmp.cleanup();
  });
});

describe("queue sync observed cards", () => {
  it("a card seen only on agent-start gets an overlay row, titled by its PR, and no duplicate once queued", async () => {
    const tmp = makeTmpDir();
    writeFileSync(join(tmp.path, "migration.json"), JSON.stringify({ queue: [{ id: "A-1", title: "a", status: "todo" }] }));
    const ev = (o: object) => `${JSON.stringify({ ts: "2026-11-18T00:00:00Z", ...o })}\n`;
    writeFileSync(
      join(tmp.path, "events.jsonl"),
      ev({ type: "agent-start", agent: "fixer", card: "V8-STALE-CHUNK" }) + ev({ type: "agent-start", agent: "qa", card: "pr-5" }) + ev({ type: "agent-start", agent: "qa", card: "A-1" }),
    );
    setGhRunner(async (args: string[]) =>
      args.includes("list")
        ? JSON.stringify([{ number: 120, title: "fwup V8-STALE-CHUNK: reload", headRefName: "fwup/v8-stale-chunk", state: "OPEN" }])
        : JSON.stringify({ state: "OPEN", isDraft: false }),
    );
    await queueSync(tmp.path);
    const q = queueOf(tmp.path, JSON.parse(readFileSync(join(tmp.path, "migration.json"), "utf8"))) as Array<Record<string, unknown>>;
    expect(q.map((r) => r.id)).toEqual(["A-1", "V8-STALE-CHUNK"]); // not pr-5, not A-1 twice
    expect(q[1]).toMatchObject({ title: "fwup V8-STALE-CHUNK: reload", from: "observed", pr: "120" });
    await queueSync(tmp.path); // idempotent: the row is in the merged queue now
    expect(readOverlay(tmp.path)["V8-STALE-CHUNK"]?.observed).toBeTruthy();
    expect(JSON.parse(readFileSync(join(tmp.path, "migration.json"), "utf8")).queue).toHaveLength(1);
    // the orchestrator queues it: one row, the base's
    const state = { queue: [{ id: "V8-STALE-CHUNK", title: "real", status: "todo" }] };
    expect(queueOf(tmp.path, state)).toHaveLength(1);
    tmp.cleanup();
  });
});
