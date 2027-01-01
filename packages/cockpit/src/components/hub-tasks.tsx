import { Badge } from "@ui/components/badge.tsx";
import { useContext, useState } from "react";
import { Button } from "@ui/components/button.tsx";
import { type HubOverview, type LibComponent, type OwnerTask, addTask, ago, canShots, shotUrl } from "../lib/hub.ts";
import { CardsList } from "./hub-loop.tsx";
import { readOnly } from "../lib/session.ts";
import { EmptyNote, ReadOnlyNote, Section } from "./hub-parts.tsx";

/** received → queued / deferred(reason) → in-progress → done(PR). `sent` is only what the hub knows: nobody acknowledged it yet. */
const FLOW = ["sent", "received", "queued", "in-progress", "done"] as const;
const VARIANT: Record<string, "success" | "warning" | "outline" | "destructive"> = {
  done: "success",
  deferred: "warning",
  dropped: "destructive",
  "in-progress": "warning",
};

function Timeline({ status }: { status: string }) {
  const at = FLOW.indexOf(status as (typeof FLOW)[number]);
  return (
    <ol className="flex items-center gap-1 text-xs text-muted-foreground" aria-label={`status ${status}`}>
      {FLOW.map((s, i) => (
        <li key={s} className={`flex items-center gap-1 ${at >= 0 && i <= at ? "text-foreground" : ""}`}>
          <span className={`size-1.5 rounded-full ${at >= 0 && i <= at ? "bg-success" : "bg-border"}`} />
          {s}
          {i < FLOW.length - 1 && <span className="opacity-30">›</span>}
        </li>
      ))}
      {at < 0 && <li className="ml-1 font-semibold text-foreground">{status}</li>}
    </ol>
  );
}

function NewTask({ library, pages, onCreated }: { library: LibComponent[]; pages: string[]; onCreated: () => void }) {
  const [text, setText] = useState("");
  const [component, setComponent] = useState("");
  const [page, setPage] = useState("");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");
  const send = async () => {
    setBusy(true);
    setErr("");
    const r = await addTask({ text: text.trim(), component: component || undefined, page: page || undefined });
    setBusy(false);
    if ("error" in r) return setErr(r.error);
    setText("");
    onCreated();
  };
  const ctl = "h-8 min-w-0 rounded-lg border border-input bg-background px-2 text-xs";
  return (
    <div className="space-y-2">
      <textarea value={text} onChange={(e) => setText(e.target.value)} placeholder="O que deve mudar? Fica registrada nesta migração." aria-label="Texto da tarefa" className="h-20 w-full resize-none rounded-lg border border-input bg-background p-2 text-sm outline-none focus:ring-2 focus:ring-ring/20" />
      <div className="flex flex-wrap items-center gap-2">
        <select value={component} onChange={(e) => setComponent(e.target.value)} aria-label="Componente (opcional)" className={`${ctl} max-w-56`}>
          <option value="">Componente (opcional)</option>
          {library.map((c) => <option key={c.name} value={c.name}>{c.name}</option>)}
        </select>
        <select value={page} onChange={(e) => setPage(e.target.value)} aria-label="Página (opcional)" className={`${ctl} max-w-56`}>
          <option value="">Página (opcional)</option>
          {pages.map((p) => <option key={p} value={p}>{p}</option>)}
        </select>
        <Button variant="brand" size="sm" disabled={!text.trim() || busy} onClick={() => void send()}>{busy ? "Enviando…" : "Criar tarefa"}</Button>
        {err && <span className="text-xs text-tone-bad">{err}</span>}
      </div>
    </div>
  );
}

/** Owner tasks on top; below, what the agents are working on now, so the screen is never blank. */
export function TasksScreen({ tasks, hub, library, pages, onCreated }: { tasks: OwnerTask[]; hub: HubOverview | null; library: LibComponent[]; pages: string[]; onCreated: () => void }) {
  const notes = useContext(EmptyNote);
  const cur = hub?.loop?.current;
  const round = hub?.loop?.rounds.find((r) => r.round === cur?.round);
  const open = (round?.cards ?? []).filter((c) => c.status !== "done" && c.status !== "deferred");
  return (
    <div className="mx-auto grid w-full max-w-6xl gap-4 p-3 sm:p-4 lg:grid-cols-2 lg:items-start">
      <div className="space-y-4">
        <Section title="Suas tarefas">
          {readOnly() ? <ReadOnlyNote /> : <NewTask library={library} pages={pages} onCreated={onCreated} />}
        </Section>
        {tasks.length > 0 ? (
          <ul className="space-y-2">
            {tasks.map((t) => (
              <li key={t.id} className="rounded-xl border border-border bg-card p-3">
                <div className="flex flex-wrap items-center gap-1.5">
                  <Badge variant={VARIANT[t.status] ?? "outline"} className="text-xs">{t.status}</Badge>
                  {t.component && <Badge variant="outline" className="font-mono text-xs">{t.component}</Badge>}
                  {t.page && <span className="font-mono text-xs text-muted-foreground">{t.page}</span>}
                  {t.pr && <Badge variant="success" className="text-xs">PR #{t.pr}</Badge>}
                  <span className="ml-auto text-xs text-muted-foreground">{ago(t.ts)} ago · {t.via}</span>
                </div>
                <p className="mt-1.5 text-sm">{t.text}</p>
                {t.reason && <p className="mt-0.5 text-xs text-muted-foreground">{t.status}: {t.reason}{t.round ? ` (rodada ${t.round})` : ""}</p>}
                {t.selector && <p className="mt-0.5 truncate font-mono text-xs text-muted-foreground" title={t.selector}>{t.side} · {t.viewport} · {t.selector}</p>}
                {t.screenshot && canShots() && <a href={shotUrl(t.screenshot)} target="_blank" rel="noreferrer"><img src={shotUrl(t.screenshot)} alt="" className="mt-2 max-h-28 rounded-md border border-border" /></a>}
                <div className="mt-2"><Timeline status={t.status} /></div>
              </li>
            ))}
          </ul>
        ) : (
          notes.tasks ?? <p className="px-1 text-sm text-muted-foreground">Nenhuma tarefa sua ainda.</p>
        )}
      </div>
      <Section title="O que os agentes estão fazendo" right={cur ? `rodada ${cur.round}` : undefined}>
        {hub?.agents.length ? (
          <ul className="mb-3 space-y-1 text-sm">
            {hub.agents.map((a) => <li key={a.startedAt + a.agent} className="flex gap-2"><span className="font-mono text-xs text-muted-foreground">{a.agent.replace(/^parity:/, "")}</span><span className="min-w-0 truncate" title={a.task}>{a.task}</span></li>)}
          </ul>
        ) : null}
        {open.length ? <div className="text-xs"><CardsList cards={open} round={cur?.round ?? 0} /></div> : (hub && notes.openCards) || <p className="py-4 text-center text-sm text-muted-foreground">{hub ? "Nenhum card aberto nesta rodada." : "Lendo o run…"}</p>}
      </Section>
    </div>
  );
}
