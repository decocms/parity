import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { queueSyncCommand } from "../../src/commands/queue.ts";
import { setGhRunner } from "../../src/hub/pr-state.ts";
import { SYNC_TOKEN_ENV } from "../../src/hub/queue-sync-launch.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

afterEach(() => {
  setGhRunner();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

const seed = (dir: string) => {
  writeFileSync(join(dir, "migration.json"), JSON.stringify({ target: { repo: "o/r" }, queue: [{ id: "A-1", title: "a", status: "in_review", pr: "5" }] }));
  writeFileSync(join(dir, "queue-sync.lock"), JSON.stringify({ pid: process.pid, start: Date.now(), pst: "", token: "tok" }));
  vi.stubEnv(SYNC_TOKEN_ENV, "tok");
  vi.spyOn(console, "log").mockImplementation(() => {});
};
const syncedAt = (dir: string) => (existsSync(join(dir, "pr-state.json")) ? JSON.parse(readFileSync(join(dir, "pr-state.json"), "utf8")).syncedAt : undefined);

describe("parity queue sync, as the detached child of a launcher", () => {
  it("removes the lock that names its token on exit, and leaves another sync's lock alone", async () => {
    const t = makeTmpDir();
    seed(t.path);
    setGhRunner(async () => JSON.stringify({ state: "OPEN", isDraft: false }));
    expect(await queueSyncCommand({ dir: t.path })).toBe(0);
    expect(existsSync(join(t.path, "queue-sync.lock"))).toBe(false);

    writeFileSync(join(t.path, "queue-sync.lock"), JSON.stringify({ pid: process.pid, start: Date.now(), token: "other" }));
    await queueSyncCommand({ dir: t.path });
    expect(existsSync(join(t.path, "queue-sync.lock"))).toBe(true);
    t.cleanup();
  });

  it("releases the lock when the sync throws", async () => {
    const t = makeTmpDir();
    seed(t.path);
    writeFileSync(join(t.path, "migration.json"), "{ not json");
    expect(await queueSyncCommand({ dir: t.path })).toBe(1);
    expect(existsSync(join(t.path, "queue-sync.lock"))).toBe(false);
    t.cleanup();
  });

  it("GitHub answering for no PR is 'nothing compared' (exit 2, no syncedAt), not 'in step'", async () => {
    const t = makeTmpDir();
    seed(t.path);
    setGhRunner(async () => {
      throw new Error("gh down");
    });
    expect(await queueSyncCommand({ dir: t.path })).toBe(2);
    const out = vi.mocked(console.log).mock.calls.flat().join("\n");
    expect(out).toContain("nothing compared");
    expect(out).not.toContain("in step");
    expect(syncedAt(t.path)).toBeUndefined();
    t.cleanup();
  });

  it("an answered PR sets syncedAt; a queue with no PR at all is in step and sets it too", async () => {
    const t = makeTmpDir();
    seed(t.path);
    setGhRunner(async () => JSON.stringify({ state: "OPEN", isDraft: false }));
    await queueSyncCommand({ dir: t.path });
    expect(syncedAt(t.path)).toBeGreaterThan(0);
    const bare = makeTmpDir();
    writeFileSync(join(bare.path, "migration.json"), JSON.stringify({ queue: [{ id: "B", status: "todo" }] }));
    expect(await queueSyncCommand({ dir: bare.path })).toBe(0);
    expect(syncedAt(bare.path)).toBeGreaterThan(0);
    t.cleanup();
    bare.cleanup();
  });

  it("a failing sync records its exit and says so once per streak; a dry run records nothing; a good run clears it", async () => {
    const t = makeTmpDir();
    seed(t.path);
    setGhRunner(async () => {
      throw new Error("gh down");
    });
    const failed = () => (existsSync(join(t.path, "events.jsonl")) ? readFileSync(join(t.path, "events.jsonl"), "utf8").split("\n").filter((l) => l.includes("queue-sync-failed")) : []);
    const fail = () => JSON.parse(readFileSync(join(t.path, "pr-state.json"), "utf8")).syncFail;
    await queueSyncCommand({ dir: t.path, dryRun: true });
    expect(existsSync(join(t.path, "pr-state.json"))).toBe(false);
    await queueSyncCommand({ dir: t.path });
    await queueSyncCommand({ dir: t.path });
    expect(failed()).toHaveLength(1);
    expect(JSON.parse(failed()[0] as string)).toMatchObject({ type: "queue-sync-failed", exit: 2 });
    expect(fail()).toMatchObject({ exit: 2, streak: 2 });
    setGhRunner(async (args) => (args.includes("list") ? "[]" : JSON.stringify({ state: "OPEN", isDraft: false })));
    await queueSyncCommand({ dir: t.path });
    expect(fail()).toBeUndefined();
    t.cleanup();
  });
});
