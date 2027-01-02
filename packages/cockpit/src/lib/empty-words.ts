/**
 * What an empty screen of the web hub says: what will appear there, after which step, and (beside it) the step the
 * run is on now. Web only (components/hub-empty.tsx); the MCP App keeps the short line of strings.ts.
 */
import { setupSteps } from "./home.ts";
import type { HubEvent } from "./hub.ts";
export const EMPTY = {
  board:
    "Aqui aparece um card por componente a portar, e um por defeito que o caçador achar. Eles começam quando as páginas começam a ser portadas, depois do plano, da gravação da loja atual, do template, das regras do projeto e do build.",
  openCards: "Os cards abertos aparecem aqui quando as páginas começarem a ser portadas.",
  tasks:
    "Nenhuma tarefa sua ainda. Uma tarefa vira um card com prioridade quando a rodada em andamento termina: um agente faz e o QA confere se ficou como você pediu. Diga a página ou o componente; sem isso, ela volta para você com o motivo. Para algo que precisa de resposta agora, pergunte no chat do hub.",
  sideTitle: "O site novo ainda não tem prévia",
  side: "O hub faz as prévias sozinho: a do site novo quando as páginas começam a ser portadas (depois do template e do build), e uma para cada porte ou correção. Não é preciso rodar nada à mão.",
  sideStopped: "A migração está parada: nenhuma prévia nova sobe até ela voltar a andar.",
  now: (step: string) => `A migração agora: ${step}.`,
  last: (step: string) => `Último passo da migração: ${step}.`,
  notStarted: "A migração ainda não começou.",
};

/** "A migração agora: Gravação da loja atual." — the step running or waiting, else the last one that moved. */
export function runNow(events: HubEvent[] | null, running: boolean): string {
  const steps = setupSteps(events, running);
  const now = steps.find((s) => s.state === "running" || s.state === "waiting");
  if (now) return EMPTY.now(now.label);
  const last = steps.filter((s) => s.state !== "pending" && s.state !== "unknown").at(-1);
  return last ? EMPTY.last(last.label) : EMPTY.notStarted;
}
