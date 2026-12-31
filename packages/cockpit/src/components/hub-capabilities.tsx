/**
 * Capacidades (`.parity/capabilities.json`): o que esta migração liga e desliga. Regras da tela:
 * - arquivo inválido = erro visível e nada editável, nunca "tudo ligado";
 * - cada estado diz de onde veio (arquivo, padrão do perfil ou do intake, sem registro);
 * - só se salva o que já foi visto na prévia: qualquer edição descarta a prévia anterior;
 * - salvar exige o token de admin (o mesmo que lança migrações).
 */
import { useEffect, useRef, useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { type CapabilitiesPreview, type CapabilitiesView, type CapabilityAffected, type CapabilityRow, loadCapabilities, previewCapabilities, saveCapabilities } from "../lib/hub.ts";
import { capabilityLabel, capabilityOrigin } from "../lib/readiness.ts";
import { S } from "../lib/strings.ts";
import { adminSeed, asksAdminToken, signedIn } from "../lib/session.ts";
import { Section, Skeleton, StatusChip } from "./hub-parts.tsx";

const TITLE = "Capacidades da migração";
const KINDS: Array<[CapabilityAffected["kind"], string]> = [
  ["check", "Checks"],
  ["flow", "Fluxos"],
  // Only the hub's dispatch() obeys the registry: the plugin's orchestrator does not read it yet.
  ["agent", "Agentes (no dispatch do hub; o do plugin ainda não lê)"],
  ["readiness", "Itens do go-live"],
];

function Affected({ title, items }: { title: string; items: CapabilityAffected[] }) {
  if (!items.length) return null;
  const reasons = [...new Map(items.map((i) => [i.capability, i.reason]))];
  return (
    <div className="space-y-1 text-xs">
      <div className="font-medium">{title} · {items.length}</div>
      {KINDS.map(([kind, label]) => {
        const of = items.filter((i) => i.kind === kind);
        return of.length > 0 && (
          <div key={kind}>
            <span className="text-muted-foreground">{label}: </span>
            <span className="font-mono">{of.map((i) => (i.part ? `${i.name} (só ${i.part})` : i.name)).join(", ")}</span>
          </div>
        );
      })}
      {reasons.map(([c, why]) => <div key={c} className="text-muted-foreground"><span className="font-mono">{c}</span>: {why}</div>)}
    </div>
  );
}

function Row({ c, on, siteProfile, inForce, locked, onToggle }: { c: CapabilityRow; on: boolean; siteProfile: string | null; inForce: boolean; locked: boolean; onToggle: () => void }) {
  const [name, what] = capabilityLabel(c);
  return (
    <li className="flex items-start gap-3 py-2.5 text-sm">
      <input type="checkbox" className="mt-1" checked={on} disabled={locked} onChange={onToggle} aria-label={`${name} ligada`} />
      <div className="min-w-0 flex-1">
        <div title={c.id}><b>{name}</b> <span className="text-muted-foreground">{what}</span></div>
        <div className="text-xs text-muted-foreground">{capabilityOrigin(c, siteProfile)}</div>
      </div>
      {/* Not in force, a run does everything: "desligada" would be false until a decision is saved. */}
      <StatusChip tone={on !== c.enabled ? "warn" : c.enabled ? "ok" : "neutral"}>{on !== c.enabled ? (on ? "vai ligar" : "vai desligar") : c.enabled ? "ligada" : inForce ? "desligada" : S.capabilities.offOnSave}</StatusChip>
    </li>
  );
}

export function CapabilitiesSection() {
  const [v, setV] = useState<CapabilitiesView | null | undefined>(undefined);
  const [draft, setDraft] = useState<Record<string, boolean>>({});
  const [reason, setReason] = useState("");
  const [admin, setAdmin] = useState(() => adminSeed());
  const [preview, setPreview] = useState<CapabilitiesPreview | null>(null);
  const [msg, setMsg] = useState<string | null>(null);
  // Bumped by every edit: a preview answered after one describes another draft.
  const edits = useRef(0);

  const reload = () => void loadCapabilities().then(setV);
  useEffect(reload, []);

  if (v === undefined) return <Section title={TITLE}><Skeleton className="h-16" /></Section>;
  if (v === null) return <Section title={TITLE}><p role="alert" className="text-sm text-tone-bad">Não deu para ler as capacidades agora: o estado é desconhecido, não "tudo ligado".</p></Section>;
  if (v.state === "invalid") {
    return (
      <Section title={TITLE} id="capabilities">
        <p role="alert" className="text-sm text-tone-bad">
          <StatusChip tone="bad">arquivo inválido</StatusChip> <code>{v.file}</code>: {v.reason}
        </p>
        <p className="mt-2 text-xs text-muted-foreground">Não é "tudo ligado": enquanto isso os comandos recusam rodar. {v.file === "capabilities.json" ? "Corrija ou apague o arquivo" : "Corrija o arquivo, sem apagar (ele guarda o registro da migração),"} na máquina da migração; a tela nunca o substitui.</p>
      </Section>
    );
  }
  const locked = !v.canEdit || (signedIn() && !admin);
  const edited = () => { edits.current++; setPreview(null); setMsg(null); };
  const toggle = (c: CapabilityRow) => {
    edited();
    // O rascunho guarda só o que difere do estado atual: é exatamente o que será enviado.
    const { [c.id]: pending, ...rest } = draft;
    setDraft(pending === undefined ? { ...draft, [c.id]: !c.enabled } : rest);
  };
  const dirty = Object.keys(draft).length > 0;
  const needsReason = Object.values(draft).includes(false) && !reason.trim();
  async function show() {
    const at = edits.current;
    const r = await previewCapabilities(draft, reason);
    if (at !== edits.current) return;
    if ("error" in r) return setMsg(r.error);
    setMsg(null);
    setPreview(r);
  }
  async function save() {
    const r = await saveCapabilities(admin, draft, reason);
    if ("error" in r) return setMsg(r.error);
    setDraft({});
    setReason("");
    edited();
    reload();
  }
  const cls = "rounded-md border border-border bg-background px-2 py-1.5 text-sm";
  return (
    <Section title={TITLE} id="capabilities" right={v.updatedBy ? `última mudança: ${v.updatedBy}${v.updatedAt ? `, ${new Date(v.updatedAt).toLocaleString("pt-BR")}` : ""}` : undefined}>
      {!v.inForce && <p className="text-xs text-muted-foreground">{S.capabilities.notInForce}</p>}
      <ul className="divide-y divide-border">
        {v.capabilities.map((c) => <Row key={c.id} c={c} on={draft[c.id] ?? c.enabled} siteProfile={v.siteProfile} inForce={v.inForce} locked={locked} onToggle={() => toggle(c)} />)}
      </ul>
      {locked && <p className="text-xs text-muted-foreground">Somente leitura aqui: {v.canEdit ? "só administradores mudam as capacidades, pela tela ou" : "edite no hub da máquina da migração, pelo navegador, ou"} com <code>parity capabilities enable|disable</code>.</p>}
      {dirty && (
        <div className="mt-3 space-y-3">
          <div className="flex flex-wrap items-center gap-2">
            <input value={reason} onChange={(e) => { edited(); setReason(e.target.value); }} placeholder="Motivo (obrigatório para desligar)" aria-label="Motivo" className={`min-w-0 flex-1 ${cls}`} />
            <Button variant="outline" size="sm" disabled={needsReason} onClick={show}>Ver o que muda</Button>
          </div>
          {preview && (
            <div className="space-y-3 rounded-md border border-border p-2" aria-label="Prévia">
              <Affected title="Deixa de rodar" items={preview.stops} />
              <Affected title="Volta a rodar" items={preview.starts} />
              {preview.stops.length + preview.starts.length === 0 && <p className="text-xs">Nada muda no que roda hoje: só a decisão fica registrada.</p>}
              <div className="flex flex-wrap items-center gap-2">
                {asksAdminToken() && <input type="password" value={admin} onChange={(e) => setAdmin(e.target.value)} autoComplete="off" placeholder="Token de admin" aria-label="Token de admin" className={cls} />}
                <Button variant="brand" size="sm" disabled={!admin} onClick={save}>Salvar</Button>
              </div>
            </div>
          )}
        </div>
      )}
      {msg && <p role="alert" className="mt-2 text-xs text-tone-bad">{msg}</p>}
    </Section>
  );
}
