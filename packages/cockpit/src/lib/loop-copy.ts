/**
 * The words behind the loop view: who runs each step, what it does, what it produces. Plain data so
 * the copy can be edited without touching the drawing. Ids match `packages/parity/src/hub/loop.ts`.
 */
export type SourceId = "measure" | "hunt" | "performance" | "benchmark" | "qa-sweep" | "drift";

export const SOURCE_ORDER: SourceId[] = ["measure", "hunt", "performance", "benchmark", "qa-sweep", "drift"];

export interface SourceCopy {
  label: string;
  who: string;
  what: string;
  gives: string;
  how: string;
  /** From which stage the source runs every round. */
  when: string;
}

export const SOURCES: Record<SourceId, SourceCopy> = {
  measure: {
    label: "medição",
    who: "parity-specialist + runner",
    what: "Roda o parity no candidato contra o golden da rodada (as mesmas páginas, desktop e mobile, com os flows de listagem, produto, busca e login) e compara com produção em ~45 checks: visual, HTML, SEO, rede, cache e vitals.",
    gives: "o score da rodada; cada achado high vira card",
    how: "parity run --golden <golden> --flows plp,pdp,search,login",
    when: "toda rodada",
  },
  hunt: {
    label: "caça",
    who: "hunter",
    what: "Mede componentes do inventário um a um (heatmap do componente nos dois lados) e depois usa o site como cliente: busca, filtros, carrinho, login. Procura o que nenhuma check mede e não repete card que já existe.",
    gives: "cards novos, cards reabertos e o que parece já corrigido",
    how: "parity plan audit · agente hunter",
    when: "toda rodada",
  },
  performance: {
    label: "performance",
    who: "perf-optimizer",
    what: "Lighthouse e vitals nas páginas-chave, cache da edge, peso de JS e HTML, e onde o trabalho roda (servidor vs navegador). Corrige transformações de desempenho.",
    gives: "cards de desempenho com o ganho medido",
    how: "parity vitals · parity cache",
    when: "a partir do estágio polish",
  },
  benchmark: {
    label: "benchmark",
    who: "runner",
    what: "Mede tempo real (TTFB, LCP, INP) em produção e no candidato, várias vezes nas mesmas páginas, para separar regressão de ruído.",
    gives: "regressão de tempo vira card de desempenho",
    how: "parity benchmark --pages … --plp …",
    when: "a partir do estágio polish",
  },
  "qa-sweep": {
    label: "qa-sweep",
    who: "sweeper",
    what: "QA completo no candidato: crawl, login e área logada, checkout até o Pix (sem pagar) e testes adversariais. Cada achado vira card com um teste que roda de novo depois do fix.",
    gives: "cards de QA com teste de regressão",
    how: "parity sweep --url <cand>",
    when: "pré go-live",
  },
  drift: {
    label: "drift",
    who: "reconciler",
    what: "A loja continua mudando enquanto a migração acontece. Compara o repositório de origem desde o corte e traz para o candidato o que mudou.",
    gives: "cards para portar as mudanças novas",
    how: "parity drift · /parity:reconcile",
    when: "pré go-live",
  },
};

export const LOOP_STEPS = ["triagem", "correção", "verificação"] as const;

export const PHASES: Array<{ n: (typeof LOOP_STEPS)[number]; who: string; what: string }> = [
  {
    n: "triagem",
    who: "triager",
    what: "Lê o que a verificação da rodada anterior achou (medição, caça e as outras fontes), junta com as tasks do dono e a fila, tira duplicatas, prioriza e transforma em cards.",
  },
  {
    n: "correção",
    who: "fixer · especialistas · reviewer · qa · security",
    what: "Cada card segue a sua rota: quem corrige (fixer, ou fallbacker / perf-optimizer quando é o caso) → build → review → QA → security (só se mexe em login, carrinho, checkout, server functions ou cache) → merge. Se o review ou o QA reprova, volta para quem corrigiu com o motivo (máx. 2×). Vários cards em paralelo.",
  },
  {
    n: "verificação",
    who: "as fontes de achados",
    what: "Mede o candidato de vários jeitos. O que cada fonte acha vira card na triagem da rodada seguinte. Quais fontes rodam depende do estágio.",
  },
];

export const NOT_RECORDED = "não registrado";
