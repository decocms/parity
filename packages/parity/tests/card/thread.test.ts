import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { appendCard, cardSlug, readCard } from "../../src/card/thread.ts";
import { cardLogCommand } from "../../src/commands/card.ts";
import { taskAddCommand } from "../../src/commands/task.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

describe("card thread", () => {
  it("appends, reads newest first, and slugs the component", () => {
    const dir = makeTmpDir("parity-card-").path;
    appendCard(dir, "Header Menu", { kind: "outcome", text: "ported", agent: "porter" });
    appendCard(dir, "Header Menu", { kind: "verdict", text: "qa: 2 deltas" });
    expect(cardSlug("Header Menu")).toBe("header-menu");
    const got = readCard(dir, "Header Menu");
    expect(got.map((e) => e.kind)).toEqual(["verdict", "outcome"]); // floor + order
    expect(readCard(dir, "nope")).toEqual([]);
  });
  it("caps by count and chars but always keeps the newest", () => {
    const dir = makeTmpDir("parity-card-").path;
    for (let i = 0; i < 20; i++) appendCard(dir, "c", { kind: "comment", text: `n${i} ${"x".repeat(300)}` });
    expect(readCard(dir, "c", 5)).toHaveLength(5);
    const capped = readCard(dir, "c", 20, 700);
    expect(capped.length).toBeGreaterThan(0);
    expect(capped.length).toBeLessThan(5);
    expect(capped[0]?.text).toMatch(/^n19/);
    expect(readCard(dir, "c", 20, 1)).toHaveLength(1);
  });
  it("`card log` rejects an unknown kind and emits card-thread", () => {
    const dir = makeTmpDir("parity-card-").path;
    expect(cardLogCommand("c", { dir, kind: "gossip", text: "x" })).toBe(1);
    expect(cardLogCommand("c", { dir, kind: "decision", text: "defer" })).toBe(0);
    const ev = JSON.parse(readFileSync(join(dir, "events.jsonl"), "utf8").trim());
    expect(ev).toMatchObject({ type: "card-thread", component: "c", kind: "decision" });
  });
});

describe("task add --comment", () => {
  it("requires --component and writes kind:comment", () => {
    const dir = makeTmpDir("parity-card-").path;
    expect(taskAddCommand("looks off", { dir, comment: true, wake: false })).toBe(1);
    expect(taskAddCommand("looks off", { dir, comment: true, component: "hero", wake: false })).toBe(0);
    const row = JSON.parse(readFileSync(join(dir, "inbox.jsonl"), "utf8").trim());
    expect(row).toMatchObject({ kind: "comment", component: "hero" });
  });
});
