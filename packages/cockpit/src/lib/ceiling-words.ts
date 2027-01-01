/**
 * The run's dollar ceiling and the spend against it, in the owner's words (components/hub-ceiling.tsx). Web app only,
 * like `plan-words.ts`: the MCP bundle never imports it.
 */
import { amountOf } from "../../../parity/src/hub/amount.ts";
import type { CeilingView } from "../../../parity/src/hub/run-ceiling.ts";

export type { CeilingView };

const usd = (n: number) =>
  `US$ ${n.toLocaleString("pt-BR", { minimumFractionDigits: Number.isInteger(n) ? 0 : 2, maximumFractionDigits: 2 })}`;
const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;

export const CEILING = {
  title: "Gasto e teto",
  what: "quanto esta migração gastou com os agentes",
  change: "Mudar o teto",
  set: "Definir um teto",
  label: "Novo teto, em dólares",
  save: "Salvar",
  cancel: "Cancelar",
  empty: "Escreva o novo teto em dólares.",
  invalid: "Use um valor maior que zero, como 80 ou 1000,50, sem ponto de milhar.",
  unreadable: "Não foi possível ler o gasto desta migração agora.",
  notAdmin: "Só um administrador muda o teto.",
  reached: "No teto: nenhum agente novo começa enquanto o gasto não ficar abaixo dele.",
  badLimit:
    "O teto gravado não é um valor válido e vale como zero: nenhum agente novo começa até ele ser corrigido.",
};

/** The line with the spend against the ceiling, then what has to be said beside it. */
export function ceilingWords(v: CeilingView): { line: string; notes: string[] } {
  if ("unreadable" in v) return { line: CEILING.unreadable, notes: [] };
  const { knownUsd, floor, unpriced, running, committedUsd } = v.spend;
  const isFloor = floor || unpriced.count > 0;
  const spent =
    knownUsd > 0
      ? `${isFloor ? "pelo menos " : ""}${knownUsd < 0.01 ? "menos de US$ 0,01" : usd(knownUsd)}`
      : isFloor
        ? "gasto sem preço conhecido"
        : "nada gasto ainda";
  const limit =
    v.limitUsd === null
      ? " · sem teto"
      : v.invalid !== undefined
        ? " · teto inválido"
        : `${knownUsd > 0 ? " de" : " · teto de"} ${usd(v.limitUsd)}`;
  const line = `${spent}${limit} · preço de tabela`;
  const notes: string[] = [];
  if (v.invalid !== undefined) notes.push(CEILING.badLimit);
  else if (v.reached) notes.push(CEILING.reached);
  // Only against a ceiling: without one, nothing is counted at a maximum.
  if (v.limitUsd !== null) {
    const counted = [
      running.usd > 0 &&
        `${n(running.count, "agente rodando", "agentes rodando")} (${usd(running.usd)})`,
      unpriced.usd > 0 &&
        `${n(unpriced.count, "agente que terminou", "agentes que terminaram")} sem preço (${usd(unpriced.usd)})`,
    ].filter(Boolean);
    if (counted.length)
      notes.push(
        `Contam pelo máximo que podem gastar: ${counted.join(" e ")}. No total, ${usd(committedUsd)} contam para o teto.`,
      );
    const unknown = running.unknown + unpriced.unknown;
    if (unknown)
      notes.push(
        `${n(unknown, "agente não tem", "agentes não têm")} máximo registrado e ${unknown === 1 ? "ficou" : "ficaram"} fora da conta.`,
      );
  }
  return { line: line.charAt(0).toUpperCase() + line.slice(1), notes };
}

/** What a typed value would do, before it is saved; `error`: why it cannot be. */
export function changeWords(
  v: CeilingView,
  typed: string,
): { error: string } | { text: string; warn: boolean } {
  if (!typed.trim()) return { error: CEILING.empty };
  const to = amountOf(typed);
  if (to === null) return { error: CEILING.invalid };
  const from =
    "unreadable" in v || v.invalid !== undefined
      ? null
      : v.limitUsd === null
        ? "sem teto"
        : usd(v.limitUsd);
  const text = `${from ? `De ${from} para ${usd(to)}` : `Novo teto: ${usd(to)}`}.`;
  const warn = !("unreadable" in v) && v.spend.committedUsd >= to;
  return {
    text: warn
      ? `${text} É menos do que já conta como gasto: a migração vai parar e perguntar.`
      : text,
    warn,
  };
}

export const savedWords = (from: unknown, to: number | null) =>
  `Teto mudado${typeof from === "number" ? ` de ${usd(from)}` : ""}${to === null ? "" : ` para ${usd(to)}`}. Se a migração estava parada nele, use Retomar para seguir.`;
