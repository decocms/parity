import { describe, expect, it } from "vitest";
import { W, attemptsOf, historyLine, untestedOf, whyWords } from "../../../cockpit/src/lib/card-words.ts";
import type { CardDetail } from "../../../cockpit/src/lib/hub.ts";
import type { ShotWhy } from "../../src/hub/component-shot.ts";

type Row = CardDetail["timeline"][number];
const row = (over: Partial<Row>): Row => ({ ts: "2026-01-01T00:00:00Z", kind: "event", text: "x", ...over });

describe("a card's pictures, in words", () => {
  it("says every reason the hub can give, and none in code", () => {
    // The codes `component-shot.ts` writes: a new one fails here until it has its sentence.
    const codes: Record<ShotWhy, true> = {
      "no-commit": true,
      "no-branch": true,
      "no-disk": true,
      "no-room": true,
      "no-preview": true,
      "build-failed": true,
      timeout: true,
      "page-failed": true,
      "not-found": true,
      "no-recording": true,
      "not-in-recording": true,
      "no-selector": true,
      "did-not-open": true,
      error: true,
    };
    const all = Object.keys(codes);
    expect(all.length).toBe(14);
    const said = all.map(whyWords);
    for (const s of said) {
      expect(s).not.toBe(whyWords("never-a-code"));
      expect(s).not.toMatch(/[a-z]+-[a-z]+/);
    }
    expect(new Set(said).size).toBe(all.length);
    expect(whyWords("not-found")).toContain("página inteira");
  });

  it("groups the pictures by task, oldest first, each with its attempt", () => {
    const s = (id: string, ts: string, attempt: number, side: "prod" | "cand") =>
      ({ id, ts, attempt, side, agent: "porter", viewport: "mobile" }) as const;
    const a = attemptsOf([s("d-2", "2026-01-02", 2, "cand"), s("d-1", "2026-01-01", 1, "cand"), s("d-1", "2026-01-01", 1, "prod")]);
    expect(a.map((x) => [x.id, x.attempt, x.shots.length])).toEqual([
      ["d-1", 1, 2],
      ["d-2", 2, 1],
    ]);
    expect(attemptsOf([])).toEqual([]);
  });
});

describe("a card's history, in words", () => {
  it("says a port was handed over untested, until a later one is measured", () => {
    const end = (over: object) => row({ text: "port-end", type: "port-end", step: "port", outcome: "ok", ...over });
    expect(historyLine(end({ untested: "the preview failed" }))).toBe("O porter entregou o componente, sem testar no navegador");
    expect(untestedOf([end({ untested: "the preview failed" }), row({ text: "x", type: "port-end", step: "land", outcome: "ok" })])).toBe("the preview failed");
    expect(untestedOf([end({ untested: "the preview failed" }), end({})])).toBeNull();
    expect(untestedOf([])).toBeNull();
  });
  const name = (a: string) => (a.endsWith("porter") ? "Porter" : a);

  it("never shows an event type or an agent's id to a person", () => {
    const rows: Row[] = [
      row({ text: "port-start", type: "port-start", step: "port", attempt: 2 }),
      row({ text: "lessons-given", type: "lessons-given", count: 2 }),
      row({ kind: "agent", text: "parity:porter started: target: component=AcmeHeader", by: "parity:porter" }),
      row({ kind: "agent", text: "parity:porter finished", by: "parity:porter", ended: true, ok: false }),
      row({ text: "port-end", type: "port-end", step: "port", outcome: "ok" }),
      row({ text: "port-end", type: "port-end", step: "land", outcome: "conflict", reason: "it conflicts\nwith more" }),
      row({ text: "self-check", type: "self-check", outcome: "differs" }),
      row({ kind: "status", text: "pending → done", by: "hub" }),
      row({ text: "verification fail against prod", type: "verification", outcome: "fail" }),
      row({ text: "drift-accounted", type: "drift-accounted" }),
    ];
    const lines = rows.map((r) => historyLine(r, name));
    expect(lines).toEqual([
      "O hub passou o componente ao porter (2ª tentativa)",
      "O agente recebeu 2 lições de tarefas anteriores",
      "Porter começou",
      "Porter terminou com falha",
      "O porter entregou o componente",
      "O componente não entrou no lote: it conflicts",
      "O agente conferiu o próprio trabalho: diferente do site atual",
      "Status: Pendente → Pronto (hub)",
      "Verificação contra a loja atual: falhou",
      "Mudança da loja atual considerada",
    ]);
    for (const l of lines) expect(l).not.toMatch(/\b(EVENT|AGENT|port-start|lessons-given|parity:)/);
  });

  it("an older hub's row, with no type, still reads as words", () => {
    // The Atividade screen's label for its type (event-words.ts), never the type itself.
    expect(historyLine(row({ text: "port-start" }), name)).toBe("Port começou");
  });

  it("the card's own words are Portuguese", () => {
    expect(W.taken("3 min", "Porter", 2, "abcdef123")).toBe("Fotografado há 3 min · Porter · 2ª tentativa · commit abcdef1");
    expect(W.prod).toBe("Site atual");
    expect(W.cand).toBe("Site novo");
  });
});

describe("what a person said on the live preview, in the card's history", () => {
  it("says who, what, and that 'está certo' approves nothing", () => {
    const ok = historyLine(row({ type: "component-live-said", outcome: "ok", by: "bia", text: "component-live-said ok at 1440px" }));
    expect(ok).toBe("bia testou ao vivo e disse que está certo (não aprova: quem aprova é o QA)");
    const bad = historyLine(row({ type: "component-live-said", outcome: "problem", by: "hub admin token", text: "component-live-said problem at 390px: o menu não abre" }));
    expect(bad).toBe("Alguém testou ao vivo e apontou um problema: “o menu não abre”");
  });
});
