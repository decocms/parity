import { useCallback, useEffect, useState } from "react";
import { QRCodeSVG } from "qrcode.react";
import { Button } from "@ui/components/button.tsx";
import {
  type ChecklistView,
  canShots,
  checklistEvidenceUrl,
  contextOnce,
  fileToEvidence,
  loadChecklist,
  recordChecklistItem,
} from "../lib/hub.ts";
import type { Tone } from "../lib/strings.ts";
import { Empty, Section, Skeleton, StatusChip } from "./hub-parts.tsx";

/**
 * The QA checklist (`.parity/qa/checklist.json`, `parity qa checklist`): every human-judged item,
 * by section — pages, features, third parties, forms, SEO, performance, security, and the device
 * cases no emulator reproduces. An item backed by checks shows what the newest run of them said,
 * as a hint beside the status, never as the status. Recording is a cockpit write; on the hub the
 * tab is read-only.
 */

type Item = ChecklistView["items"][number];
type Status = Item["status"];

const STATUS: Record<Status, { tone: Tone; label: string }> = {
  todo: { tone: "neutral", label: "pendente" },
  partial: { tone: "warn", label: "parcial" },
  done: { tone: "ok", label: "pronto" },
  fail: { tone: "bad", label: "falhou" },
  blocked: { tone: "warn", label: "bloqueado" },
};
const SUGGESTION: Record<string, { tone: Tone; label: string }> = {
  ok: { tone: "ok", label: "check: ok" },
  fail: { tone: "bad", label: "check: com achados" },
  "not-measured": { tone: "neutral", label: "check: não medido" },
};

export function QaChecklist() {
  const [v, setV] = useState<ChecklistView | null>(null);
  const [err, setErr] = useState<string | null>(null);
  const [writes, setWrites] = useState(false);
  const [open, setOpen] = useState<string | null>(null);
  const [only, setOnly] = useState<Status | "all">("all");
  const load = useCallback(() => {
    loadChecklist()
      .then((x) => {
        setV(x);
        setErr(null);
      })
      .catch((e: Error) => setErr(e.message));
  }, []);
  useEffect(load, [load]);
  useEffect(() => void contextOnce().then((x) => setWrites(x?.writes === true)), []);

  if (err) return <Empty>Não foi possível ler a checklist: {err}</Empty>;
  if (!v) return <Skeleton className="h-48" />;
  if (v.state === "none") {
    return (
      <Section title="Checklist de QA ainda não começou">
        <div className="space-y-3 text-sm">
          <p className="text-muted-foreground">
            Uma lista só com tudo o que uma pessoa confere: páginas, features, terceiros (tags, chat, reviews), formulários, rotas e SEO, performance, segurança e os casos que só um celular de verdade mostra (VoiceOver, Modo Pouca Energia, link aberto no WhatsApp, Instagram e Facebook). Para começar:
          </p>
          <pre className="overflow-x-auto rounded-md bg-muted p-3 text-xs">parity qa checklist init --dir .parity --cand &lt;url da candidata&gt; --prod &lt;url da prod&gt; --plp &lt;categoria&gt; --pdp &lt;produto&gt;</pre>
          <p className="text-xs text-muted-foreground">Depois de começar, ela entra no "Pronto para ir ao ar?": item aberto deixa o item sem medição; item que falhou bloqueia.</p>
        </div>
      </Section>
    );
  }
  if (v.state === "invalid") return <Empty>Checklist inválida: {v.reason}</Empty>;

  const total = v.items.length;
  const shown = only === "all" ? v.items : v.items.filter((i) => i.status === only);
  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium">
          {v.counts.done} de {total} pronto(s)
        </span>
        <button type="button" onClick={() => setOnly("all")} aria-pressed={only === "all"} className={`rounded-full border px-2 py-0.5 text-xs ${only === "all" ? "border-ring" : "border-border text-muted-foreground"}`}>
          todos {total}
        </button>
        {(Object.keys(STATUS) as Status[]).map((s) => (
          <button key={s} type="button" onClick={() => setOnly(only === s ? "all" : s)} aria-pressed={only === s} className={only === s ? "rounded-full ring-2 ring-ring" : ""}>
            <StatusChip tone={STATUS[s].tone}>
              {v.counts[s]} {STATUS[s].label}
            </StatusChip>
          </button>
        ))}
        {!writes && <span className="ml-auto text-xs text-muted-foreground">somente leitura: registre pelo cockpit local ou por `parity qa checklist record`</span>}
      </div>
      <div className="h-1.5 overflow-hidden rounded-full bg-muted" aria-hidden>
        <div className="h-full bg-tone-ok" style={{ width: `${total ? (v.counts.done / total) * 100 : 0}%` }} />
      </div>
      {v.legacy && <p className="text-xs text-muted-foreground">Lido de qa/manual.json (versão anterior). O próximo registro grava qa/checklist.json; nada se perde.</p>}
      {v.sections.map((s) => {
        const items = shown.filter((i) => i.section === s.id);
        if (!items.length) return null;
        const done = v.items.filter((i) => i.section === s.id && i.status === "done").length;
        const all = v.items.filter((i) => i.section === s.id).length;
        return (
          <section key={s.id} className="space-y-2">
            <h3 className="flex items-baseline gap-2 text-sm font-semibold">
              {s.label}
              <span className="text-xs font-normal text-muted-foreground">
                {done}/{all}
              </span>
            </h3>
            <ul className="space-y-2">
              {items.map((i) => (
                <ItemRow key={i.id} i={i} writes={writes} open={open === i.id} onToggle={() => setOpen(open === i.id ? null : i.id)} onSaved={load} />
              ))}
            </ul>
          </section>
        );
      })}
    </div>
  );
}

function ItemRow({ i, writes, open, onToggle, onSaved }: { i: Item; writes: boolean; open: boolean; onToggle: () => void; onSaved: () => void }) {
  const st = STATUS[i.status];
  const sg = i.suggestion ? SUGGESTION[i.suggestion.state] : undefined;
  return (
    <li className="rounded-xl border border-border bg-card">
      <button type="button" onClick={onToggle} aria-expanded={open} className="flex w-full items-center gap-3 px-3 py-2.5 text-left">
        <StatusChip tone={st.tone}>{st.label}</StatusChip>
        <span className="min-w-0 flex-1">
          <span className="block truncate text-sm font-medium">{i.label}</span>
          {(i.device || i.path) && (
            <span className="block truncate text-xs text-muted-foreground">
              {i.device ? `${i.device} · ` : ""}
              {i.path && <span className="font-mono">{i.path}</span>}
            </span>
          )}
        </span>
        {sg && (
          <span className="hidden sm:inline" title={i.suggestion?.detail}>
            <StatusChip tone={sg.tone} className="opacity-80">
              {sg.label}
            </StatusChip>
          </span>
        )}
        {i.evidence.length > 0 && <span className="hidden text-xs text-muted-foreground sm:inline">{i.evidence.length} evidência(s)</span>}
        <span className="text-xs text-muted-foreground">{open ? "fechar" : "abrir"}</span>
      </button>
      {open && <ItemDetail i={i} writes={writes} onSaved={onSaved} />}
    </li>
  );
}

function ItemDetail({ i, writes, onSaved }: { i: Item; writes: boolean; onSaved: () => void }) {
  const [copied, setCopied] = useState(false);
  const device = i.section === "device";
  const copy = async () => {
    if (!i.url) return;
    await navigator.clipboard.writeText(i.url).catch(() => undefined);
    setCopied(true);
    setTimeout(() => setCopied(false), 1500);
  };
  return (
    <div className="grid gap-4 border-t border-border p-3 md:grid-cols-[minmax(0,1fr)_auto]">
      <div className="min-w-0 space-y-3 break-words text-sm">
        {i.detail && <p>{i.detail}</p>}
        {i.list && (
          <ul className="list-disc space-y-0.5 pl-5">
            {i.list.map((x) => (
              <li key={x}>{x}</li>
            ))}
          </ul>
        )}
        {i.steps && (
          <ol className="list-decimal space-y-1 pl-5">
            {i.steps.map((s, n) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: steps are static text, order is their identity
              <li key={n}>{s}</li>
            ))}
          </ol>
        )}
        {i.expected && (
          <div className="rounded-md border border-border bg-muted/40 p-2">
            <div className="text-xs font-medium text-muted-foreground">Resultado esperado</div>
            <p>{i.expected}</p>
          </div>
        )}
        {i.products && i.products.length > 0 && (
          <div className="text-xs">
            <span className="font-medium text-muted-foreground">Produtos para testar: </span>
            {i.products.map((p) => (
              <span key={p.path} className="mr-2 font-mono">
                {p.name} ({p.path})
              </span>
            ))}
          </div>
        )}
        {i.saves && (
          <div className="grid gap-1 rounded-md border border-border p-2 text-xs sm:grid-cols-2">
            <div>
              <span className="font-medium text-muted-foreground">Na prod grava em: </span>
              {i.saves.production}
            </div>
            <div>
              <span className="font-medium text-muted-foreground">Na candidata grava em: </span>
              {i.saves.candidate}
            </div>
          </div>
        )}
        {i.suggestion && (
          <p className="text-xs text-muted-foreground">
            Check automático ({i.backedBy?.join(", ")}): {i.suggestion.detail}. É uma sugestão; o status é o que uma pessoa conferiu.
          </p>
        )}
        {i.attests && <p className="text-xs text-muted-foreground">Este item é o atestado humano de "{i.attests}" no "Pronto para ir ao ar?": pronto exige quem e o que foi conferido.</p>}
        {i.note && (
          <div className="rounded-md border border-border p-2">
            <div className="text-xs font-medium text-muted-foreground">
              Nota{i.by ? ` · ${i.by}` : ""}
              {i.at ? ` · ${new Date(i.at).toLocaleString("pt-BR")}` : ""}
            </div>
            <p>{i.note}</p>
          </div>
        )}
        {i.evidence.length > 0 && canShots() && (
          <div className="flex flex-wrap gap-2">
            {i.evidence.map((e) => (
              <figure key={e.file} className="space-y-0.5">
                {/\.(mp4|mov)$/i.test(e.file) ? (
                  <a href={checklistEvidenceUrl(e.file)} target="_blank" rel="noreferrer" className="block rounded-md border border-border px-2 py-1 text-xs underline">
                    vídeo
                  </a>
                ) : (
                  <a href={checklistEvidenceUrl(e.file)} target="_blank" rel="noreferrer">
                    <img src={checklistEvidenceUrl(e.file)} alt={`evidência de ${i.label}`} className="h-32 w-24 rounded-md border border-border object-cover object-top" loading="lazy" />
                  </a>
                )}
                <figcaption className="text-center text-[10px] text-muted-foreground">{e.side === "prod" ? "prod" : e.side === "cand" ? "candidata" : "aparelho"}</figcaption>
              </figure>
            ))}
          </div>
        )}
        {writes ? <RecordForm i={i} onSaved={onSaved} /> : null}
      </div>
      {(i.url || i.prodLink) && (
        <aside className="flex min-w-0 flex-col items-center gap-2 md:w-52">
          {device && i.url && (
            <>
              <div className="rounded-lg bg-white p-2">
                <QRCodeSVG value={i.url} size={168} marginSize={1} title={`Abrir ${i.label} no celular`} />
              </div>
              <span className="text-center text-[11px] text-muted-foreground">Aponte a câmera do celular</span>
              <Button size="sm" variant="outline" className="w-full" onClick={copy}>
                {copied ? "Copiado" : i.linkScenario ? "Copiar link para enviar no app" : "Copiar link"}
              </Button>
            </>
          )}
          {i.url && (
            <a href={i.url} target="_blank" rel="noreferrer" className="w-full truncate text-center font-mono text-[11px] text-muted-foreground underline" title={i.url}>
              {device ? i.url : "abrir na candidata"}
            </a>
          )}
          {i.prodLink && (
            <a href={i.prodLink} target="_blank" rel="noreferrer" className="text-[11px] text-muted-foreground underline">
              mesma página na prod
            </a>
          )}
        </aside>
      )}
    </div>
  );
}

function RecordForm({ i, onSaved }: { i: Item; onSaved: () => void }) {
  const [status, setStatus] = useState<Status>(i.status === "todo" ? "done" : i.status);
  const [note, setNote] = useState("");
  const [files, setFiles] = useState<File[]>([]);
  const [side, setSide] = useState<"prod" | "cand" | "device">(i.section === "device" ? "device" : "cand");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const needsNote = status !== "done" && status !== "todo";
  const save = async () => {
    if (needsNote && !note.trim()) return setMsg("Descreva o que aconteceu, em qual página ou aparelho.");
    if (i.attests && status === "done" && !note.trim()) return setMsg("Este item é um atestado: diga o que foi conferido.");
    setBusy(true);
    setMsg(null);
    const evidence = (await Promise.all(files.slice(0, 3).map(fileToEvidence))).map((e) => ({ ...e, side }));
    const r = await recordChecklistItem({ id: i.id, status, note: note.trim() || undefined, evidence });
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
        {(["done", "partial", "fail", "blocked", "todo"] as Status[]).map((s) => (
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
        Nota {needsNote || (i.attests && status === "done") ? <span className="text-tone-bad">(obrigatória)</span> : "(opcional)"}
        <textarea rows={2} value={note} onChange={(e) => setNote(e.target.value)} className={field} placeholder="O que foi conferido; se não ficou pronto, o que falta e onde" />
      </label>
      <div className="text-xs">
        <span className="block">Prints ou vídeo (até 3, 20 MB cada)</span>
        <div className="mt-1 flex flex-wrap items-center gap-2">
          {/* The native control renders in the browser's language; this label is the button. */}
          <label className="inline-flex cursor-pointer items-center gap-2 rounded-md border border-border px-2 py-1 hover:bg-accent">
            <input type="file" accept="image/*,video/mp4,video/quicktime" capture="environment" multiple onChange={(e) => setFiles([...(e.target.files ?? [])].slice(0, 3))} className="sr-only" />
            Escolher arquivos
          </label>
          <select value={side} onChange={(e) => setSide(e.target.value as typeof side)} className="rounded-md border border-border bg-background px-1 py-1" aria-label="O print mostra">
            <option value="cand">mostra a candidata</option>
            <option value="prod">mostra a prod</option>
            <option value="device">foto do aparelho</option>
          </select>
          <span className="text-muted-foreground">{files.length ? files.map((f) => f.name).join(", ") : "nenhum arquivo"}</span>
        </div>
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
