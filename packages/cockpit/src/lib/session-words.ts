import type { Refusal } from "../../../parity/src/hub/chat.ts";

/**
 * The Sessões screen's words that only the browser hub shows. Imported by web-only modules, never by the MCP App's
 * (its bundle is at its size budget: see `scenario-verdict.ts` for the same rule).
 */

/** Who answers a message, and what became of it (components/hub-session-ask.tsx). */
export const ASK = {
  send: "Enviar mensagem",
  theMigration: "a migração",
  toAgent: (who: string) => `Para ${who} — pergunte ou corrija o que está fazendo agora`,
  toHub: (who: string) => `Pergunte sobre ${who} — o chat do hub responde aqui`,
  directNote: (who: string) =>
    `${who} recebe depois da próxima ferramenta que usar e responde nesta conversa.`,
  hubNote: (who: string) =>
    who === "a migração"
      ? "O andamento é código do hub, não um agente: quem responde é o chat do hub, lendo o estado da migração."
      : `${who} já terminou e não lê mais mensagens: quem responde é o chat do hub, lendo os passos desta sessão.`,
  cannotAsk: (who: string, why: string) =>
    `${who === "a migração" ? "A migração não é um agente" : `${who} já terminou`}: ninguém leria uma mensagem aqui, e o chat do hub, que responderia, não pode agora. ${why}`,
  chatOff: "O chat do hub está desligado neste hub.",
  chatUnreachable: "O hub não respondeu; tente de novo em instantes.",
  needsAdmin: "Perguntar ao chat do hub pede o token de administrador (ele roda nesta máquina).",
  token: "token de administrador",
  useToken: "Usar",
  refused: {
    "chat-off":
      "O chat do hub está desligado neste hub: ele só roda com um token de administrador.",
    admin: "Perguntar ao chat do hub pede o token de administrador.",
    busy: "O chat do hub está respondendo outra pergunta. Tente de novo em alguns segundos.",
    "no-credential": "Nenhuma conta do Claude desta organização pode responder agora.",
    remote: "Esta migração roda em outra máquina: pergunte no hub dela.",
    "has-reader": "Esta sessão está rodando e lê a mensagem ela mesma: mande por aqui de novo.",
  } as Record<string, string>,
  delivered: "entregue · a resposta aparece nesta conversa",
  waiting: "ainda não entregue: chega depois da próxima ferramenta que ele usar",
  unanswered: "sem resposta: a sessão já tinha terminado e ninguém leu esta mensagem.",
  askHub: "Perguntar ao chat do hub",
  askAgain: "Perguntar de novo",
  answering: "O chat do hub está lendo os passos e respondendo…",
  answeredBy: "Chat do hub respondeu",
  failed: "O chat do hub não conseguiu responder.",
};

/**
 * A call the agent made that was refused or found nothing, in a sentence (parity's `refusalOf`): it is not what went
 * wrong, and "3 erros" in red said it was. `call` is the call's line (`Bash · cat …`, `→ web-fetch: …`, `Read · /a/b`).
 * `went`: the session did something after it, so it went on without.
 */
export function refusedText(r: Refusal, call: string | undefined, went: boolean): string {
  const tool = r.tool ?? /^([\w.-]+)/.exec(call ?? "")?.[1] ?? "uma ferramenta";
  const helper = /^→ ([^:]+):/.exec(call ?? "")?.[1];
  const file = /([^\s/]+)\s*$/.exec(call ?? "")?.[1];
  const on = went ? "; seguiu sem isso." : ".";
  switch (r.why) {
    case "not-granted":
      return `Tentou usar ${tool}, que este agente não tem${went ? "; seguiu sem ele." : "."}`;
    case "delegation":
      return `Tentou chamar ${helper ? `o ajudante ${helper}` : "outro agente"}, que ele não pode chamar${went ? "; seguiu sozinho." : "."}`;
    case "denied":
      return `Pediu aprovação para usar ${tool} e a resposta foi não${on}`;
    case "not-found":
      return `Procurou ${file ? `o arquivo ${file}` : "um arquivo"}, que não existe${went ? "; seguiu sem ele." : "."}`;
    default:
      return `As regras do hub não deixaram usar ${tool} assim${on}`;
  }
}

/** What a session is doing or did, under its header (components/hub-session-lead.tsx). */
export const LEAD = {
  now: (step: string) => `Agora: ${step}`,
  last: (step: string, state: string) => `Último passo: ${step} (${state})`,
  notYet: "A migração ainda não começou nenhum passo.",
  prompt: "Ver o começo do pedido que o agente recebeu",
  loopNote:
    "A migração é conduzida pelo código do hub, não por um agente: ele escolhe o próximo passo e chama os agentes que aparecem nesta lista.",
  state: {
    done: "feito",
    running: "agora",
    failed: "falhou",
    waiting: "esperando",
    stopped: "parado",
    pending: "a fazer",
    unknown: "—",
  } as Record<string, string>,
};

/** The part of a session these lines read; the list's entries have more. */
export interface SessionFacts {
  agent: string;
  role: string;
  state: string;
  task: string;
  ok?: boolean;
  aborted?: boolean;
  loop?: boolean;
  page?: string;
  component?: string;
  round?: number;
  startedAt: string;
  stoppedAt?: string;
}

/** What each agent does, as a verb a person reads; an agent not listed says what its prompt names. */
const DOES: Record<string, string> = {
  scout: "Lê a loja atual",
  porter: "Porta",
  fixer: "Corrige",
  reviewer: "Revisa o PR",
  security: "Revisa a segurança do PR",
  "card-reviewer": "Revisa os cards antes do quadro",
  qa: "Confere o resultado",
  triager: "Levanta o que falta",
  hunter: "Procura defeitos",
  runner: "Roda comandos",
  builder: "Faz o build passar",
  "cms-writer": "Escreve o conteúdo no CMS",
  "catalog-migrator": "Migra o catálogo",
  "perf-optimizer": "Melhora a velocidade",
  fallbacker: "Ajusta o carregamento de uma seção",
  "spa-strategist": "Decide como a navegação funciona",
  deployer: "Publica o site",
  reconciler: "Traz uma mudança da loja atual",
  "parity-specialist": "Escolhe como medir",
  briefer: "Prepara a tarefa de um card",
  sweeper: "Varre a loja no ar",
};
/** The `task: <kind>` a setup step's prompt starts with, when the agent alone does not say it. */
const KIND: Record<string, string> = {
  "full-discovery": "Lê a loja atual: plataforma, código e jornada de compra",
  "find-conventions": "Lê as regras do projeto novo",
  hunt: "Procura defeitos que ninguém apontou",
};

/**
 * A session's task in a line: what it does and on which page or component. Its prompt ("task: full-discovery ##
 * Discovery Your task is…") is what the agent was told, not what a person asked: it stays one click away.
 */
export function taskLine(e: SessionFacts): string {
  if (e.loop) return "Conduz a migração passo a passo";
  const agent = e.agent.split(":").pop() ?? e.agent;
  const kind = /^task: ([\w-]+)/.exec(e.task)?.[1];
  const what =
    (kind && KIND[kind]) ??
    DOES[agent] ??
    (e.task ? e.task.split(/\s+##\s|\n/)[0]?.replace(/^task:\s*/, "") : "") ??
    "";
  const on = [e.component && `componente ${e.component}`, e.page && `página ${e.page}`]
    .filter(Boolean)
    .join(", ");
  const round = e.round !== undefined ? ` (rodada ${e.round})` : "";
  return `${what}${on ? ` · ${on}` : ""}${round}` || "—";
}

const span = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return `${s} s`;
  const m = Math.round(s / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ""}`;
};

/**
 * How long it took and when, said apart: "terminou · 47 min" was the time since it ended, and read as how long it
 * took (it took 20 s). A running one says for how long it has run; one that stopped without an end, when it began.
 */
export function whenLine(e: SessionFacts, now = Date.now()): string {
  const start = Date.parse(e.startedAt);
  const stop = e.stoppedAt ? Date.parse(e.stoppedAt) : Number.NaN;
  if (e.state === "running") return `rodando há ${span(now - start)}`;
  if (Number.isFinite(stop))
    return `levou ${span(stop - start)} · ${e.aborted ? "interrompido" : e.ok === false ? "falhou" : "terminou"} há ${span(now - stop)}`;
  return `começou há ${span(now - start)}`;
}
