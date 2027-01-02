/**
 * The go-live list on the go-live screen (#1225, part 5), apart from the scores: what is missing, who does it, and
 * whether it holds go-live. The hold/warn values are a proposal the owner has not answered, and the screen says so.
 * An empty list is never ready: nothing on it was checked.
 */
export interface GoLiveListItem {
  id: string;
  label: string;
  status: "todo" | "partial" | "done" | "fail" | "blocked";
  holds: boolean;
  known: boolean;
  who?: string;
  proof?: string;
  detail?: string;
  note?: string;
}
export interface GoLiveList {
  state: "ok" | "invalid";
  reason?: string;
  proposed: boolean;
  items: GoLiveListItem[];
  holding: number;
  warning: number;
}

const STATUS: Record<GoLiveListItem["status"], string> = {
  todo: "falta",
  partial: "em parte",
  done: "feito",
  fail: "falhou",
  blocked: "travado",
};
export const listStatusWord = (s: GoLiveListItem["status"]) => STATUS[s] ?? s;

/** The line over the list: never "ready" for an empty or unreadable one. */
export function listHead(l: GoLiveList): { tone: "bad" | "warn" | "ok" | "neutral"; text: string } {
  if (l.state === "invalid")
    return {
      tone: "bad",
      text: `Lista ilegível: ${l.reason ?? "checklist inválida"}. Nada nela foi conferido.`,
    };
  if (!l.items.length)
    return {
      tone: "neutral",
      text: "Lista vazia: ainda não está pronto. O hub escreve a lista quando conduz o run.",
    };
  if (l.holding)
    return {
      tone: "bad",
      text: `${l.holding} item(ns) segura(m) o go-live${l.warning ? `, ${l.warning} só avisa(m)` : ""}`,
    };
  if (l.warning)
    return { tone: "warn", text: `Nada segura o go-live; ${l.warning} item(ns) só avisa(m)` };
  return { tone: "ok", text: `${l.items.length} de ${l.items.length} itens feitos` };
}

export const PROPOSED_NOTE =
  "Quais itens seguram o go-live é uma proposta: o dono ainda não respondeu. Tag manager, compra, formulários, redirects e indexação seguram; chat, pixels pequenos e velocidade só avisam. É um dado fácil de mudar (GO_LIVE_HOLDS).";

/** Open items first (holding before warning), done ones last. */
export function listOrder(items: GoLiveListItem[]): GoLiveListItem[] {
  const rank = (i: GoLiveListItem) => (i.status === "done" ? 2 : i.holds ? 0 : 1);
  return [...items].sort((a, b) => rank(a) - rank(b));
}
