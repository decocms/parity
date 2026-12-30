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

/** What the last check of an API key said. Never checked is said as such: it is not a pass. */
export function keyText(a: Pick<AccountView, "live">, now = Date.now()): string {
  if (!a.live) return "não verificada";
  return `${a.live.invalid ? "recusada" : "aceita"} pela Anthropic ${agoText(a.live.at, now)}`;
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
  other: "Não sei",
};

/** Plans as the pickers list them: "Não sei" first, because it is the honest default. */
export const planOptions = (plans: string[]) => [...plans].sort((a, b) => Number(b === "other") - Number(a === "other")).map((p) => ({ value: p, label: PLAN_LABEL[p] ?? p }));

/** "reseta às 14:30" today, "reseta qui 14:30" otherwise. */
export function resetText(iso: string | null, now = Date.now()): string {
  const t = Date.parse(iso ?? "");
  if (!Number.isFinite(t)) return "";
  const d = new Date(t);
  const hm = d.toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
  return d.toDateString() === new Date(now).toDateString() ? `reseta às ${hm}` : `reseta ${d.toLocaleDateString("pt-BR", { weekday: "short" })} ${hm}`;
}

export const ESTIMATE_NOTE =
  "Estimativa parcial: a Anthropic não expõe a cota de uma conta de setup-token. O uso mostrado é só o das chamadas de LLM do próprio parity (as que o CLI faz pelo Agent SDK e reporta ao hub); NÃO inclui a sessão do orquestrador nem os subagentes, que são a maior parte do consumo. Por isso o percentual, a margem e o tempo até o limite tendem a subestimar: o sinal confiável é o limite observado. A franquia nominal por plano é editável em .accounts.json, na pasta de contas do hub.";

export const MARGIN_NOTE = "Desligada por padrão: com o uso parcial acima, a margem só dispara tarde. Use só se quiser evitar uma conta que o próprio parity já consumiu muito.";

export function scopeText(m: { labels?: string[]; roles?: string[] }): string {
  return `contas: ${m.labels?.length ? m.labels.join(", ") : "todas"} · papéis: ${m.roles?.length ? m.roles.join(", ") : "todos"}`;
}

export const ROUTING_NOTE =
  "O hub escolhe a conta onde o parity inicia um processo: a sessão do orquestrador retomada pelo hook e as chamadas de LLM do próprio CLI. Subagentes criados DENTRO de uma sessão do Claude Code usam a conta dessa sessão e não podem ser redirecionados.";

const DAYS = ["dom", "seg", "ter", "qua", "qui", "sex", "sáb"];

/** "seg a sex", "sáb e dom", "seg, qua, sex", "todos os dias": consecutive days fold into a range. */
export function daysText(days: number[]): string {
  const d = [...new Set(days)].sort();
  if (d.length === 7) return "todos os dias";
  if (d.join() === "0,6") return "sáb e dom";
  const runs: number[][] = [];
  for (const x of d) {
    const last = runs.at(-1);
    if (last && x === (last.at(-1) as number) + 1) last.push(x);
    else runs.push([x]);
  }
  return runs.map((r) => (r.length >= 3 ? `${DAYS[r[0] as number]} a ${DAYS[r.at(-1) as number]}` : r.map((x) => DAYS[x]).join(", "))).join(", ");
}

/** "09:00" -> "9h", "09:30" -> "9h30". */
const hourText = (t: string) => {
  const [h, m] = t.split(":");
  return `${Number(h)}h${m === "00" ? "" : m}`;
};

/** "seg a sex · 9h–18h"; the zone only when it is not the reader's own. */
export function windowText(w: AccountWindow | null, localTz = Intl.DateTimeFormat().resolvedOptions().timeZone): string {
  if (!w) return "sempre";
  const zone = w.tz === localTz ? "" : ` (${w.tz})`;
  return `${daysText(w.days)} · ${hourText(w.from)}–${hourText(w.to)}${zone}`;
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
 * The window and model restrictions an account actually has, one phrase each; [] = none. Roles are
 * drawn as agent faces, not text. Defaults ("always", "any role")
 * are not listed: they say nothing the absence of a restriction does not.
 */
export function rulesText(a: Pick<AccountView, "window" | "windowOpen" | "models">): string[] {
  return [
    a.window ? `${windowText(a.window)}${a.windowOpen ? "" : " · fechada agora"}` : "",
    a.models.length ? `modelos: ${a.models.join(", ")}` : "",
  ].filter(Boolean);
}

/** The caps offered in the form; 100 = no cap. A value saved by hand outside this list is added back by the form. */
export const CAP_STEPS = [100, 90, 80, 75, 70, 60, 50, 40, 30, 25, 20, 10];

/** Every half hour of the day, "00:00" … "23:30". */
export const HALF_HOURS = Array.from({ length: 48 }, (_, i) => `${String(Math.floor(i / 2)).padStart(2, "0")}:${i % 2 ? "30" : "00"}`);

/** The usual day sets; anything else is "custom" and shows the per-day toggles. */
export const DAY_PRESETS: Array<{ value: string; label: string; days: number[] }> = [
  { value: "always", label: "Sempre", days: [] },
  { value: "weekdays", label: "Dias úteis", days: [1, 2, 3, 4, 5] },
  { value: "weekend", label: "Fim de semana", days: [0, 6] },
  { value: "all", label: "Todos os dias, em um horário", days: [0, 1, 2, 3, 4, 5, 6] },
];
export function dayPreset(days: number[]): string {
  const key = [...days].sort().join();
  return DAY_PRESETS.find((p) => p.days.join() === key)?.value ?? "custom";
}
