import { describe, expect, it } from "vitest";
import { KIND_LABEL } from "../../../cockpit/src/lib/home.ts";
import { GROUP_NAME, type WhereInput, whereView } from "../../src/hub/where.ts";
import type { MigrationPlan, PlanPage } from "../../src/migrate/plan.ts";
import type { Question } from "../../src/questions.ts";

type Comp = MigrationPlan["components"][number];
const page = (path: string, kind: string, over: Partial<PlanPage> = {}): PlanPage => ({
  ...{ path, kind, components: [`${kind}-body`] },
  ...over,
});
const comp = (name: string, status = "done", over: Partial<Comp> = {}) =>
  ({ name, status, scope: "page", ...over }) as Comp;
const ask = (over: Partial<Question>) => ({ id: "q1", status: "open", ...over }) as Question;
const PAGES = [
  page("/", "home"),
  page("/blue-sneaker/p", "pdp"),
  page("/shoes", "plp"),
  page("/shirts", "plp"),
  page("/about", "institutional"),
];
const view = (over: Partial<WhereInput> = {}) => {
  const pages = over.pages ?? PAGES;
  return whereView({
    phase: "fix",
    plan: { pages, components: [] } as unknown as MigrationPlan,
    pages,
    ...{ inHand: [], cards: [], decisions: [], questions: [], live: [], running: [], measured: {} },
    run: { state: "running", reason: "" },
    logged: "running",
    ...over,
  });
};

describe("onde a migração está", () => {
  it("names the groups as the rest of the cockpit does", () => {
    expect(Object.keys(GROUP_NAME)).toHaveLength(5);
    for (const [kind, name] of Object.entries(GROUP_NAME)) expect(KIND_LABEL[kind]).toBe(name);
  });

  it("three pages at once: each says its score, what is solved and what is done to it", () => {
    const v = view({
      inHand: ["/", "/blue-sneaker/p", "/shoes"],
      cards: [
        { id: "a", title: "O título da vitrine está menor", status: "in_progress", page: "/" },
        { id: "b", title: "Rodapé sem links", status: "done", pr: "4", page: "/" },
        { id: "c", title: "Fonte do menu", status: "deferred", page: "/" },
        { id: "d", title: "Preço sem parcelas", status: "in_review", page: "/blue-sneaker/p" },
      ],
      live: [
        { does: "fixer", page: "/", cards: ["a"] },
        { does: "gate", page: "/blue-sneaker/p", cards: ["d"] },
        { does: "measure", page: "/shoes", cards: [] },
      ],
      measured: {
        "/": {
          ...{ score: 92, groups: { visual: 85, behaviour: 100, seo: 92 }, target: 95 },
          left: ["purchase-journey-flow"],
        },
        "/blue-sneaker/p": { score: null, target: 95 },
        "/shoes": { target: 95 },
      },
    });
    expect(v.now).toEqual([
      {
        name: "Página inicial",
        path: "/",
        facts:
          "nota 92 · Visual 85 de 95 · Funcionamento 100 · SEO 92 de 100 · 1 de 3 problemas resolvidos, 1 deixado para depois · o que depende de navegar pela loja (compra, busca) é conferido na revisão final",
        rest: "1 de 3 problemas resolvidos, 1 deixado para depois · o que depende de navegar pela loja (compra, busca) é conferido na revisão final",
        doing: "um agente corrige “O título da vitrine está menor”",
      },
      {
        name: "Produto",
        path: "/blue-sneaker/p",
        facts: "a última medição não deu nota, meta 95 · 0 de 1 problema resolvido",
        doing: "testando a correção",
      },
      {
        name: "Categoria",
        path: "/shoes",
        facts: "ainda sem nota, meta 95 · problemas ainda não levantados",
        doing: "conferindo com a loja atual",
      },
    ]);
    expect(v.groups.map((g) => g.state)).toEqual([
      "corrigindo",
      "corrigindo",
      "conferindo com a loja atual",
      "componentes prontos, esperando a vez",
    ]);
    expect(v.idle).toBeUndefined();
    expect(v.steps[v.step as number]).toBe("Componentes e páginas");
    expect(v.next).toBe("Outras páginas (componentes prontos, 1 página para conferir).");
  });

  it("the scores a screen draws: measured pages only, the ones in hand first, kept when none is", () => {
    const measured = {
      "/": { score: 92, groups: { visual: 85, behaviour: 100, seo: null }, target: 95, beforeRecording: true as const },
      "/shirts": { score: 100, groups: { visual: 100, behaviour: 100, seo: 100 }, target: null },
      "/shoes": { score: null, target: 95 },
    };
    const v = view({ inHand: ["/shirts"], measured });
    expect(v.scores.map((s) => s.path)).toEqual(["/shirts", "/"]);
    expect(v.scores[1]).toEqual({
      ...{ name: "Página inicial", path: "/", score: 92, old: true },
      groups: [
        { name: "Visual", score: 85, target: 95 },
        { name: "Funcionamento", score: 100, target: 100 },
        { name: "SEO", score: null, target: 100 },
      ],
    });
    expect(v.scores[0]?.groups.map((g) => g.target)).toEqual([null, null, null]);
    expect(view({ measured }).scores.map((s) => s.path)).toEqual(["/", "/shirts"]);
    expect(view({ inHand: ["/"] }).scores).toEqual([]);
  });

  it("a card accepted as it is, or left for later, is never counted as solved", () => {
    const v = view({
      inHand: ["/"],
      plan: { pages: PAGES, components: [comp("menu", "as-is")] } as unknown as MigrationPlan,
      cards: [
        { id: "a", title: "x", status: "done", page: "/", component: "menu" },
        { id: "b", title: "y", status: "deferred", page: "/" },
        { id: "c", title: "z", status: "in_review", page: "/", merged: true },
      ],
    });
    expect(v.now[0]?.facts).toContain(
      "1 de 3 problemas resolvidos, 1 deixado para depois, 1 aceito como está",
    );
    expect(v.now[0]?.doing).toBe("não há registro do que é feito neste momento");
  });

  it("counts ready pages, what was left out, and the components a group still needs", () => {
    const pages = [
      page("/", "home", { status: "done" }),
      page("/shoes", "plp", { status: "done" }),
      page("/shirts", "plp", { status: "skipped" }),
      page("/sale", "plp"),
      page("/s", "search", { components: undefined }),
    ];
    const components = [comp("plp-body", "pending"), comp("filters", "partial"), comp("header")];
    pages[3]?.components?.push("filters");
    const v = view({ pages, plan: { pages, components } as unknown as MigrationPlan });
    expect(v.groups).toEqual([
      { name: "Página inicial", ready: 1, total: 1, aside: 0, state: "pronta" },
      { name: "Categoria", ready: 1, total: 2, aside: 1, state: "faltam 2 componentes" },
      { name: "Busca", ready: 0, total: 1, aside: 0, state: "esperando a vez" },
    ]);
    expect(v.next).toBe("Categoria (faltam 2 componentes).");
    const porting = view({
      ...{ pages, phase: "porting", running: ["porting"], slice: ["/sale"] },
      plan: { pages, components } as unknown as MigrationPlan,
      live: [{ does: "porter", cards: [], component: "filters" }],
    });
    expect(porting.groups[1]?.state).toBe("fazendo os componentes, faltam 2");
    expect(porting.idle).toBe("1 agente escreve componentes da loja nova.");
    expect(porting.next).toBe("Busca (1 página para conferir).");
  });

  it("waiting for an answer: on the page in hand, on its group, and when nothing moves", () => {
    const held = view({ inHand: ["/"], questions: [ask({ page: "/" })] });
    expect(held.now[0]?.doing).toBe("esperando a sua resposta");
    const v = view({ questions: [ask({ page: "/" })], run: { state: "waiting", reason: "" } });
    expect(v.groups[0]?.state).toBe("esperando você");
    expect(v.idle).toBe("Nada está andando: 1 pergunta espera a sua resposta.");
    const only = view({ pages: PAGES.slice(0, 1), questions: [ask({ page: "/" })] });
    expect(only.next).toBe("depende da sua resposta.");
  });

  it("says why nothing runs, and says it does not know when nothing is recorded", () => {
    const idle = (state: WhereInput["run"]["state"], over: Partial<WhereInput> = {}) =>
      view({ run: { state, reason: "" }, ...over }).idle;
    expect(idle("paused")).toBe("A execução está pausada. Falta alguém retomar.");
    expect(idle("limit")).toContain("limite de uso");
    expect(idle("idle", { logged: "paused" })).toContain("limite de uso");
    expect(idle("running")).toBe("Não há registro do que está sendo feito neste momento.");
    expect(idle("running", { running: ["verification"] })).toContain("todas as páginas juntas");
  });

  it("a run with no plan, or of another kind, claims no step, group or next", () => {
    const v = view({ plan: null, pages: [], phase: "optimization" });
    expect(v).toMatchObject({ step: null, groups: [], now: [] });
    expect(v.next).toBeUndefined();
  });

  it("every page ready is followed by the final review, then by going live", () => {
    const pages = PAGES.map((p) => ({ ...p, status: "done" as const }));
    expect(view({ pages }).next).toBe("a revisão final da loja inteira.");
    expect(view({ pages, phase: "go-live" }).next).toBe("ir ao ar.");
    expect(view({ pages, phase: "done" }).next).toBeUndefined();
  });
});
