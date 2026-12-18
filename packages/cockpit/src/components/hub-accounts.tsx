import { type ReactNode, useCallback, useEffect, useState } from "react";
import { ChevronDown, Copy01, Edit05, PauseCircle, PlayCircle, Plus, Trash01 } from "@untitledui/icons";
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
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@ui/components/sheet.tsx";
import { Skeleton } from "@ui/components/skeleton.tsx";
import { useCopy } from "@ui/hooks/use-copy.ts";
import { type AccountView, type AccountsView, type MachineView, accountsCall, loadAccounts } from "../lib/hub.ts";
import {
  DAY_NAMES,
  ESTIMATE_NOTE,
  MARGIN_NOTE,
  PLAN_LABEL,
  ROUTING_NOTE,
  SOURCE_LABEL,
  buildWindow,
  capText,
  etaText,
  expiresText,
  fmtTokens,
  rulesText,
  lastUsedText,
  parseCap,
  parseList,
  scopeText,
  stateText,
  usageText,
} from "../lib/accounts.ts";
import { StatusChip } from "./hub-parts.tsx";
import { AddAccountDialog, SELECT } from "./hub-add-account.tsx";

const TONE = { active: "ok", idle: "neutral", parked: "neutral", limited: "warn" } as const;
type Msg = { ok: boolean; text: string } | null;
type Run = (method: "POST" | "PUT" | "DELETE", path: string, body: unknown, done: string) => Promise<boolean>;

const toggle = <T,>(l: T[], v: T) => (l.includes(v) ? l.filter((x) => x !== v) : [...l, v]);

/** The accounts view, its one write path and the outcome line, shared by both tabs. */
export function useAccounts(admin: string) {
  const [view, setView] = useState<AccountsView | null | undefined>(undefined);
  const [msg, setMsg] = useState<Msg>(null);
  const [credential, setCredential] = useState<string | null>(null);
  const load = useCallback(() => void loadAccounts().then(setView), []);
  useEffect(load, [load]);
  // The answer to every write is the new view; a new machine's credential rides in it once.
  const run: Run = async (method, path, body, done) => {
    const r = await accountsCall(admin, method, path, body);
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
function EditSheet({ a, plans, tiers, onClose, run }: { a: AccountView; plans: string[]; tiers: string[]; onClose: () => void; run: (body: Record<string, unknown>) => Promise<boolean> }) {
  const [type, setType] = useState(a.type);
  const [cap5h, setCap5h] = useState(String(a.cap5h));
  const [capWeek, setCapWeek] = useState(String(a.capWeek));
  const [days, setDays] = useState<number[]>(a.window?.days ?? []);
  const [from, setFrom] = useState(a.window?.from ?? "");
  const [to, setTo] = useState(a.window?.to ?? "");
  const [tz, setTz] = useState(a.window?.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [roles, setRoles] = useState(a.roles.join(", "));
  const [models, setModels] = useState<string[]>(a.models);
  const [token, setToken] = useState("");
  const [err, setErr] = useState("");
  const save = async () => {
    const c5 = parseCap(cap5h);
    const cw = parseCap(capWeek);
    if (c5 === null || cw === null) return setErr("Os limites são porcentagens inteiras de 1 a 100.");
    const window = buildWindow({ days, from, to, tz });
    if (typeof window === "string") return setErr(window);
    setErr("");
    const ok = await run({ type, cap5h: c5, capWeek: cw, window, roles: parseList(roles), models, ...(token.trim() ? { token: token.trim() } : {}) });
    setToken("");
    if (ok) onClose();
  };
  return (
    <Sheet open onOpenChange={(v) => !v && onClose()}>
      <SheetContent className="w-full overflow-y-auto sm:max-w-md">
        <SheetHeader>
          <SheetTitle>{a.label}</SheetTitle>
        </SheetHeader>
        <form className="grid gap-5 px-4 pb-6" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <Field label="Plano">
            <select value={type} onChange={(e) => setType(e.target.value)} className={SELECT}>{plans.map((p) => <option key={p} value={p}>{PLAN_LABEL[p] ?? p}</option>)}</select>
          </Field>
          <div className="grid grid-cols-2 gap-3">
            <Field label="Limite da sessão de 5h">
              <div className="flex items-center gap-1.5"><Input type="number" min={1} max={100} value={cap5h} onChange={(e) => setCap5h(e.target.value)} className="tnum" /><span className="text-muted-foreground">%</span></div>
            </Field>
            <Field label="Limite semanal">
              <div className="flex items-center gap-1.5"><Input type="number" min={1} max={100} value={capWeek} onChange={(e) => setCapWeek(e.target.value)} className="tnum" /><span className="text-muted-foreground">%</span></div>
            </Field>
            <p className="text-meta col-span-2">Quanto da franquia estimada esta conta pode gastar antes de sair da rotação. 100% = sem limite.</p>
          </div>
          <Field label="Janela de uso" hint="Vazia = sempre. Fim antes do início atravessa a noite.">
            <div className="flex flex-wrap gap-1">
              {DAY_NAMES.map((d, i) => (
                <Button key={d} type="button" size="xs" variant={days.includes(i) ? "default" : "outline"} aria-pressed={days.includes(i)} onClick={() => setDays(toggle(days, i))}>{d}</Button>
              ))}
            </div>
            <div className="flex items-center gap-2">
              <Input type="time" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="início" className="w-28" />
              <span className="text-muted-foreground">até</span>
              <Input type="time" value={to} onChange={(e) => setTo(e.target.value)} aria-label="fim" className="w-28" />
            </div>
            <Input value={tz} onChange={(e) => setTz(e.target.value)} aria-label="fuso" placeholder="America/Sao_Paulo" />
          </Field>
          <Field label="Papéis" hint="Vazio = todos. Ex.: orchestrator, other">
            <Input value={roles} onChange={(e) => setRoles(e.target.value)} />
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

/** One window's estimated use: a bar to 100% of the allowance, a tick where this account's cap stops it. */
function Meter({ label, pct, cap, used }: { label: string; pct: number | null; cap: number; used: number }) {
  const p = Math.round((pct ?? 0) * 100);
  const over = p >= cap;
  return (
    <div className="grid gap-1.5">
      <div className="flex items-baseline justify-between gap-2 text-sm">
        <span className="text-muted-foreground">{label}</span>
        <span className="tnum">
          ≈ {p}%<span className="text-meta"> · {fmtTokens(used)}{cap < 100 ? ` · limite ${cap}%` : ""}</span>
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
  const facts = [a.source === "apiKey" ? null : (PLAN_LABEL[a.type] ?? a.type), a.source ? SOURCE_LABEL[a.source] : null, lastUsedText(a), capText(a), expiresText(a.expiresAt)].filter(Boolean);
  return (
    <li className="surface p-4" data-testid={`account-${a.label}`}>
      <Collapsible>
        <div className="flex items-center gap-3">
          <div className="min-w-0 flex-1">
            <div className="flex items-center gap-2">
              <span className="truncate text-sm font-medium">{a.label}</span>
              <StatusChip tone={TONE[a.state]}>{stateText(a)}</StatusChip>
            </div>
            <p className="text-meta mt-0.5 sm:truncate">{facts.join(" · ")}</p>
          </div>
          <div className="flex shrink-0 items-center gap-0.5">
            {canWrite && <>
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
            {a.usage.allowance ? (
              <div className="grid gap-3 sm:grid-cols-2 sm:gap-6">
                <Meter label="Sessão de 5h" pct={a.usage.pct5h} cap={a.cap5h} used={a.usage.used5h} />
                <Meter label="Semana" pct={a.usage.pctWeek} cap={a.capWeek} used={a.usage.usedWeek} />
              </div>
            ) : (
              <p className="text-sm tnum">{usageText(a.usage)}</p>
            )}
            <p className="text-meta">{etaText(a.usage)} · conta só as chamadas do próprio parity</p>
            <div className="flex flex-wrap items-center gap-1.5 text-sm">
              {rules.length ? rules.map((r) => <span key={r} className="rounded-md bg-background px-2 py-0.5">{r}</span>) : <span className="text-muted-foreground">Sem restrições de horário, papel ou modelo</span>}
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

/** Configurações › Contas. Reads need the hub token; every write the admin token. */
export function AccountsTab({ s, admin }: { s: AccountsState; admin: string }) {
  const { view, msg, run, canWrite } = s;
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState<string | null>(null);
  const [removing, setRemoving] = useState<string | null>(null);
  const [margin, setMargin] = useState<string | null>(null);

  if (view === undefined) return <RowsSkeleton />;
  if (!view?.configured) return <Unavailable view={view} />;
  const edited = view.accounts.find((a) => a.label === editing);
  const add = (
    <Button disabled={!canWrite} onClick={() => setAdding(true)} title={canWrite ? undefined : "Desbloqueie a edição com o token do admin"}>
      <Plus className="size-4" />Adicionar conta
    </Button>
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
          <form className="flex flex-wrap items-center gap-2 text-foreground" onSubmit={(e) => { e.preventDefault(); void run("PUT", "", { marginPct: Number(margin ?? view.marginPct ?? 0) }, "Margem salva."); }}>
            <label htmlFor="margin">Margem antes do limite</label>
            <Input id="margin" type="number" min={0} max={100} value={margin ?? String(view.marginPct ?? 0)} onChange={(e) => setMargin(e.target.value)} disabled={!canWrite} className="tnum w-20" />
            <span>%</span>
            <Button size="sm" variant="outline" type="submit" disabled={!canWrite}>Salvar</Button>
          </form>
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
  const [roles, setRoles] = useState((m.roles ?? []).join(", "));
  return (
    <Sheet open onOpenChange={(v) => !v && onClose()}>
      <SheetContent className="w-full sm:max-w-md">
        <SheetHeader><SheetTitle>{m.name}</SheetTitle></SheetHeader>
        <form className="grid gap-5 px-4" onSubmit={(e) => { e.preventDefault(); void run("PUT", `/machines/${m.id}`, { labels: allowed, roles: parseList(roles) }, "Escopo salvo.").then((ok) => ok && onClose()); }}>
          <Field label="Contas que pode usar" hint="Nenhuma marcada = todas">
            <div className="flex flex-wrap gap-1">
              {labels.map((l) => <Button key={l} type="button" size="xs" variant={allowed.includes(l) ? "default" : "outline"} aria-pressed={allowed.includes(l)} onClick={() => setAllowed(toggle(allowed, l))}>{l}</Button>)}
            </div>
          </Field>
          <Field label="Papéis que pode pedir" hint="Vazio = todos">
            <Input value={roles} onChange={(e) => setRoles(e.target.value)} />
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

/** Configurações › Máquinas: who may borrow an account from this hub. */
export function MachinesTab({ s }: { s: AccountsState }) {
  const { view, msg, run, canWrite, credential, setCredential } = s;
  const [name, setName] = useState("");
  const [scoping, setScoping] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<MachineView | null>(null);
  const { copied, handleCopy } = useCopy();

  if (view === undefined) return <RowsSkeleton />;
  if (!view?.configured) return <Unavailable view={view} />;
  const live = view.machines.filter((m) => !m.revokedAt);
  const scoped = live.find((m) => m.id === scoping);
  return (
    <div className="flex flex-col gap-4" data-testid="machines">
      <div className="flex flex-wrap items-center justify-end gap-2">
        <Button
          disabled={!canWrite || !view.local?.available}
          title="O hub e os hooks rodam neste computador: grava a credencial da máquina `local` (0600), sem copiar nada."
          onClick={() => void run("POST", "/machines/local", undefined, "Este computador está pronto: os hooks e o CLI leem a credencial sozinhos.")}
        >
          {view.local?.registered ? "Renovar credencial deste computador" : "Usar neste computador"}
        </Button>
      </div>
      <Outcome msg={msg} />
      {credential && (
        <div role="status" className="surface grid gap-2 p-4">
          <p className="text-sm font-medium text-tone-warn">Copie agora: esta credencial não aparece de novo.</p>
          <div className="surface-inset flex items-center gap-2 p-2">
            <span className="min-w-0 flex-1 break-all font-mono text-xs" data-testid="new-credential">{credential}</span>
            <Button size="icon-sm" variant="ghost" aria-label={copied ? "Copiado" : "Copiar"} onClick={() => void handleCopy(credential)}><Copy01 className="size-4" /></Button>
          </div>
          <p className="text-meta">Na máquina: <code>PARITY_HUB_URL</code> (https, ou http só no loopback) e <code>PARITY_MACHINE_TOKEN</code>.</p>
          <div><Button size="sm" variant="outline" onClick={() => setCredential(null)}>Já copiei</Button></div>
        </div>
      )}
      {view.machines.length === 0 ? (
        <div className="surface"><EmptyState title="Nenhuma máquina registrada" description="Cada máquina pede uma conta ao hub a cada processo e avisa quando ela chega ao limite." /></div>
      ) : (
        <ul className="flex flex-col gap-2">
          {view.machines.map((m) => (
            <li key={m.id} className={`surface flex items-center gap-3 p-4 ${m.revokedAt ? "opacity-60" : ""}`} data-testid={`machine-${m.id}`}>
              <div className="min-w-0 flex-1">
                <div className="flex items-center gap-2">
                  <span className="truncate text-sm font-medium">{m.name}</span>
                  {m.revokedAt && <StatusChip tone="neutral">revogada</StatusChip>}
                </div>
                <p className="text-meta mt-0.5 sm:truncate">{m.lastSeen ? `visto ${m.lastSeen.slice(0, 16).replace("T", " ")}` : "nunca visto"} · {scopeText(m)}</p>
              </div>
              {!m.revokedAt && canWrite && (
                <div className="flex shrink-0 items-center gap-0.5">
                  <IconAction label="Escopo" disabled={!canWrite} onClick={() => setScoping(m.id)}><Edit05 className="size-4" /></IconAction>
                  <IconAction label="Revogar" disabled={!canWrite} onClick={() => setRevoking(m)}><Trash01 className="size-4" /></IconAction>
                </div>
              )}
            </li>
          ))}
        </ul>
      )}
      <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); if (name.trim()) void run("POST", "/machines", { name: name.trim() }, "Máquina registrada.").then((ok) => ok && setName("")); }}>
        <Input value={name} onChange={(e) => setName(e.target.value)} placeholder="sandbox-2" aria-label="Nome da máquina" disabled={!canWrite} className="w-56" />
        <Button type="submit" variant="outline" disabled={!canWrite || !name.trim()}>Registrar outra máquina</Button>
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
