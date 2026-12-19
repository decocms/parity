import { type ReactNode, useEffect, useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { Input } from "@ui/components/input.tsx";
import { type ChatMigrationView, type SettingsView, loadChatMigrations, loadSettings, saveChatMention, saveChatRoom, testChat } from "../lib/hub.ts";
import { SETTING_META, botInstallUrl, chatState, hostOf, lockedText, parseHandles } from "../lib/settings.ts";
import { mayOperate } from "../lib/session.ts";
import { StatusChip } from "./hub-parts.tsx";
import { Row } from "./hub-setting-row.tsx";

const meta = (key: (typeof SETTING_META)[number]["key"]) => SETTING_META.find((m) => m.key === key) as (typeof SETTING_META)[number];

interface Common {
  view: SettingsView;
  admin: string;
  canWrite: boolean;
  onChanged: (v: SettingsView) => void;
  onAdmin: (v: string) => void;
}

function Step({ n, title, children }: { n: number; title: string; children: ReactNode }) {
  return (
    <section className="surface grid gap-3 p-4" data-testid={`chat-step-${n}`}>
      <h2 className="flex items-center gap-2 text-sm font-medium">
        <span aria-hidden className="grid size-6 place-items-center rounded-full border border-border text-xs">{n}</span>
        {title}
      </h2>
      {children}
    </section>
  );
}

const Msg = ({ m }: { m: { ok: boolean; text: string } | null }) => (m ? <p role={m.ok ? "status" : "alert"} className={`text-sm ${m.ok ? "text-tone-ok" : "text-tone-bad"}`}>{m.text}</p> : null);

/** Step 1: the room's link, from which the hub derives the address and the room id. */
function RoomStep({ view, admin, canWrite, onChanged }: Common) {
  const value = (k: "chatUrl" | "chatRoom") => view.keys.find((x) => x.key === k);
  const url = value("chatUrl");
  const room = value("chatRoom");
  const locked = lockedText(url ?? { locked: false, source: null }) ?? lockedText(room ?? { locked: false, source: null });
  const [link, setLink] = useState("");
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const save = async () => {
    if (!link.trim()) return setMsg({ ok: false, text: "Cole o link da sala." });
    setBusy(true);
    const r = await saveChatRoom(admin, link.trim());
    setBusy(false);
    if ("error" in r) return setMsg({ ok: false, text: r.error });
    setLink("");
    setMsg({ ok: true, text: `Entendi: sala ${r.room}.` });
    onChanged(r.view);
  };
  return (
    <Step n={1} title="Sala">
      <p className="text-meta">Abra a sala no deco.chat onde o parity vai trabalhar e copie o endereço da barra do navegador. Ele termina em <span className="font-mono">/b/…</span></p>
      {url?.value && room?.value && (
        <p className="surface-inset break-all px-2 py-1 text-sm" data-testid="chat-room-understood">
          Sala atual: <span className="font-mono">{room.value}</span> em <span className="font-mono">{hostOf(url.value)}</span>
        </p>
      )}
      {locked ? (
        <p className="text-meta">{locked}</p>
      ) : (
        <form className="flex flex-wrap items-center gap-2" onSubmit={(e) => { e.preventDefault(); void save(); }}>
          <Input value={link} onChange={(e) => setLink(e.target.value)} placeholder="https://chat.exemplo.com/b/…" aria-label="Link da sala" autoComplete="off" disabled={!canWrite || busy} className="min-w-0 flex-1 font-mono sm:max-w-md" />
          <Button size="sm" type="submit" disabled={!canWrite || busy}>{room?.set ? "Trocar sala" : "Usar esta sala"}</Button>
        </form>
      )}
      <Msg m={msg} />
    </Step>
  );
}

/** Step 2: what to paste in deco.chat's "Adicionar bot". Needs the hub's public address first. */
function InstallStep(p: Common) {
  const pub = p.view.keys.find((k) => k.key === "publicUrl");
  const url = botInstallUrl(pub?.value, location.origin);
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(url ?? "");
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      // Clipboard can be refused (insecure origin): the URL is on screen, selectable.
    }
  };
  return (
    <Step n={2} title="Instalar o bot">
      {!pub?.set && <p className="text-meta">Primeiro, o endereço pelo qual o deco.chat chega a este hub (precisa ser público, não localhost).</p>}
      <ul className="grid gap-3">
        <Row meta={meta("publicUrl")} view={pub ?? { key: "publicUrl", secret: false, set: false, source: null, locked: false }} admin={p.admin} canWrite={p.canWrite} onChanged={p.onChanged} onAdmin={p.onAdmin} initial={!pub?.set ? (botInstallUrl(undefined, location.origin) ? location.origin : "") : undefined} />
      </ul>
      {url && pub?.set && (
        <>
          <p className="text-meta">No deco.chat, na sala, clique em <strong>Adicionar bot</strong>, dê o nome <span className="font-mono">parity</span> e cole este endereço:</p>
          <div className="flex flex-wrap items-center gap-2">
            <p className="surface-inset min-w-0 flex-1 break-all px-2 py-1 font-mono text-xs" data-testid="chat-install-url">{url}</p>
            <Button size="sm" type="button" variant="outline" onClick={() => void copy()}>{copied ? "Copiado" : "Copiar"}</Button>
          </div>
          <p className="text-meta">Se o hub estiver atrás do Cloudflare Access, esse caminho precisa de uma regra de bypass: o deco.chat não consegue fazer login.</p>
        </>
      )}
    </Step>
  );
}

function CredentialsStep(p: Common) {
  return (
    <Step n={3} title="Colar o que o deco.chat mostrou">
      <p className="text-meta">Ao adicionar o bot, o deco.chat mostra três valores. O token e o segredo aparecem <strong>uma única vez</strong>: copie e cole aqui antes de fechar a janela. Depois de salvos, não são mais exibidos.</p>
      <ul className="grid gap-3">
        {(["chatBotId", "chatBotToken", "chatSigningSecret"] as const).map((k) => {
          const v = p.view.keys.find((x) => x.key === k);
          return v ? <Row key={k} meta={meta(k)} view={v} admin={p.admin} canWrite={p.canWrite} onChanged={p.onChanged} onAdmin={p.onAdmin} /> : null;
        })}
      </ul>
    </Step>
  );
}

const when = (ms: number) => new Date(ms).toLocaleString("pt-BR");

function TestStep({ view, admin, canWrite, onChanged }: Common) {
  const st = chatState(view);
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    const r = await testChat(admin);
    setMsg("error" in r ? { ok: false, text: `Não conectou: ${r.error}` } : { ok: true, text: "Conectou: o bot postou uma linha de teste na sala." });
    // The hub recorded the outcome: reload so the status at the top follows it.
    const fresh = await loadSettings();
    setBusy(false);
    if (fresh) onChanged(fresh);
  };
  const inbound = view.chat?.lastInboundAt;
  return (
    <Step n={4} title="Testar">
      <div className="flex flex-wrap items-center gap-2">
        <Button size="sm" onClick={() => void run()} disabled={!canWrite || busy || st.state === "incomplete" || st.state === "off"}>{busy ? "Testando…" : "Testar conexão"}</Button>
        {st.state === "incomplete" && <span className="text-meta">Termine o passo {st.step} primeiro.</span>}
      </div>
      <Msg m={msg} />
      <p className="text-meta">Isso confere o envio (hub → deco.chat). Para conferir a volta (deco.chat → hub), vá até a sala e clique em <strong>Testar</strong> no bot.</p>
      <p className="text-sm" data-testid="chat-inbound">
        {inbound ? <>Último evento assinado recebido do deco.chat: <span className="font-medium">{when(inbound)}</span></> : <span className="text-muted-foreground">Nenhum evento recebido do deco.chat ainda.</span>}
      </p>
    </Step>
  );
}

/** Who the bot mentions in each migration's thread. A handle, not a name: the room notifies by `@handle`. */
function Mentions({ admin, n }: { admin: string; n: number }) {
  const [rows, setRows] = useState<ChatMigrationView[] | null | undefined>(undefined);
  const canWrite = Boolean(admin);
  const [text, setText] = useState<Record<string, string>>({});
  const [msg, setMsg] = useState<Record<string, { ok: boolean; text: string }>>({});
  useEffect(() => {
    void loadChatMigrations().then((r) => {
      setRows(r?.migrations ?? null);
      setText(Object.fromEntries((r?.migrations ?? []).map((m) => [m.id, m.mention.map((h) => `@${h}`).join(" ")])));
    });
  }, []);
  const save = async (id: string) => {
    const r = await saveChatMention(admin, id, parseHandles(text[id] ?? ""));
    setMsg((p) => ({ ...p, [id]: "error" in r ? { ok: false, text: r.error } : { ok: true, text: "Salvo." } }));
  };
  return (
    <Step n={n} title="Quem marcar">
      <p className="text-meta">Para cada migração, escreva os @ das pessoas que o bot deve chamar quando houver uma pergunta, uma aprovação ou um alerta. Exemplo: <span className="font-mono">@ana @bia</span></p>
      {rows === null && <p role="alert" className="text-sm text-tone-bad">Não deu para ler as migrações deste hub: recarregue a página.</p>}
      {rows && !rows.length && <p className="text-meta">Este hub ainda não tem migrações.</p>}
      <ul className="grid gap-2" data-testid="chat-mentions">
        {rows?.map((m) => (
          <li key={m.id} className="flex flex-wrap items-center gap-2">
            <span className="w-40 truncate text-sm">{m.name}</span>
            <Input value={text[m.id] ?? ""} onChange={(e) => setText((p) => ({ ...p, [m.id]: e.target.value }))} placeholder="@ana @bia" aria-label={`Quem marcar em ${m.name}`} disabled={!canWrite} className="min-w-0 flex-1 font-mono sm:max-w-xs" />
            <Button size="sm" onClick={() => void save(m.id)} disabled={!canWrite}>Salvar</Button>
            {msg[m.id] && <span role={msg[m.id]?.ok ? "status" : "alert"} className={`text-sm ${msg[m.id]?.ok ? "text-tone-ok" : "text-tone-bad"}`}>{msg[m.id]?.text}</span>}
          </li>
        ))}
      </ul>
    </Step>
  );
}

const TONE = { connected: "ok", untested: "neutral", incomplete: "warn", off: "neutral", error: "bad" } as const;

/** The deco.chat tab: where the bot stands, then the five steps in the order they have to be done. */
export function ChatTab(p: Common) {
  const st = chatState(p.view);
  // The room is the hub's, and this person is not told its values: a status here would read as "não testado".
  if (!mayOperate())
    return (
      <>
        <p className="text-meta">Só quem opera este hub conecta a sala do deco.chat. {p.view.chat?.off ? st.text : p.admin ? "Aqui você diz quem o bot marca nas migrações da sua organização." : ""}</p>
        <Mentions admin={p.admin} n={1} />
      </>
    );
  return (
    <>
      <section className="surface flex flex-wrap items-center gap-3 p-4" data-testid="chat-status" data-state={st.state}>
        <StatusChip tone={TONE[st.state]}>{st.state === "connected" ? "Conectado" : st.state === "untested" ? "Não testado" : st.state === "incomplete" ? "Incompleto" : st.state === "off" ? "Desligado" : "Com erro"}</StatusChip>
        <p role={st.state === "error" ? "alert" : "status"} className="min-w-0 flex-1 text-sm">{st.text}</p>
      </section>
      {st.state === "error" && p.view.chat?.error && <p className="text-meta">O deco.chat recusou o último post do bot (HTTP {p.view.chat.error.status}, {when(p.view.chat.error.at)}). Ele tenta de novo a cada 10 minutos; trocar a sala, o id ou o token tenta na hora.</p>}
      {!p.canWrite && <p className="text-meta">Para mudar algo aqui, clique em “Liberar edição” no topo.</p>}
      <RoomStep {...p} />
      <InstallStep {...p} />
      <CredentialsStep {...p} />
      <TestStep {...p} />
      <Mentions admin={p.admin} n={5} />
      <p className="text-meta">Precedência: flag, depois variável de ambiente, depois o arquivo. O que veio por flag ou ambiente não muda aqui.</p>
    </>
  );
}
