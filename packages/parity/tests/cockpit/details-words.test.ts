import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { activityRows, eventLine, shownLine } from "../../../cockpit/src/lib/activity.ts";
import { itemWord, valueWords } from "../../../cockpit/src/lib/home.ts";
import type { HubEvent } from "../../../cockpit/src/lib/hub.ts";
import { capabilityLabel, capabilityOrigin, readinessLabel, readinessReason } from "../../../cockpit/src/lib/readiness.ts";
import { S, eventWord, phaseWord, stopWord } from "../../../cockpit/src/lib/strings.ts";
import { contractView } from "../../src/hub/contract.ts";
import { PHASE_STEPS } from "../../src/hub/data.ts";
import { readiness } from "../../src/hub/readiness.ts";
import { CAPABILITIES, capabilitiesView } from "../../src/scope/capabilities.ts";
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

  it("the go-live list says a reason in plain words by its code, with the server's sentence one click away", () => {
    const tmp = makeTmpDir("details-ready-");
    try {
      // A migration that measured nothing: every item that names a command or a file is here.
      writeFileSync(join(tmp.path, "migration.json"), JSON.stringify({ phase: "fix", parity: { target: "high" } }));
      const r = readiness(tmp.path);
      const coded = r.items.filter((i) => i.code);
      expect(coded.length).toBeGreaterThanOrEqual(6);
      expect(coded.map((i) => i.code).filter((c) => !S.ready.reason[c!])).toEqual([]);
      for (const i of coded) {
        const why = readinessReason(i);
        expect(why.technical).toBe(i.detail);
        expect(why.text).not.toMatch(/parity |\.md|\.json|\(/);
      }
      const score = r.items.find((i) => i.id === "score")!;
      expect(readinessReason(score).text).toBe("Nenhuma nota-alvo foi definida");
      expect(readinessLabel(r.items.find((i) => i.id === "drift")!, r)).toBe("Mudanças da loja atual desde o corte já trazidas");
      expect(readinessLabel(r.items.find((i) => i.id === "qa-sweep")!, r)).toBe("Varredura final de QA sem achado aberto");
    } finally {
      tmp.cleanup();
    }
  });

  it("an unknown or absent code shows the server's sentence as it came; standalone QA keeps its own names", () => {
    expect(readinessReason({ detail: "something new", code: "brand-new-code" })).toEqual({ text: "something new" });
    expect(readinessReason({ detail: "0 abertos de 3 cards" })).toEqual({ text: "0 abertos de 3 cards" });
    const item = { id: "qa-sweep", label: "qa-sweep rodou sem achado" };
    expect(readinessLabel(item, { standalone: { profile: "p", output: "o" } })).toBe("qa-sweep rodou sem achado");
    expect(readinessLabel({ id: "brand-new", label: "Algo novo" }, {})).toBe("Algo novo");
    expect(readinessLabel({ ...item, label: "qa-sweep rodou sem achado (site-wide)" }, {})).toBe("Varredura final de QA sem achado aberto (site inteiro)");
  });

  it("a milestone's count agrees in number and uses the go-live list's word", () => {
    expect(S.ms.fail(1)).toBe("1 bloqueando");
    expect(`${S.ms.fail(1)} · ${S.ms.unknown(8)}`).toBe("1 bloqueando · 8 sem medição");
  });

  it("every capability has a Portuguese label; an unknown one shows its key", () => {
    const ids = Object.keys(CAPABILITIES);
    expect(ids.length).toBeGreaterThanOrEqual(6);
    expect(ids.filter((id) => !S.capabilities.label[id])).toEqual([]);
    expect(capabilityLabel({ id: "brand-new", description: "something new" })).toEqual(["brand-new", "something new"]);
    // The note under the list no longer says that what shows off is not off.
    expect(S.capabilities.notInForce).not.toMatch(/nada é desligado/);
  });

  it("every default reason the registry gives has a word", () => {
    const tmp = makeTmpDir("details-caps-");
    try {
      writeFileSync(join(tmp.path, "migration.json"), JSON.stringify({ siteProfile: "content" }));
      writeFileSync(join(tmp.path, "intake.json"), JSON.stringify({ accounts: { loginTest: "none" }, scope: { cmsContent: false } }));
      const v = capabilitiesView(tmp.path);
      if (!v.capabilities) throw new Error("registry unreadable");
      const coded = v.capabilities.filter((c) => c.reasonCode);
      expect(coded.length).toBeGreaterThanOrEqual(4);
      expect(new Set(coded.map((c) => c.reasonCode))).toEqual(new Set(["content-site", "cms-content-off"]));
      for (const c of coded) expect(capabilityOrigin(c, v.siteProfile ?? null)).toBe(`valor padrão: ${S.capabilities.why[c.reasonCode!]}`);
    } finally {
      tmp.cleanup();
    }
    const tmp2 = makeTmpDir("details-caps-");
    try {
      writeFileSync(join(tmp2.path, "intake.json"), JSON.stringify({ accounts: { loginTest: "none" } }));
      const v = capabilitiesView(tmp2.path);
      if (!v.capabilities) throw new Error("registry unreadable");
      expect(v.capabilities.find((c) => c.id === "login")?.reasonCode).toBe("login-test-none");
    } finally {
      tmp2.cleanup();
    }
  });

  it("a contract row with no value says so, and each origin gets a true word", () => {
    expect(valueWords({ item: "pages", value: null, from: "unset" })).toBe("não definido");
    // A value with no word of its own (a repository) is shown as written, not "see the raw value".
    expect(valueWords({ item: "source", value: "acme/store", from: "state" })).toBe("acme/store");
    expect(valueWords({ item: "source", value: "live-only", from: "state" })).toBe("sem código: a loja no ar é a fonte");
    const froms = ["state", "qa", "intake", "default", "unset"] as const;
    expect(froms.map((f) => S.mig.fromWord[f])).toEqual(["salvo na migração", "do perfil de QA", "do formulário", "valor padrão", "não definido"]);
  });

  it("says migration where a person reads the migration, and the loop's centre names the round", () => {
    expect(S.section.where).toBe("Onde a migração está");
    expect(S.where.setupDone).toBe("Preparação pronta");
    expect(S.where.centre("pages", 3, 10)).toBe("páginas · rodada 3 de 10");
    expect(S.where.centre("brand-new-stage", 3, 10)).toBe("brand-new-stage · rodada 3 de 10");
    expect(S.where.centre(undefined, 2, 10)).toBe("estágio não registrado · rodada 2 de 10");
  });

  it("the activity table leaves out a line that only repeats the event's name", () => {
    expect(shownLine("loop-tick", eventLine(ev("loop-tick")))).toBe("");
    expect(shownLine("loop-stop", eventLine(ev("loop-stop")))).toBe("");
    expect(shownLine("score", eventLine(ev("score", { score: 78, page: "/" })))).toBe("nota 78 em /");
    expect(shownLine("brand-new-event", eventLine(ev("brand-new-event", { text: "something" })))).toBe("something");
  });
});
