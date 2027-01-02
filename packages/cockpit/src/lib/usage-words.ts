/**
 * What a person on a Claude subscription asks of "Uso de LLM", answered first (components/hub-usage.tsx): how much of
 * the subscription this migration used, what was paid apart, and which agent used the most. Pure, web only.
 *
 * Two kinds of dollar live in the log and must never be added up as one fact. A line whose provider reported its cost
 * (`measuredUsd`: an API paid by key, OpenRouter here) is a bill. A line priced from the price table (`estimatedUsd`:
 * an agent on a Claude account) is a list price: on a subscription nobody is charged it.
 */
import type { CostPart } from "../../../parity/src/timeline/cost.ts";
import { MIN_POINTS, sameMix, usdPerPoint, weekMix, weekPoints } from "../../../parity/src/llm/week-value.ts";
import { isSubscriptionSource, orgInUse } from "./accounts.ts";
import type { AccountView, AccountsView } from "./hub.ts";

/** `/api/cost?by=role`: the same report the overview's "Custo e tempo" reads, split by who made the calls. */
export type RoleCost =
  | { noData: true; reason: string }
  | { noData: false; total: CostPart; rows: Array<CostPart & { key: string }> };

/** The role key of the CLI's own LLM calls (cost.ts's OWN). */
const OWN = "(parity's own LLM calls)";

// As "Custo e tempo" writes it (hub-migration-home.tsx), so the two totals read the same.
const usd = (n: number) => `US$ ${n.toFixed(2)}`;
const tokens = (n: number | null) =>
  n === null
    ? "tokens não informados"
    : n >= 1e6
      ? `${(n / 1e6).toFixed(1).replace(".", ",")} mi de tokens`
      : n >= 1e3
        ? `${Math.round(n / 1e3)} mil tokens`
        : `${n} tokens`;
const calls = (n: number) => (n === 1 ? "1 chamada" : `${n} chamadas`);

export interface UsageLead {
  /** The total, and why it is a floor when it is one. Same number as "Custo e tempo". */
  total: string;
  /** One line per kind of dollar, each saying what it is. */
  parts: string[];
  /** Who used the most, first. */
  top: string[];
}

/** @param name an agent's persona name ("Bia Batedora") from its key ("scout") */
export function usageLead(c: RoleCost, name: (agent: string) => string): UsageLead | null {
  if (c.noData) return null;
  const m = c.total.model;
  const paid = m.measuredUsd ?? 0;
  const listed = m.estimatedUsd ?? 0;
  const machine = c.total.machine;
  const floor = c.total.totalUsd === null;
  const total = `${floor ? "Pelo menos " : ""}${usd(c.total.knownUsd)} nesta migração — o mesmo número de "Custo e tempo", na Visão geral.`;
  const parts: string[] = [];
  const own = c.rows.find((r) => r.key === OWN);
  const agents = c.rows.filter((r) => r.key !== OWN && r.key !== "(none)");
  if (m.measuredUsd !== null)
    parts.push(
      `${usd(paid)} pagos à parte, por chave de API: o provedor informou o custo de cada chamada. Isso é cobrança de verdade.`,
    );
  if (m.estimatedUsd !== null)
    parts.push(
      `${usd(listed)} é preço de tabela dos agentes que rodaram numa conta do Claude (${calls(agents.reduce((n, r) => n + r.model.calls, 0))}, ${tokens(agents.reduce((n, r) => n + (r.model.tokens ?? 0), 0))}). Numa assinatura isso não é cobrado: é a medida de quanto dela foi usado. Se a conta for uma chave de API, é perto do que foi cobrado.`,
    );
  if (m.unpriced)
    parts.push(
      `${calls(m.unpriced)} sem preço: nem o provedor informou, nem a tabela tem o modelo. Por isso o total é um piso.`,
    );
  if (machine.price === "not recorded")
    parts.push(
      "O tempo de máquina não entrou: este log não registra as tarefas dos computadores. Não é zero, é desconhecido.",
    );
  else if (machine.usd === null && machine.seconds > 0)
    parts.push("O tempo de máquina foi medido, mas não tem preço definido: ficou fora do total.");
  else if (machine.usd !== null)
    parts.push(`${usd(machine.usd)} de tempo de máquina, pelo preço que quem opera o hub definiu.`);
  const spent = (r: CostPart) => (r.model.measuredUsd ?? 0) + (r.model.estimatedUsd ?? 0);
  const top = [...agents, ...(own ? [own] : [])]
    .sort((a, b) => spent(b) - spent(a) || (b.model.tokens ?? 0) - (a.model.tokens ?? 0))
    .slice(0, 3)
    .map((r) => {
      const who =
        r.key === OWN
          ? "As funções de LLM do próprio parity (detecção de componentes, seletores…)"
          : `${name(r.key)} (${r.key})`;
      const kind =
        r.model.measuredUsd !== null && r.model.estimatedUsd === null
          ? "pagos por chave"
          : r.model.measuredUsd === null
            ? "preço de tabela"
            : "parte por chave, parte preço de tabela";
      return `${who}: ${usd(spent(r))} ${kind}, ${calls(r.model.calls)}, ${tokens(r.model.tokens)}.`;
    });
  return { total, parts, top };
}

const day = (iso: string) =>
  new Date(iso).toLocaleDateString("pt-BR", { day: "2-digit", month: "2-digit", timeZone: "America/Sao_Paulo" });
const WEEKS_PER_MONTH = 52 / 12;

export interface WeekWorth {
  label: string;
  /** What 1% of this account's week is worth now, and how much of a week this migration is at that rate. */
  now: string;
  /** Each earlier measured week, newest first, beside the one before it: whether the same 1% buys more or less. */
  before: string[];
}

/**
 * The migration's list price in the unit a person on a subscription knows: a share of its week, and the R$ of it. At
 * the rate the hub measured on each account (parity's llm/week-value.ts), which moves from week to week: never a constant.
 */
export function weekWorth(accounts: AccountView[], listedUsd: number): WeekWorth[] {
  return accounts
    .filter((a) => a.weeks?.length)
    .map((a) => {
      const weeks = a.weeks ?? [];
      const last = weeks.at(-1)!;
      const measured = weeks.flatMap((w) => {
        const v = usdPerPoint(w);
        return v === null ? [] : [{ w, v }];
      });
      const line = (i: number) => {
        const { w, v } = measured[i]!;
        const prev = measured[i - 1]?.v;
        const d = prev ? Math.round((v / prev - 1) * 100) : null;
        const change =
          d === null ? "" : d === 0 ? ", igual à anterior" : `, ${Math.abs(d)}% ${d > 0 ? "a mais" : "a menos"} que na anterior`;
        const mix = weekMix(w);
        const alike = d ? sameMix(w, measured[i - 1]!.w) : null;
        const why =
          alike === null
            ? ""
            : alike
              ? ". A mistura de cache e modelos é parecida: o que mudou foi o limite"
              : ". A mistura de cache e modelos também mudou: pode não ser o limite";
        return `semana até ${day(w.resetAt)}: ${usd(v)} por 1%${change}${mix ? ` (${pct(mix.cache)} dos tokens lidos do cache)` : ""}${why}`;
      };
      const at = measured.at(-1);
      if (!at)
        return {
          label: a.label,
          now: `${a.label}: ainda sem medida. O hub precisa ver ${MIN_POINTS} pontos da semana gastos por agentes dele (até agora ${weekPoints(last)}).`,
          before: [],
        };
      const share = listedUsd / (at.v * 100);
      const brl = a.brlMonth ? (share * a.brlMonth) / WEEKS_PER_MONTH : null;
      const current = at.w === last;
      const worth = `1% da semana vale ${usd(at.v)} (${current ? "nesta semana" : `na semana até ${day(at.w.resetAt)}, a última medida`}, em ${weekPoints(at.w)} pontos)`;
      const used =
        listedUsd > 0
          ? ` Nesse valor, esta migração usou cerca de ${share < 0.01 ? "menos de 1%" : pct(share)} de uma semana dela${brl === null ? "" : `, uns R$ ${brl.toFixed(2).replace(".", ",")} da mensalidade`}.`
          : "";
      const n = measured.length;
      return {
        label: a.label,
        now: `${a.label}: ${worth}.${used}`,
        before: n > 1 ? measured.map((_, i) => line(n - 1 - i)) : [],
      };
    });
}

const pct = (p: number) => `${Math.round(p * 100)}%`;

/**
 * One line per Claude account of the hub: Anthropic's own reading when it is recent, labelled with its age; otherwise
 * the hub's estimate, said to be one. It is the whole account's use, never this migration's share of it.
 */
export function accountLines(accounts: AccountView[], now = Date.now()): string[] {
  return accounts
    .filter((a) => !a.parked && a.source !== "apiKey")
    .map((a) => {
      const l = a.live;
      if (l && !l.invalid && (l.h5 || l.d7)) {
        const mins = Math.max(0, Math.round((now - Date.parse(l.at)) / 60000));
        const read = [
          l.h5 && `${pct(l.h5.pct)} da janela de 5 horas`,
          l.d7 && `${pct(l.d7.pct)} da semana`,
        ]
          .filter(Boolean)
          .join(", ");
        return `${a.label}: ${read} — leitura da Anthropic ${mins < 1 ? "agora" : `há ${mins} min`}${l.fresh ? "" : " (antiga)"}.`;
      }
      const u = a.usage;
      if (u.pct5h !== null || u.pctWeek !== null) {
        const est = [
          u.pct5h !== null && `${pct(u.pct5h)} da janela de 5 horas`,
          u.pctWeek !== null && `${pct(u.pctWeek)} da semana`,
        ]
          .filter(Boolean)
          .join(", ");
        return `${a.label}: cerca de ${est} — estimativa do hub, não a leitura da Anthropic.`;
      }
      return `${a.label}: sem leitura ainda.`;
    });
}

/**
 * Signed in, a migration runs on its organization's own credential, never on the hub's pool: which one it is now, as
 * the settings say it ("Quem roda as migrações de ..."), or that none serves. `null`: the list could not be read.
 */
export function orgAccountLines(view: AccountsView | null, now = Date.now()): string[] {
  if (!view?.configured) return ["Não foi possível ler as credenciais da organização agora."];
  const use = orgInUse(view, now);
  const a = view.accounts.find((x) => x.label === use.current);
  if (!a)
    return [
      view.accounts.length
        ? "Nenhuma credencial da organização serve agora: veja em Configurações."
        : "A organização ainda não tem credencial do Claude: um admin adiciona uma em Configurações.",
    ];
  if (!isSubscriptionSource(a.source))
    return [
      `${a.label}: API key da organização, cobrada por uso. É ela que roda os agentes desta migração.`,
    ];
  return [
    `${a.label}: assinatura da organização. É ela que roda os agentes desta migração.`,
    ...accountLines([a], now),
  ];
}
