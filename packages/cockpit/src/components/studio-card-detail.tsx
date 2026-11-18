/**
 * A component's card, opened: Studio's task-detail layout (header, collapsible sections, a
 * conversation) over parity's own data. Full screen on a phone, a side panel on a desktop.
 *
 * NOTICE: layout after deco Studio's `apps/web/src/layouts/task-board/task-dialog.tsx` and
 * `task-comments.tsx`; none of Studio's data layer is used. Everything shown comes from
 * `GET /api/card` (src/hub/card.ts); a field with nothing behind it says "not measured yet".
 */
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { Badge } from "@ui/components/badge.tsx";
import { Button } from "@ui/components/button.tsx";
import { AgentAvatar, agentName } from "./agent-avatar.tsx";
import { DesignImage } from "./design-pane.tsx";
import { type CardDetail, addTask, ago, canShots, componentShotUrl, loadCard, shotUrl, takeShot, tool } from "../lib/hub.ts";

const NOT_MEASURED = <span className="text-muted-foreground">not measured yet</span>;

function Collapsible({ title, right, children, open = true }: { title: string; right?: ReactNode; children: ReactNode; open?: boolean }) {
  return (
    <details open={open} className="group rounded-xl bg-card shadow-edge">
      <summary className="flex cursor-pointer list-none items-center gap-2 px-3 py-2.5 text-sm font-semibold">
        <span className="text-muted-foreground transition-transform group-open:rotate-90">›</span>
        {title}
        {right && <span className="ml-auto text-xs font-normal text-muted-foreground">{right}</span>}
      </summary>
      <div className="border-t border-border px-3 py-3">{children}</div>
    </details>
  );
}

/** identical / differs / inconclusive, from the evidence there is; never a guess when there is none. */
export function verdictOf(c: Pick<CardDetail, "bench" | "verification">): { label: string; at: string | null } | null {
  if (c.bench.length) {
    const differs = c.bench.some((b) => !b.clean || b.deltas.length > 0);
    const at = c.bench.map((b) => b.at).filter((x): x is string => !!x).sort().pop() ?? null;
    return { label: differs ? "differs" : "identical", at };
  }
  if (c.verification) {
    const v = c.verification.verdict;
    return { label: v === "pass" ? "identical" : v === "fail" ? "differs" : "inconclusive", at: c.verification.at };
  }
  return null;
}

function Header({ c }: { c: CardDetail }) {
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="min-w-0 break-all font-mono text-base font-semibold">{c.name}</h2>
        <Badge variant="outline" className="text-[10px]">{c.status}</Badge>
        {c.scope === "global" && <Badge variant="outline" className="text-[10px]">global</Badge>}
      </div>
      {c.activeAgents.length > 0 ? (
        <div className="flex flex-wrap gap-2 text-xs">
          {c.activeAgents.map((a) => (
            <span key={`${a.agent}-${a.since}`} className="flex items-center gap-1.5">
              <AgentAvatar agent={a.agent} size="lg" />
              {agentName(a.agent)} working · since {ago(a.since)} ago
            </span>
          ))}
        </div>
      ) : <p className="text-xs text-muted-foreground">No agent on it right now.</p>}
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
        <dt className="text-muted-foreground">Pages</dt>
        <dd className="flex flex-wrap gap-1">{c.pages.length ? c.pages.map((p) => <span key={p} className="rounded-md bg-muted px-1.5 py-0.5 font-mono">{p}</span>) : NOT_MEASURED}</dd>
        <dt className="text-muted-foreground">Selector</dt>
        <dd className="break-all font-mono">{c.selector ?? NOT_MEASURED}</dd>
        <dt className="text-muted-foreground">Type</dt>
        <dd className="break-all font-mono">{c.liveType ?? NOT_MEASURED}</dd>
      </dl>
    </div>
  );
}

function ProdCand({ c, prodUrl, candUrl, onSide }: { c: CardDetail; prodUrl: string | null; candUrl: string | null; onSide: () => void }) {
  const [viewport, setViewport] = useState<"desktop" | "mobile">("desktop");
  const [shot, setShot] = useState<{ state: "idle" } | { state: "taking" } | { state: "ok"; path: string } | { state: "failed"; error: string }>({ state: "idle" });
  const v = verdictOf(c);
  const page = c.pages[0] ?? "/";
  async function capture() {
    if (!prodUrl || !candUrl) return;
    setShot({ state: "taking" });
    const join = (o: string) => { try { return new URL(page, o).href; } catch { return o; } };
    const r = await takeShot({ prod: { url: join(prodUrl), selector: c.selector ?? undefined }, cand: { url: join(candUrl), selector: c.selector ?? undefined }, viewport });
    setShot("error" in r ? { state: "failed", error: r.error } : { state: "ok", path: r.screenshot });
  }
  return (
    <div className="space-y-3">
      <p className="text-sm">
        Verdict:{" "}
        {v ? <b className={v.label === "differs" ? "text-warning" : v.label === "identical" ? "text-success" : ""}>{v.label}</b> : NOT_MEASURED}
        {v?.at && <span className="text-xs text-muted-foreground"> · {ago(v.at)} ago</span>}
      </p>
      <div className="grid gap-2 sm:grid-cols-2">
        <figure>
          <figcaption className="mb-1 text-[11px] text-muted-foreground">prod (captured at discovery)</figcaption>
          {c.hasShot && canShots() ? <img src={componentShotUrl(c.name)} alt={`${c.name} on prod`} className="max-h-48 w-full rounded-md border border-border object-contain" /> : <div className="rounded-md border border-dashed border-border p-4 text-xs">{NOT_MEASURED}</div>}
        </figure>
        <figure>
          <figcaption className="mb-1 text-[11px] text-muted-foreground">both sides now ({viewport})</figcaption>
          {shot.state === "ok" && canShots() ? <img src={shotUrl(shot.path)} alt="both sides" className="max-h-48 w-full rounded-md border border-border object-contain" /> : (
            <div className="rounded-md border border-dashed border-border p-4 text-xs">
              {shot.state === "taking" ? "Taking it…" : shot.state === "failed" ? <span className="text-warning">{shot.error}</span> : NOT_MEASURED}
            </div>
          )}
        </figure>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <select value={viewport} onChange={(e) => setViewport(e.target.value as "desktop" | "mobile")} aria-label="Viewport" className="h-8 rounded-lg border border-input bg-background px-2 text-xs">
          <option value="desktop">desktop</option>
          <option value="mobile">mobile</option>
        </select>
        <Button size="xs" variant="outline" disabled={!prodUrl || !candUrl || shot.state === "taking"} onClick={capture}>Capture both sides</Button>
        <Button size="xs" variant="outline" onClick={onSide}>Open in side by side</Button>
      </div>
    </div>
  );
}

function Wrong({ c }: { c: CardDetail }) {
  const empty = !c.bench.length && !c.related.length && !c.verification;
  if (empty) return <p className="text-sm">{NOT_MEASURED}</p>;
  return (
    <div className="space-y-3 text-sm">
      {c.verification && (
        <p>Last verification <b className={c.verification.verdict === "fail" ? "text-destructive" : ""}>{c.verification.verdict}</b> against {c.verification.against} · {ago(c.verification.at)} ago{c.verification.note ? ` — ${c.verification.note}` : ""}</p>
      )}
      {c.bench.map((b) => (
        <div key={b.file}>
          <div className="mb-1 flex items-center gap-2 text-xs"><Badge variant="outline" className="text-[10px]">{b.viewport}</Badge>{b.clean && !b.deltas.length ? <span className="text-success">no difference measured</span> : <span className="text-warning">{b.deltas.length} geometry difference(s)</span>}</div>
          <ul className="space-y-0.5 font-mono text-xs">
            {b.deltas.slice(0, 12).map((d, i) => (
              <li key={i}><span className="text-muted-foreground">{d.key}</span> {d.prop} {d.prod} → {d.cand}{d.deltaPx !== null ? ` (${d.deltaPx > 0 ? "+" : ""}${d.deltaPx}px)` : ""}</li>
            ))}
            {b.motion.map((m, i) => <li key={`m${i}`}><span className="text-muted-foreground">motion</span> {m.kind}: {m.detail}</li>)}
          </ul>
        </div>
      ))}
      {c.related.length > 0 && (
        <div>
          <div className="mb-1 text-xs text-muted-foreground">Possibly related (matched by name)</div>
          <ul className="space-y-1">
            {c.related.map((r, i) => (
              <li key={`${r.source}-${r.id ?? i}`} className="flex items-start gap-2 text-xs">
                <Badge variant="outline" className="shrink-0 text-[10px]">{r.source}</Badge>
                {r.severity && <span className="shrink-0 text-muted-foreground">{r.severity}</span>}
                <span className="min-w-0">{r.title}</span>
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

const DELIVERY = (r: CardDetail["thread"][number]) =>
  r.relayed === true ? `delivered to ${r.agent ?? "the agent"} (running)` : r.relayed === false ? "waiting for the next agent on this card" : r.task ? "sent to the run as an owner task" : null;

/** Comments and the card's own history, interleaved by time: one conversation, as in Studio. */
function Conversation({ c, onSent }: { c: CardDetail; onSent: () => void }) {
  const [text, setText] = useState("");
  const [asTask, setAsTask] = useState(false);
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState<string | null>(null);
  const rows = useMemo(() => {
    type Row = { ts: string; node: ReactNode };
    const out: Row[] = [];
    for (const r of c.thread) {
      const d = DELIVERY(r);
      out.push({
        ts: r.ts,
        node: (
          <div className="rounded-lg bg-muted/60 p-2.5 text-sm">
            <div className="mb-0.5 flex items-center gap-2 text-[11px] text-muted-foreground"><b className="text-foreground">{r.who}</b>{ago(r.ts)} ago</div>
            <p className="whitespace-pre-wrap">{r.text}</p>
            <p className="mt-1 text-[11px] text-muted-foreground">
              {d ?? "sent"}{r.task ? ` · task ${r.task.id.slice(-6)}: ${r.task.status}` : ""}
            </p>
          </div>
        ),
      });
    }
    for (const t of c.timeline) {
      out.push({
        ts: t.ts,
        node: (
          <div className="flex items-start gap-2 px-1 text-xs text-muted-foreground">
            <span className="mt-1.5 size-1.5 shrink-0 rounded-full bg-border" />
            <span className="min-w-0"><span className="uppercase tracking-wide">{t.kind}</span> {t.text}{t.ok === false ? " (failed)" : t.ok === true ? " (ok)" : ""}{t.by ? ` · ${t.by}` : ""} · {ago(t.ts)} ago</span>
          </div>
        ),
      });
    }
    return out.sort((a, b) => a.ts.localeCompare(b.ts));
  }, [c]);
  async function send() {
    setBusy(true);
    setErr(null);
    const r = await addTask({
      text: text.trim(),
      kind: asTask ? undefined : "comment",
      component: c.name,
      page: c.pages[0],
      selector: c.selector ?? undefined,
    });
    setBusy(false);
    if ("error" in r) return setErr(r.error);
    setText("");
    onSent();
  }
  return (
    <div className="space-y-2">
      {rows.length ? <div className="max-h-[40vh] space-y-2 overflow-auto">{rows.map((r, i) => <div key={i}>{r.node}</div>)}</div> : <p className="text-sm">{NOT_MEASURED}</p>}
      <textarea value={text} onChange={(e) => setText(e.target.value)} aria-label="Comment" placeholder={asTask ? "Ask for a change on this component…" : "Comment on this component…"} className="h-20 w-full resize-none rounded-lg border border-input bg-background p-2 text-sm outline-none focus:ring-2 focus:ring-ring/20" />
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground"><input type="checkbox" checked={asTask} onChange={(e) => setAsTask(e.target.checked)} /> as a task (the run schedules it)</label>
        <Button size="xs" variant="brand" className="ml-auto" disabled={!text.trim() || busy} onClick={send}>{busy ? "Sending…" : asTask ? "Create task" : "Comment"}</Button>
      </div>
      {err && <p className="text-xs text-destructive">{err}</p>}
    </div>
  );
}

export function CardDetailPanel({ name, status, prodUrl, candUrl, onClose, onSide, onChanged }: {
  name: string;
  /** The live status (plan + `status` events); the API's is the plan file's, which can lag. */
  status?: string;
  prodUrl: string | null;
  candUrl: string | null;
  onClose: () => void;
  onSide: (c: CardDetail) => void;
  onChanged: () => void;
}) {
  const [c, setC] = useState<CardDetail | null | "missing">(null);
  const [copied, setCopied] = useState(false);
  const reload = () => void loadCard(name).then((r) => setC(r ?? "missing"));
  useEffect(() => {
    setC(null);
    reload();
    const t = setInterval(reload, 15_000);
    return () => clearInterval(t);
  }, [name]);
  const link = `${location.origin}${location.pathname}#card=${encodeURIComponent(name)}`;
  return (
    <aside className="fixed inset-0 z-40 flex flex-col bg-background md:static md:inset-auto md:z-auto md:w-[460px] md:shrink-0 md:border-l md:border-border" aria-label={`Card ${name}`}>
      <div className="flex items-center gap-2 border-b border-border px-3 py-2">
        <button type="button" onClick={onClose} className="rounded-md px-2 py-1 text-sm text-muted-foreground hover:bg-accent md:hidden">← Back</button>
        <span className="text-sm font-semibold md:flex-1">Card</span>
        <Button size="xs" variant="ghost" className="ml-auto" onClick={() => { void navigator.clipboard?.writeText(link); setCopied(true); setTimeout(() => setCopied(false), 1500); }}>{copied ? "Copied" : "Copy link"}</Button>
        <button type="button" onClick={onClose} className="hidden rounded-md px-2 py-1 text-sm text-muted-foreground hover:bg-accent md:block" aria-label="Close card">✕</button>
      </div>
      <div className="min-h-0 flex-1 space-y-3 overflow-auto p-3">
        {c === null && <p className="text-sm text-muted-foreground">Reading the card…</p>}
        {c === "missing" && <p className="text-sm">No component “{name}” in the plan.</p>}
        {c && c !== "missing" && (
          <>
            <Header c={status ? { ...c, status } : c} />
            {c.questions.length > 0 && (
              <Collapsible title="Waiting on you" right={`${c.questions.length}`}>
                <div className="space-y-3">
                  {c.questions.map((q) => (
                    <div key={q.id} className="text-sm">
                      <p>{q.question}</p>
                      <div className="mt-1.5 flex flex-wrap gap-1.5">
                        {(q.options ?? []).map((o) => <button key={o} type="button" className="rounded-md border border-border px-2 py-1.5 text-left text-xs hover:bg-accent" onClick={async () => { await tool("ANSWER_QUESTION", { id: q.id, answer: o }); reload(); onChanged(); }}>{o}</button>)}
                      </div>
                    </div>
                  ))}
                </div>
              </Collapsible>
            )}
            {c.reference?.designNode?.nodeId && (
              <Collapsible title="Design" right={c.reference.designNode.nodeId}>
                <DesignImage node={c.reference.designNode.nodeId} alt={`${c.name} in the design`} className="max-h-72 w-full rounded-md border border-border object-contain" />
              </Collapsible>
            )}
            <Collapsible title="Prod × cand"><ProdCand c={c} prodUrl={prodUrl} candUrl={candUrl} onSide={() => onSide(c)} /></Collapsible>
            <Collapsible title="What is wrong"><Wrong c={c} /></Collapsible>
            <Collapsible title="Conversation and history" right={`${c.thread.length} comment(s)`}><Conversation c={c} onSent={() => { reload(); onChanged(); }} /></Collapsible>
          </>
        )}
      </div>
    </aside>
  );
}
