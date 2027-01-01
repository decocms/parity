import { describe, expect, it } from "vitest";
import type { MigrationCard } from "../../../cockpit/src/lib/hub.ts";
import { cardWords, isArchived, pickRootMigration } from "../../../cockpit/src/lib/migrations.ts";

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

// The list read "no activity for 108 min", "reconcile" and "rodada — · 0/10" of a run that waited for an answer.
describe("a card of the list, in the overview's words", () => {
  const quiet = { status: "stopped" as never, lastEventAt: "2026-11-19T02:00:00Z", ageMin: 108, reason: "no activity for 108 min" };
  it("a run stopped on a question is waiting for the person, and the log's silence is not said over it", () => {
    const w = cardWords(card("acme", "stopped", { runState: quiet, counts: { openQuestions: 1 }, state: { phase: "reconcile" } }));
    expect(w).toMatchObject({ status: "waiting", waitingYou: true, reason: null, phase: "reconciliação", round: null });
  });
  it("without a question: the silence in Portuguese, the round with what the budget counts", () => {
    const w = cardWords(card("acme", "stopped", { runState: quiet, state: { phase: "triage", round: 2, budget: { fixRounds: 10, used: 1 } } }));
    expect(w).toMatchObject({ status: "stopped", waitingYou: false, reason: "sem atividade há 1h48", phase: "triagem" });
    expect(w.round).toBe("Rodada 2 · orçamento: 1 de 10 rodadas");
    expect(cardWords(card("acme", "running", { state: { phase: "parity", round: 0 } })).round).toBe("Rodada 0");
    // A budget with no round yet is no line: "0/10" said nothing of what it counts.
    expect(cardWords(card("acme", "running", { state: { phase: "discovery", budget: { fixRounds: 10, used: 0 } } })).round).toBeNull();
  });
  it("the hub's own run, where it has one, over the log's silence", () => {
    // A recording writes nothing for an hour while its run holds the lease: not "Parado".
    expect(cardWords(card("acme", "stopped", { runState: quiet, run: "running" }))).toMatchObject({ status: "running", reason: null });
    // An answer stopped it and nobody pressed Retomar: not "Rodando".
    expect(cardWords(card("acme", "running", { run: "waiting" })).status).toBe("paused");
    expect(cardWords(card("acme", "running", { run: "failed" })).status).toBe("stopped");
    // A run that ended done, or no hub run at all: the log's status stands.
    expect(cardWords(card("acme", "stopped", { runState: quiet, run: "done" })).status).toBe("stopped");
    expect(cardWords(card("acme", "stopped", { runState: quiet })).status).toBe("stopped");
  });
  it("the log's other shapes, and one it does not know, shown as written", () => {
    const say = (reason: string) => cardWords(card("acme", "waiting", { runState: { ...quiet, reason } })).reason;
    expect(say("waiting for porter (Header) · 12 min")).toBe("esperando porter há 12min");
    expect(say("paused on the account's usage limit until 14:00")).toBe("pausada no limite de uso da conta");
    expect(say("waited for a background agent that is no longer running")).toBe("esperava um agente que não roda mais");
    expect(say("round budget spent")).toBe("round budget spent");
  });
});
