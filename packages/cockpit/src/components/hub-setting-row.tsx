import { useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { Input } from "@ui/components/input.tsx";
import { type SettingView, type SettingsView, saveSettings, testNotify } from "../lib/hub.ts";
import { ROTATE_WARNING, lockedText, sourceText } from "../lib/settings.ts";
import type { SETTING_META } from "../lib/settings.ts";
import { StatusChip } from "./hub-parts.tsx";

/** One runtime variable: where it comes from, a write-only box, and (for the webhook) its test. Shared by the Hub and deco.chat tabs. */
export function Row({ meta, view, admin, canWrite, onChanged, onAdmin, initial }: {
  meta: (typeof SETTING_META)[number];
  view: SettingView;
  admin: string;
  canWrite: boolean;
  onChanged: (v: SettingsView) => void;
  onAdmin: (v: string) => void;
  /** A suggestion the owner only has to confirm (still sent on Salvar, never saved on its own). */
  initial?: string;
}) {
  const [value, setValue] = useState(initial ?? "");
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
    const r = await testNotify(admin);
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
          {meta.key === "notifyUrl" && view.set && <Button size="sm" type="button" variant="outline" onClick={() => void test()} disabled={!canWrite || busy}>Testar</Button>}
        </form>
      )}
      {rotates && !locked && canWrite && value && <p className="text-meta text-tone-warn">{ROTATE_WARNING}</p>}
      {msg && <p role={msg.ok ? "status" : "alert"} className={`text-sm ${msg.ok ? "text-tone-ok" : "text-tone-bad"}`}>{msg.text}</p>}
    </li>
  );
}
