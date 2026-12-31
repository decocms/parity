/**
 * A component's card, opened: Studio's task-detail layout (header, collapsible sections, a
 * conversation) over parity's own data. Full screen on a phone, a side panel on a desktop.
 *
 * NOTICE: layout after deco Studio's `apps/web/src/layouts/task-board/task-dialog.tsx` and
 * `task-comments.tsx`; none of Studio's data layer is used. Everything shown comes from
 * `GET /api/card` (src/hub/card.ts); a field with nothing behind it says "not measured yet".
 */
import { type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { Badge } from "@ui/components/badge.tsx";
import { Button } from "@ui/components/button.tsx";
import { AgentAvatar, agentName } from "./agent-avatar.tsx";
import { askCard } from "../lib/ask.ts";
import { AskButton } from "./hub-ask.tsx";
import { PR_CLS, PR_WORD } from "../lib/studio-board.ts";
import { S, statusTone, statusWord } from "../lib/strings.ts";
import { readOnly } from "../lib/session.ts";
import { ReadOnlyNote, Skeleton, StatusChip } from "./hub-parts.tsx";
import { ClientNote } from "./hub-waiting.tsx";
import { DesignImage } from "./design-pane.tsx";
import { type CardDetail, type PrState, type QueueDetail, addTask, ago, canShots, componentShotUrl, contextOnce, loadCard, setComponentStatus, shotUrl, takeShot, tool } from "../lib/hub.ts";
import { COMPONENT_COLUMNS } from "../lib/fold.ts";

const NOT_MEASURED = <span className="text-muted-foreground">{S.card.notMeasured}</span>;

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
        <StatusChip tone={statusTone(c.status)}>{statusWord(c.status)}</StatusChip>
        {c.scope === "global" && <StatusChip tone="neutral">global</StatusChip>}
      </div>
      {c.activeAgents.length > 0 ? (
        <div className="flex flex-wrap gap-2 text-xs">
          {c.activeAgents.map((a) => (
            <span key={`${a.agent}-${a.since}`} className="flex items-center gap-1.5">
              <AgentAvatar agent={a.agent} size="lg" />
              {agentName(a.agent)} {S.card.working(ago(a.since))}
            </span>
          ))}
        </div>
      ) : <p className="text-xs text-muted-foreground">{S.card.noAgent}</p>}
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
        <dt className="text-muted-foreground">Páginas</dt>
        <dd className="flex flex-wrap gap-1">{c.pages.length ? c.pages.map((p) => <span key={p} className="rounded-md bg-muted px-1.5 py-0.5 font-mono">{p}</span>) : NOT_MEASURED}</dd>
        <dt className="text-muted-foreground">Seletor</dt>
        <dd className="break-all font-mono">{c.selector ?? NOT_MEASURED}</dd>
        <dt className="text-muted-foreground">Tipo</dt>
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
        Veredito:{" "}
        {v ? <b className={v.label === "differs" ? "text-tone-warn" : v.label === "identical" ? "text-tone-ok" : ""}>{v.label}</b> : NOT_MEASURED}
        {v?.at && <span className="text-xs text-muted-foreground"> · {ago(v.at)} ago</span>}
      </p>
      <div className="grid gap-2 sm:grid-cols-2">
        <figure>
          <figcaption className="mb-1 text-xs text-muted-foreground">produção (capturada na descoberta)</figcaption>
          {c.hasShot && canShots() ? <img src={componentShotUrl(c.name)} alt={`${c.name} on prod`} className="max-h-48 w-full rounded-md border border-border object-contain" /> : <div className="rounded-md border border-dashed border-border p-4 text-xs">{NOT_MEASURED}</div>}
        </figure>
        <figure>
          <figcaption className="mb-1 text-xs text-muted-foreground">os dois lados agora ({viewport})</figcaption>
          {shot.state === "ok" && canShots() ? <img src={shotUrl(shot.path)} alt="both sides" className="max-h-48 w-full rounded-md border border-border object-contain" /> : (
            <div className="rounded-md border border-dashed border-border p-4 text-xs">
              {shot.state === "taking" ? "Capturando…" : shot.state === "failed" ? <span className="text-tone-warn">{shot.error}</span> : NOT_MEASURED}
            </div>
          )}
        </figure>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <select value={viewport} onChange={(e) => setViewport(e.target.value as "desktop" | "mobile")} aria-label="Viewport" className="h-8 rounded-lg border border-input bg-background px-2 text-xs">
          <option value="desktop">desktop</option>
          <option value="mobile">mobile</option>
        </select>
        <Button size="xs" variant="outline" disabled={!prodUrl || !candUrl || shot.state === "taking" || readOnly()} title={readOnly() ? S.auth.readOnly : undefined} onClick={capture}>Capturar os dois lados</Button>
        <Button size="xs" variant="outline" onClick={onSide}>Abrir lado a lado</Button>
      </div>
    </div>
  );
}

/** Statuses that accept a divergence instead of fixing it: the reason is what keeps it reviewable later. */
const NEEDS_REASON = new Set(["as-is", "upgrade", "vanished"]);

/**
 * The owner's decision on a component (status, as-is / upgrade with the reason). Rendered only when
 * the server says it takes writes (`parity cockpit`); the read-only hub never shows it.
 */
function Decision({ c, onSaved }: { c: CardDetail; onSaved: () => void }) {
  const [status, setStatus] = useState(c.status);
  const [note, setNote] = useState("");
  const [state, setState] = useState<{ s: "idle" | "saving" | "saved" } | { s: "failed"; error: string }>({ s: "idle" });
  const needsReason = NEEDS_REASON.has(status) && !note.trim();
  async function save() {
    setState({ s: "saving" });
    const r = await setComponentStatus(c.name, status, note.trim() || undefined);
    if ("error" in r) return setState({ s: "failed", error: r.error });
    setState({ s: "saved" });
    setNote("");
    onSaved();
  }
  return (
    <div className="space-y-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <select value={status} onChange={(e) => { setStatus(e.target.value); setState({ s: "idle" }); }} aria-label="Status" className="h-8 rounded-lg border border-input bg-background px-2 text-xs">
          {COMPONENT_COLUMNS.map((s) => <option key={s} value={s}>{statusWord(s)}</option>)}
        </select>
        <Button size="xs" disabled={(status === c.status && !note.trim()) || needsReason || state.s === "saving"} onClick={save}>Salvar</Button>
        {state.s === "saved" && <span className="text-xs text-tone-ok">salvo no plano</span>}
        {state.s === "failed" && <span className="text-xs text-tone-bad">{state.error}</span>}
      </div>
      <textarea value={note} onChange={(e) => setNote(e.target.value)} rows={2} placeholder={NEEDS_REASON.has(status) ? "Motivo (obrigatório): por que essa diferença não é um defeito" : "Nota (opcional)"} aria-label="Motivo" className="w-full rounded-lg border border-input bg-background px-2 py-1.5 text-xs" />
      <p className="text-xs text-muted-foreground">Grava em migration-plan.json pelo mesmo caminho de <code>parity plan set-status</code>; o orquestrador lê esse status.</p>
    </div>
  );
}

function Wrong({ c }: { c: CardDetail }) {
  const empty = !c.bench.length && !c.related.length && !c.verification;
  if (empty) return <p className="text-sm">{NOT_MEASURED}</p>;
  return (
    <div className="space-y-3 text-sm">
      {c.verification && (
        <p>Última verificação <b className={c.verification.verdict === "fail" ? "text-tone-bad" : ""}>{c.verification.verdict}</b> against {c.verification.against} · {ago(c.verification.at)} ago{c.verification.note ? ` — ${c.verification.note}` : ""}</p>
      )}
      {c.bench.map((b) => (
        <div key={b.file}>
          <div className="mb-1 flex items-center gap-2 text-xs"><Badge variant="outline" className="text-xs">{b.viewport}</Badge>{b.clean && !b.deltas.length ? <span className="text-tone-ok">nenhuma diferença medida</span> : <span className="text-tone-warn">{b.deltas.length} diferença(s) de geometria</span>}</div>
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
          <div className="mb-1 text-xs text-muted-foreground">Possivelmente relacionados (casados pelo nome)</div>
          <ul className="space-y-1">
            {c.related.map((r, i) => (
              <li key={`${r.source}-${r.id ?? i}`} className="flex items-start gap-2 text-xs">
                <Badge variant="outline" className="shrink-0 text-xs">{r.source}</Badge>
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
            <div className="mb-0.5 flex items-center gap-2 text-xs text-muted-foreground"><b className="text-foreground">{r.who}</b>{ago(r.ts)} atrás</div>
            <p className="whitespace-pre-wrap">{r.text}</p>
            <p className="mt-1 text-xs text-muted-foreground">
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
            <span className="min-w-0"><span className="uppercase tracking-wide">{t.kind}</span> {t.text}{t.ok === false ? " (falhou)" : t.ok === true ? " (ok)" : ""}{t.by ? ` · ${t.by}` : ""} · {ago(t.ts)} atrás</span>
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
      {readOnly() ? <ReadOnlyNote /> : <>
      <textarea value={text} onChange={(e) => setText(e.target.value)} aria-label="Comentário" placeholder={asTask ? "Peça uma mudança neste componente…" : "Comente este componente…"} className="h-20 w-full resize-none rounded-lg border border-input bg-background p-2 text-sm outline-none focus:ring-2 focus:ring-ring/20" />
      <div className="flex flex-wrap items-center gap-2">
        <label className="flex items-center gap-1.5 text-xs text-muted-foreground"><input type="checkbox" checked={asTask} onChange={(e) => setAsTask(e.target.checked)} /> como tarefa (o run agenda)</label>
        <Button size="xs" variant="brand" className="ml-auto" disabled={!text.trim() || busy} onClick={send}>{busy ? "Enviando…" : asTask ? "Criar tarefa" : "Comentar"}</Button>
      </div>
      </>}
      {err && <p className="text-xs text-tone-bad">{err}</p>}
    </div>
  );
}

const dur = (ms?: number) => (ms === undefined ? "—" : ms < 60_000 ? `${Math.round(ms / 1000)}s` : `${Math.round(ms / 60_000)}m`);

function QueueHeader({ c, q, status }: { c: CardDetail; q: QueueDetail; status: string }) {
  return (
    <div className="space-y-2">
      <h2 className="min-w-0 break-words text-base font-semibold">{c.name}</h2>
      <div className="flex flex-wrap items-center gap-1.5">
        {q.id && <StatusChip tone="neutral" className="font-mono">{q.id}</StatusChip>}
        {q.kind && <StatusChip tone="neutral">{q.kind}</StatusChip>}
        {q.severity && <StatusChip tone="neutral">{S.board.priority[({ critical: "urgent", high: "high", medium: "medium", low: "low" } as const)[q.severity as "critical"] ?? "medium"]}</StatusChip>}
        {q.round !== undefined && <StatusChip tone="neutral">rodada {q.round}</StatusChip>}
        <StatusChip tone={statusTone(status)}>{statusWord(status)}</StatusChip>
        {c.pages.map((p) => <span key={p} className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-xs">{p}</span>)}
      </div>
      {c.activeAgents.map((a) => (
        <span key={`${a.agent}-${a.since}`} className="flex items-center gap-1.5 text-xs">
          <AgentAvatar agent={a.agent} size="lg" />
          {agentName(a.agent)} {S.card.working(ago(a.since))}
        </span>
      ))}
    </div>
  );
}

function PrBlock({ pr }: { pr: NonNullable<QueueDetail["pr"]> }) {
  const st: PrState = pr.state;
  const ck = pr.checks;
  return (
    <div className="space-y-2 text-sm">
      <div className="flex flex-wrap items-center gap-2">
        <a href={pr.url} target="_blank" rel="noopener noreferrer" className={`rounded-md border px-1.5 py-0.5 text-xs font-medium ${PR_CLS[st]}`}>PR #{pr.number}</a>
        <span className="text-xs">{PR_WORD[st]}{st === "merged" && pr.mergedAt ? ` · ${ago(pr.mergedAt)} atrás` : ""}</span>
        {pr.mergeSha && <span className="font-mono text-xs text-muted-foreground">{pr.mergeSha.slice(0, 7)}</span>}
      </div>
      {pr.title && <p>{pr.title}</p>}
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs">
        <dt className="text-muted-foreground">Diff</dt>
        <dd>{pr.additions === undefined ? NOT_MEASURED : <><span className="text-tone-ok">+{pr.additions}</span> <span className="text-tone-bad">−{pr.deletions ?? 0}</span> · {pr.files ?? "?"} file(s)</>}</dd>
        <dt className="text-muted-foreground">CI</dt>
        <dd>{ck ? `${ck.pass} passing${ck.fail ? `, ${ck.fail} failing` : ""}${ck.pending ? `, ${ck.pending} pending` : ""}` : NOT_MEASURED}</dd>
        {pr.gates.map((g, i) => (
          <div key={i} className="contents">
            <dt className="text-muted-foreground">Gates{pr.gates.length > 1 ? ` ${i + 1}` : ""}</dt>
            <dd>
              reviewer {g.reviewer ?? "—"} · qa {g.qa ?? "—"} · security {g.security ?? "—"}{g.cycles ? ` · ${g.cycles} cycle(s)` : ""}
              {g.steps && Object.keys(g.steps).length > 0 && <span className="block text-muted-foreground">{Object.entries(g.steps).map(([k, v]) => `${k}: ${v}`).join(" · ")}</span>}
            </dd>
          </div>
        ))}
        {!pr.gates.length && <><dt className="text-muted-foreground">Gates</dt><dd>{NOT_MEASURED}</dd></>}
      </dl>
    </div>
  );
}

/** A queue card is a unit of work, not a page region: PR, problem, what was done, route, runs. */
function QueueBody({ c, q, prodUrl, candUrl, onSide, reload, onChanged }: { c: CardDetail; q: QueueDetail; prodUrl: string | null; candUrl: string | null; onSide: () => void; reload: () => void; onChanged: () => void }) {
  return (
    <>
      <Collapsible title="Pull request">{q.pr ? (q.prs && q.prs.length > 1 ? q.prs.map((p) => <PrBlock key={p.number} pr={p} />) : <PrBlock pr={q.pr} />) : <p className="text-sm text-muted-foreground">Nenhum PR neste card.</p>}</Collapsible>
      <Collapsible title="O problema">
        <div className="space-y-2 text-sm">
          {q.problem.body ? <p className="whitespace-pre-wrap">{q.problem.body}</p> : NOT_MEASURED}
          {q.problem.source && <p className="text-xs text-muted-foreground">Origem: {q.problem.source}</p>}
          {q.problem.files.length > 0 && <div className="flex flex-wrap gap-1">{q.problem.files.map((f) => <span key={f} className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-xs">{f}</span>)}</div>}
        </div>
      </Collapsible>
      <Collapsible title="O que foi feito">
        <div className="space-y-2 text-sm">
          {q.done.commits.map((k, i) => <p key={i} className="text-xs"><span className="font-mono text-muted-foreground">{k.sha?.slice(0, 7) ?? "commit"}</span> {k.message}</p>)}
          {q.done.notes.map((n, i) => <p key={`n${i}`} className="rounded-lg bg-muted/60 p-2 text-xs"><b>{agentName(n.agent)}</b>{n.ok === false ? " (falhou)" : ""}: {n.note}</p>)}
          {q.done.deferred.map((d, i) => <p key={`d${i}`} className="text-xs text-tone-warn">Adiado: {d}</p>)}
          {!q.done.commits.length && !q.done.notes.length && !q.done.deferred.length && <p>{NOT_MEASURED}</p>}
        </div>
      </Collapsible>
      <Collapsible title="Rota" right={q.route.check ? `verificação: ${q.route.check.verdict}` : undefined}>
        {q.route.steps.length ? (
          <ol className="space-y-1 text-xs">
            {q.route.steps.map((s, i) => (
              <li key={i} className="flex items-start gap-2"><span className={s.ran ? "text-tone-ok" : "text-muted-foreground"}>{s.ran ? "✓" : "○"}</span><span><b>{s.step}</b>{s.agent ? ` · ${s.agent}` : ""}{s.reason ? <span className="text-muted-foreground"> — {s.reason}</span> : null}</span></li>
            ))}
          </ol>
        ) : <p className="text-sm">{NOT_MEASURED}</p>}
        {q.route.reason && <p className="mt-2 text-xs text-muted-foreground">{q.route.reason}</p>}
        {q.route.check && q.route.check.missing.length > 0 && <p className="mt-1 text-xs text-tone-warn">Faltou: {q.route.check.missing.join(", ")}</p>}
      </Collapsible>
      <Collapsible title="Agentes" right={`${q.runs.length} execução(ões)`}>
        {q.runs.length ? (
          <ul className="space-y-1 text-xs">
            {q.runs.map((r, i) => (
              <li key={i} className="flex items-center gap-2"><AgentAvatar agent={r.agent} size="sm" />{agentName(r.agent)}<span className="text-muted-foreground">{dur(r.durationMs)}{r.lastRequestTokens ? ` · ${r.lastRequestTokens.toLocaleString()} tok (última requisição)` : ""}{r.ok === false ? " · falhou" : ""} · {ago(r.ts)} atrás</span></li>
            ))}
          </ul>
        ) : <p className="text-sm">{NOT_MEASURED}</p>}
      </Collapsible>
      {q.visual && <Collapsible title="Produção × candidata"><ProdCand c={c} prodUrl={prodUrl} candUrl={candUrl} onSide={onSide} /></Collapsible>}
      <Collapsible title="Conversa e histórico" right={`${c.thread.length} comentário(s)`}><Conversation c={c} onSent={() => { reload(); onChanged(); }} /></Collapsible>
    </>
  );
}

const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]), textarea:not([disabled]), select:not([disabled]), [tabindex]:not([tabindex="-1"])';
const focusables = (root: HTMLElement) => [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.offsetParent !== null || el === document.activeElement);
/** A text field holding something: Escape there belongs to the person typing, not to the drawer. */
const typingDraft = (t: EventTarget | null) => (t instanceof HTMLInputElement || t instanceof HTMLTextAreaElement) && t.value.trim() !== "";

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
  const [writes, setWrites] = useState(false);
  useEffect(() => void contextOnce().then((x) => setWrites(x?.writes === true)), []);
  useEffect(() => {
    setC(null);
    reload();
    const t = setInterval(reload, 15_000);
    return () => clearInterval(t);
  }, [name]);
  // `?v=board`: the card drawer only exists on the board, and without it the link opened the overview.
  const link = `${location.origin}${location.pathname}?v=board#card=${encodeURIComponent(name)}`;
  const ref = useRef<HTMLElement | null>(null);
  // A modal drawer: focus moves in, Escape and a tap on the scrim close it.
  // `onClose` is a new closure every render: held in a ref so the effect (and the focus move) runs once per open.
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    const opener = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    const key = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        // Escape while typing a comment must not throw the draft away: only an empty field lets it through.
        if (typingDraft(e.target)) return;
        return closeRef.current();
      }
      if (e.key !== "Tab" || !ref.current) return;
      const f = focusables(ref.current);
      if (!f.length) return e.preventDefault();
      const first = f[0]!;
      const last = f[f.length - 1]!;
      const at = document.activeElement;
      if (e.shiftKey && (at === first || at === ref.current)) { e.preventDefault(); last.focus(); }
      else if (!e.shiftKey && (at === last || !ref.current.contains(at))) { e.preventDefault(); first.focus(); }
    };
    window.addEventListener("keydown", key);
    return () => {
      window.removeEventListener("keydown", key);
      // The drawer is modal: closing hands focus back to the card that opened it.
      if (opener?.isConnected) opener.focus();
    };
  }, []);
  return (
    <>
    <div className="fixed inset-0 z-40 bg-black/50 md:bg-black/25" onClick={onClose} aria-hidden />
    {/* Phone: a bottom sheet. Desktop: a right drawer under the header, over the board (the lanes are not squeezed). */}
    <aside
      ref={ref}
      tabIndex={-1}
      role="dialog"
      aria-modal="true"
      className="fixed inset-x-0 bottom-0 z-50 flex max-h-[88dvh] flex-col rounded-t-2xl border-t border-border bg-background shadow-2xl outline-none md:inset-y-0 md:top-12 md:right-0 md:left-auto md:max-h-none md:w-[480px] md:rounded-none md:border-t-0 md:border-l"
      aria-label={S.card.aria(name)}
    >
      <div aria-hidden className="mx-auto mt-2 h-1 w-10 rounded-full bg-border md:hidden" />
      <div className="flex items-center gap-2 border-b border-border px-3 py-2">
        <span className="text-sm font-semibold">{S.card.title}</span>
        <Button size="sm" variant="ghost" data-tap className="ml-auto" onClick={() => { void navigator.clipboard?.writeText(link); setCopied(true); setTimeout(() => setCopied(false), 1500); }}>{copied ? S.card.copied : S.card.copy}</Button>
        <button type="button" onClick={onClose} className="grid size-11 place-items-center rounded-md text-muted-foreground hover:bg-accent md:size-8" aria-label={S.card.close}>✕</button>
      </div>
      <div className="min-h-0 flex-1 space-y-3 overflow-auto p-3">
        {c === null && <div aria-busy className="space-y-2"><Skeleton className="h-8" /><Skeleton className="h-24" /><Skeleton className="h-24" /></div>}
        {c === "missing" && <p className="text-sm">{S.card.missing(name)}</p>}
        {c && c !== "missing" && (
          <>
            {c.queue ? <QueueHeader c={c} q={c.queue} status={status ?? c.status} /> : <Header c={status ? { ...c, status } : c} />}
            <AskButton id={`card:${c.name}`} text={() => askCard({ ...c, status: status ?? c.status }, verdictOf(c)?.label)} />
            {c.queue && <QueueBody c={c} q={c.queue} prodUrl={prodUrl} candUrl={candUrl} onSide={() => onSide(c)} reload={reload} onChanged={onChanged} />}
            {!c.queue && c.questions.length > 0 && (
              <Collapsible title="Esperando você" right={`${c.questions.length}`}>
                <div className="space-y-3">
                  {c.questions.map((q) => (
                    <div key={q.id} className="text-sm">
                      <p>{q.question}</p>
                      <ClientNote q={q} />
                      <div className="mt-1.5 flex flex-wrap gap-1.5">
                        {(q.options ?? []).map((o) => <button key={o} type="button" disabled={readOnly()} className="rounded-md border border-border px-2 py-1.5 text-left text-xs hover:bg-accent disabled:opacity-50" onClick={async () => { await tool("ANSWER_QUESTION", { id: q.id, answer: o }); reload(); onChanged(); }}>{o}</button>)}
                      </div>
                    </div>
                  ))}
                  {readOnly() && <ReadOnlyNote />}
                </div>
              </Collapsible>
            )}
            {!c.queue && c.reference?.designNode?.nodeId && (
              <Collapsible title="Design" right={c.reference.designNode.nodeId}>
                <DesignImage node={c.reference.designNode.nodeId} alt={`${c.name} in the design`} className="max-h-72 w-full rounded-md border border-border object-contain" />
              </Collapsible>
            )}
            {!c.queue && (
              <>
                <Collapsible title="Produção × candidata"><ProdCand c={c} prodUrl={prodUrl} candUrl={candUrl} onSide={() => onSide(c)} /></Collapsible>
                <Collapsible title="O que está errado"><Wrong c={c} /></Collapsible>
                {writes && <Collapsible title="Decisão" right="status · as-is · upgrade"><Decision key={c.status} c={c} onSaved={() => { reload(); onChanged(); }} /></Collapsible>}
                <Collapsible title="Conversa e histórico" right={`${c.thread.length} comentário(s)`}><Conversation c={c} onSent={() => { reload(); onChanged(); }} /></Collapsible>
              </>
            )}
          </>
        )}
      </div>
    </aside>
    </>
  );
}
