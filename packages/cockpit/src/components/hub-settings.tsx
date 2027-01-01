import { useCallback, useEffect, useState } from "react";
import { ArrowLeft, Lock01, LockUnlocked01 } from "@untitledui/icons";
import { Button } from "@ui/components/button.tsx";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@ui/components/dialog.tsx";
import { Input } from "@ui/components/input.tsx";
import { Skeleton } from "@ui/components/skeleton.tsx";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@ui/components/tabs.tsx";
import { type ChatMigrationView, type SettingView, type SettingsView, checkAdmin, loadChatMigrations, loadSettings, saveChatMention, saveSettings, testChat, testNotify } from "../lib/hub.ts";
import { ROTATE_WARNING, SETTING_META, lockedText, parseHandles, sourceText } from "../lib/settings.ts";
import { adminSeed, asksAdminToken, mayOperate, signedIn } from "../lib/session.ts";
import { S } from "../lib/strings.ts";
import { StatusChip } from "./hub-parts.tsx";
import { MachineChips } from "./hub-machine.tsx";
import { AccountsTab, MachinesTab, OrgAccounts, useAccounts } from "./hub-accounts.tsx";
import { ORG_CLAUDE, ORG_TOOLS } from "../lib/accounts.ts";
import { StoreSourceSettings } from "./hub-store-source.tsx";

/** What the machine's own Claude accounts serve once people sign in (docs/hub.md, "Claude credentials per organization"). */
const MACHINE_NOTE = "Não rodam as migrações das organizações: servem a um agente que alguém abre à mão nesta máquina e aos computadores que pedem conta ao hub.";
const RELAY = "Uma assinatura não passa pelo relay de modelos, então um contêiner ou um computador que precisa dele não a recebe.";
/** A member does not see the machine's accounts, so the same fact is said to them here, once. */
const NOT_YET = "Ainda não usam a conta da organização: um agente aberto à mão na máquina do hub e um computador que pede conta ao hub.";

// The admin token lives for the tab only, as in the chat: whoever holds it can change how the hub is reached.
const KEY = "parity-admin";
const TABS = ["contas", "credenciais", "maquinas", "hub"] as const;
type Tab = (typeof TABS)[number];

function Row({ meta, view, admin, canWrite, onChanged, onAdmin }: {
  meta: (typeof SETTING_META)[number];
  view: SettingView;
  admin: string;
  canWrite: boolean;
  onChanged: (v: SettingsView) => void;
  onAdmin: (v: string) => void;
}) {
  const [value, setValue] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const locked = lockedText(view);
  const secret = view.secret;
  const rotates = meta.key === "token" || meta.key === "adminToken";

  const run = async (patch: Parameters<typeof saveSettings>[1], done: string, after?: () => void) => {
    setBusy(true);
    const r = await saveSettings(admin, patch);
    setBusy(false);
    if ("error" in r) return setMsg({ ok: false, text: r.error });
    setValue("");
    setMsg({ ok: true, text: done });
    after?.();
    onChanged(r.view);
  };
  // A visible error, not a silent no-op: an empty box is refused here and by the server.
  const save = () => {
    if (!value.trim()) return setMsg({ ok: false, text: "Digite um valor (para tirar, use “Remover”)." });
    void run({ set: { [meta.key]: value.trim() } }, rotates ? "Token trocado." : "Salvo.", meta.key === "adminToken" ? () => onAdmin(value.trim()) : undefined);
  };
  const test = async () => {
    setBusy(true);
    const r = await (meta.key === "chatBotToken" ? testChat(admin) : testNotify(admin));
    setBusy(false);
    setMsg("error" in r ? { ok: false, text: r.error } : { ok: true, text: "Mensagem de teste enviada." });
  };

  return (
    <li className="surface grid gap-3 p-4" data-testid={`setting-${meta.key}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium">{meta.label}</span>
        <StatusChip tone={view.set ? "ok" : "neutral"}>{sourceText(view)}</StatusChip>
        {meta.restart && <span className="text-meta">vale no próximo início do hub</span>}
      </div>
      <p className="text-meta -mt-2">{meta.hint}</p>
      {!secret && view.value && <p className="surface-inset break-all px-2 py-1 font-mono text-xs">{view.value}</p>}
      {locked ? (
        <p className="text-meta">{locked}</p>
      ) : (
        <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); save(); }}>
          <Input
            type={secret ? "password" : "text"}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder={view.set ? "novo valor" : meta.kind === "url" ? "https://…" : meta.kind === "id" ? "id" : meta.kind === "json" ? '{"local":{"usdPerHour":0.1}}' : "mínimo de 8 caracteres"}
            aria-label={meta.label}
            autoComplete="off"
            disabled={!canWrite || busy}
            className="min-w-0 flex-1 font-mono sm:max-w-md"
          />
          <Button size="sm" type="submit" disabled={!canWrite || busy}>{view.set ? "Substituir" : "Salvar"}</Button>
          {view.set && <Button size="sm" type="button" variant="ghost" onClick={() => {
            // Removing the admin token turns this page read-only; only editing the file brings it back.
            if (meta.key === "adminToken" && !window.confirm("Isso desliga as edições por esta página (só editando o arquivo de configurações elas voltam). Remover mesmo?")) return;
            void run({ clear: [meta.key] }, "Removido.");
          }} disabled={!canWrite || busy}>Remover</Button>}
          {(meta.key === "notifyUrl" || meta.key === "chatBotToken") && view.set && <Button size="sm" type="button" variant="outline" onClick={() => void test()} disabled={!canWrite || busy}>Testar</Button>}
        </form>
      )}
      {rotates && !locked && canWrite && value && <p className="text-meta text-tone-warn">{ROTATE_WARNING}</p>}
      {msg && <p role={msg.ok ? "status" : "alert"} className={`text-sm ${msg.ok ? "text-tone-ok" : "text-tone-bad"}`}>{msg.text}</p>}
    </li>
  );
}

/** The header's lock: one button that says whether this tab can edit, and asks for the admin token when it cannot. */
function AdminLock({ admin, configured, onAdmin, open, setOpen }: { admin: string; configured: boolean; onAdmin: (v: string) => void; open: boolean; setOpen: (v: boolean) => void }) {
  const [draft, setDraft] = useState("");
  const [checking, setChecking] = useState(false);
  const [wrong, setWrong] = useState<"token" | "net" | null>(null);
  // The hub is asked first: a wrong token is never remembered, so the first write cannot be the one to find out.
  const unlock = async () => {
    setChecking(true);
    const ok = await checkAdmin(draft.trim());
    setChecking(false);
    if (ok !== true) return setWrong(ok === null ? "net" : "token");
    onAdmin(draft.trim());
    setOpen(false);
  };
  if (!asksAdminToken()) return <span className="text-meta">{admin ? "administrador" : "somente leitura"}</span>;
  if (!configured) return <span className="text-meta" title="Defina PARITY_HUB_ADMIN_TOKEN ou adminToken em ~/.config/parity/hub-settings.json (0600) e reinicie">somente leitura</span>;
  return (
    <>
      <Button size="sm" variant={admin ? "ghost" : "outline"} onClick={() => { setDraft(""); setWrong(null); setOpen(true); }}>
        {admin ? <LockUnlocked01 className="size-4" /> : <Lock01 className="size-4" />}
        {admin ? "Edição liberada" : "Liberar edição"}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-sm">
          <DialogHeader><DialogTitle>Token do admin</DialogTitle></DialogHeader>
          <form className="grid gap-3" onSubmit={(e) => { e.preventDefault(); void unlock(); }}>
            <Input type="password" value={draft} onChange={(e) => { setDraft(e.target.value); setWrong(null); }} autoComplete="off" autoFocus placeholder="vale só para esta aba" aria-invalid={wrong === "token"} />
            {wrong && <p role="alert" className="text-sm text-tone-bad">{wrong === "net" ? "Não deu para falar com o hub, tente de novo." : "Token errado."}</p>}
            <div className="flex justify-end gap-2">
              {admin && <Button type="button" variant="ghost" onClick={() => { onAdmin(""); setOpen(false); }}>Bloquear</Button>}
              <Button type="submit" disabled={!draft.trim() || checking}>{checking ? "Verificando…" : "Liberar"}</Button>
            </div>
          </form>
        </DialogContent>
      </Dialog>
    </>
  );
}

/** Who the bot mentions in each migration's thread. A handle, not a name: the room notifies by `@handle`. */
function ChatMentions({ admin, canWrite }: { admin: string; canWrite: boolean }) {
  const [rows, setRows] = useState<ChatMigrationView[] | null>(null);
  const [text, setText] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<Record<string, { ok: boolean; text: string }>>({});
  useEffect(() => {
    void loadChatMigrations().then((r) => {
      setRows(r?.migrations ?? []);
      setText(Object.fromEntries((r?.migrations ?? []).map((m) => [m.id, m.mention.map((h) => `@${h}`).join(" ")])));
    });
  }, []);
  if (!rows?.length) return null;
  const save = async (id: string) => {
    const r = await saveChatMention(admin, id, parseHandles(text[id] ?? ""));
    setMsg((p) => ({ ...p, [id]: "error" in r ? { ok: false, text: r.error } : { ok: true, text: "Salvo." } }));
  };
  return (
    <section className="surface grid gap-3 p-4" data-testid="chat-mentions">
      <h2 className="text-sm font-medium">deco.chat: quem o bot marca em cada migração</h2>
      <p className="text-meta">Os @handles das pessoas responsáveis. O bot marca cada uma ao postar uma pergunta, uma aprovação ou um alerta na thread da migração.</p>
      <ul className="grid gap-2">
        {rows.map((m) => (
          <li key={m.id} className="flex flex-wrap items-center gap-2">
            <span className="w-40 truncate text-sm">{m.name}</span>
            <Input value={text[m.id] ?? ""} onChange={(e) => setText((p) => ({ ...p, [m.id]: e.target.value }))} placeholder="@ana @bia" aria-label={`Pessoas de ${m.name}`} disabled={!canWrite} className="min-w-0 flex-1 font-mono sm:max-w-xs" />
            <Button size="sm" onClick={() => void save(m.id)} disabled={!canWrite}>Salvar</Button>
            {msg[m.id] && <span role={msg[m.id]?.ok ? "status" : "alert"} className={`text-sm ${msg[m.id]?.ok ? "text-tone-ok" : "text-tone-bad"}`}>{msg[m.id]?.text}</span>}
          </li>
        ))}
      </ul>
    </section>
  );
}

/** `/settings`: the hub's accounts, machines and runtime variables. Hub-wide, so unscoped like the chat and the wizard. */
export function SettingsPage() {
  const [view, setView] = useState<SettingsView | null | undefined>(undefined);
  const [admin, setAdmin] = useState(() => adminSeed(sessionStorage.getItem(KEY) ?? ""));
  const [tab, setTab] = useState<Tab>(() => (TABS as readonly string[]).includes(location.hash.slice(1)) ? (location.hash.slice(1) as Tab) : "contas");
  const load = useCallback(() => void loadSettings().then(setView), []);
  useEffect(load, [load]);
  const [unlockOpen, setUnlockOpen] = useState(false);
  const accounts = useAccounts(admin);
  const remember = (v: string) => {
    setAdmin(v);
    if (asksAdminToken()) sessionStorage.setItem(KEY, v);
  };
  const pick = (v: string) => {
    setTab(v as Tab);
    history.replaceState(null, "", `#${v}`);
  };
  const byKey = new Map((view?.keys ?? []).map((k) => [k.key, k] as const));
  return (
    <div className="min-h-dvh bg-background text-foreground">
      <header className="flex min-h-12 flex-wrap items-center gap-x-3 gap-y-1 border-b border-border px-3 py-1.5 sm:h-12 sm:flex-nowrap sm:px-4 sm:py-0">
        <a href="/?todas" className="focus-ring flex items-center gap-1 rounded text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="size-4" />{S.header.all}</a>
        <span className="text-sm font-medium">{S.header.settings}</span>
        <div className="ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2">
          <MachineChips />
          {view && <AdminLock admin={admin} configured={view.adminConfigured} onAdmin={remember} open={unlockOpen} setOpen={setUnlockOpen} />}
        </div>
      </header>
      <main className="mx-auto w-full max-w-3xl p-3 sm:p-6">
        {view === undefined && <Skeleton className="h-10 w-72" />}
        {view === null && <p role="alert" className="text-sm text-tone-bad">Não deu para ler as configurações deste hub (ele pode ser mais antigo que esta página).</p>}
        {/* Above the tabs: nobody else can see these, so nobody else will say so. */}
        {(view?.unowned?.length ?? 0) > 0 && (
          <section className="surface mb-5 grid gap-2 p-4" data-testid="unowned">
            <h2 className="text-sm font-medium text-tone-warn">{S.unowned.title(view?.unowned?.length ?? 0)}</h2>
            <ul className="flex flex-wrap gap-1.5">{view?.unowned?.map((id) => <li key={id} className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-xs">{id}</li>)}</ul>
            <p className="text-meta">{S.unowned.text}</p>
          </section>
        )}
        {view && (
          <Tabs value={tab} onValueChange={pick} className="min-w-0 gap-5">
            <TabsList>
              <TabsTrigger value="contas">Contas do Claude</TabsTrigger>
              {signedIn() && <TabsTrigger value="credenciais">Credenciais</TabsTrigger>}
              <TabsTrigger value="maquinas">Máquinas</TabsTrigger>
              <TabsTrigger value="hub">Hub</TabsTrigger>
            </TabsList>
            <TabsContent value="contas" className="grid min-w-0 gap-8">
              {signedIn() && <OrgAccounts admin={admin} text={ORG_CLAUDE} />}
              {/* Apart, and only for who operates the hub: a second list under the organization's read as a second
                  candidate for its migrations, which it never is. */}
              {signedIn() && mayOperate() ? (
                <section className="grid gap-3 rounded-xl border border-dashed border-border p-4" data-testid="machine-accounts">
                  <h2 className="text-sm font-medium">Contas desta máquina</h2>
                  <p className="text-meta">{MACHINE_NOTE}</p>
                  <AccountsTab s={accounts} admin={admin} onUnlock={() => setUnlockOpen(true)} />
                </section>
              ) : (
                mayOperate() && <AccountsTab s={accounts} admin={admin} onUnlock={() => setUnlockOpen(true)} />
              )}
              {signedIn() && <p className="text-meta">{mayOperate() ? `Ainda não: ${RELAY.charAt(0).toLowerCase()}${RELAY.slice(1)}` : `${NOT_YET} ${RELAY}`}</p>}
            </TabsContent>
            {signedIn() && (
              <TabsContent value="credenciais" className="grid min-w-0 gap-8">
                <p className="text-meta">Para as migrações desta organização. Cada agente das páginas recebe só a que o trabalho dele pede; sem a do GitHub o run não começa.</p>
                {ORG_TOOLS.map((t) => <OrgAccounts key={t.base} admin={admin} text={t} />)}
                {/* An admin's session or token only: members see the list as suggestions in the form, never how it is reached. */}
                {admin && <StoreSourceSettings admin={admin} />}
                <p className="text-meta">Ainda não: com duas do mesmo tipo o trabalho para, porque nada registra qual delas uma migração usa.</p>
              </TabsContent>
            )}
            <TabsContent value="maquinas" className="min-w-0"><MachinesTab s={accounts} admin={admin} /></TabsContent>
            <TabsContent value="hub" className="grid min-w-0 gap-3">
              {view.chat?.error && <p role="alert" className="surface p-3 text-sm text-tone-bad" data-testid="chat-error">O parity bot está com erro: o deco.chat recusou o último post (HTTP {view.chat.error.status}, {new Date(view.chat.error.at).toLocaleString("pt-BR")}). Confira a sala, o id e o token do bot; ele tenta de novo a cada 10 minutos.</p>}
              {view.adminConfigured && !view.persisted && <p className="text-sm text-tone-warn">Este hub não guarda configurações em arquivo: nada daqui pode ser salvo.</p>}
              <ul className="flex flex-col gap-2">
                {/* Signed in, neither token opens anything: a field for one would promise otherwise. */}
                {SETTING_META.filter((m) => !signedIn() || (m.key !== "token" && m.key !== "adminToken")).map((m) => {
                  const v = byKey.get(m.key);
                  return v ? <Row key={m.key} meta={m} view={v} admin={admin} canWrite={view.canWrite && Boolean(admin)} onChanged={setView} onAdmin={remember} /> : null;
                })}
              </ul>
              {!mayOperate() && <p className="text-meta">Só quem opera este hub muda as configurações dele.</p>}
              <ChatMentions admin={admin} canWrite={view.canWrite && Boolean(admin)} />
              {/* Without sign-in the hub is the one organization: its list lives with the hub's own settings. */}
              {!signedIn() && admin && <StoreSourceSettings admin={admin} />}
              <p className="text-meta">Precedência: flag, depois variável de ambiente, depois o arquivo. O que veio por flag ou ambiente não muda aqui.</p>
            </TabsContent>
          </Tabs>
        )}
      </main>
    </div>
  );
}
