import { useEffect, useState } from "react";
import { Badge } from "@ui/components/badge.tsx";
import { type MigrationCard, ago, loadArchivedCount, loadMigrations, pendingTasks } from "../lib/hub.ts";
import { PageScoreList } from "./hub-page-scores.tsx";
import { Empty, StatusChip, StatusDot } from "./hub-parts.tsx";
import { MachineChips } from "./hub-machine.tsx";
import { RUN_TONE, S } from "../lib/strings.ts";
import { cardWords, isArchived } from "../lib/migrations.ts";
import { mayOperate } from "../lib/session.ts";
import { scoreOf } from "../lib/verdict.ts";

const TONE: Record<string, { label: string; cls: string; dot: string }> = {
  running: { label: S.status.running!, cls: "border-border", dot: "bg-success" },
  waiting: { label: S.status.waiting!, cls: "border-border", dot: "bg-muted-foreground" },
  paused: { label: S.status.paused!, cls: "border-warning/50", dot: "bg-warning" },
  stopped: { label: S.status.stopped!, cls: "border-destructive/60 bg-destructive/5", dot: "bg-destructive" },
  "no-events": { label: S.status["no-events"]!, cls: "border-border", dot: "bg-muted-foreground" },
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
  const q = m.counts?.openQuestions ?? 0;
  const w = cardWords(m);
  const st = w.status;
  const tone = w.waitingYou ? { ...TONE.paused!, label: S.home.waitingYou } : (TONE[st] ?? TONE["no-events"]!);
  const rec = scoreOf(m, m.scores.map((s) => s.score).filter((n): n is number => typeof n === "number"));
  const t = pendingTasks(m.counts?.tasks);
  return (
    <a href={`/m/${m.id}/`} onClick={onPick ? (e) => { e.preventDefault(); onPick(m.id); } : undefined} className={`block rounded-xl border bg-card p-3 transition-colors hover:bg-accent/40 ${m.reachable ? tone.cls : "border-dashed border-border opacity-70"}`}>
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 truncate text-sm font-semibold">{m.name}</span>
        {isArchived(m) && <StatusChip tone="neutral">{S.archived}</StatusChip>}
        {m.kind === "remote" && <Badge variant="outline" className="text-xs">remote</Badge>}
      </div>
      <div className="truncate font-mono text-xs text-muted-foreground">{m.site ?? m.id}</div>
      {m.reachable ? (
        <>
          <div className="mt-2 flex items-center gap-1.5">
            <StatusChip tone={RUN_TONE[st] ?? "neutral"} dot={<StatusDot status={st} active={q === 0 && m.agents > 0} size="size-1.5" />}>{tone.label}</StatusChip>
            <span className="ml-auto text-xs text-muted-foreground">{S.home.ago(ago(m.runState?.lastEventAt))}</span>
          </div>
          {w.reason && <p className="mt-0.5 line-clamp-2 text-xs text-muted-foreground">{w.reason}</p>}
          <div className="mt-2"><MiniStepper phases={m.phases} /></div>
          <div className="mt-2 flex items-end gap-3">
            <div className="text-xs">
              <span className="font-semibold">{w.phase}</span>
              {w.round && <span className="text-muted-foreground"> · {w.round}</span>}
            </div>
            <div className="ml-auto flex items-baseline gap-1.5">
              {(rec || !m.pageScores?.length) && <span className="font-mono text-xl" title={rec?.runId ? S.verdict.scoreRun(rec.runId, rec.declared === true) : undefined}>{rec ? rec.value : "—"}</span>}
              {rec?.delta != null && <span className={`font-mono text-xs ${rec.delta >= 0 ? "text-tone-ok" : "text-tone-bad"}`}>{rec.delta >= 0 ? "+" : ""}{rec.delta}</span>}
            </div>
          </div>
          {!rec && !!m.pageScores?.length && <PageScoreList rows={m.pageScores} />}
          {(q > 0 || t > 0 || m.agents > 0) && (
            <div className="mt-2 flex flex-wrap gap-1.5">
              {q > 0 && <Badge variant="warning" className="text-xs">{S.home.questions(q)}</Badge>}
              {t > 0 && <Badge variant="outline" className="text-xs">{S.home.tasks(t)}</Badge>}
              {m.agents > 0 && <Badge variant="outline" className="text-xs">{S.home.agents(m.agents)}</Badge>}
            </div>
          )}
        </>
      ) : (
        <p className="mt-2 text-xs text-tone-warn">{S.home.unreachable}</p>
      )}
    </a>
  );
}

/** Home when the hub serves several migrations: urgent first (the server sorts), one tap into the run. */
export function HomeScreen({ initial, onPick }: { initial: MigrationCard[]; onPick?: (id: string) => void }) {
  const [list, setList] = useState(initial);
  // Archived runs are off the list, not gone: say how many, and one click lists them (and `?archived=1` keeps it).
  const [withArchived, setWithArchived] = useState(() => new URLSearchParams(location.search).get("archived") === "1");
  const [nArchived, setNArchived] = useState<number | null>(null);
  const toggleArchived = () => {
    const next = !withArchived;
    const u = new URL(location.href);
    if (next) u.searchParams.set("archived", "1");
    else u.searchParams.delete("archived");
    history.replaceState(null, "", u);
    setWithArchived(next);
  };
  // Archived runs sink to the end; the server's urgent-first order holds inside each half.
  const sorted = [...list].sort((a, b) => Number(isArchived(a)) - Number(isArchived(b)));
  useEffect(() => {
    const load = () => {
      void loadMigrations(withArchived).then((l) => l && setList(l));
      void loadArchivedCount().then(setNArchived);
    };
    load();
    const t = setInterval(load, 10_000);
    return () => clearInterval(t);
  }, [withArchived]);
  return (
    <div className="min-h-dvh bg-background text-foreground">
      <header className="flex min-h-12 flex-wrap items-center gap-2 border-b border-border px-3 py-1.5 sm:h-12 sm:flex-nowrap sm:px-4 sm:py-0">
        <div className="size-5 rounded-md bg-brand" />
        <span className="font-semibold tracking-tight">parity</span>
        <span className="ml-2 text-xs text-muted-foreground">{S.home.migrations(list.length)}</span>
        <div className="ml-auto"><MachineChips /></div>
        <a href="/settings" className="rounded-lg border border-border px-3 py-1.5 text-xs font-semibold">{S.header.settings}</a>
        {mayOperate() && <a href="/chat" className="rounded-lg border border-border px-3 py-1.5 text-xs font-semibold">{S.chat.link}</a>}
        {mayOperate() && <a href="/new" className="rounded-lg bg-brand px-3 py-1.5 text-xs font-semibold text-brand-foreground">{S.home.newRun}</a>}
      </header>
      <div className="mx-auto w-full max-w-6xl p-3 sm:p-4">
      {(nArchived ?? 0) > 0 && (
        <p className="mb-3 text-xs text-muted-foreground">
          {(withArchived ? S.home.archivedShown : S.home.archivedHidden)(nArchived as number)}{" "}
          <button type="button" className="underline hover:text-foreground" onClick={toggleArchived}>{withArchived ? S.home.hideArchived : S.home.showArchived}</button>
        </p>
      )}
      {list.length ? (
        <div className="grid gap-3 sm:grid-cols-2 xl:grid-cols-3">{sorted.map((m) => <div key={m.id} className="anim-in"><Card m={m} onPick={onPick} /></div>)}</div>
      ) : (
        <Empty>{S.home.none}</Empty>
      )}
      </div>
    </div>
  );
}
