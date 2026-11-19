import { describe, expect, it } from "vitest";
import type { MigrationCard } from "../../../cockpit/src/lib/hub.ts";
import { isArchived, pickRootMigration } from "../../../cockpit/src/lib/migrations.ts";

const card = (id: string, status: string, over: Partial<MigrationCard> = {}): MigrationCard => ({
  id, name: id, kind: "local", reachable: true, site: null, state: null, scores: [], phases: [], counts: null, agents: 0,
  runState: { status: status as never, lastEventAt: "2026-11-19T02:00:00Z", ageMin: 0, reason: null },
  ...over,
});

describe("hub root", () => {
  it("opens the running migration, not the archived one that happens to sort first", () => {
    const list = [card(".parity-v7", "stopped"), card("target", "running", { agents: 3 })];
    expect(pickRootMigration(list)?.id).toBe("target");
  });
  it("an archived run is skipped even when it is running", () => {
    expect(pickRootMigration([card(".old", "running"), card("site-archived", "running")])).toBeNull();
  });
  it("several running: the one that moved last", () => {
    const a = card("a", "running", { runState: { status: "running", lastEventAt: "2026-11-19T01:00:00Z", ageMin: 0, reason: null } });
    const b = card("b", "running", { runState: { status: "running", lastEventAt: "2026-11-19T05:00:00Z", ageMin: 0, reason: null } });
    expect(pickRootMigration([a, b])?.id).toBe("b");
  });
  it("nothing running, or an unreachable one: the grid decides (null), so a stopped run waiting on its owner is not hidden", () => {
    expect(pickRootMigration([card("a", "stopped"), card("b", "waiting")])).toBeNull();
    expect(pickRootMigration([card("a", "running", { reachable: false })])).toBeNull();
    expect(pickRootMigration([])).toBeNull();
  });
  it("an agent at work counts as live even when the run reads waiting", () => {
    expect(pickRootMigration([card("a", "waiting", { agents: 1 })])?.id).toBe("a");
  });
  it("archived means put away, not merely stopped", () => {
    expect(isArchived({ id: ".parity-v7", name: ".parity-v7" })).toBe(true);
    expect(isArchived({ id: "loja-frozen", name: "Loja" })).toBe(true);
    expect(isArchived({ id: "target", name: "target" })).toBe(false);
    expect(isArchived({ id: "frozen-yogurt-shop", name: "Frozen Yogurt" })).toBe(false);
  });
});
