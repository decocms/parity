/**
 * The Claude accounts screen, as pure text and parsing. The numbers are an ESTIMATE: parity only
 * knows what the machines reported plus the limits they observed, and Anthropic does not expose
 * the quota of a setup-token account. Every line that shows one says so.
 */
import type { AccountUsage, AccountView, AccountWindow, AccountsBase } from "./hub.ts";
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

/** What the last check of a credential said. Never checked is said as such: it is not a pass. */
export function keyText(a: Pick<AccountView, "live">, now = Date.now(), by = "pela Anthropic"): string {
  if (!a.live) return "não verificada";
  return `${a.live.invalid ? "recusada" : "aceita"} ${by} ${agoText(a.live.at, now)}`;
}

export interface OrgCredentialText {
  base: AccountsBase;
  title: string;
  /** What one is called: "Adicionar <unit>". */
  unit: string;
  by: string;
  empty: string;
  /** Where a person cuts it off for real: removing it here does not. */
  revoke: string;
  placeholder: string;
  hint: string;
  /** What the tool needs besides the secret; the hub validates it. */
  fields: Array<{ key: string; label: string; placeholder: string }>;
  note?: string;
  /** Signing in with a Claude account is offered too. Only the operator's own organization: the server refuses the others. */
  login?: true;
}
export const ORG_CLAUDE: OrgCredentialText = {
  base: "/api/org-accounts",
  title: "Claude",
  unit: "API key",
  by: "pela Anthropic",
  empty: "Sem uma, os agentes não começam a trabalhar nas migrações desta organização.",
  revoke: "no Console da Anthropic",
  placeholder: "sk-ant-api03-…",
  hint: "Cobrada por uso, sem janela de 5h.",
  fields: [],
  note: "Só API key: login com assinatura fica desligado para organizações enquanto a Anthropic não aprovar esse uso por escrito.",
};
/** The same for the operator's own organization, where the server also takes a subscription. */
export const OWN_CLAUDE: OrgCredentialText = {
  ...ORG_CLAUDE,
  unit: "credencial",
  login: true,
  placeholder: "sk-ant-oat01-… ou sk-ant-api03-…",
  hint: "Assinatura: rode `claude setup-token` em qualquer computador e cole o token. Ou cole uma API key, cobrada por uso.",
  note: "Assinatura só nesta organização, a de quem opera o hub. As outras usam API key.",
};
/** One per tool the hub accepts a credential for (`TOOL_KINDS` on the server; a test compares the two). */
export const ORG_TOOLS: OrgCredentialText[] = [
  {
    base: "/api/org-accounts/github",
    title: "GitHub",
    unit: "token",
    by: "pelo GitHub",
    empty: "Usado para ler e publicar branches e abrir PRs.",
    revoke: "no GitHub",
    placeholder: "github_pat_…",
    hint: "De preferência um token restrito aos repositórios da migração, com escrita em conteúdo e pull requests.",
    fields: [],
  },
  {
    base: "/api/org-accounts/vtex-cms",
    title: "CMS da VTEX",
    unit: "token",
    by: "pela VTEX",
    empty: "Usado pelo parity cms para ler e escrever conteúdo.",
    revoke: "na VTEX",
    placeholder: "eyJ…",
    hint: "O token de sessão de quem edita o CMS. A VTEX o vence em cerca de um dia e o hub não o renova.",
    fields: [
      { key: "account", label: "Conta VTEX", placeholder: "acme" },
      { key: "store", label: "Id da loja no CMS", placeholder: "faststore" },
    ],
  },
  {
    base: "/api/org-accounts/nuvemshop",
    title: "Nuvemshop",
    unit: "token",
    by: "pela Nuvemshop",
    empty: "Usado pelo parity catalog para gravar o catálogo na loja de destino.",
    revoke: "na Nuvemshop",
    placeholder: "token da API de administração",
    hint: "O token de acesso do aplicativo instalado na loja.",
    fields: [{ key: "store", label: "Id da loja", placeholder: "1234567" }],
  },
];

/** Only an imported credential or a VTEX token expires; "expira em 3 h" / "expirou". */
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

export const ORG_MARGIN_NOTE = "0 = usar até o limite. Com 10, uma conta para em 90% da semana ou da sessão de 5 horas, pela leitura da Anthropic, e o hub passa para a próxima. Se a conta tem um limite próprio, vale o mais baixo. Um agente já em andamento termina nela.";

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

/** A credential that came in as a person's subscription (the server stores an organization's as `token`). */
export const isSubscriptionSource = (s: AccountView["source"]) => s === "token" || s === "login" || s === "import";

/** Why the hub passes over an organization's credential, in the order the server asks (`credential()`, hub-accounts.ts). */
export type SkipReason = "refused" | "expired" | "subscription" | "parked" | "limited" | "outside-window" | "cap-5h" | "cap-week" | "margin-5h" | "margin-week";
export const SKIP_TEXT: Record<SkipReason, string> = {
  refused: "recusada pela Anthropic na última verificação",
  expired: "expirou",
  subscription: "é uma assinatura, e esta organização só usa API key",
  parked: "pausada",
  limited: "chegou ao limite",
  "outside-window": "fora do horário dela",
  "cap-5h": "chegou à parte das 5 horas que você liberou",
  "cap-week": "chegou à parte da semana que você liberou",
  "margin-5h": "perto do limite das 5 horas (margem)",
  "margin-week": "perto do limite da semana (margem)",
};

/**
 * Which of an organization's Claude credentials its migrations spend now, read off the view the way the server picks
 * (`credential()` in src/server/hub-accounts.ts): the first in the list's order that was not refused, has not expired,
 * is not a subscription where the organization may not use one, and that its own rules (`blocked`, decided there) let
 * work now. One with its own hours goes before the others. One nobody checked is used, as there.
 */
export function orgInUse(
  view: { accounts: Array<Pick<AccountView, "label" | "live" | "expiresAt" | "source" | "window" | "blocked">>; subscription?: boolean },
  now = Date.now(),
): { current: string | null; next: string | null; skipped: Array<{ label: string; why: SkipReason }> } {
  const skipped: Array<{ label: string; why: SkipReason }> = [];
  const usable: string[] = [];
  for (const a of [...view.accounts].sort((x, y) => Number(!x.window) - Number(!y.window))) {
    if (a.live?.invalid) skipped.push({ label: a.label, why: "refused" });
    else if (Date.parse(a.expiresAt ?? "") <= now) skipped.push({ label: a.label, why: "expired" });
    // The server reads the token's prefix; the view says how it came in, and only these are a subscription.
    else if (isSubscriptionSource(a.source) && !view.subscription) skipped.push({ label: a.label, why: "subscription" });
    else if (a.blocked) skipped.push({ label: a.label, why: a.blocked as SkipReason });
    else usable.push(a.label);
  }
  return { current: usable[0] ?? null, next: usable[1] ?? null, skipped };
}
