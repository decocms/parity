import { useEffect, useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { type HubOverview, type Readiness, loadReadiness, raiseBudget } from "../lib/hub.ts";
import { Section } from "./hub-parts.tsx";

const AFTER = ["performance", "benchmark", "qa-sweep", "source-drift"];
const DOT = { pass: "bg-success", fail: "bg-destructive", unknown: "bg-muted-foreground/50" } as const;
const WORD = { pass: "ok", fail: "falha", unknown: "não medido" } as const;

/** What really comes next, from the stepper: phases still ahead, never a fixed script. */
function afterLine(hub: HubOverview) {
  const cur = hub.phases.findIndex((p) => p.state === "current");
  const ahead = hub.phases.filter((p, i) => i > cur && p.state === "upcoming" && AFTER.includes(p.id)).map((p) => p.label);
  return `Depois: ${[...ahead, "go-live (decisão sua)"].join(" → ")}`;
}

function BudgetDialog({ used, total, onClose, onDone }: { used: number; total: number; onClose: () => void; onDone: () => void }) {
  const [n, setN] = useState(String(total + 3));
  const [reason, setReason] = useState("");
  const [admin, setAdmin] = useState("");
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
        <p className="text-xs text-muted-foreground">Usados {used} de {total}. Só você pode mudar isso: o token de admin é o mesmo que lança migrações, e nenhum agente tem caminho até aqui.</p>
        <label className="block text-xs">Novo total (maior que {total})<input value={n} onChange={(e) => setN(e.target.value)} inputMode="numeric" className={cls} aria-label="Novo total de rounds" /></label>
        <label className="block text-xs">Motivo<textarea value={reason} onChange={(e) => setReason(e.target.value)} rows={2} className={cls} aria-label="Motivo" /></label>
        <label className="block text-xs">Token de admin<input type="password" value={admin} onChange={(e) => setAdmin(e.target.value)} autoComplete="off" className={cls} aria-label="Token de admin" /></label>
        {msg && <p role="alert" className="text-sm text-destructive">{msg}</p>}
        <div className="flex justify-end gap-2">
          <Button variant="outline" size="sm" onClick={onClose}>Cancelar</Button>
          <Button variant="brand" size="sm" disabled={bad || !admin} onClick={send}>Pedir mais rounds</Button>
        </div>
      </div>
    </div>
  );
}

/** Round x of budget, what follows, the owner's budget control, and the go-live checklist. */
export function GoLive({ hub, onRefresh, onOpen, preview }: { hub: HubOverview; onRefresh: () => void; onOpen?: (link: string) => void; preview?: { dialog?: boolean } }) {
  const [r, setR] = useState<Readiness | null>(null);
  const [dialog, setDialog] = useState(preview?.dialog ?? false);
  useEffect(() => {
    let live = true;
    const load = () => void loadReadiness().then((x) => live && setR(x));
    load();
    const t = setInterval(load, 30000);
    return () => { live = false; clearInterval(t); };
  }, [hub.summaries.length, hub.state?.phase]);
  const round = hub.state?.round;
  const total = hub.state?.budget?.fixRounds;
  const used = hub.state?.budget?.used ?? round ?? 0;
  const last = typeof round === "number" && typeof total === "number" && round >= total;
  const req = hub.budgetRequest;
  const reqNote = req && (req.status === "applied" ? `pedido de ${req.fixRounds} rounds aplicado` : `pedido de ${req.fixRounds} rounds enviado, esperando o run aplicar`);
  const pass = r?.items.filter((i) => i.status === "pass").length ?? 0;
  return (
    <>
      {typeof total === "number" && (
        <section className={`flex flex-wrap items-center gap-x-4 gap-y-2 rounded-xl border bg-card p-3 ${last ? "border-warning/60 bg-warning/10" : "border-border"}`} aria-label="orçamento de rounds">
          <div>
            <div className="text-base font-semibold">{last ? `Round ${round} de ${total} · último round do orçamento` : typeof round === "number" ? `Round ${round} de ${total} · faltam ${total - round} rounds` : `Orçamento: ${total} rounds`}</div>
            <div className="text-xs text-muted-foreground">{afterLine(hub)}</div>
            {reqNote && <div className="mt-0.5 text-xs text-brand">{reqNote}</div>}
          </div>
          <Button className="ml-auto" variant={last ? "brand" : "outline"} size="sm" onClick={() => setDialog(true)}>Aumentar orçamento</Button>
        </section>
      )}
      <Section title="Pronto para go-live?" right={r ? `${pass} de ${r.items.length} ok` : undefined}>
        {!r ? <p className="text-sm text-muted-foreground">Lendo as evidências…</p> : (
          <>
            <div className={`mb-2 text-lg font-bold ${r.ready ? "text-success" : "text-destructive"}`}>{r.ready ? "Pronto" : "Ainda não"}</div>
            <ul className="divide-y divide-border">
              {r.items.map((i) => (
                <li key={i.id} className="flex items-start gap-2 py-1.5 text-sm">
                  <span className={`mt-1.5 size-2.5 shrink-0 rounded-full ${DOT[i.status]}`} aria-label={WORD[i.status]} />
                  <div className="min-w-0 flex-1">
                    <div className="font-medium">{i.label}</div>
                    <div className="text-xs text-muted-foreground">{i.detail}</div>
                  </div>
                  {i.link && <button type="button" className="shrink-0 text-xs underline" onClick={() => onOpen?.(i.link as string)} title={i.evidence}>ver</button>}
                </li>
              ))}
            </ul>
          </>
        )}
      </Section>
      {dialog && typeof total === "number" && <BudgetDialog used={used} total={total} onClose={() => setDialog(false)} onDone={onRefresh} />}
    </>
  );
}
