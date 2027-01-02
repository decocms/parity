import { useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { type ExcludedItem, type HubOverview, type ReadinessItem, inHost, loadReadiness, raiseBudget } from "../lib/hub.ts";
import { appTarget } from "../lib/app-screens.ts";
import { type GoLiveList, PROPOSED_NOTE, listHead, listOrder, listStatusWord } from "../lib/go-live-list.ts";
import { excludedItems, groupReadiness, readinessAction, readinessHead, readinessLabel, readinessNotes, readinessReason, readinessSummary } from "../lib/readiness.ts";
import { adminSeed, asksAdminToken } from "../lib/session.ts";
import { S, type Tone } from "../lib/strings.ts";
import { ReadFailed, Section, Skeleton, StatusChip } from "./hub-parts.tsx";
import { usePoll } from "./hub-time.tsx";

export function BudgetDialog({ used, total, onClose, onDone }: { used: number; total: number; onClose: () => void; onDone: () => void }) {
  const [n, setN] = useState(String(total + 3));
  const [reason, setReason] = useState("");
  const [admin, setAdmin] = useState(() => adminSeed());
  const [msg, setMsg] = useState<string | null>(null);
  const val = Number(n);
  const bad = !Number.isInteger(val) || val <= total || val <= used;
  async function send() {
    const r = await raiseBudget(admin, val, reason);
    if ("error" in r) return setMsg(r.error);
    onDone();
    onClose();
  }
  const cls = "w-full rounded-md border border-border bg-background px-2 py-1.5 text-sm";
  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-4" role="dialog" aria-modal="true" aria-label="Aumentar orçamento">
      <div className="w-full max-w-md space-y-3 rounded-xl border border-border bg-card p-4">
        <h3 className="text-base font-semibold">Aumentar orçamento de rodadas</h3>
        <p className="text-xs text-muted-foreground">Usados {used} de {total}. {!asksAdminToken() ? "Só administradores mudam isso, e nenhum agente tem caminho até aqui." : "Só você pode mudar isso: o token de admin é o mesmo que lança migrações, e nenhum agente tem caminho até aqui."}</p>
        <label className="block text-xs">Novo total (maior que {total})<input value={n} onChange={(e) => setN(e.target.value)} inputMode="numeric" className={cls} aria-label="Novo total de rodadas" /></label>
        <label className="block text-xs">Motivo<textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} className={cls} aria-label="Motivo" /></label>
        {asksAdminToken() && <label className="block text-xs">Token de admin<input type="password" value={admin} onChange={(e) => setAdmin(e.target.value)} autoComplete="off" className={cls} aria-label="Token de admin" /></label>}
        {msg && <p role="alert" className="text-sm text-tone-bad">{msg}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="outline" size="sm" onClick={onClose}>Cancelar</Button>
          <Button variant="brand" size="sm" disabled={bad || !admin} onClick={send}>Aumentar rodadas</Button>
        </div>
      </div>
    </div>
  );
}

function Row({ i, label, onOpen, tone }: { i: ReadinessItem; label: string; onOpen?: (link: string) => void; tone: "bad" | "unknown" | "ok" }) {
  const act = readinessAction(i);
  const why = readinessReason(i);
  return (
    <li className="flex items-center gap-3 py-2.5 text-sm">
      <div className="min-w-0 flex-1">
        <div className={`font-medium ${tone === "ok" ? "text-muted-foreground" : ""}`}>{label}</div>
        <div className="text-xs text-muted-foreground">{why.text}</div>
        {why.technical && (
          <details className="mt-0.5 text-xs text-muted-foreground">
            <summary className="cursor-pointer">{S.ready.technical}</summary>
            <p className="mt-1 break-words font-mono">{why.technical}</p>
          </details>
        )}
      </div>
      {act && tone !== "ok" && (inHost() && !appTarget(act.link) ? (
        <span className="shrink-0 text-xs text-muted-foreground">{act.label}: {S.ready.inBrowser}</span>
      ) : (
        <Button variant="outline" size="sm" data-tap className="shrink-0" onClick={() => onOpen?.(act.link)} title={i.evidence}>{act.label}</Button>
      ))}
    </li>
  );
}

/** An item the QA profile or the capability registry turned off: its reason, never a status chip or an action (nothing was judged). */
function ExcludedRow({ x, label }: { x: ExcludedItem; label: string }) {
  return (
    <li className="py-2.5 text-sm">
      <div className="font-medium text-muted-foreground">{label}</div>
      <div className="text-xs text-muted-foreground">{x.reason}</div>
    </li>
  );
}

function GroupHead({ tone, label, n, note }: { tone: Tone; label: string; n: number; note?: string }) {
  return (
    <div className="flex items-center gap-2 pt-3 first:pt-0">
      <StatusChip tone={tone} className="uppercase tracking-wide">{label} · {n}</StatusChip>
      {note && <span className="text-xs text-muted-foreground">{note}</span>}
    </div>
  );
}

/** The go-live list, apart from the scores: what is missing, who does it, and whether it holds go-live. */
function GoLiveListSection({ list }: { list: GoLiveList }) {
  const head = listHead(list);
  return (
    <Section title="Lista de go-live" right="na virada">
      <StatusChip tone={head.tone} className="mb-2">{head.text}</StatusChip>
      {list.proposed && <p className="mb-2 text-xs text-muted-foreground">{PROPOSED_NOTE}</p>}
      {list.items.length > 0 && (
        <ul className="divide-y divide-border">
          {listOrder(list.items).map((i) => (
            <li key={i.id} className="py-2.5 text-sm">
              <div className="flex flex-wrap items-center gap-2">
                <span className={`font-medium ${i.status === "done" ? "text-muted-foreground" : ""}`}>{i.label}</span>
                <StatusChip tone={i.status === "done" ? "ok" : i.status === "fail" ? "bad" : i.holds ? "bad" : "warn"}>{listStatusWord(i.status)}</StatusChip>
                <span className="text-xs text-muted-foreground">{i.holds ? "segura o go-live" : "só avisa"}</span>
              </div>
              {i.who && <div className="text-xs text-muted-foreground">Quem faz: {i.who}</div>}
              {i.proof && <div className="text-xs text-muted-foreground">O que prova: {i.proof}</div>}
              {!i.known && i.detail && <div className="text-xs text-tone-warn">{i.detail}</div>}
              {i.note && <div className="text-xs text-muted-foreground">Nota: {i.note}</div>}
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

/** The go-live checklist, grouped by what the owner can do: blocking (with its action), never measured, ok (collapsed). */
export function GoLive({ hub, onOpen }: { hub: HubOverview; onOpen?: (link: string) => void }) {
  const r = usePoll(loadReadiness, `${hub.summaries.length}|${hub.state?.phase}`);
  const g = r ? groupReadiness(r.items) : null;
  const head = r ? readinessHead(r, hub.coverage?.runs) : null;
  const excluded = r ? excludedItems(r) : [];
  const notes = r ? readinessNotes(r) : [];
  return (
    <>
    <Section title={S.ready.title} right={r ? readinessSummary(r) : undefined}>
      {r === null ? <ReadFailed /> : !r || !g || !head ? <div aria-busy aria-label={S.ready.reading} className="space-y-2"><Skeleton className="h-10" /><Skeleton className="h-10" /><Skeleton className="h-10" /></div> : (
        <>
          <StatusChip tone={head.tone} className="mb-3">{head.label}</StatusChip>
          {notes.map((n) => (
            <p key={n.text} className={`mb-2 text-xs ${n.tone === "bad" ? "text-tone-bad" : n.tone === "warn" ? "text-tone-warn" : "text-muted-foreground"}`}>{n.text}</p>
          ))}
          {g.blocking.length > 0 && (
            <>
              <GroupHead tone="bad" label={S.ready.blocking} n={g.blocking.length} />
              <ul className="divide-y divide-border">{g.blocking.map((i) => <Row key={i.id} i={i} label={readinessLabel(i, r)} onOpen={onOpen} tone="bad" />)}</ul>
            </>
          )}
          {g.unmeasured.length > 0 && (
            <>
              <GroupHead tone="neutral" label={S.ready.unmeasured} n={g.unmeasured.length} note={S.ready.unmeasuredNote} />
              <ul className="divide-y divide-border">{g.unmeasured.map((i) => <Row key={i.id} i={i} label={readinessLabel(i, r)} onOpen={onOpen} tone="unknown" />)}</ul>
            </>
          )}
          {/* Its own group, after the judged ones and outside the ok fold: "not judged" must not hide inside "ok". */}
          {excluded.length > 0 && (
            <>
              <GroupHead tone="neutral" label={S.ready.excluded} n={excluded.length} note={S.ready.excludedNote} />
              <ul className="divide-y divide-border">{excluded.map((x) => <ExcludedRow key={x.id} x={x} label={readinessLabel(x, r)} />)}</ul>
            </>
          )}
          {g.ok.length > 0 && (
            <details className="group pt-3">
              <summary className="flex min-h-8 cursor-pointer list-none items-center gap-2">
                <StatusChip tone="ok" className="uppercase tracking-wide">{S.ready.ok} · {g.ok.length}</StatusChip>
                <span className="text-xs text-muted-foreground transition-transform group-open:rotate-90">›</span>
              </summary>
              <ul className="divide-y divide-border">{g.ok.map((i) => <Row key={i.id} i={i} label={readinessLabel(i, r)} onOpen={onOpen} tone="ok" />)}</ul>
            </details>
          )}
        </>
      )}
    </Section>
    {r?.goLiveList && <GoLiveListSection list={r.goLiveList} />}
    </>
  );
}
