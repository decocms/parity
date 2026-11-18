import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { taskAddCommand, taskLsCommand } from "../../src/commands/task.ts";
import { newTaskId, readTasks } from "../../src/task/inbox.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const hookLib = await import(
  resolve(__dirname, "..", "..", "..", "..", "hooks", "lib", "inbox.mjs")
);
const t = makeTmpDir();
afterEach(() => t.cleanup());
const log = (spy: ReturnType<typeof import("vitest").vi.spyOn>) =>
  spy.mock.calls.map((c) => String(c[0]));

describe("parity task context", () => {
  it("stores only the given context fields, and both readers still parse the line", async () => {
    const { vi } = await import("vitest");
    vi.spyOn(console, "log").mockImplementation(() => {});
    vi.spyOn(console, "error").mockImplementation(() => {});
    expect(
      taskAddCommand("fix", {
        dir: t.path,
        wake: false,
        component: "header",
        page: "/",
        side: "cand",
        selector: "",
      }),
    ).toBe(0);
    const row = JSON.parse(readFileSync(join(t.path, "inbox.jsonl"), "utf8").trim());
    expect(row).toMatchObject({ component: "header", page: "/", side: "cand" });
    expect("selector" in row).toBe(false); // empty = not given
    expect(readTasks(t.path).tasks).toHaveLength(1);
    expect(
      hookLib.parseInbox(readFileSync(join(t.path, "inbox.jsonl"), "utf8")).items,
    ).toHaveLength(1);
    expect(taskAddCommand("x", { dir: t.path, wake: false, side: "both" as never })).toBe(1);
  });
});

describe("parity task", () => {
  it("add appends one inbox line, prints its id, and the id sorts by time", async () => {
    const { vi } = await import("vitest");
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(taskAddCommand("  add the data layer ", { dir: t.path, wake: false })).toBe(0);
    const id = log(out)[0] as string;
    const lines = readFileSync(join(t.path, "inbox.jsonl"), "utf8").trim().split("\n");
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0] as string)).toMatchObject({
      id,
      text: "add the data layer",
      from: "owner",
      via: "cli",
    });
    expect(id).toMatch(/^t-/);
    expect(newTaskId(1000) < newTaskId(2000)).toBe(true);
    expect(newTaskId(35 ** 6) < newTaskId(36 ** 6)).toBe(true); // padding keeps it sortable across a digit
    expect(taskAddCommand("  ", { dir: t.path, wake: false })).toBe(1);
    out.mockRestore();
    err.mockRestore();
  });

  it("ls folds the latest task-status onto each task; no event = pending; bad lines are counted", () => {
    taskAddCommand("one", { dir: t.path, wake: false });
    taskAddCommand("two", { dir: t.path, wake: false });
    taskAddCommand("three", { dir: t.path, wake: false });
    const ids = readTasks(t.path).tasks.map((x) => x.id);
    expect(ids).toHaveLength(3); // floor
    const ev = (o: object) =>
      appendFileSync(
        join(t.path, "events.jsonl"),
        `${JSON.stringify({ ts: "x", type: "task-status", ...o })}\n`,
      );
    ev({ task: ids[0], status: "received" });
    ev({ task: ids[0], status: "deferred", round: 4, reason: "needs the pages built" });
    ev({ task: ids[0], status: "done", pr: 31 });
    ev({ task: ids[1], status: "received" });
    appendFileSync(
      join(t.path, "events.jsonl"),
      `${JSON.stringify({ type: "phase-change" })}\nnot json\n`,
    );
    appendFileSync(join(t.path, "inbox.jsonl"), "garbage\n");
    const { tasks, malformed } = readTasks(t.path);
    expect(tasks.map((x) => x.status)).toEqual(["done", "received", "pending"]);
    // the fold keeps what earlier statuses said until a later one overrides it
    expect(tasks[0]).toMatchObject({ pr: 31, round: 4, reason: "needs the pages built" });
    expect(malformed).toBe(1);
  });

  it("the hook's reader and the CLI's agree on the same file", () => {
    taskAddCommand("one", { dir: t.path, wake: false });
    taskAddCommand("two", { dir: t.path, wake: false });
    const cli = readTasks(t.path).tasks.map((x) => x.id);
    const hook = hookLib.readInbox(t.path).items.map((x: { id: string }) => x.id);
    expect(cli).toHaveLength(2);
    expect(hook).toEqual(cli);
    expect(
      hookLib.undelivered(hookLib.readInbox(t.path).items, cli[0]).map((x: { id: string }) => x.id),
    ).toEqual([cli[1]]);
    expect(existsSync(join(t.path, "inbox.cursor"))).toBe(false);
  });

  it("ls --json prints the tasks", async () => {
    const { vi } = await import("vitest");
    const out = vi.spyOn(console, "log").mockImplementation(() => {});
    taskAddCommand("one", { dir: t.path, wake: false });
    taskLsCommand({ dir: t.path, json: true });
    const parsed = JSON.parse(log(out).at(-1) as string);
    expect(parsed.tasks).toHaveLength(1);
    out.mockRestore();
  });
});
