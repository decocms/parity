import { useEffect, useState } from "react";
import { Badge } from "@ui/components/badge.tsx";
import { type MigrationCard, ago, loadMigrations, pendingTasks } from "../lib/hub.ts";
import { Empty, StatusDot } from "./hub-parts.tsx";

const TONE: Record<string, { label: string; cls: string; dot: string }> = {
  running: { label: "RUNNING", cls: "border-border", dot: "bg-success" },
  waiting: { label: "WAITING", cls: "border-border", dot: "bg-muted-foreground" },
  paused: { label: "PAUSED", cls: "border-warning/50", dot: "bg-warning" },
  stopped: { label: "STOPPED", cls: "border-destructive/60 bg-destructive/5", dot: "bg-destructive" },
  "no-events": { label: "NO EVENTS", cls: "border-border", dot: "bg-muted-foreground" },
};
const SEG: Record<string, string> = {
  done: "bg-success",
  current: "bg-brand",
  skipped: "bg-muted-foreground/30",
  upcoming: "bg-border",
};

/** The whole migration in one thin line: where in the phase list the run is. */
function MiniStepper({ phases }: { phases: MigrationCard["phases"] }) {
  if (!phases.length) return null;
  const cur = phases.find((p) => p.state === "current");
  return (
    <div>
      <div className="flex gap-0.5" role="img" aria-label={`phase ${cur?.label ?? "unknown"}`}>
        {phases.map((p) => <span key={p.id} title={p.label} className={`h-1.5 flex-1 rounded-full ${SEG[p.state]}`} />)}
      </div>
    </div>
  );
}

function Card({ m, onPick }: { m: MigrationCard; onPick?: (id: string) => void }) {
  const st = m.runState?.status ?? "no-events";
  const tone = TONE[st] ?? TONE["no-events"]!;
  const sc = m.scores.map((s) => s.score).filter((n): n is number => typeof n === "number");
  const delta = sc.length > 1 ? sc[sc.length - 1]! - sc[sc.length - 2]! : null;
  const q = m.counts?.openQuestions ?? 0;
  const t = pendingTasks(m.counts?.tasks);
  const b = m.state?.budget;
  return (
    <a href={`/m/${m.id}/`} onClick={onPick ? (e) => { e.preventDefault(); onPick(m.id); } : undefined} className={`block rounded-xl border bg-card p-3 transition-colors hover:bg-accent/40 ${m.reachable ? tone.cls : "border-dashed border-border opacity-70"}`}>
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-sm font-semibold">{m.name}</span>
        {m.kind === "remote" && <Badge variant="outline" className="text-[9px]">remote</Badge>}
      </div>
      <div className="truncate font-mono text-[11px] text-muted-foreground">{m.site ?? m.id}</div>
      {m.reachable ? (
        <>
          <div className="mt-2 flex items-center gap-1.5">
            <StatusDot status={st} active={m.agents > 0} size="size-2" />
            <span className="text-xs font-bold tracking-wide">{tone.label}</span>
            <span className="ml-auto text-[11px] text-muted-foreground">{ago(m.runState?.lastEventAt)} ago</span>
          </div>
          {m.runState?.reason && <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{m.runState.reason}</p>}
          <div className="mt-2"><MiniStepper phases={m.phases} /></div>
          <div className="mt-2 flex items-end gap-3">
            <div className="text-xs">
              <span className="font-semibold">{m.state?.phase ?? "—"}</span>
              <span className="text-muted-foreground"> · round {m.state?.round ?? "—"}{b?.fixRounds ? ` · ${b.used ?? 0}/${b.fixRounds}` : ""}</span>
            </div>
            <div className="ml-auto flex items-baseline gap-1.5">
              <span className="font-mono text-xl">{sc.length ? sc[sc.length - 1] : "—"}</span>
              {delta !== null && <span className={`font-mono text-xs ${delta >= 0 ? "text-success" : "text-destructive"}`}>{delta >= 0 ? "+" : ""}{delta}</span>}
            </div>
          </div>
          {(q > 0 || t > 0 || m.agents > 0) && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {q > 0 && <Badge variant="warning" className="text-[10px]">{q} question{q > 1 ? "s" : ""} for you</Badge>}
              {t > 0 && <Badge variant="outline" className="text-[10px]">{t} owner task{t > 1 ? "s" : ""} open</Badge>}
              {m.agents > 0 && <Badge variant="outline" className="text-[10px]">{m.agents} agent{m.agents > 1 ? "s" : ""} working</Badge>}
            </div>
          )}
        </>
      ) : (
        <p className="mt-2 text-xs text-warning">Unreachable — the hub or machine behind it did not answer.</p>
      )}
    </a>
  );
}

/** Home when the hub serves several migrations: urgent first (the server sorts), one tap into the run. */
export function HomeScreen({ initial, onPick }: { initial: MigrationCard[]; onPick?: (id: string) => void }) {
  const [list, setList] = useState(initial);
  useEffect(() => {
    const t = setInterval(() => void loadMigrations().then((l) => l && setList(l)), 10_000);
    return () => clearInterval(t);
  }, []);
  return (
    <div className="min-h-dvh bg-background text-foreground">
      <header className="flex h-12 items-center gap-2 border-b border-border px-3 sm:px-4">
        <div className="size-5 rounded-md bg-brand" />
        <span className="font-semibold tracking-tight">parity</span>
        <span className="ml-2 text-xs text-muted-foreground">{list.length} migrations</span>
        <a href="/new" className="ml-auto rounded-lg bg-brand px-3 py-1.5 text-xs font-semibold text-brand-foreground">+ New migration</a>
      </header>
      <div className="mx-auto w-full max-w-6xl p-3 sm:p-4">
      {list.length ? (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">{list.map((m) => <div key={m.id} className="anim-in"><Card m={m} onPick={onPick} /></div>)}</div>
      ) : (
        <Empty>No migration configured.</Empty>
      )}
      </div>
    </div>
  );
}
