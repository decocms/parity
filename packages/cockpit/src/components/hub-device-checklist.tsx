import { useCallback, useEffect, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { Button } from "@ui/components/button.tsx";
import {
  type ManualView,
  canShots,
  contextOnce,
  fileToEvidence,
  loadManual,
  manualEvidenceUrl,
  recordManualCase,
} from "../lib/hub.ts";
import type { Tone } from "../lib/strings.ts";
import { Empty, Section, Skeleton, StatusChip } from "./hub-parts.tsx";

/**
 * "No aparelho": the device checklist (`.parity/qa/manual.json`, `parity qa manual`). Each case is
 * executed by a person on a real phone: open the link (QR code or copy to send it inside
 * WhatsApp/Instagram), follow the steps, record pass / fail / blocked with a note and photos.
 * Recording is a cockpit write; on the hub the tab is read-only.
 */

type Case = ManualView["cases"][number];
type Status = Case["status"];

const STATUS: Record<Status, { tone: Tone; label: string }> = {
  pending: { tone: "neutral", label: "pendente" },
  pass: { tone: "ok", label: "ok" },
  fail: { tone: "bad", label: "falhou" },
  blocked: { tone: "warn", label: "bloqueado" },
};

export function DeviceChecklist() {
  const [v, setV] = useState<ManualView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [writes, setWrites] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const load = useCallback(() => {
    loadManual()
      .then((x) => {
        setV(x);
        setErr(null);
      })
      .catch((e: Error) => setErr(e.message));
  }, []);
  useEffect(load, [load]);
  useEffect(() => void contextOnce().then((x) => setWrites(x?.writes === true)), []);

  if (err) return <Empty>Não foi possível ler o roteiro: {err}</Empty>;
  if (!v) return <Skeleton className="h-48" />;
  if (v.state === "none") {
    return (
      <Section title="Roteiro no aparelho ainda não começou">
        <div className="space-y-3 text-sm">
          <p className="text-muted-foreground">
            Casos que só um iPhone ou Android de verdade mostram: VoiceOver, Modo Pouca Energia, rede 3G, link aberto dentro do WhatsApp, Instagram e Facebook, Safari anônimo. Para começar:
          </p>
          <pre className="overflow-x-auto rounded-md bg-muted p-3 text-xs">parity qa manual init --dir .parity --cand &lt;url da candidata&gt; --prod &lt;url da prod&gt; --plp &lt;categoria&gt; --pdp &lt;produto&gt;</pre>
          <p className="text-xs text-muted-foreground">Depois de começar, ele entra no "Pronto para ir ao ar?": caso pendente deixa o item sem medição; caso que falhou bloqueia.</p>
        </div>
      </Section>
    );
  }
  if (v.state === "invalid") return <Empty>qa/manual.json inválido: {v.reason}</Empty>;

  const total = v.cases.length;
  const done = v.counts.pass + v.counts.fail;
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium">
          {done} de {total} executado(s)
        </span>
        {(Object.keys(STATUS) as Status[]).map((s) => (
          <StatusChip key={s} tone={STATUS[s].tone}>
            {v.counts[s]} {STATUS[s].label}
          </StatusChip>
        ))}
        {!writes && <span className="ml-auto text-xs text-muted-foreground">somente leitura: registre pelo cockpit local ou por `parity qa manual record`</span>}
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden>
        <div className="h-full bg-tone-ok" style={{ width: `${total ? (v.counts.pass / total) * 100 : 0}%` }} />
      </div>
      <ul className="space-y-2">
        {v.cases.map((c) => (
          <CaseRow key={c.id} c={c} writes={writes} open={open === c.id} onToggle={() => setOpen(open === c.id ? null : c.id)} onSaved={load} />
        ))}
      </ul>
    </div>
  );
}

function CaseRow({ c, writes, open, onToggle, onSaved }: { c: Case; writes: boolean; open: boolean; onToggle: () => void; onSaved: () => void }) {
  const st = STATUS[c.status];
  return (
    <li className="rounded-xl border border-border bg-card">
      <button type="button" onClick={onToggle} aria-expanded={open} className="flex w-full items-center gap-3 px-3 py-2.5 text-left">
        <StatusChip tone={st.tone}>{st.label}</StatusChip>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{c.title}</span>
          <span className="block truncate text-xs text-muted-foreground">
            {c.device} · <span className="font-mono">{c.path}</span>
          </span>
        </span>
        {c.evidence.length > 0 && <span className="text-xs text-muted-foreground">{c.evidence.length} evidência(s)</span>}
        <span className="text-xs text-muted-foreground">{open ? "fechar" : "abrir"}</span>
      </button>
      {open && <CaseDetail c={c} writes={writes} onSaved={onSaved} />}
    </li>
  );
}

function CaseDetail({ c, writes, onSaved }: { c: Case; writes: boolean; onSaved: () => void }) {
  const [copied, setCopied] = useState(false);
  const copy = async () => {
    if (!c.url) return;
    await navigator.clipboard.writeText(c.url).catch(() => undefined);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div className="grid gap-4 border-t border-border p-3 md:grid-cols-[minmax(0,1fr)_auto]">
      <div className="min-w-0 space-y-3 break-words text-sm">
        <ol className="list-decimal space-y-1 pl-5">
          {c.steps.map((s, i) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: steps are static text, order is their identity
            <li key={i}>{s}</li>
          ))}
        </ol>
        <div className="rounded-md border border-border bg-muted/40 p-2">
          <div className="text-xs font-medium text-muted-foreground">Resultado esperado</div>
          <p>{c.expected}</p>
        </div>
        {c.note && (
          <div className="rounded-md border border-border p-2">
            <div className="text-xs font-medium text-muted-foreground">
              Nota{c.by ? ` · ${c.by}` : ""}
              {c.at ? ` · ${new Date(c.at).toLocaleString("pt-BR")}` : ""}
            </div>
            <p>{c.note}</p>
          </div>
        )}
        {c.evidence.length > 0 && canShots() && (
          <div className="flex flex-wrap gap-2">
            {c.evidence.map((e) =>
              /\.(mp4|mov)$/i.test(e.file) ? (
                <a key={e.file} href={manualEvidenceUrl(e.file)} target="_blank" rel="noreferrer" className="rounded-md border border-border px-2 py-1 text-xs underline">
                  vídeo {new Date(e.at).toLocaleString("pt-BR")}
                </a>
              ) : (
                <a key={e.file} href={manualEvidenceUrl(e.file)} target="_blank" rel="noreferrer">
                  <img src={manualEvidenceUrl(e.file)} alt={`evidência de ${c.title}`} className="h-32 w-24 rounded-md border border-border object-cover object-top" loading="lazy" />
                </a>
              ),
            )}
          </div>
        )}
        {writes ? <RecordForm c={c} onSaved={onSaved} /> : null}
      </div>
      <aside className="flex min-w-0 flex-col items-center gap-2 md:w-52">
        {c.url ? (
          <>
            <div className="rounded-lg bg-white p-2">
              <QRCodeSVG value={c.url} size={168} marginSize={1} title={`Abrir ${c.title} no celular`} />
            </div>
            <span className="text-center text-[11px] text-muted-foreground">Aponte a câmera do celular</span>
            <Button size="sm" variant="outline" className="w-full" onClick={copy}>
              {copied ? "Copiado" : c.linkScenario ? "Copiar link para enviar no app" : "Copiar link"}
            </Button>
            <a href={c.url} target="_blank" rel="noreferrer" className="w-full truncate text-center font-mono text-[11px] text-muted-foreground underline" title={c.url}>
              {c.url}
            </a>
            {c.prodLink && (
              <a href={c.prodLink} target="_blank" rel="noreferrer" className="text-[11px] text-muted-foreground underline">
                mesma página na prod
              </a>
            )}
          </>
        ) : (
          <p className="text-center text-xs text-muted-foreground">Sem URL da candidata: passe --cand ao `parity qa manual init` ou ao cockpit.</p>
        )}
      </aside>
    </div>
  );
}

function RecordForm({ c, onSaved }: { c: Case; onSaved: () => void }) {
  const [status, setStatus] = useState<Status>(c.status === "pending" ? "pass" : c.status);
  const [note, setNote] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const needsNote = status === "fail" || status === "blocked";
  const save = async () => {
    if (needsNote && !note.trim()) return setMsg("Descreva o que aconteceu e em qual aparelho.");
    setBusy(true);
    setMsg(null);
    const evidence = await Promise.all(files.slice(0, 3).map(fileToEvidence));
    const r = await recordManualCase({ id: c.id, status, note: note.trim() || undefined, evidence });
    setBusy(false);
    if ("error" in r) return setMsg(r.error);
    setNote("");
    setFiles([]);
    onSaved();
  };
  const field = "w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm";
  return (
    <fieldset className="space-y-2 rounded-md border border-border p-2" disabled={busy}>
      <legend className="px-1 text-xs font-medium text-muted-foreground">Registrar resultado</legend>
      <div className="flex flex-wrap gap-1.5" role="radiogroup" aria-label="Resultado">
        {(["pass", "fail", "blocked", "pending"] as Status[]).map((s) => (
          <button
            key={s}
            type="button"
            role="radio"
            aria-checked={status === s}
            onClick={() => setStatus(s)}
            className={`rounded-full border px-3 py-1 text-xs ${status === s ? "border-ring bg-accent text-foreground" : "border-border text-muted-foreground"}`}
          >
            {STATUS[s].label}
          </button>
        ))}
      </div>
      <label className="block text-xs">
        Nota {needsNote ? <span className="text-tone-bad">(obrigatória)</span> : "(opcional)"}
        <textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} className={field} placeholder="O que aconteceu, em qual aparelho e versão do iOS/Android" />
      </label>
      <div className="text-xs">
        <span className="block">Fotos ou vídeo (até 3, 20 MB cada)</span>
        {/* The native control renders in the browser's language; this label is the button. */}
        <label className="mt-1 inline-flex cursor-pointer items-center gap-2 rounded-md border border-border px-2 py-1 hover:bg-accent">
          <input type="file" accept="image/*,video/mp4,video/quicktime" capture="environment" multiple onChange={(e) => setFiles([...(e.target.files ?? [])].slice(0, 3))} className="sr-only" />
          Escolher arquivos
        </label>
        <span className="ml-2 text-muted-foreground">{files.length ? files.map((f) => f.name).join(", ") : "nenhum arquivo"}</span>
      </div>
      {msg && (
        <p role="alert" className="text-xs text-tone-bad">
          {msg}
        </p>
      )}
      <Button size="sm" onClick={save}>
        {busy ? "Salvando…" : "Salvar"}
      </Button>
    </fieldset>
  );
}
