import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { queueSync } from "../../src/commands/queue.ts";
import { cards } from "../../src/hub/data.ts";
import { setGhRunner } from "../../src/hub/pr-state.ts";
import { diffOverlay, mergeQueue, patchOverlay, queueOf, readOverlay } from "../../src/hub/queue-overlay.ts";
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
