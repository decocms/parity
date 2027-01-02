/**
 * The open overview's words (`hub-open-overview.tsx`), and its one judgement: what the person is told blocks them.
 * Web app only, like `scenario-verdict.ts`: the MCP bundle never imports it, so these strings cost it nothing.
 */
import type { HomeState } from "./home.ts";
import type { Verdict } from "./verdict.ts";

export const Q = {
  aria: "as três perguntas",
  running: "1 · Está rodando?",
  blocks: "2 · O que me bloqueia?",
  eta: "3 · Quando termina?",
  step: (n: number, total: number, label: string) => `Passo ${n} de ${total}: ${label.toLowerCase()}, há `,
  /** Porting beside production's recording: "Gravando a loja atual há 51m e, ao mesmo tempo, …". */
  beside: ["Gravando a loja atual há ", " e, ao mesmo tempo, escrevendo os componentes das páginas. Nenhuma página é comparada antes de a gravação terminar. "] as const,
  // With no total: the round is the whole run's, and the budget is each page's.
  round: (r: number) => `Rodada ${r}.`,
  lastEvent: (t: string) => `Último evento às ${t}.`,
  nothing: "Nada te bloqueia",
  nothingSub: "Nada precisa de você agora. Volte quando quiser ver o resultado.",
  questions: (n: number) => (n === 1 ? "Uma pergunta sua" : `${n} perguntas suas`),
  questionsSub: "O run espera a sua resposta para seguir.",
  answer: "Responder",
  start: "Começar é com você",
  resume: "Retomar é com você",
  /** The "Esperando você" tile with no question, on a run that does not run: never "nada precisa de você". */
  noQuestion: (a: string | undefined) =>
    `nenhuma pergunta aberta · ${a === "resume" ? "retomar é com você" : a === "start" ? "começar é com você" : "a execução está parada"}`,
  accounts: "Falta uma conta conectada",
  budget: "As rodadas do orçamento acabaram",
  stoppedSub: "O botão está no quadro logo abaixo.",
  done: "Nada: a migração terminou",
  unknown: "Não dá para saber",
  unknownSub: "O estado do run não foi lido.",
  raise: "Aumentar orçamento",
  raised: (n: number, when: string) => `Orçamento aumentado para ${n} rodadas ${when}: já vale.`,
  noEta: "Sem previsão ainda",
  noEtaSetup: "A previsão começa depois da preparação, quando os agentes tiverem trabalho medido.",
  score: "Nota de paridade",
  tiles: "Números",
  notSeen: (n: number) => `${n} não vistos em nenhuma página`,
  pages: (done: number, code: number, left: number) => `${done} prontas · ${code} em código · ${left} faltam`,
  coverage: (p: { covered: number; partial: number; unseen: number }) => `${p.covered} cobertas · ${p.partial} parciais · ${p.unseen} nunca`,
  findings: (f: Record<string, number>) => Object.entries(f).filter(([, n]) => n > 0).map(([k, n]) => `${n} ${k}`).join(" · "),
  llm: (usd: string, calls: number) => `${usd} · ${calls} chamadas`,
  costUnmeasured: "custo sem medição",
  goLiveEarly: "Ainda não: a lista começa a ser medida depois da preparação.",
};

export interface BlockAnswer {
  head: string;
  sub?: string;
  /** An open question: the cell offers "Responder". */
  answer?: boolean;
}

/**
 * "O que me bloqueia?". "Nada" is said only where `homeState` says "nada precisa de você": a run that runs (or is being
 * set up) with no open question. A stopped run is never "nothing blocks you": its card below has the one button, and
 * this says what that button is for.
 */
export function blockAnswer(home: Pick<HomeState, "kind" | "title" | "lines" | "action">, v: Pick<Verdict, "blockers">, open: number, first?: string): BlockAnswer {
  const a = home.action;
  const halts = v.blockers.filter((x) => x.kind === "halt");
  if (open > 0) return { head: Q.questions(open), sub: first ?? Q.questionsSub, answer: true };
  if (home.kind === "done") return { head: Q.done };
  if (home.kind === "loading" || home.kind === "unknown") return { head: Q.unknown, sub: home.kind === "unknown" ? Q.unknownSub : undefined };
  if (v.blockers.some((x) => x.kind === "budget")) return { head: Q.budget, sub: home.lines[0] };
  if (a?.do === "accounts") return { head: Q.accounts, sub: Q.stoppedSub };
  if (a?.do === "start" || a?.do === "resume") return { head: a.do === "start" ? Q.start : Q.resume, sub: home.lines[0] ?? Q.stoppedSub };
  if (halts.length) return { head: halts.map((h) => h.label).join(", "), sub: home.lines[0] };
  if (home.kind === "working" || home.kind === "setting-up") return { head: Q.nothing, sub: Q.nothingSub };
  return { head: home.title, sub: home.lines[0] };
}

/**
 * The dot beside the state, from the card's own reading: green only while it runs. The event log's status says
 * "running" for a while after a run that a person or a question stopped, and a green dot beside "Pausada" was one
 * of the screen's three answers contradicting the other two.
 */
export function homeDot(home: Pick<HomeState, "kind" | "tone">): "running" | "waiting" | "paused" | "stopped" | "no-events" {
  if (home.kind === "working" || home.kind === "setting-up") return "running";
  if (home.kind === "waiting") return "waiting";
  if (home.kind === "stopped") return home.tone === "bad" ? "stopped" : "paused";
  return "no-events";
}

/** Whether "nada precisa de você" is true of a run with no open question: it runs, is set up, or is done. */
export const nothingNeeded = (home: Pick<HomeState, "kind">) =>
  home.kind === "working" || home.kind === "setting-up" || home.kind === "done";
