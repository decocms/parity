/**
 * The Claude accounts screen, as pure text and parsing. The numbers are an ESTIMATE: parity only
 * knows what the machines reported plus the limits they observed, and Anthropic does not expose
 * the quota of a setup-token account. Every line that shows one says so.
 */
import type { AccountUsage, AccountView, AccountWindow } from "./hub.ts";
import { fmtDur } from "./time.ts";

export const SOURCE_LABEL: Record<string, string> = {
  login: "login",
  token: "token",
  apiKey: "API key",
  import: "importada",
};

/** "há 12 min" / "há 3 h" / "há 2 d"; under a minute is "agora". */
export function agoText(iso: string, now = Date.now()): string {
  const ms = Math.max(now - Date.parse(iso), 0);
  if (ms < 60_000) return "agora";
  if (ms < 3_600_000) return `há ${Math.floor(ms / 60_000)} min`;
  if (ms < 86_400_000) return `há ${Math.floor(ms / 3_600_000)} h`;
  return `há ${Math.floor(ms / 86_400_000)} d`;
}

/** "usada há 12 min em sandbox-2", or "nunca usada": when and where the hub last handed it out. */
export function lastUsedText(a: Pick<AccountView, "lastUsedAt" | "lastMachine">, now = Date.now()): string {
  if (!a.lastUsedAt) return "nunca usada";
  return `usada ${agoText(a.lastUsedAt, now)}${a.lastMachine ? ` em ${a.lastMachine}` : ""}`;
}

/** Only an imported credential expires; "expira em 3 h" / "expirou". */
export function expiresText(iso: string | null, now = Date.now()): string | null {
  if (!iso) return null;
  const ms = Date.parse(iso) - now;
  return ms <= 0 ? "expirou" : `expira em ${fmtDur(ms)}`;
}

/** "até 60% das 5h · 80% da semana"; null when both are 100 (no cap). */
export function capText(a: Pick<AccountView, "cap5h" | "capWeek">): string | null {
  const parts = [a.cap5h < 100 ? `${a.cap5h}% das 5h` : "", a.capWeek < 100 ? `${a.capWeek}% da semana` : ""].filter(Boolean);
  return parts.length ? `até ${parts.join(" · ")}` : null;
}

/** "60" -> 60; anything outside 1-100 or not an integer -> null. */
export function parseCap(s: string): number | null {
  const n = Number(s.trim());
  return Number.isInteger(n) && n >= 1 && n <= 100 ? n : null;
}

export const PLAN_LABEL: Record<string, string> = {
  pro: "Pro",
  max5x: "Max 5x",
  max20x: "Max 20x",
  team: "Team",
  api: "API",
  other: "Outro",
};

export const ESTIMATE_NOTE =
  "Estimativa parcial: a Anthropic não expõe a cota de uma conta de setup-token. O uso mostrado é só o das chamadas de LLM do próprio parity (as que o CLI faz pelo Agent SDK e reporta ao hub); NÃO inclui a sessão do orquestrador nem os subagentes, que são a maior parte do consumo. Por isso o percentual, a margem e o tempo até o limite tendem a subestimar: o sinal confiável é o limite observado. A franquia nominal por plano é editável em .accounts.json, na pasta de contas do hub.";

export const MARGIN_NOTE = "Desligada por padrão: com o uso parcial acima, a margem só dispara tarde. Use só se quiser evitar uma conta que o próprio parity já consumiu muito.";

export function scopeText(m: { labels?: string[]; roles?: string[] }): string {
  return `contas: ${m.labels?.length ? m.labels.join(", ") : "todas"} · papéis: ${m.roles?.length ? m.roles.join(", ") : "todos"}`;
}

export const ROUTING_NOTE =
  "O hub escolhe a conta onde o parity inicia um processo: a sessão do orquestrador retomada pelo hook e as chamadas de LLM do próprio CLI. Subagentes criados DENTRO de uma sessão do Claude Code usam a conta dessa sessão e não podem ser redirecionados.";

const DAYS = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"];

export function windowText(w: AccountWindow | null): string {
  if (!w) return "sempre";
  const days = w.days.length === 7 ? "todos os dias" : w.days.map((d) => DAYS[d]).join(", ");
  return `${days} ${w.from}–${w.to} (${w.tz})`;
}

export const listText = (l: string[], any = "qualquer"): string => (l.length ? l.join(", ") : any);

export function stateText(a: Pick<AccountView, "state" | "limitedUntil">): string {
  if (a.state === "parked") return "pausada";
  if (a.state === "limited") return `no limite até ${a.limitedUntil?.slice(11, 16) ?? "?"} UTC`;
  return a.state === "active" ? "ativa" : "em espera";
}

/** `1.2M`, `340k`, `812`. */
export function fmtTokens(n: number): string {
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`;
  if (n >= 1e3) return `${Math.round(n / 1e3)}k`;
  return String(n);
}

const pct = (v: number | null) => (v === null ? "?" : `${Math.round(v * 100)}%`);

/** "~ 40% das 5h · ~ 14% da semana", always marked as an estimate. */
export function usageText(u: AccountUsage): string {
  if (!u.allowance) return `${fmtTokens(u.used5h)} em 5h · ${fmtTokens(u.usedWeek)} na semana (sem franquia: não estimado)`;
  return `≈ ${pct(u.pct5h)} das 5h · ≈ ${pct(u.pctWeek)} da semana (${fmtTokens(u.used5h)} / ${fmtTokens(u.usedWeek)})`;
}

export function etaText(u: AccountUsage): string {
  switch (u.basis) {
    case "limited":
      return "no limite agora (observado)";
    case "over-allowance":
      return "acima da franquia estimada";
    case "no-recent-use":
      return "sem uso na última hora";
    case "no-allowance":
      return "sem estimativa";
    default:
      return u.etaMs === null ? "sem estimativa" : `≈ ${fmtDur(u.etaMs)} até o limite (estimativa)`;
  }
}

/** "orchestrator, reviewer" -> ["orchestrator", "reviewer"]; blank -> []. */
export const parseList = (s: string): string[] => [...new Set(s.split(/[,\s]+/).map((x) => x.trim().toLowerCase()).filter(Boolean))];

/** "1,2,3" / "seg-sex" are not accepted: the form has one checkbox per day, this just validates the result. */
export function buildWindow(f: { days: number[]; from: string; to: string; tz: string }): AccountWindow | null | string {
  if (!f.days.length && !f.from && !f.to) return null;
  if (!f.days.length) return "Marque ao menos um dia, ou deixe a janela vazia para “sempre”.";
  if (!/^\d\d:\d\d$/.test(f.from) || !/^\d\d:\d\d$/.test(f.to)) return "Informe o início e o fim (HH:MM).";
  if (f.from === f.to) return "Início e fim não podem ser iguais.";
  if (!f.tz.trim()) return "Informe o fuso (ex.: America/Sao_Paulo).";
  return { days: [...f.days].sort(), from: f.from, to: f.to, tz: f.tz.trim() };
}

export const DAY_NAMES = DAYS;

/**
 * The restrictions an account actually has, one phrase each; [] = none. Defaults ("always", "any role")
 * are not listed: they say nothing the absence of a restriction does not.
 */
export function rulesText(a: Pick<AccountView, "window" | "windowOpen" | "roles" | "models">): string[] {
  return [
    a.window ? `${windowText(a.window)}${a.windowOpen ? "" : " · fechada agora"}` : "",
    a.roles.length ? `papéis: ${a.roles.join(", ")}` : "",
    a.models.length ? `modelos: ${a.models.join(", ")}` : "",
  ].filter(Boolean);
}
