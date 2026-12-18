import { useCallback, useEffect, useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { type SettingKey, type SettingView, type SettingsView, loadSettings, saveSettings, testNotify } from "../lib/hub.ts";
import { ROTATE_WARNING, SETTING_META, lockedText, sourceText } from "../lib/settings.ts";
import { S } from "../lib/strings.ts";
import { StatusChip } from "./hub-parts.tsx";
import { MachineChips } from "./hub-machine.tsx";
import { AccountsSection } from "./hub-accounts.tsx";

// The admin token lives for the tab only, as in the chat: whoever holds it can change how the hub is reached.
const KEY = "parity-admin";
const INPUT = "h-9 w-full min-w-0 rounded-lg border border-input bg-background px-2 font-mono text-sm";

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
  const rotates = meta.kind === "token";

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
    const r = await testNotify(admin);
    setBusy(false);
    setMsg("error" in r ? { ok: false, text: r.error } : { ok: true, text: "Mensagem de teste enviada." });
  };

  return (
    <li className="space-y-2 rounded-xl border border-border bg-card p-3" data-testid={`setting-${meta.key}`}>
      <div className="flex flex-wrap items-center gap-2">
        <span className="font-medium">{meta.label}</span>
        <StatusChip tone={view.set ? "ok" : "neutral"}>{secret || !view.value ? sourceText(view) : `${sourceText(view)}`}</StatusChip>
        {view.locked && <StatusChip tone="info">somente leitura</StatusChip>}
        {meta.restart && <span className="text-xs text-muted-foreground">vale a partir do próximo início do hub</span>}
      </div>
      <p className="text-xs text-muted-foreground">{meta.hint}</p>
      {!secret && view.value && <p className="break-all font-mono text-xs">{view.value}</p>}
      {locked ? (
        <p className="text-xs text-tone-info">{locked}</p>
      ) : (
        <div className="flex flex-wrap items-center gap-2">
          <input
            type={secret ? "password" : "text"}
            value={value}
            onChange={(e) => setValue(e.target.value)}
            placeholder={view.set ? (secret ? "novo valor (substitui o atual)" : "novo valor") : meta.kind === "url" ? "https://…" : "mínimo de 8 caracteres"}
            aria-label={meta.label}
            autoComplete="off"
            disabled={!canWrite || busy}
            className={`${INPUT} max-w-md flex-1`}
          />
          <Button size="sm" onClick={save} disabled={!canWrite || busy}>{view.set ? "Substituir" : "Salvar"}</Button>
          {view.set && <Button size="sm" variant="outline" onClick={() => {
            // Removing the admin token turns this page read-only; only editing the file brings it back.
            if (meta.key === "adminToken" && !window.confirm("Isso desliga as edições por esta página (só editando o arquivo de configurações elas voltam). Remover mesmo?")) return;
            void run({ clear: [meta.key] }, "Removido.");
          }} disabled={!canWrite || busy}>Remover</Button>}
          {meta.key === "notifyUrl" && view.set && <Button size="sm" variant="outline" onClick={() => void test()} disabled={!canWrite || busy}>Testar</Button>}
        </div>
      )}
      {rotates && !locked && canWrite && <p className="text-xs text-tone-warn">{ROTATE_WARNING}</p>}
      {msg && <p role={msg.ok ? "status" : "alert"} className={`text-xs ${msg.ok ? "text-tone-ok" : "text-tone-bad"}`}>{msg.text}</p>}
    </li>
  );
}

/** `/settings`: the hub's runtime variables. Hub-wide, so unscoped like the chat and the wizard. */
export function SettingsPage() {
  const [view, setView] = useState<SettingsView | null | undefined>(undefined);
  const [admin, setAdmin] = useState(() => sessionStorage.getItem(KEY) ?? "");
  const load = useCallback(() => void loadSettings().then(setView), []);
  useEffect(load, [load]);
  const remember = (v: string) => {
    setAdmin(v);
    sessionStorage.setItem(KEY, v);
  };
  const byKey = new Map((view?.keys ?? []).map((k) => [k.key, k] as const));
  return (
    <div className="min-h-dvh bg-background text-foreground">
      <header className="flex h-12 items-center gap-3 border-b border-border px-3 sm:px-4">
        <a href="/?todas" className="text-xs text-muted-foreground hover:text-foreground">← {S.header.all}</a>
        <span className="font-semibold">{S.header.settings}</span>
        <div className="ml-auto"><MachineChips /></div>
      </header>
      <div className="mx-auto w-full max-w-3xl space-y-3 p-3 sm:p-4">
        {view === undefined && <p className="text-sm text-muted-foreground">{S.loading}</p>}
        {view === null && <p role="alert" className="text-sm text-tone-bad">Não deu para ler as configurações deste hub (ele pode ser mais antigo que esta página).</p>}
        {view && (
          <>
            <section className="space-y-2 rounded-xl border border-border bg-card p-3">
              <label className="block text-sm font-medium" htmlFor="admin-token">Token do admin</label>
              <input id="admin-token" type="password" value={admin} onChange={(e) => remember(e.target.value)} autoComplete="off" className={`${INPUT} max-w-md`} placeholder="necessário para alterar qualquer coisa aqui" />
              {!view.adminConfigured && <p className="text-xs text-tone-warn">Este hub não tem token do admin: as configurações estão só para leitura. Defina <code>PARITY_HUB_ADMIN_TOKEN</code> ou <code>adminToken</code> em <code>~/.config/parity/hub-settings.json</code> (modo 0600) e reinicie.</p>}
              {view.adminConfigured && !view.persisted && <p className="text-xs text-tone-warn">Este hub não guarda configurações em arquivo: nada daqui pode ser salvo.</p>}
              <p className="text-xs text-muted-foreground">Ordem de precedência: flag, depois variável de ambiente, depois este arquivo. O que o processo recebeu por flag ou ambiente não pode ser mudado aqui.</p>
            </section>
            <ul className="space-y-3">
              {SETTING_META.map((m) => {
                const v = byKey.get(m.key);
                return v ? <Row key={m.key} meta={m} view={v} admin={admin} canWrite={view.canWrite} onChanged={setView} onAdmin={remember} /> : null;
              })}
            </ul>
            <AccountsSection admin={admin} />
          </>
        )}
      </div>
    </div>
  );
}
