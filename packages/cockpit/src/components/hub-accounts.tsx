import { useCallback, useEffect, useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { type AccountView, type AccountsView, accountsCall, loadAccounts } from "../lib/hub.ts";
import { DAY_NAMES, ESTIMATE_NOTE, MARGIN_NOTE, PLAN_LABEL, ROUTING_NOTE, buildWindow, etaText, listText, parseList, scopeText, stateText, usageText, windowText } from "../lib/accounts.ts";
import { StatusChip } from "./hub-parts.tsx";

const INPUT = "h-9 min-w-0 rounded-lg border border-input bg-background px-2 text-sm";
const TONE = { active: "ok", idle: "neutral", parked: "neutral", limited: "warn" } as const;

type Msg = { ok: boolean; text: string } | null;

const toggle = <T,>(l: T[], v: T) => (l.includes(v) ? l.filter((x) => x !== v) : [...l, v]);

/** The edit form of one account. The token is optional (it replaces the old one) and is cleared after sending. */
function EditForm({ a, plans, tiers, run, close }: { a: AccountView; plans: string[]; tiers: string[]; run: (body: Record<string, unknown>) => Promise<boolean>; close: () => void }) {
  const [type, setType] = useState(a.type);
  const [days, setDays] = useState<number[]>(a.window?.days ?? []);
  const [from, setFrom] = useState(a.window?.from ?? "");
  const [to, setTo] = useState(a.window?.to ?? "");
  const [tz, setTz] = useState(a.window?.tz ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
  const [roles, setRoles] = useState(a.roles.join(", "));
  const [models, setModels] = useState<string[]>(a.models);
  const [token, setToken] = useState("");
  const [err, setErr] = useState("");
  const save = async () => {
    const window = buildWindow({ days, from, to, tz });
    if (typeof window === "string") return setErr(window);
    setErr("");
    const ok = await run({ type, window, roles: parseList(roles), models, ...(token.trim() ? { token: token.trim() } : {}) });
    setToken("");
    if (ok) close();
  };
  return (
    <div className="space-y-2 rounded-lg border border-border bg-background p-3 text-sm" data-testid={`edit-${a.label}`}>
      <label className="flex items-center gap-2">Tipo
        <select value={type} onChange={(e) => setType(e.target.value)} className={INPUT}>{plans.map((p) => <option key={p} value={p}>{PLAN_LABEL[p] ?? p}</option>)}</select>
      </label>
      <fieldset className="space-y-1">
        <legend className="text-xs text-muted-foreground">Janela de uso (vazia = sempre)</legend>
        <div className="flex flex-wrap gap-2">
          {DAY_NAMES.map((d, i) => <label key={d} className="flex items-center gap-1"><input type="checkbox" checked={days.includes(i)} onChange={() => setDays(toggle(days, i))} />{d}</label>)}
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <input type="time" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="início" className={INPUT} />
          <span>até</span>
          <input type="time" value={to} onChange={(e) => setTo(e.target.value)} aria-label="fim" className={INPUT} />
          <input value={tz} onChange={(e) => setTz(e.target.value)} aria-label="fuso" placeholder="America/Sao_Paulo" className={`${INPUT} w-52`} />
        </div>
        <p className="text-xs text-muted-foreground">Fim menor que o início vale a noite (ex.: 22:00 até 06:00 começa no dia marcado).</p>
      </fieldset>
      <label className="block">Papéis permitidos <span className="text-xs text-muted-foreground">(vazio = todos; ex.: orchestrator, other)</span>
        <input value={roles} onChange={(e) => setRoles(e.target.value)} className={`${INPUT} mt-1 w-full`} />
      </label>
      <div className="flex flex-wrap items-center gap-3">
        <span>Modelos permitidos <span className="text-xs text-muted-foreground">(nenhum marcado = todos)</span></span>
        {tiers.map((t) => <label key={t} className="flex items-center gap-1"><input type="checkbox" checked={models.includes(t)} onChange={() => setModels(toggle(models, t))} />{t}</label>)}
      </div>
      <label className="block">Novo token <span className="text-xs text-muted-foreground">(opcional; substitui o atual e nunca é mostrado)</span>
        <input type="password" value={token} onChange={(e) => setToken(e.target.value)} autoComplete="off" className={`${INPUT} mt-1 w-full font-mono`} />
      </label>
      {err && <p role="alert" className="text-xs text-tone-bad">{err}</p>}
      <div className="flex gap-2"><Button size="sm" onClick={() => void save()}>Salvar</Button><Button size="sm" variant="outline" onClick={close}>Cancelar</Button></div>
    </div>
  );
}

/** Configurações > Contas do Claude (+ Máquinas). Reads need the hub token; every write the admin token. */
export function AccountsSection({ admin }: { admin: string }) {
  const [view, setView] = useState<AccountsView | null | undefined>(undefined);
  const [msg, setMsg] = useState<Msg>(null);
  const [editing, setEditing] = useState<string | null>(null);
  const [label, setLabel] = useState("");
  const [token, setToken] = useState("");
  const [plan, setPlan] = useState("pro");
  const [machine, setMachine] = useState("");
  const [credential, setCredential] = useState<string | null>(null);
  const [margin, setMargin] = useState("");
  const load = useCallback(() => void loadAccounts().then((v) => { setView(v); if (v?.marginPct !== undefined) setMargin(String(v.marginPct)); }), []);
  useEffect(load, [load]);

  const canWrite = Boolean(view?.canWrite && admin);
  // One path for every write: the answer is the new view; the credential of a new machine rides in it once.
  const run = async (method: "POST" | "PUT" | "DELETE", path: string, body: unknown, done: string): Promise<boolean> => {
    const r = await accountsCall(admin, method, path, body);
    if (!("accounts" in r)) { setMsg({ ok: false, text: r.error }); return false; }
    setCredential(r.credential ?? null);
    setView({ ...r, credential: undefined });
    setMsg({ ok: true, text: done });
    return true;
  };
  const add = async () => {
    if (!label.trim() || !token.trim()) return setMsg({ ok: false, text: "Informe o nome da conta e o token." });
    const ok = await run("POST", "", { label: label.trim(), token: token.trim(), type: plan }, "Conta adicionada.");
    setToken(""); // never kept after sending, success or not
    if (ok) setLabel("");
  };

  if (view === undefined) return null;
  if (view === null) return <p role="alert" className="text-sm text-tone-bad">Não deu para ler as contas deste hub (ele pode ser mais antigo que esta página).</p>;
  return (
    <section className="space-y-3" data-testid="accounts-section">
      <h2 className="text-base font-semibold">Contas do Claude</h2>
      <p className="text-xs text-muted-foreground">{ESTIMATE_NOTE}</p>
      <p className="text-xs text-muted-foreground">{ROUTING_NOTE}</p>
      {!view.configured && <p className="text-xs text-tone-warn">Este hub não guarda contas (foi iniciado sem pasta de estado): nada daqui pode ser salvo.</p>}
      {view.configured && !canWrite && <p className="text-xs text-tone-warn">Somente leitura: {view.canWrite ? "informe o token do admin acima para alterar." : "este hub não tem token do admin."}</p>}
      {msg && <p role={msg.ok ? "status" : "alert"} className={`text-xs ${msg.ok ? "text-tone-ok" : "text-tone-bad"}`}>{msg.text}</p>}

      {view.configured && (
        <ul className="space-y-2">
          {view.accounts.length === 0 && <li className="text-sm text-muted-foreground">Nenhuma conta ainda.</li>}
          {view.accounts.map((a) => (
            <li key={a.label} className="space-y-2 rounded-xl border border-border bg-card p-3" data-testid={`account-${a.label}`}>
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-medium">{a.label}</span>
                <StatusChip tone="neutral">{PLAN_LABEL[a.type] ?? a.type}</StatusChip>
                <StatusChip tone={TONE[a.state]}>{stateText(a)}</StatusChip>
                <div className="ml-auto flex gap-2">
                  <Button size="sm" variant="outline" disabled={!canWrite} onClick={() => void run("PUT", `/accounts/${a.label}`, { parked: !a.parked }, a.parked ? "Conta reativada." : "Conta pausada.")}>{a.parked ? "Reativar" : "Pausar"}</Button>
                  <Button size="sm" variant="outline" disabled={!canWrite} onClick={() => setEditing(editing === a.label ? null : a.label)}>Editar</Button>
                  <Button size="sm" variant="outline" disabled={!canWrite} onClick={() => { if (window.confirm(`Remover a conta “${a.label}”? O token é apagado do hub.`)) void run("DELETE", `/accounts/${a.label}`, undefined, "Conta removida."); }}>Remover</Button>
                </div>
              </div>
              <dl className="grid gap-x-4 gap-y-1 text-xs sm:grid-cols-2">
                <div><dt className="inline text-muted-foreground">Janela: </dt><dd className="inline">{windowText(a.window)}{a.window && !a.windowOpen ? " (fechada agora)" : ""}</dd></div>
                <div><dt className="inline text-muted-foreground">Papéis: </dt><dd className="inline">{listText(a.roles, "todos")}</dd></div>
                <div><dt className="inline text-muted-foreground">Modelos: </dt><dd className="inline">{listText(a.models, "todos")}</dd></div>
                <div><dt className="inline text-muted-foreground">Uso: </dt><dd className="inline">{usageText(a.usage)}</dd></div>
                <div className="sm:col-span-2"><dt className="inline text-muted-foreground">Até o limite: </dt><dd className="inline">{etaText(a.usage)}</dd></div>
              </dl>
              {editing === a.label && <EditForm a={a} plans={view.plans} tiers={view.tiers} close={() => setEditing(null)} run={(b) => run("PUT", `/accounts/${a.label}`, b, "Conta atualizada.")} />}
            </li>
          ))}
        </ul>
      )}

      {view.configured && (
        <form className="space-y-2 rounded-xl border border-border bg-card p-3" onSubmit={(e) => { e.preventDefault(); void add(); }}>
          <p className="text-sm font-medium">Adicionar conta</p>
          <div className="flex flex-wrap items-center gap-2">
            <input value={label} onChange={(e) => setLabel(e.target.value)} placeholder="nome (ex.: conta-a)" aria-label="Nome da conta" disabled={!canWrite} className={`${INPUT} w-44`} />
            <select value={plan} onChange={(e) => setPlan(e.target.value)} aria-label="Tipo da conta" disabled={!canWrite} className={INPUT}>{view.plans.map((p) => <option key={p} value={p}>{PLAN_LABEL[p] ?? p}</option>)}</select>
            <input type="password" value={token} onChange={(e) => setToken(e.target.value)} placeholder="token de `claude setup-token`" aria-label="Token da conta" autoComplete="off" disabled={!canWrite} className={`${INPUT} w-72 flex-1 font-mono`} />
            <Button size="sm" type="submit" disabled={!canWrite}>Adicionar</Button>
          </div>
          <p className="text-xs text-muted-foreground">O token é gravado só no hub (modo 0600) e nunca mais é mostrado.</p>
        </form>
      )}

      {view.configured && (
        <div className="flex flex-wrap items-center gap-2 rounded-xl border border-border bg-card p-3 text-sm">
          <label htmlFor="margin">Margem antes do limite (%)</label>
          <input id="margin" type="number" min={0} max={100} value={margin} onChange={(e) => setMargin(e.target.value)} disabled={!canWrite} className={`${INPUT} w-20`} />
          <Button size="sm" variant="outline" disabled={!canWrite} onClick={() => void run("PUT", "", { marginPct: Number(margin) }, "Margem salva.")}>Salvar</Button>
          <span className="text-xs text-muted-foreground">0 = trocar só quando o limite for observado. {MARGIN_NOTE}</span>
        </div>
      )}

      {view.configured && (
        <div className="space-y-2" data-testid="machines">
          <h3 className="text-sm font-semibold">Máquinas</h3>
          <p className="text-xs text-muted-foreground">As máquinas pedem uma conta ao hub a cada processo e avisam quando uma chega ao limite. A credencial de uma máquina aparece uma vez e fica guardada só como hash.</p>
          <div className="flex flex-wrap items-center gap-2">
            <Button size="sm" disabled={!canWrite || !view.local?.available} onClick={() => void run("POST", "/machines/local", undefined, "Esta máquina está pronta: os hooks e o CLI leem a credencial sozinhos.")}>{view.local?.registered ? "Renovar credencial desta máquina" : "Usar nesta máquina"}</Button>
            <span className="text-xs text-muted-foreground">O hub e os hooks estão no mesmo computador: grava a credencial da máquina `local` (modo 0600) na pasta de configuração, sem copiar nada. Os hooks a usam quando PARITY_HUB_URL aponta para este computador.</span>
          </div>
          {credential && (
            <div role="status" className="space-y-1 rounded-lg border border-tone-warn bg-card p-3 text-xs">
              <p className="font-medium text-tone-warn">Copie agora: esta credencial não será mostrada de novo.</p>
              <p className="break-all font-mono text-sm" data-testid="new-credential">{credential}</p>
              <p>Na máquina: <code>PARITY_HUB_URL</code> (https, ou http só no loopback) e <code>PARITY_MACHINE_TOKEN</code>.</p>
              <Button size="sm" variant="outline" onClick={() => setCredential(null)}>Já copiei</Button>
            </div>
          )}
          <ul className="space-y-1">
            {view.machines.length === 0 && <li className="text-sm text-muted-foreground">Nenhuma máquina registrada.</li>}
            {view.machines.map((m) => (
              <li key={m.id} className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-card px-3 py-2 text-sm" data-testid={`machine-${m.id}`}>
                <span className="font-medium">{m.name}</span>
                <StatusChip tone={m.revokedAt ? "neutral" : "ok"}>{m.revokedAt ? "revogada" : "ativa"}</StatusChip>
                <span className="text-xs text-muted-foreground">visto por último: {m.lastSeen ? m.lastSeen.slice(0, 16).replace("T", " ") : "nunca"}</span>
                <span className="text-xs text-muted-foreground">{scopeText(m)}</span>
                {!m.revokedAt && <Button size="sm" variant="outline" disabled={!canWrite} onClick={() => {
                  const l = window.prompt("Contas que esta máquina pode usar (separadas por vírgula; vazio = todas):", (m.labels ?? []).join(", "));
                  if (l === null) return;
                  const r = window.prompt("Papéis que esta máquina pode pedir (vazio = todos):", (m.roles ?? []).join(", "));
                  if (r === null) return;
                  void run("PUT", `/machines/${m.id}`, { labels: parseList(l), roles: parseList(r) }, "Escopo da máquina salvo.");
                }}>Escopo</Button>}
                {!m.revokedAt && <Button size="sm" variant="outline" className="ml-auto" disabled={!canWrite} onClick={() => { if (window.confirm(`Revogar a máquina “${m.name}”? Ela perde o acesso às contas agora.`)) void run("DELETE", `/machines/${m.id}`, undefined, "Máquina revogada."); }}>Revogar</Button>}
              </li>
            ))}
          </ul>
          <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); if (!machine.trim()) return; void run("POST", "/machines", { name: machine.trim() }, "Máquina registrada.").then((ok) => ok && setMachine("")); }}>
            <input value={machine} onChange={(e) => setMachine(e.target.value)} placeholder="nome da máquina (ex.: sandbox-2)" aria-label="Nome da máquina" disabled={!canWrite} className={`${INPUT} w-64`} />
            <Button size="sm" type="submit" variant="outline" disabled={!canWrite}>Registrar outra máquina</Button>
          </form>
          <p className="text-xs text-muted-foreground">Se uma máquina for comprometida: revogue-a aqui e troque o token da conta com <code>claude setup-token</code>. Um token emprestado fica no ambiente do processo dela enquanto a chamada dura.</p>
        </div>
      )}
    </section>
  );
}
