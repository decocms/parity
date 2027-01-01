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
