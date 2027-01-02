/**
 * Rotas do escopo (`.parity/routes.json`): a lista fixa de caminhos de produção que nenhum comando,
 * check ou agente ultrapassa. Regras que a tela mantém:
 * - sem arquivo = "sem escopo" dito em voz alta; arquivo inválido = erro visível, nunca "sem escopo";
 * - a lista nunca fica vazia (o servidor também recusa): remover o último `allow` não é possível;
 * - o preview mostra, antes de salvar, quais páginas do plano e rotas já vistas ficam dentro e fora;
 * - salvar exige o token de admin (o mesmo que lança migrações), enviado só ao salvar: a leitura não o tem,
 *   então `canEdit` diz se este hub aceitaria um (só leitura num hub sem --admin-token ou visto por outro hub).
 */
import { useContext, useEffect, useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { type RoutesPreview, type RoutesView, inHost, loadRoutes, previewRoutes, saveRoutes } from "../lib/hub.ts";
import { S } from "../lib/strings.ts";
import { Empty, ReadFailed, Section, Skeleton, StatusChip } from "./hub-parts.tsx";
import { HostReads } from "./hub-time.tsx";
import { adminSeed, asksAdminToken, signedIn } from "../lib/session.ts";

const OUT_SHOWN = 12;

export const validPattern = (p: string) => /^\/[^\s?#]*$/.test(p);

function Patterns({ title, items, onRemove, locked }: { title: string; items: string[]; onRemove: (p: string) => void; locked: boolean }) {
  return (
    <div>
      <div className="mb-1 text-xs font-medium uppercase tracking-wide text-muted-foreground">{title}</div>
      {items.length === 0 ? (
        <p className="text-xs text-muted-foreground">nenhum</p>
      ) : (
        <ul className="flex flex-wrap gap-2">
          {items.map((p) => (
            <li key={p} className="flex items-center gap-1 rounded-md border border-border px-2 py-1 font-mono text-xs">
              {p}
              {!locked && <button type="button" aria-label={`Remover ${p}`} className="text-muted-foreground hover:text-foreground" onClick={() => onRemove(p)}>×</button>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

function PreviewBlock({ label, p }: { label: string; p: { in: string[]; out: string[] } }) {
  return (
    <div className="text-xs">
      <div><b className="font-mono">{p.in.length}</b> dentro · <b className="font-mono">{p.out.length}</b> fora — {label}</div>
      {p.out.slice(0, OUT_SHOWN).map((x) => <div key={x} className="font-mono text-muted-foreground">fora {x}</div>)}
      {p.out.length > OUT_SHOWN && <div className="text-muted-foreground">… e mais {p.out.length - OUT_SHOWN}</div>}
    </div>
  );
}

export function RoutesSection() {
  const [v, setV] = useState<RoutesView | null | undefined>(undefined);
  const [allow, setAllow] = useState<string[]>([]);
  const [deny, setDeny] = useState<string[]>([]);
  const [draft, setDraft] = useState("");
  const [asDeny, setAsDeny] = useState(false);
  const [admin, setAdmin] = useState(() => adminSeed());
  const [preview, setPreview] = useState<RoutesPreview | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  const host = useContext(HostReads);

  const reload = () =>
    void loadRoutes().then((r) => {
      setV(r);
      setAllow(r?.scope?.allow ?? []);
      setDeny(r?.scope?.deny ?? []);
      setPreview(r?.preview ?? null);
    });
  // Once in the browser, where a reload would drop a draft; on the App's polling in a host, which has none.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `reload` is stable
  useEffect(reload, [host]);

  const dirty = v?.scope ? JSON.stringify([allow, deny]) !== JSON.stringify([v.scope.allow, v.scope.deny]) : allow.length > 0;
  // A draft is previewed on every edit; an empty allow has nothing to preview (and cannot be saved).
  // Nor where the list is read-only: through another hub the preview is not even forwarded (a 404 on screen).
  useEffect(() => {
    if (inHost() || !v?.canEdit) return; // no draft there, and the read already brought the saved list's preview
    if (allow.length === 0) return setPreview(null);
    void previewRoutes(allow, deny).then((r) => ("error" in r ? setMsg(r.error) : setPreview(r.preview ?? null)));
  }, [allow, deny, v?.canEdit]);

  if (v === null) return <Section title="Rotas do escopo"><ReadFailed /></Section>;
  if (!v) return <Section title="Rotas do escopo"><Skeleton className="h-16" /></Section>;
  const locked = !v.canEdit;
  const add = () => {
    const p = draft.trim();
    if (!validPattern(p)) return setMsg('O padrão começa com "/" e não leva query: /x é só /x, /x/** é /x e tudo abaixo, * é um segmento.');
    setMsg(null);
    (asDeny ? setDeny : setAllow)((xs) => (xs.includes(p) ? xs : [...xs, p]));
    setDraft("");
  };
  const removeAllow = (p: string) => (allow.length <= 1 ? setMsg("A lista precisa de ao menos um caminho permitido: para rodar sem escopo, apague o arquivo.") : setAllow(allow.filter((x) => x !== p)));
  async function save() {
    const r = await saveRoutes(admin, allow, deny);
    if ("error" in r) return setMsg(r.error);
    setMsg(null);
    reload();
  }
  return (
    <Section title="Rotas do escopo" id="routes-scope">
      {v.state === "none" && allow.length === 0 && <Empty>Sem <code>routes.json</code>: nada está limitado, todo comando, check e agente olha o site inteiro.{inHost() ? "" : " Adicione um caminho permitido para criar a lista."}</Empty>}
      {v.state === "invalid" && (
        <p role="alert" className="text-sm text-tone-bad">
          <StatusChip tone="bad">arquivo inválido</StatusChip> {v.reason}. Enquanto isso, comandos e o navegador dos agentes recusam rodar (não é "sem escopo").{inHost() ? "" : " Salvar uma lista válida abaixo conserta."}
        </p>
      )}
      <div className="mt-3 space-y-3">
        <Patterns title="Permitidos" items={allow} onRemove={removeAllow} locked={locked} />
        <Patterns title="Negados (vencem os permitidos)" items={deny} onRemove={(p) => setDeny(deny.filter((x) => x !== p))} locked={locked} />
        {!locked && (
          <div className="flex flex-wrap items-center gap-2">
            <input value={draft} onChange={(e) => setDraft(e.target.value)} onKeyDown={(e) => e.key === "Enter" && add()} placeholder="/lookbook/**" aria-label="Novo padrão" className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1.5 font-mono text-sm" />
            <label className="flex items-center gap-1 text-xs"><input type="checkbox" checked={asDeny} onChange={(e) => setAsDeny(e.target.checked)} />negar</label>
            <Button variant="outline" size="sm" disabled={!draft.trim()} onClick={add}>Adicionar</Button>
          </div>
        )}
        {preview && (
          <div className="space-y-2 rounded-md border border-border p-2">
            <PreviewBlock label="páginas do plano" p={preview.plan} />
            <PreviewBlock label="rotas já vistas (runs, sweeps, cards)" p={preview.seen} />
          </div>
        )}
        {locked ? (
          <p className="text-xs text-muted-foreground">{inHost() ? S.ownerOnly.routes : `Somente leitura: ${signedIn() ? "só administradores mudam a lista." : "a lista é alterada no hub da máquina da migração, aberto com --admin-token."} Na linha de comando:`} <code>parity routes set|add|remove</code>.</p>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            {asksAdminToken() && <input type="password" value={admin} onChange={(e) => setAdmin(e.target.value)} autoComplete="off" placeholder="Token de admin" aria-label="Token de admin" className="rounded-md border border-border bg-background px-2 py-1.5 text-sm" />}
            <Button variant="brand" size="sm" disabled={!dirty || allow.length === 0 || !admin} onClick={save}>Salvar lista</Button>
          </div>
        )}
        {msg && <p role="alert" className="text-xs text-tone-bad">{msg}</p>}
      </div>
    </Section>
  );
}
