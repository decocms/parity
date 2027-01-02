import { describe, expect, it } from "vitest";
import {
  type PlanBoardData,
  type PlanCard,
  filterRows,
  headline,
  laneGroups,
  portingLine,
  roleWords,
  rowsOf,
  titleOf,
} from "../../../cockpit/src/lib/plan-board.ts";
import type { BoardCard } from "../../../cockpit/src/lib/studio-board.ts";

const card = (
  over: Partial<PlanCard> & Pick<PlanCard, "id" | "kind" | "step">,
  order = 0,
): PlanCard => ({
  lane: "todo",
  group: "setup",
  order,
  ...over,
});
const board = (cards: PlanCard[], over: Partial<PlanBoardData> = {}): PlanBoardData => ({
  plan: "ok",
  phase: "porting",
  cards: cards.map((c, i) => ({ ...c, order: i })),
  decision: null,
  porting: null,
  ...over,
});
const none = { search: "", kinds: new Set<never>(), page: "", agent: "", showHidden: false };

const CARDS: PlanCard[] = [
  card({ id: "step:plan", kind: "setup", step: "plan", lane: "done" }),
  card({
    id: "component:HeaderSection",
    kind: "component",
    step: "port",
    subject: "HeaderSection",
    role: "header",
    group: "components",
    lane: "in_review",
    missing: "merge",
    pr: 7,
    agent: "porter",
  }),
  card({
    id: "component:NavSection",
    kind: "component",
    step: "port",
    subject: "NavSection",
    role: "nav",
    group: "components",
    lane: "doing",
    working: true,
    agent: "porter",
  }),
  card({
    id: "component:HeroSection",
    kind: "component",
    step: "port",
    subject: "HeroSection",
    role: "hero",
    group: "components",
    waits: ["component:NavSection"],
    agent: "porter",
    next: true,
  }),
  card({ id: "step:build", kind: "setup", step: "build", agent: "builder" }),
  card({
    id: "page:/:measure",
    kind: "page",
    step: "measure",
    subject: "/",
    role: "home",
    group: "/",
    pages: ["/"],
    waits: ["step:build", "component:HeroSection"],
  }),
  card({
    id: "page:/:fix",
    kind: "fix",
    step: "fix",
    subject: "/",
    role: "home",
    group: "/",
    pages: ["/"],
    agent: "fixer",
  }),
  card({
    id: "page:/shoes:gate",
    kind: "page",
    step: "gate",
    subject: "/shoes",
    role: "plp",
    group: "/shoes",
    pages: ["/shoes"],
    score: 72,
    target: 90,
  }),
];

describe("a card in a shop person's words, the raw id under details", () => {
  const rows = rowsOf(board(CARDS), []);
  const at = (id: string) => rows.find((r) => r.id === id);

  it("names by the plan's role and page kind, keeps the raw id", () => {
    expect(rows).toHaveLength(CARDS.length);
    expect(at("component:HeaderSection")).toMatchObject({
      title: "Cabeçalho",
      raw: "component:HeaderSection",
      ref: "HeaderSection",
    });
    expect(at("page:/:measure")?.title).toBe("Medir Página inicial");
    expect(at("page:/shoes:gate")?.title).toBe("Fechar Categoria /shoes na meta");
    expect(
      titleOf(
        card({
          id: "component:X",
          kind: "component",
          step: "port",
          subject: "X",
          role: "size-guide-drawer",
        }),
      ),
    ).toBe("Size guide drawer");
  });

  it("says what a landed component misses, what a card waits for, who will do it", () => {
    expect(at("component:HeaderSection")?.lines).toEqual([
      "falta o merge do lote (PR #7)",
      "feito por: Pedro Porteiro",
    ]);
    expect(at("component:NavSection")?.lines).toEqual(["fazendo agora: Pedro Porteiro"]);
    expect(at("component:HeroSection")?.lines).toEqual([
      "espera: menu",
      "vai fazer: Pedro Porteiro",
    ]);
    expect(at("page:/:measure")?.lines).toEqual([
      "espera: instalação e build, banner principal",
      "QA valida depois que os componentes dela estiverem prontos",
    ]);
    expect(at("page:/:fix")?.lines[0]).toBe("quantas rodadas, só se sabe depois de medir e do QA");
    expect(at("page:/shoes:gate")?.lines).toEqual(["nota 72, meta 90"]);
  });

  it("the queue's tasks and findings join as fixes; its component cards do not (the plan has them)", () => {
    const q = [
      {
        id: "c:HeaderSection",
        kind: "component",
        title: "HeaderSection",
        ref: "HeaderSection",
        lane: "in_review",
      },
      {
        id: "h:1",
        kind: "hunter",
        title: "Preço some no celular",
        ref: "f-1",
        lane: "in_progress",
      },
    ].map((x) => ({
      priority: "medium",
      tags: [],
      agents: [],
      hidden: false,
      pages: [],
      ...x,
    })) as BoardCard[];
    const all = rowsOf(board(CARDS), q);
    expect(all).toHaveLength(CARDS.length + 1);
    expect(all.at(-1)).toMatchObject({ kind: "fix", lane: "doing", group: "findings" });
  });

  it("findings keep the queue's rating and come worst first; a plan card has none", () => {
    const q = [undefined, "low", "urgent"].map((priority, i) => ({
      ...{ id: `h:${i}`, kind: "hunter", title: `f${i}`, ref: `f-${i}`, lane: "triage", priority },
      ...{ tags: [], agents: [], hidden: false, pages: [] },
    })) as BoardCard[];
    const all = rowsOf(board(CARDS), q);
    expect(all.slice(CARDS.length).map((r) => r.rated?.priority)).toEqual([
      "urgent",
      undefined,
      "low",
    ]);
    expect(all.slice(0, CARDS.length).every((r) => r.rated === undefined)).toBe(true);
  });
});

describe("lanes, groups and the tail", () => {
  it("a critical finding to do is drawn first, even past the limit; a high one and one under way keep their place", () => {
    const q = [
      ["high", "todo"],
      ["urgent", "todo"],
      ["urgent", "in_progress"],
    ].map(([priority, lane], i) => ({
      ...{ id: `h:${i}`, kind: "hunter", title: `f${i}`, ref: `f-${i}`, lane, priority },
      ...{ tags: [], agents: [], hidden: false, pages: [] },
    })) as BoardCard[];
    for (const by of ["step", "kind"] as const) {
      const l = laneGroups(rowsOf(board(CARDS), q), by, 2);
      expect(l.todo.groups[0]).toMatchObject({ title: "Críticos", rows: [{ id: "h:1" }] });
      expect(l.todo.groups[1]?.rows[0]?.next).toBe(true);
      expect(l.todo.hidden).toBe(5);
      expect(l.doing.groups.map((g) => g.title)).not.toContain("Críticos");
    }
  });

  it("'A fazer' starts with the next card, then the run's order, grouped where each belongs", () => {
    const l = laneGroups(rowsOf(board(CARDS), []), "step", 40);
    expect(l.todo.count).toBe(5);
    expect(l.todo.groups.map((g) => g.title)).toEqual([
      "Componentes",
      "Preparação",
      "Página inicial",
      "Categoria /shoes",
    ]);
    expect(l.todo.groups[0]?.rows[0]?.next).toBe(true);
    expect(
      laneGroups(rowsOf(board(CARDS), []), "kind", 40).todo.groups.map((g) => g.title),
    ).toEqual(["Componente", "Preparar", "Página / QA", "Correção"]);
  });

  it("300 cards: each lane draws its first 40 and says how many are left, fast", () => {
    const many = Array.from({ length: 300 }, (_, i) =>
      card(
        {
          id: `page:/p-${i}:measure`,
          kind: "page",
          step: "measure",
          subject: `/p-${i}`,
          role: "pdp",
          group: `/p-${i}`,
          pages: [`/p-${i}`],
        },
        i,
      ),
    );
    const t = performance.now();
    const rows = rowsOf(board(many), []);
    const l = laneGroups(filterRows(rows, none), "step", 40);
    expect(performance.now() - t).toBeLessThan(200);
    expect(rows).toHaveLength(300);
    expect(l.todo.count).toBe(300);
    expect(l.todo.groups.flatMap((g) => g.rows)).toHaveLength(40);
    expect(l.todo.hidden).toBe(260);
    // In the run's order.
    expect(l.todo.groups[0]?.rows[0]?.id).toBe("page:/p-0:measure");
  });

  it("filters by kind of task, by page and by text", () => {
    const rows = rowsOf(board(CARDS), []);
    expect(
      filterRows(rows, { ...none, kinds: new Set(["fix"] as const) }).map((r) => r.id),
    ).toEqual(["page:/:fix"]);
    // A card with no page (setup, a component) is not filtered out by one.
    expect(filterRows(rows, { ...none, page: "/shoes" }).map((r) => r.id)).not.toContain(
      "page:/:measure",
    );
    expect(filterRows(rows, { ...none, search: "cabeçalho" }).map((r) => r.id)).toEqual([
      "component:HeaderSection",
    ]);
    expect(filterRows(rows, { ...none, search: "HeaderSection" }).map((r) => r.id)).toEqual([
      "component:HeaderSection",
    ]);
  });
});

describe("the sentence over the board", () => {
  it("next, doing, waiting on a person, done, empty, none", () => {
    expect(headline(board(CARDS), rowsOf(board(CARDS), []))).toBe("Próximo: Banner principal.");
    const noNext = CARDS.map((c) => ({ ...c, next: false }));
    expect(headline(board(noNext), rowsOf(board(noNext), []))).toBe(
      "Agora: Menu. O próximo é escolhido quando este terminar.",
    );
    const waiting = board(CARDS, { decision: { do: "park", reason: "x" } });
    expect(headline(waiting, rowsOf(waiting, []))).toMatch(/espera uma resposta sua/);
    const all = CARDS.map((c) => ({ ...c, lane: "done" as const, next: false }));
    expect(headline(board(all), rowsOf(board(all), []))).toBe(
      `Tudo feito: ${CARDS.length} tarefas do plano.`,
    );
    // Nothing mapped is never "all done".
    expect(headline(board([], { plan: "empty" }), [])).toMatch(/^O plano está vazio/);
    expect(headline(board([], { plan: "none" }), [])).toMatch(/^Ainda não há plano/);
  });

  it("tells a second header from the store's own", () => {
    expect(roleWords("header", "header")).toBe("Cabeçalho");
    expect(roleWords("menu-open", "menu-open")).toBe("Menu lateral aberto");
    expect(roleWords("header", "header-2")).toBe("Cabeçalho 2");
  });

  it("the overview's porting line: written of in scope, and what is written now", () => {
    const b = board(CARDS, { porting: { done: 1, total: 3, writing: ["NavSection"] } });
    expect(portingLine(b.porting, b)).toBe(
      "Agora: componentes da loja nova, 1 de 3 escritos. Escrevendo: menu.",
    );
    expect(portingLine(null, b)).toBeNull();
    expect(portingLine({ done: 0, total: 0, writing: [] }, b)).toBeNull();
  });
});
