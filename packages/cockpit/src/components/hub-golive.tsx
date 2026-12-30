import { useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { type HubOverview, type ReadinessItem, inHost, loadReadiness, raiseBudget } from "../lib/hub.ts";
import { appTarget } from "../lib/app-screens.ts";
import { groupReadiness, readinessAction, readinessHead, readinessSummary } from "../lib/readiness.ts";
import { adminSeed, signedIn } from "../lib/session.ts";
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
        <h3 className="text-base font-semibold">Aumentar orçamento de rounds</h3>
        <p className="text-xs text-muted-foreground">Usados {used} de {total}. {signedIn() ? "Só administradores mudam isso, e nenhum agente tem caminho até aqui." : "Só você pode mudar isso: o token de admin é o mesmo que lança migrações, e nenhum agente tem caminho até aqui."}</p>
        <label className="block text-xs">Novo total (maior que {total})<input value={n} onChange={(e) => setN(e.target.value)} inputMode="numeric" className={cls} aria-label="Novo total de rounds" /></label>
        <label className="block text-xs">Motivo<textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} className={cls} aria-label="Motivo" /></label>
        {!signedIn() && <label className="block text-xs">Token de admin<input type="password" value={admin} onChange={(e) => setAdmin(e.target.value)} autoComplete="off" className={cls} aria-label="Token de admin" /></label>}
        {msg && <p role="alert" className="text-sm text-tone-bad">{msg}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="outline" size="sm" onClick={onClose}>Cancelar</Button>
          <Button variant="brand" size="sm" disabled={bad || !admin} onClick={send}>Pedir mais rounds</Button>
        </div>
      </div>
    </div>
  );
}

function Row({ i, onOpen, tone }: { i: ReadinessItem; onOpen?: (link: string) => void; tone: "bad" | "unknown" | "ok" }) {
  const act = readinessAction(i);
  return (
    <li className="flex items-center gap-3 py-2.5 text-sm">
      <div className="min-w-0 flex-1">
        <div className={`font-medium ${tone === "ok" ? "text-muted-foreground" : ""}`}>{i.label}</div>
        <div className="text-xs text-muted-foreground">{i.detail}</div>
      </div>
      {act && tone !== "ok" && (inHost() && !appTarget(act.link) ? (
        <span className="shrink-0 text-xs text-muted-foreground">{act.label}: {S.ready.inBrowser}</span>
      ) : (
        <Button variant="outline" size="sm" data-tap className="shrink-0" onClick={() => onOpen?.(act.link)} title={i.evidence}>{act.label}</Button>
      ))}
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

/** The go-live checklist, grouped by what the owner can do: blocking (with its action), never measured, ok (collapsed). */
export function GoLive({ hub, onOpen }: { hub: HubOverview; onOpen?: (link: string) => void }) {
  const r = usePoll(loadReadiness, `${hub.summaries.length}|${hub.state?.phase}`);
  const g = r ? groupReadiness(r.items) : null;
  const head = r ? readinessHead(r, hub.coverage?.runs) : null;
  return (
    <Section title={S.ready.title} right={r ? readinessSummary(r) : undefined}>
      {r === null ? <ReadFailed /> : !r || !g || !head ? <div aria-busy aria-label={S.ready.reading} className="space-y-2"><Skeleton className="h-10" /><Skeleton className="h-10" /><Skeleton className="h-10" /></div> : (
        <>
          <StatusChip tone={head.tone} className="mb-3">{head.label}</StatusChip>
          {g.blocking.length > 0 && (
            <>
              <GroupHead tone="bad" label={S.ready.blocking} n={g.blocking.length} />
              <ul className="divide-y divide-border">{g.blocking.map((i) => <Row key={i.id} i={i} onOpen={onOpen} tone="bad" />)}</ul>
            </>
          )}
          {g.unmeasured.length > 0 && (
            <>
              <GroupHead tone="neutral" label={S.ready.unmeasured} n={g.unmeasured.length} note={S.ready.unmeasuredNote} />
              <ul className="divide-y divide-border">{g.unmeasured.map((i) => <Row key={i.id} i={i} onOpen={onOpen} tone="unknown" />)}</ul>
            </>
          )}
          {(r.excluded?.length ?? 0) > 0 && (
            <>
              <GroupHead tone="neutral" label={S.ready.excluded} n={r.excluded?.length ?? 0} note={S.ready.excludedNote} />
              <ul className="divide-y divide-border">
                {r.excluded?.map((x) => <Row key={x.id} i={{ ...x, status: "unknown", detail: x.reason }} tone="unknown" />)}
              </ul>
            </>
          )}
          {g.ok.length > 0 && (
            <details className="group pt-3">
              <summary className="flex min-h-8 cursor-pointer list-none items-center gap-2">
                <StatusChip tone="ok" className="uppercase tracking-wide">{S.ready.ok} · {g.ok.length}</StatusChip>
                <span className="text-xs text-muted-foreground transition-transform group-open:rotate-90">›</span>
              </summary>
              <ul className="divide-y divide-border">{g.ok.map((i) => <Row key={i.id} i={i} onOpen={onOpen} tone="ok" />)}</ul>
            </details>
          )}
        </>
      )}
    </Section>
  );
}
