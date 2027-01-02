import { Button } from "@ui/components/button.tsx";
/**
 * The computers that work for this migration (#1071, `parity worker join`): the hub's own and each joined one, what it
 * does and for how long, how many more fit and why, and the buttons that take a joined one out, after its task or now.
 * With none joined, one line says where to add one. The list lives in the hub's memory, so a host's view (no tool
 * reads it) draws nothing.
 */
import { useState } from "react";
import {
  type HeldTask,
  loadCapacity,
  loadJoinedWorkers,
  removeJoinedWorker,
} from "../lib/hub.ts";
import { SETUP_STEPS } from "../lib/home.ts";
import { J, fitText, hasText, lacksText, tasksText } from "../lib/machines-text.ts";
import { readOnly } from "../lib/session.ts";
import { agentName } from "./agent-avatar.tsx";
import { Elapsed, Section, StatusChip } from "./hub-parts.tsx";
import { usePoll } from "./hub-time.tsx";

const POLL_MS = 10_000;
/** A step as the setup's list names it ("gravação da loja atual"); another by its id. */
const stepName = (id: string) => SETUP_STEPS.find((s) => s.id === id)?.label.toLowerCase() ?? id;

const doing = (t: HeldTask) =>
  [t.role === "command" ? J.command : agentName(t.role), t.card ?? t.page].filter(Boolean).join(" · ");

function Tasks({ tasks }: { tasks: HeldTask[] }) {
  if (!tasks.length) return null;
  return (
    <ul className="mt-2 space-y-1 text-sm">
      {tasks.map((t) => (
        <li key={t.task} className="flex min-w-0 items-center gap-2">
          <span className="min-w-0 flex-1 truncate">{J.doing(doing(t))}</span>
          <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
            {J.forHow} <Elapsed since={t.since} />
          </span>
        </li>
      ))}
    </ul>
  );
}

/** What it has, how many it runs of how many it can, and why not more; idle with room, that nothing waits for it. */
function Room({
  m,
  idle,
  why = J.waiting,
}: { m: Parameters<typeof fitText>[0]; idle: boolean; why?: string }) {
  const fit = fitText(m);
  const lacks = lacksText(m);
  return (
    <div className="mt-1 text-xs text-muted-foreground">
      <p>{hasText(m)}</p>
      {lacks && <p className="text-tone-warn" data-testid="lacks">{lacks}</p>}
      <p>
        {[tasksText(m), fit.text, idle && (fit.more ?? 0) > 0 ? why : null]
          .filter(Boolean)
          .join(" · ")}
      </p>
    </div>
  );
}

export function JoinedWorkers({ admin }: { admin: string }) {
  const [tick, setTick] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const v = usePoll(loadJoinedWorkers, tick, POLL_MS);
  const here = usePoll(loadCapacity, tick, POLL_MS);
  if (!v) return null;
  const silent = (here?.others ?? []).filter((m) => m.silent && !v.workers.some((w) => w.name === m.name));
  const add = (
    <a href="/settings#maquinas" className="underline underline-offset-2">
      {J.add}
    </a>
  );
  if (!v.workers.length && !silent.length)
    return (
      <p className="text-sm text-muted-foreground" data-testid="joined-none">
        {J.alone} {add}
      </p>
    );
  const remove = async (id: string, when: "after" | "now") => {
    setBusy(`${id}-${when}`);
    const r = await removeJoinedWorker(id, when, admin);
    setBusy(null);
    setError(r.error ? `${J.removeFailed}: ${r.error}` : null);
    setTick((n) => n + 1);
  };
  const may = v.canRemove || (!!admin && !readOnly());
  const own = v.own ?? [];
  return (
    <Section title={J.title} right={v.queued > 0 ? J.queued(v.queued) : undefined}>
      <p className="mb-3 text-sm text-muted-foreground">
        {J.hint} {add}
      </p>
      <ul className="space-y-3" data-testid="joined-workers">
        {here && (
          <li className="rounded-lg border border-border p-3" data-testid="hub-machine">
            <b className="text-sm">{J.here}</b>
            <Room
              m={here}
              idle={!own.length}
              why={v.hubOnly ? J.hubDoes(v.hubOnly.steps.map(stepName)) : undefined}
            />
            <Tasks tasks={own} />
          </li>
        )}
        {v.workers.map((w) => (
          <li key={w.id} className="rounded-lg border border-border p-3">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <b className="min-w-0 truncate text-sm">{w.name}</b>
              <span className="text-xs text-muted-foreground">{w.browser ? J.browser : J.noBrowser}</span>
              {w.account && (
                <span className="text-xs text-muted-foreground">{w.account === "own" ? J.ownAccount : J.hubAccount}</span>
              )}
              <span className="ml-auto text-xs text-muted-foreground">
                {J.joinedAgo} <Elapsed since={w.joinedAt} />
              </span>
            </div>
            <Room
              m={w}
              idle={!w.tasks.length}
              why={v.hubOnly ? J.hubOnly(v.hubOnly.setup) : undefined}
            />
            <Tasks tasks={w.tasks} />
            {may && w.leaving === null && (
              <div className="mt-2 flex flex-wrap gap-2">
                <Button variant="outline" size="sm" disabled={busy !== null} onClick={() => void remove(w.id, "after")}>
                  {J.removeAfter}
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  title={J.removeNowHint}
                  disabled={busy !== null}
                  onClick={() => void remove(w.id, "now")}
                >
                  {J.removeNow}
                </Button>
              </div>
            )}
          </li>
        ))}
        {silent.map((m) => (
          <li key={m.machine + m.name} className="rounded-lg border border-border p-3">
            <div className="flex flex-wrap items-center gap-2">
              <b className="min-w-0 truncate text-sm">{m.name}</b>
              <StatusChip tone="warn">{fitText(m).text}</StatusChip>
            </div>
          </li>
        ))}
      </ul>
      {!may && <p className="mt-2 text-xs text-muted-foreground">{J.adminOnly}</p>}
      {error && (
        <p role="alert" className="mt-2 text-sm text-tone-bad">
          {error}
        </p>
      )}
    </Section>
  );
}
