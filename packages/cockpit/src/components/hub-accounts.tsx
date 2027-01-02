import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { Terminal, ChevronDown, Edit05, PauseCircle, PlayCircle, Plus, RefreshCw01, Trash01 } from "@untitledui/icons";
import { Button, buttonVariants } from "@ui/components/button.tsx";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@ui/components/alert-dialog.tsx";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@ui/components/collapsible.tsx";
import { EmptyState } from "@ui/components/empty-state.tsx";
import { Input } from "@ui/components/input.tsx";
import { MultiSelect } from "@ui/components/multi-select.tsx";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@ui/components/sheet.tsx";
import { Skeleton } from "@ui/components/skeleton.tsx";
import { type AccountLiveWindow, type AccountsBase, type AccountView, type AccountsView, type MachineView, accountsCall, loadAccounts } from "../lib/hub.ts";
import {
  type OrgCredentialText,
  DAY_NAMES,
  ESTIMATE_NOTE,
  MARGIN_NOTE,
  ORG_MARGIN_NOTE,
  PLAN_LABEL,
  ROUTING_NOTE,
  SOURCE_LABEL,
  CAP_STEPS,
  DAY_PRESETS,
  HALF_HOURS,
  buildWindow,
  dayPreset,
  capText,
  agoText,
  etaText,
  expiresText,
  fmtTokens,
  rulesText,
  keyText,
  lastUsedText,
  planOptions,
  resetText,
  scopeText,
  stateText,
  usageText,
  OWN_CLAUDE,
  SKIP_TEXT,
  isSubscriptionSource,
  orgInUse,
} from "../lib/accounts.ts";
import { StatusChip } from "./hub-parts.tsx";
import { AgentAvatar, agentName } from "./agent-avatar.tsx";
import { PERSONAS } from "../lib/personas.ts";
import { AddAccountDialog, Pick } from "./hub-add-account.tsx";
import { HubMachine, JoinSteps, MachineCard, useMachines } from "./hub-machines.tsx";
import { me, mayOperate, signedIn } from "../lib/session.ts";

const TONE = { active: "ok", idle: "neutral", parked: "neutral", limited: "warn" } as const;
type Msg = { ok: boolean; text: string } | null;
type Run = (method: "POST" | "PUT" | "DELETE", path: string, body: unknown, done: string) => Promise<boolean>;

const toggle = <T,>(l: T[], v: T) => (l.includes(v) ? l.filter((x) => x !== v) : [...l, v]);

/** The accounts view, its one write path and the outcome line, shared by both tabs. */
export function useAccounts(admin: string, base: AccountsBase = "/api/hub-accounts") {
  const [view, setView] = useState<AccountsView | null | undefined>(undefined);
  const [msg, setMsg] = useState<Msg>(null);
  const [credential, setCredential] = useState<string | null>(null);
  const load = useCallback(() => {
    if (base.startsWith("/api/org-accounts") ? signedIn() : mayOperate()) void loadAccounts(base).then(setView);
  }, [base]);
  useEffect(load, [load]);
  // The answer to every write is the new view; a new machine's credential rides in it once.
  const run: Run = async (method, path, body, done) => {
    const r = await accountsCall(admin, method, path, body, base);
    // An AccountsView may carry `error` too: the list is what marks a success.
    if (!("accounts" in r)) {
      setMsg({ ok: false, text: r.error ?? "erro" });
      return false;
    }
    setCredential(r.credential ?? null);
    setView({ ...r, credential: undefined });
    setMsg({ ok: true, text: done });
    return true;
  };
  return { view, setView, msg, setMsg, run, credential, setCredential, canWrite: Boolean(view?.canWrite && admin) };
}
export type AccountsState = ReturnType<typeof useAccounts>;

function Outcome({ msg }: { msg: Msg }) {
  if (!msg) return null;
  return <p role={msg.ok ? "status" : "alert"} className={`text-sm ${msg.ok ? "text-tone-ok" : "text-tone-bad"}`}>{msg.text}</p>;
}

/** `window.confirm`, in the design system. `onConfirm` runs on the destructive button. */
function Confirm({ open, onOpenChange, title, body, action, onConfirm }: { open: boolean; onOpenChange: (v: boolean) => void; title: string; body: string; action: string; onConfirm: () => void }) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{title}</AlertDialogTitle>
          <AlertDialogDescription>{body}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancelar</AlertDialogCancel>
          <AlertDialogAction className={buttonVariants({ variant: "destructive" })} onClick={onConfirm}>{action}</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function IconAction({ label, onClick, disabled, children }: { label: string; onClick: () => void; disabled?: boolean; children: ReactNode }) {
  return (
    <Button size="icon-sm" variant="ghost" aria-label={label} title={label} onClick={onClick} disabled={disabled}>
      {children}
    </Button>
  );
}

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="grid gap-1.5 text-sm">
      <span className="text-muted-foreground">{label}</span>
      {children}
      {hint && <span className="text-meta">{hint}</span>}
    </div>
  );
}

/** Editing one account, in a side sheet. The token is optional, replaces the old one and is cleared after sending. */

const capOptions = (current: number) =>
  [...new Set([...CAP_STEPS, current])].sort((x, y) => y - x).map((n) => ({ value: String(n), label: n === 100 ? "100% · sem limite" : `${n}%` }));
const ZONES: string[] = (() => {
  try {
    return Intl.supportedValuesOf("timeZone");
  } catch {
    return ["America/Sao_Paulo", "UTC"];
  }
})();

/** Editing one account, in a side sheet. The token is optional, replaces the old one and is cleared after sending. */
function EditSheet({ a, plans, tiers, org, onClose, run }: { /** An organization's: judged by Anthropic's reading, so its plan is not asked. */ org?: boolean; a: AccountView; plans: string[]; tiers: string[]; onClose: () => void; run: (body: Record<string, unknown>) => Promise<boolean> }) {
  const [type, setType] = useState(a.type);
  const [cap5h, setCap5h] = useState(String(a.cap5h));
  const [capWeek, setCapWeek] = useState(String(a.capWeek));
  const [brl, setBrl] = useState(a.brlMonth ? String(a.brlMonth) : "");
  const [days, setDays] = useState<number[]>(a.window?.days ?? []);
  const [preset, setPreset] = useState(() => dayPreset(a.window?.days ?? []));
  const [from, setFrom] = useState(a.window?.from ?? "09:00");
  const [to, setTo] = useState(a.window?.to ?? "18:00");
  const [tz, setTz] = useState(a.window?.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [roles, setRoles] = useState<string[]>(a.roles);
  const [models, setModels] = useState<string[]>(a.models);
  const [token, setToken] = useState("");
  const [err, setErr] = useState("");
  // Anthropic gives a key no 5-hour or weekly window to take a share of.
  const capped = !org || a.source !== "apiKey";
  const always = preset === "always";
  const choosePreset = (v: string) => {
    setPreset(v);
    const p = DAY_PRESETS.find((x) => x.value === v);
    if (p) setDays(p.days);
  };
  const save = async () => {
    const window = always ? null : buildWindow({ days, from, to, tz });
    if (typeof window === "string") return setErr(window);
    setErr("");
    const ok = await run({ ...(org ? {} : { type }), ...(capped ? { cap5h: Number(cap5h), capWeek: Number(capWeek) } : {}), ...(capped ? { brlMonth: brl.trim() ? Number(brl.replace(",", ".")) : null } : {}), window, roles, models, ...(token.trim() ? { token: token.trim() } : {}) });
    setToken("");
    if (ok) onClose();
  };
  // Hours are offered every 30 min; a value saved by hand off that grid stays selectable.
  const hours = (cur: string) => [...new Set([...HALF_HOURS, cur])].sort().map((h) => ({ value: h, label: h }));
  return (
    <Sheet open onOpenChange={(v) => !v && onClose()}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-md">
        <SheetHeader>
          <SheetTitle>{a.label}</SheetTitle>
        </SheetHeader>
        <form className="grid gap-6 px-4 pb-6" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          {!org && <Field label="Plano">
            <Pick label="Plano" value={type} onChange={setType} options={planOptions(plans)} />
          </Field>}
          {capped && <div className="grid gap-1.5">
            <div className="grid grid-cols-2 gap-3">
              <Field label="Limite da sessão de 5h"><Pick label="Limite da sessão de 5h" value={cap5h} onChange={setCap5h} options={capOptions(a.cap5h)} /></Field>
              <Field label="Limite semanal"><Pick label="Limite semanal" value={capWeek} onChange={setCapWeek} options={capOptions(a.capWeek)} /></Field>
            </div>
            <p className="text-meta">{org ? "Ao chegar nesse uso, o hub passa para a próxima conta. Conta todo o uso dela medido pela Anthropic, inclusive o seu. Um agente já em andamento termina nela." : "Quanto da franquia estimada a conta pode gastar antes de sair da rotação."}</p>
          </div>}
          {capped && <Field label="Mensalidade em R$ (opcional)">
            <Input inputMode="decimal" value={brl} onChange={(e) => setBrl(e.target.value)} aria-label="Mensalidade em R$" placeholder="não informada" />
            <span className="text-meta">Só para estimar em reais, em Uso de LLM, quanto cada migração gastou da assinatura.</span>
          </Field>}
          <Field label="Quando pode ser usada">
            <Pick label="Quando pode ser usada" value={preset} onChange={choosePreset} options={[...DAY_PRESETS, { value: "custom", label: "Escolher os dias…" }]} />
            {preset === "custom" && (
              <div className="flex flex-wrap gap-1">
                {DAY_NAMES.map((d, i) => (
                  <Button key={d} type="button" size="xs" variant={days.includes(i) ? "default" : "outline"} aria-pressed={days.includes(i)} onClick={() => setDays(toggle(days, i))}>{d}</Button>
                ))}
              </div>
            )}
            {!always && (
              <>
                <div className="flex items-center gap-2">
                  <Pick label="Início" value={from} onChange={setFrom} options={hours(from)} className="w-28" />
                  <span className="text-muted-foreground">até</span>
                  <Pick label="Fim" value={to} onChange={setTo} options={hours(to)} className="w-28" />
                </div>
                {/* Native autocomplete: ~400 zones, typed to filter. */}
                <Input list="tz-list" value={tz} onChange={(e) => setTz(e.target.value)} aria-label="Fuso horário" placeholder="Buscar fuso…" />
                <datalist id="tz-list">{ZONES.map((z) => <option key={z} value={z} />)}</datalist>
                <span className="text-meta">Fim antes do início atravessa a noite.</span>
              </>
            )}
          </Field>
          <Field label="Quem pode usar" hint="Vazio = todos">
            <RoleSelect value={roles} onChange={setRoles} />
          </Field>
          <Field label="Modelos" hint="Nenhum marcado = todos">
            <div className="flex flex-wrap gap-1">
              {tiers.map((t) => (
                <Button key={t} type="button" size="xs" variant={models.includes(t) ? "default" : "outline"} aria-pressed={models.includes(t)} onClick={() => setModels(toggle(models, t))}>{t}</Button>
              ))}
            </div>
          </Field>
          <Field label="Trocar credencial" hint="Opcional. Substitui a atual e nunca é mostrada.">
            <Input type="password" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" className="font-mono" placeholder="sk-ant-…" />
          </Field>
          {err && <p role="alert" className="text-sm text-tone-bad">{err}</p>}
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={onClose}>Cancelar</Button>
            <Button type="submit">Salvar</Button>
          </div>
        </form>
      </SheetContent>
    </Sheet>
  );
}

/** `other` is no agent: it is the LLM calls the parity CLI makes itself. */
const OTHER = "other";
const roleName = (r: string) => (r === OTHER ? "chamadas do parity" : agentName(r));

function RoleChip({ role }: { role: string }) {
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-background py-0.5 pr-2.5 pl-0.5">
      {role === OTHER ? <span className="grid size-5 place-items-center rounded-full bg-muted text-muted-foreground"><Terminal className="size-3" /></span> : <AgentAvatar agent={role} size="sm" />}
      {roleName(role)}
    </span>
  );
}

// One stable icon component per role: MultiSelect takes a component, not an element.
const roleIcons = new Map<string, (p: { className?: string }) => ReactNode>();
const roleIcon = (r: string) => {
  let I = roleIcons.get(r);
  if (!I) {
    I = () => (r === OTHER ? <span className="grid size-5 place-items-center rounded-full bg-muted text-muted-foreground"><Terminal className="size-3" /></span> : <AgentAvatar agent={r} size="sm" />);
    roleIcons.set(r, I);
  }
  return I;
};

/** Pick roles by face and name, with search: every known agent plus parity's own calls. A role saved by hand stays selectable. */
function RoleSelect({ value, onChange }: { value: string[]; onChange: (v: string[]) => void }) {
  const all = [...new Set([...Object.keys(PERSONAS), OTHER, ...value])];
  return <MultiSelect options={all.map((r) => ({ value: r, label: roleName(r), icon: roleIcon(r) }))} defaultValue={value} onValueChange={onChange} placeholder="Todos os agentes" maxCount={4} modalPopover className="max-w-none" />;
}

/** One window's estimated use: a bar to 100% of the allowance, a tick where this account's cap stops it. */
function Meter({ label, pct, cap, used, real }: { label: string; pct: number | null; cap: number; used: number; real?: AccountLiveWindow | null }) {
  // `real` is Anthropic's own number from "Verificar": null there means the answer had no such window, which is "sem dados", never 0%.
  if (real === null) return <div className="flex items-baseline justify-between gap-2 text-sm"><span className="text-muted-foreground">{label}</span><span className="text-meta">sem dados</span></div>;
  const p = Math.round((real ? real.pct : (pct ?? 0)) * 100);
  const over = p >= cap;
  return (
    <div className="grid gap-1.5">
      <div className="flex items-baseline justify-between gap-2 text-sm">
        <span className="text-muted-foreground">{label}</span>
        <span className="tnum">
          {real ? "" : "≈ "}{p}%
          <span className="text-meta"> · {real ? `medido${resetText(real.resetAt) ? ` · ${resetText(real.resetAt)}` : ""}` : fmtTokens(used)}{cap < 100 ? ` · limite ${cap}%` : ""}</span>
        </span>
      </div>
      <div className="relative h-1.5 rounded-full bg-background" role="meter" aria-label={label} aria-valuenow={p} aria-valuemin={0} aria-valuemax={100}>
        <div className={`h-full rounded-full ${over ? "bg-warning" : "bg-foreground/60"}`} style={{ width: `${Math.min(p, 100)}%` }} />
        {cap < 100 && <div className="absolute -top-0.5 h-2.5 w-0.5 rounded-full bg-warning" style={{ left: `${cap}%` }} title={`limite ${cap}%`} />}
      </div>
    </div>
  );
}

function AccountRow({ a, canWrite, onEdit, onRemove, run }: { a: AccountView; canWrite: boolean; onEdit: () => void; onRemove: () => void; run: Run }) {
  const rules = rulesText(a);
  // An API key's plan is always "API": say it once.
  // Anthropic's numbers, when a probe is fresh: they replace the estimate. A refused token (401) has none.
  const live = a.live?.fresh && !a.live.invalid ? a.live : null;
  // At its limit right now (a fresh probe said "rejected"): the row says so, with the reset of the window `claim` names.
  const atLimit = live?.status === "rejected";
  const limitWindow = live?.claim?.startsWith("seven_day") ? live.d7 : live?.claim === "five_hour" ? live.h5 : null;
  const facts = [a.source === "apiKey" ? null : (PLAN_LABEL[a.type] ?? a.type), a.source ? SOURCE_LABEL[a.source] : null, lastUsedText(a), capText(a), expiresText(a.expiresAt)].filter(Boolean);
  return (
    <li className="surface p-4" data-testid={`account-${a.label}`}>
      <Collapsible>
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="truncate text-sm font-medium">{a.label}</span>
              <StatusChip tone={TONE[a.state]}>{stateText(a)}</StatusChip>
              {a.live?.invalid && <StatusChip tone="bad">token inválido</StatusChip>}
              {atLimit && <StatusChip tone="warn">no limite{resetText(limitWindow?.resetAt ?? null) ? ` · ${resetText(limitWindow?.resetAt ?? null)}` : ""}</StatusChip>}
            </div>
            <p className="text-meta mt-0.5 sm:truncate">{facts.join(" · ")}</p>
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            {canWrite && <>
            {a.source !== "apiKey" && <IconAction label="Verificar" disabled={!canWrite} onClick={() => void run("POST", `/probe/${a.label}`, undefined, "Conta verificada.")}><RefreshCw01 className="size-4" /></IconAction>}
            <IconAction label={a.parked ? "Reativar" : "Pausar"} disabled={!canWrite} onClick={() => void run("PUT", `/accounts/${a.label}`, { parked: !a.parked }, a.parked ? "Conta reativada." : "Conta pausada.")}>
              {a.parked ? <PlayCircle className="size-4" /> : <PauseCircle className="size-4" />}
            </IconAction>
            <IconAction label="Editar" disabled={!canWrite} onClick={onEdit}><Edit05 className="size-4" /></IconAction>
            <IconAction label="Remover" disabled={!canWrite} onClick={onRemove}><Trash01 className="size-4" /></IconAction>
            </>}
            <CollapsibleTrigger asChild>
              <Button size="icon-sm" variant="ghost" aria-label="Detalhes" title="Detalhes" className="[&[data-state=open]>svg]:rotate-180"><ChevronDown className="size-4 transition-transform" /></Button>
            </CollapsibleTrigger>
          </div>
        </div>
        <CollapsibleContent>
          <div className="surface-inset mt-3 grid gap-4 p-4">
            {live ? (
              <div className="grid gap-3 sm:grid-cols-2 sm:gap-6">
                <Meter label="Sessão de 5h" pct={null} cap={a.cap5h} used={0} real={live.h5} />
                <Meter label="Semana" pct={null} cap={a.capWeek} used={0} real={live.d7} />
              </div>
            ) : a.usage.allowance ? (
              <div className="grid gap-3 sm:grid-cols-2 sm:gap-6">
                <Meter label="Sessão de 5h" pct={a.usage.pct5h} cap={a.cap5h} used={a.usage.used5h} />
                <Meter label="Semana" pct={a.usage.pctWeek} cap={a.capWeek} used={a.usage.usedWeek} />
              </div>
            ) : (
              <p className="text-sm tnum">{usageText(a.usage)}</p>
            )}
            <p className="text-meta">
              {live ? `medido pela Anthropic às ${new Date(live.at).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" })}` : a.live?.invalid ? "a Anthropic recusou este token: troque a credencial" : `${etaText(a.usage)} · conta só as chamadas do próprio parity · use Verificar para ver o uso real`}
            </p>
            <div className="flex flex-wrap items-center gap-1.5 text-sm">
              {rules.map((r) => <span key={r} className="rounded-md bg-background px-2 py-0.5">{r}</span>)}
              {a.roles.map((r) => <RoleChip key={r} role={r} />)}
              {!rules.length && !a.roles.length && <span className="text-muted-foreground">Sem restrições de horário, papel ou modelo</span>}
            </div>
            {a.addedAt && <p className="text-meta">Adicionada em {new Date(a.addedAt).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}</p>}
          </div>
        </CollapsibleContent>
      </Collapsible>
    </li>
  );
}

function RowsSkeleton() {
  return <div className="grid gap-2">{[0, 1].map((i) => <Skeleton key={i} className="h-[72px] rounded-[14px]" />)}</div>;
}

function Unavailable({ view }: { view: AccountsView | null }) {
  if (view === null) return <p role="alert" className="text-sm text-tone-bad">Não deu para ler as contas deste hub (ele pode ser mais antigo que esta página).</p>;
  return <p className="text-sm text-tone-warn">Este hub foi iniciado sem pasta de estado: as contas não podem ser guardadas.</p>;
}

const OPERATOR_ONLY = <p className="text-meta">Só quem opera este hub vê as contas e as máquinas dele.</p>;

const hm = (iso: string) => new Date(iso).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });

/** How long before its real limit an account stops being used: the machine's pool and an organization's accounts each have one. */
function MarginForm({ value, max, disabled, run }: { value: number; max: number; disabled: boolean; run: Run }) {
  const [margin, setMargin] = useState<string | null>(null);
  return (
    <form className="flex flex-wrap items-center gap-2 text-foreground" onSubmit={(e) => { e.preventDefault(); void run("PUT", "", { marginPct: Number(margin ?? value) }, "Margem salva."); }}>
      <label htmlFor="margin">Margem antes do limite</label>
      <Input id="margin" type="number" min={0} max={max} value={margin ?? String(value)} onChange={(e) => setMargin(e.target.value)} disabled={disabled} className="tnum w-20" />
      <span>%</span>
      <Button size="sm" variant="outline" type="submit" disabled={disabled}>Salvar</Button>
    </form>
  );
}

/** Reasons that end by themselves. */
const RESTING = new Set<string>(["limited", "outside-window", "cap-5h", "cap-week", "margin-5h", "margin-week"]);

/** One subscription's week and 5-hour session as Anthropic measured them: its last reading, with its time, never an estimate. */
function AccountUse({ a, margin }: { a: AccountView; margin: number }) {
  if (!isSubscriptionSource(a.source) || a.live?.invalid) return null;
  if (!a.live) return <p className="text-meta mt-3">Uso da semana e das 5 horas: lendo na Anthropic…</p>;
  return (
    <div className="mt-3 grid gap-2" data-testid={`use-${a.label}`}>
      <div className="grid gap-3 sm:grid-cols-2 sm:gap-6">
        <Meter label="Semana" pct={null} cap={Math.min(a.capWeek, 100 - margin)} used={0} real={a.live.d7} />
        <Meter label="Sessão de 5 horas" pct={null} cap={Math.min(a.cap5h, 100 - margin)} used={0} real={a.live.h5} />
      </div>
      <p className="text-meta">lido na Anthropic às {hm(a.live.at)}</p>
    </div>
  );
}

/**
 * The credential an organization's migrations spend now, and how much of it is used. The use is Anthropic's own reading
 * from the last "Verificar", and only while fresh: this screen never shows an estimate in its place. Who reads it is
 * who may check it, the organization's admins; a member sees which one runs, as the list below already told them.
 */
function ClaudeNow({ view, org }: { view: AccountsView; org: string }) {
  const use = orgInUse(view);
  const a = view.accounts.find((x) => x.label === use.current);
  if (!a) return <p className="surface p-4 text-sm text-tone-warn" data-testid="org-in-use">{use.skipped.some((x) => RESTING.has(x.why)) ? `Nenhuma conta pode trabalhar agora: as migrações de ${org} esperam a primeira que voltar.` : `Nenhuma conta serve agora: as migrações de ${org} não começam até um admin adicionar ou reativar uma.`}</p>;
  const sub = isSubscriptionSource(a.source);
  return (
    <div className="surface grid gap-3 p-4" data-testid="org-in-use">
      <p className="text-sm">
        Agora: <b>{a.label}</b> <span className="text-muted-foreground">· {sub ? "assinatura do Claude" : "API key, cobrada por uso"}</span>
      </p>
      {!sub && <p className="text-meta">Uma API key não tem limite de 5 horas nem da semana: cada chamada é cobrada.</p>}
      {use.next ? <p className="text-meta">Quando ela não puder mais, o hub passa para {use.next}.</p> : <p className="text-meta">Não há outra conta para continuar quando ela chegar ao limite.</p>}
    </div>
  );
}

/**
 * Signed in: the active organization's API keys of the Claude, or its credentials for one tool. Its admins add,
 * check and remove them; a member sees which exist and no control. The hub decides both, this only draws them.
 */
export function OrgAccounts({ admin, text: given }: { admin: string; text: OrgCredentialText }) {
  const { view, setView, msg, setMsg, run, canWrite } = useAccounts(admin, given.base);
  const text = view?.subscription ? OWN_CLAUDE : given;
  const [adding, setAdding] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const [editing, setEditing] = useState<string | null>(null);
  // Every account's use is on the screen without a click: one whose reading is missing or old is read once, one after
  // the other (each answer is the whole list).
  const read = useRef(new Set<string>());
  useEffect(() => {
    if (!canWrite || given.base !== "/api/org-accounts") return;
    const a = view?.accounts.find((x) => isSubscriptionSource(x.source) && !x.live?.fresh && !read.current.has(x.label));
    if (!a) return;
    read.current.add(a.label);
    void accountsCall(admin, "POST", `/probe/${a.label}`, undefined, given.base).then((r) => setView((v) => ("accounts" in r ? r : v && { ...v })));
  }, [view, canWrite, admin, given.base, setView]);
  if (view === undefined) return <RowsSkeleton />;
  if (!view?.configured) return <Unavailable view={view} />;
  const edited = view.accounts.find((a) => a.label === editing);
  const add = canWrite && <Button onClick={() => setAdding(true)}><Plus className="size-4" />Adicionar {text.unit}</Button>;
  // The Claude credential is the one a person asks about ("which one does the migration spend?"): said first, above the list.
  const claude = given.base === "/api/org-accounts";
  const use = claude ? orgInUse(view) : null;
  const skipped = new Map(use?.skipped.map((x) => [x.label, SKIP_TEXT[x.why]]));
  return (
    <section className="flex min-w-0 flex-col gap-4" data-testid={text.base.slice("/api/".length)}>
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h2 className="text-sm font-medium">{claude ? `Quem roda as migrações de ${me()?.org.name}` : `${text.title} de ${me()?.org.name}`}</h2>
        {view.accounts.length > 0 && add}
      </div>
      <Outcome msg={msg} />
      {claude && view.accounts.length > 0 && <ClaudeNow view={view} org={me()?.org.name ?? ""} />}
      {view.accounts.length === 0 ? (
        <div className="surface"><EmptyState title={`${text.unit === "token" ? "Nenhum token" : `Nenhuma ${text.unit}`} ainda`} description={text.empty} buttonComponent={add || undefined} /></div>
      ) : (
        <ul className="flex flex-col gap-2">
          {view.accounts.map((a) => (
            <li key={a.label} className="surface flex items-start gap-3 p-4">
              <div className="min-w-0 flex-1">
                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                  <span className="truncate text-sm font-medium">{a.label}</span>
                  <StatusChip tone={a.live ? (a.live.invalid ? "bad" : "ok") : "neutral"}>{keyText(a, undefined, text.by)}</StatusChip>
                  {use?.current === a.label && <StatusChip tone="info">em uso</StatusChip>}
                </div>
                <p className="text-meta mt-0.5 sm:truncate">{[claude ? (isSubscriptionSource(a.source) ? "assinatura" : "API key") : text.unit, lastUsedText({ ...a, lastMachine: null }), expiresText(a.expiresAt), ...(claude ? [capText(a), ...rulesText(a), a.roles.length > 0 && `só para ${a.roles.map(roleName).join(", ")}`] : []), skipped.get(a.label) && `não usada: ${skipped.get(a.label)}`].filter(Boolean).join(" · ")}</p>
                {canWrite && claude && <AccountUse a={a} margin={view.marginPct ?? 0} />}
              </div>
              {canWrite && (
                <div className="flex shrink-0 items-center gap-0.5">
                  <IconAction label="Verificar" onClick={() => void run("POST", `/probe/${a.label}`, undefined, view.subscription ? "Credencial verificada." : "Credencial verificada, sem custo.")}><RefreshCw01 className="size-4" /></IconAction>
                  {claude && <>
                    <IconAction label={a.parked ? "Reativar" : "Pausar"} onClick={() => void run("PUT", `/accounts/${a.label}`, { parked: !a.parked }, a.parked ? "Conta reativada." : "Conta pausada.")}>
                      {a.parked ? <PlayCircle className="size-4" /> : <PauseCircle className="size-4" />}
                    </IconAction>
                    <IconAction label="Editar limite e horário" onClick={() => setEditing(a.label)}><Edit05 className="size-4" /></IconAction>
                  </>}
                  <IconAction label="Remover" onClick={() => setRemoving(a.label)}><Trash01 className="size-4" /></IconAction>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      {claude && view.accounts.length > 0 && <p className="text-meta">{!canWrite && `Quem muda é um admin de ${me()?.org.name}. `}Com várias, o hub usa primeiro a que tem horário próprio, enquanto ele está aberto, e depois as outras em ordem de nome. Quando uma chega ao limite, ele passa para a próxima sozinho.</p>}
      {/* An API key has no week and no 5-hour session: nothing to stop before. */}
      {claude && view.accounts.some((a) => isSubscriptionSource(a.source)) && (
        <div className="grid gap-1.5 text-sm" data-testid="org-margin">
          <MarginForm value={view.marginPct ?? 0} max={99} disabled={!canWrite} run={run} />
          <p className="text-meta">{ORG_MARGIN_NOTE}</p>
        </div>
      )}
      {edited && <EditSheet org key={edited.label} a={edited} plans={view.plans} tiers={view.tiers} onClose={() => setEditing(null)} run={(body) => run("PUT", `/accounts/${edited.label}`, body, "Conta atualizada.")} />}
      {text.note && <p className="text-meta">{text.note}</p>}
      <AddAccountDialog org={text} open={adding} onOpenChange={setAdding} admin={admin} plans={view.plans} onAdded={(v, label) => { setView(v); setMsg({ ok: true, text: `Credencial “${label}” adicionada.` }); setAdding(false); }} />
      <Confirm
        open={removing !== null}
        onOpenChange={(v) => !v && setRemoving(null)}
        title={`Remover “${removing}”?`}
        body={`A credencial é apagada do hub. Um agente que já começou segue com ela até terminar: para cortar agora, revogue-a ${text.revoke}.`}
        action="Remover"
        onConfirm={() => { if (removing) void run("DELETE", `/accounts/${removing}`, undefined, "Credencial removida."); setRemoving(null); }}
      />
    </section>
  );
}

/** Configurações › Contas. Reads need the hub token; every write the admin token. */
export function AccountsTab({ s, admin, onUnlock }: { s: AccountsState; admin: string; onUnlock: () => void }) {
  const { view, msg, run, canWrite } = s;
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  // "Adicionar conta" while locked opens the unlock dialog; once the token is accepted, carry on to the form it was for.
  const [wantAdd, setWantAdd] = useState(false);
  useEffect(() => {
    if (wantAdd && canWrite) {
      setWantAdd(false);
      setAdding(true);
    }
  }, [wantAdd, canWrite]);

  if (!mayOperate()) return OPERATOR_ONLY;
  if (view === undefined) return <RowsSkeleton />;
  if (!view?.configured) return <Unavailable view={view} />;
  const edited = view.accounts.find((a) => a.label === editing);
  // Three states, each says what to do: editable, locked (the click opens the unlock dialog), or the hub has no admin token at all.
  const hubEditable = Boolean(view.canWrite);
  const add = (
    <div className="flex flex-col items-end gap-1">
      <Button disabled={!hubEditable} onClick={() => { if (canWrite) return setAdding(true); setWantAdd(true); onUnlock(); }}>
        <Plus className="size-4" />Adicionar conta
      </Button>
      {!hubEditable && signedIn() && <p className="text-meta">Só quem opera este hub muda as contas dele.</p>}
      {!hubEditable && !signedIn() && <p className="text-meta">Este hub não tem token de admin: defina PARITY_HUB_ADMIN_TOKEN (ou adminToken em hub-settings.json) e reinicie para adicionar contas.</p>}
    </div>
  );
  return (
    <div className="flex flex-col gap-4" data-testid="accounts-section">
      {view.accounts.length > 0 && <div className="flex items-center justify-end">{add}</div>}
      <Outcome msg={msg} />
      {view.accounts.length === 0 ? (
        <div className="surface"><EmptyState title="Nenhuma conta ainda" description="Entre com uma conta do Claude, cole um token ou uma API key." buttonComponent={add} /></div>
      ) : (
        <ul className="flex flex-col gap-2">
          {view.accounts.map((a) => (
            <AccountRow key={a.label} a={a} canWrite={canWrite} run={run} onEdit={() => setEditing(a.label)} onRemove={() => setRemoving(a.label)} />
          ))}
        </ul>
      )}

      <Collapsible className="text-sm">
        <CollapsibleTrigger className="focus-ring flex items-center gap-1 rounded text-muted-foreground hover:text-foreground [&[data-state=open]>svg]:rotate-180">
          Como o uso é estimado <ChevronDown className="size-4 transition-transform" />
        </CollapsibleTrigger>
        <CollapsibleContent className="surface-inset mt-2 grid gap-3 p-3 text-muted-foreground">
          <p>{ESTIMATE_NOTE}</p>
          <p>{ROUTING_NOTE}</p>
          <MarginForm value={view.marginPct ?? 0} max={100} disabled={!canWrite} run={run} />
          <p>0 = trocar só quando o limite for observado. {MARGIN_NOTE}</p>
        </CollapsibleContent>
      </Collapsible>

      <AddAccountDialog open={adding} onOpenChange={setAdding} admin={admin} plans={view.plans} onAdded={(v, label) => { s.setView(v); s.setMsg({ ok: true, text: `Conta “${label}” adicionada.` }); setAdding(false); }} />
      {edited && <EditSheet a={edited} plans={view.plans} tiers={view.tiers} onClose={() => setEditing(null)} run={(b) => run("PUT", `/accounts/${edited.label}`, b, "Conta atualizada.")} />}
      <Confirm
        open={removing !== null}
        onOpenChange={(v) => !v && setRemoving(null)}
        title={`Remover “${removing}”?`}
        body="A credencial é apagada do hub, junto com os limites e o uso registrados."
        action="Remover"
        onConfirm={() => { if (removing) void run("DELETE", `/accounts/${removing}`, undefined, "Conta removida."); setRemoving(null); }}
      />
    </div>
  );
}

function ScopeSheet({ m, labels, onClose, run }: { m: MachineView; labels: string[]; onClose: () => void; run: Run }) {
  const [allowed, setAllowed] = useState<string[]>(m.labels ?? []);
  const [roles, setRoles] = useState<string[]>(m.roles ?? []);
  return (
    <Sheet open onOpenChange={(v) => !v && onClose()}>
      <SheetContent className="w-full sm:max-w-md">
        <SheetHeader><SheetTitle>{m.name}</SheetTitle></SheetHeader>
        <form className="grid gap-5 px-4" onSubmit={(e) => { e.preventDefault(); void run("PUT", `/machines/${m.id}`, { labels: allowed, roles }, "Escopo salvo.").then((ok) => ok && onClose()); }}>
          <Field label="Contas que pode usar" hint="Nenhuma marcada = todas">
            <MultiSelect options={labels.map((l) => ({ value: l, label: l }))} defaultValue={allowed} onValueChange={setAllowed} placeholder="Todas as contas" maxCount={4} modalPopover className="max-w-none" />
          </Field>
          <Field label="Quem pode pedir conta" hint="Nenhum marcado = todos">
            <RoleSelect value={roles} onChange={setRoles} />
          </Field>
          <div className="flex justify-end gap-2">
            <Button type="button" variant="ghost" onClick={onClose}>Cancelar</Button>
            <Button type="submit">Salvar</Button>
          </div>
        </form>
      </SheetContent>
    </Sheet>
  );
}

/** Configurações › Máquinas: each computer that works for the hub, and who may borrow an account from it. */
export function MachinesTab({ s, admin }: { s: AccountsState; admin: string }) {
  const { view, msg, run, canWrite, credential, setCredential } = s;
  const [name, setName] = useState("");
  const [scoping, setScoping] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<MachineView | null>(null);
  const ms = useMachines(admin);

  if (!mayOperate()) return OPERATOR_ONLY;
  if (view === undefined) return <RowsSkeleton />;
  if (!view?.configured) return <div className="grid gap-4"><ul><HubMachine ms={ms} /></ul><Unavailable view={view} /></div>;
  const live = view.machines.filter((m) => !m.revokedAt);
  const scoped = live.find((m) => m.id === scoping);
  // The id is the credential's public half (`pmt_<id>.<secret>`).
  const fresh = credential && ms.joined(credential.slice(4, 12));
  return (
    <div className="flex flex-col gap-4" data-testid="machines">
      <Outcome msg={msg} />
      {credential && (
        <div role="status" className="surface grid gap-2 p-4">
          {fresh && !fresh.silent ? (
            <p className="text-sm font-medium text-tone-ok" data-testid="join-done">{live.find((m) => m.id === fresh.machine)?.name ?? fresh.name} está conectado e já pode receber tarefas.</p>
          ) : (
            <>
              <p className="text-sm font-medium text-tone-warn">Copie agora: esta credencial não aparece de novo.</p>
              <JoinSteps credential={credential} />
              <p className="text-meta">Esta página avisa aqui quando ele conectar. Só para pedir contas ao hub: <code>PARITY_HUB_URL</code> (https, ou http só no loopback) e <code>PARITY_MACHINE_TOKEN</code>.</p>
            </>
          )}
          <div><Button size="sm" variant="outline" onClick={() => setCredential(null)}>{fresh ? "Fechar" : "Já copiei"}</Button></div>
        </div>
      )}
      <ul className="flex flex-col gap-2">
        <HubMachine ms={ms} />
        {live.map((m) => (
          <MachineCard
            key={m.id}
            id={m.id}
            name={m.name}
            live={ms.joined(m.id)}
            ms={ms}
            actions={canWrite && (
              <div className="flex shrink-0 items-center gap-0.5">
                <IconAction label="Escopo" onClick={() => setScoping(m.id)}><Edit05 className="size-4" /></IconAction>
                <IconAction label="Revogar" onClick={() => setRevoking(m)}><Trash01 className="size-4" /></IconAction>
              </div>
            )}
          >
            <p className="text-meta mt-0.5 sm:truncate">{ms.joined(m.id) ? "" : `${m.lastSeen ? `visto ${agoText(m.lastSeen)}` : "nunca visto"} · `}{scopeText(m)}</p>
            {!ms.joined(m.id) && m.name !== "local" && (
              <details className="mt-1 text-sm">
                <summary className="cursor-pointer text-muted-foreground">Como conectar</summary>
                <JoinSteps credential={null} />
              </details>
            )}
          </MachineCard>
        ))}
        {view.machines.filter((m) => m.revokedAt).map((m) => (
          <li key={m.id} className="surface flex items-center gap-2 p-4 opacity-60" data-testid={`machine-${m.id}`}>
            <span className="truncate text-sm font-medium">{m.name}</span>
            <StatusChip tone="neutral">revogada</StatusChip>
          </li>
        ))}
      </ul>
      <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); if (name.trim()) void run("POST", "/machines", { name: name.trim() }, "Máquina registrada.").then((ok) => ok && setName("")); }}>
        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="sandbox-2" aria-label="Nome da máquina" disabled={!canWrite} className="w-56" />
        <Button type="submit" variant="outline" disabled={!canWrite || !name.trim()}>Registrar outra máquina</Button>
        <Button
          type="button"
          variant="ghost"
          disabled={!canWrite || !view.local?.available}
          title="O hub e os hooks rodam neste computador: grava a credencial da máquina `local` (0600), sem copiar nada."
          onClick={() => void run("POST", "/machines/local", undefined, "Este computador está pronto: os hooks e o CLI leem a credencial sozinhos.")}
        >
          {view.local?.registered ? "Renovar credencial deste computador" : "Usar neste computador"}
        </Button>
      </form>
      <p className="text-meta">Máquina comprometida: revogue aqui e troque a credencial da conta. Uma credencial emprestada fica no ambiente do processo enquanto a chamada dura.</p>
      {scoped && <ScopeSheet m={scoped} labels={view.accounts.map((a) => a.label)} onClose={() => setScoping(null)} run={run} />}
      <Confirm
        open={revoking !== null}
        onOpenChange={(v) => !v && setRevoking(null)}
        title={`Revogar “${revoking?.name}”?`}
        body="Ela perde o acesso às contas agora."
        action="Revogar"
        onConfirm={() => { if (revoking) void run("DELETE", `/machines/${revoking.id}`, undefined, "Máquina revogada."); setRevoking(null); }}
      />
    </div>
  );
}
