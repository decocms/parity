import { describe, expect, it } from "vitest";
import { activityRows, eventLine } from "../../../cockpit/src/lib/activity.ts";
import { itemWord } from "../../../cockpit/src/lib/home.ts";
import type { HubEvent } from "../../../cockpit/src/lib/hub.ts";
import { S, eventWord, phaseWord, stopWord } from "../../../cockpit/src/lib/strings.ts";
import { contractView } from "../../src/hub/contract.ts";
import { PHASE_STEPS } from "../../src/hub/data.ts";
import { makeTmpDir } from "../helpers/tmp-dir.ts";

const ts = "2026-03-01T12:00:00.000Z";
const ev = (type: string, rest: Record<string, unknown> = {}): HubEvent => ({ ts, type, ...rest });

describe("the run's details say what happened in Portuguese", () => {
  it("names an event, a phase and a stop reason; an unknown one shows its raw name, never blank", () => {
    expect(eventWord("phase-change")).toBe("mudou de fase");
    expect(eventWord("loop-stop")).toBe("parou");
    expect(eventWord("brand-new-event")).toBe("brand-new-event");
    expect(phaseWord("fix")).toBe("correção");
    expect(phaseWord("brand-new-phase")).toBe("brand-new-phase");
    expect(S.phase("triage")).toBe("fase triagem");
    expect(stopWord("fix-round-budget")).toBe("acabaram as rodadas do orçamento");
    expect(stopWord("brand-new-reason")).toBe("brand-new-reason");
  });

  it("every phase the hub draws has a word", () => {
    expect(PHASE_STEPS.length).toBeGreaterThanOrEqual(10);
    // The round's own steps (data.ts RoundStep), which the stepper's label reads.
    const ids = [...PHASE_STEPS.map((p) => p.id), "triage", "fix", "measure", "hunt", "handover"];
    expect(ids.filter((id) => !S.phaseName[id])).toEqual([]);
  });

  it("every item of the run contract has a label, not its key", () => {
    const tmp = makeTmpDir("details-words-");
    try {
      const items = contractView(tmp.path).items;
      expect(items.length).toBeGreaterThanOrEqual(20);
      expect(items.map((i) => i.item).filter((k) => itemWord(k) === k)).toEqual([]);
    } finally {
      tmp.cleanup();
    }
  });

  const CASES: Array<[HubEvent, string]> = [
    [ev("phase-change", { phase: "fix", round: 3 }), "fase → correção (rodada 3)"],
    [ev("phase-change", { phase: "brand-new-phase" }), "fase → brand-new-phase"],
    [ev("score", { score: 83, page: "/shoes" }), "nota 83 em /shoes"],
    [ev("agent-start", { task: "port Header" }), "começou: port Header"],
    [ev("agent-stop", { ok: false }), "parou com erro"],
    [ev("agent-stop", { ok: true }), "terminou"],
    [ev("question-parked", { id: "q-1" }), "pergunta registrada (q-1)"],
    [ev("loop-stop", { reason: "parked-only" }), "só sobraram perguntas para você"],
    [ev("loop-stop", { reason: "brand-new-reason" }), "brand-new-reason"],
    [ev("loop-stop"), "parou"],
    [ev("resumed", { detail: "raised the budget" }), "raised the budget"],
    [ev("halt-start", { reason: "usage-limit" }), "limite de uso da conta"],
    // Names a person searches for stay as written.
    [ev("commit", { page: "/shoes", sha: "abc1234" }), "/shoes · abc1234"],
    [ev("commit"), "commit"],
    [ev("brand-new-event", { text: "something" }), "something"],
    [ev("brand-new-event"), "brand-new-event"],
    [ev("status", { name: "Header", from: "pending", to: "done" }), "Header: Pendente → Pronto"],
    [ev("status", { name: "Header", to: "brand-new" }), "Header: — → brand-new"],
    [ev("step-start", { step: "measure", page: "/shoes" }), "medição · /shoes"],
  ];
  it.each(CASES)("the activity table's line for %o", (e, line) => {
    expect(eventLine(e)).toBe(line);
  });
  it("covers the cases above", () => expect(CASES.length).toBe(19));

  it("the activity screen says a stop and a halt the same way, and an unknown event by its name", () => {
    const rows = activityRows(
      [
        ev("loop-stop", { reason: "fix-round-budget" }),
        ev("halt-start", { reason: "usage-limit" }),
        ev("brand-new-event"),
      ],
      true,
    );
    expect(rows.map((r) => r.what)).toEqual([
      "brand-new-event",
      "limite de uso da conta",
      "acabaram as rodadas do orçamento",
    ]);
  });

  it("says production's own variation in four different ways, and 'not checked' never reads as 'steady'", () => {
    const V = S.pages.varies;
    const words = [V.steady, V.varies(1), V.varies(3), V.unsteady, V.unchecked];
    expect(new Set(words).size).toBe(5);
    expect(V.varies(1)).toContain("1 região ");
    expect(V.varies(3)).toContain("3 regiões");
    // A wrong size inside such a region still counts (expected-divergence.ts): the line must not promise more.
    expect(V.varies(1)).toContain("tamanho errado conta");
    for (const w of words) expect(w.length).toBeGreaterThan(20);
  });
});
