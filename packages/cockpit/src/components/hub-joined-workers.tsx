import { Button } from "@ui/components/button.tsx";
/**
 * Other computers working for this migration (#1071, `parity worker join`): each one, what it is doing and for how
 * long, and the buttons that take it out, after its task or now. Drawn only when one is joined: a hub that works alone
 * has nothing to say here. The list lives in the hub's memory, so a host's view (no tool reads it) draws nothing.
 */
import { useState } from "react";
import { type JoinedWorkerView, loadJoinedWorkers, removeJoinedWorker } from "../lib/hub.ts";
import { readOnly } from "../lib/session.ts";
import { S } from "../lib/strings.ts";
import { agentName } from "./agent-avatar.tsx";
import { Elapsed, Section, StatusChip } from "./hub-parts.tsx";
import { usePoll } from "./hub-time.tsx";

const J = S.mig.joined;
const POLL_MS = 10_000;

const doing = (t: JoinedWorkerView["tasks"][number]) =>
  [t.role === "command" ? J.command : agentName(t.role), t.card ?? t.page].filter(Boolean).join(" · ");

export function JoinedWorkers({ admin }: { admin: string }) {
  const [tick, setTick] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const v = usePoll(loadJoinedWorkers, tick, POLL_MS);
  if (!v?.workers.length) return null;
  const remove = async (id: string, when: "after" | "now") => {
    setBusy(`${id}-${when}`);
    const r = await removeJoinedWorker(id, when, admin);
    setBusy(null);
    setError(r.error ? `${J.removeFailed}: ${r.error}` : null);
    setTick((n) => n + 1);
  };
  const may = v.canRemove || (!!admin && !readOnly());
  return (
    <Section title={J.title} right={v.queued > 0 ? J.queued(v.queued) : undefined}>
      <p className="mb-3 text-sm text-muted-foreground">{J.hint}</p>
      <ul className="space-y-3" data-testid="joined-workers">
        {v.workers.map((w) => (
          <li key={w.id} className="rounded-lg border border-border p-3">
            <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
              <b className="min-w-0 truncate">{w.name}</b>
              <span className="text-xs text-muted-foreground">{J.size(w.cpus, w.memoryGB)}</span>
              <span className="text-xs text-muted-foreground">{w.browser ? J.browser : J.noBrowser}</span>
              {w.account && (
                <span className="text-xs text-muted-foreground">{w.account === "own" ? J.ownAccount : J.hubAccount}</span>
              )}
              <span className="ml-auto text-xs text-muted-foreground">
                {J.joinedAgo} <Elapsed since={w.joinedAt} />
              </span>
            </div>
            <ul className="mt-2 space-y-1 text-sm">
              {w.tasks.length === 0 && <li className="text-muted-foreground">{J.waiting}</li>}
              {w.tasks.map((t) => (
                <li key={t.task} className="flex min-w-0 items-center gap-2">
                  <span className="min-w-0 flex-1 truncate">{J.doing(doing(t))}</span>
                  <span className="shrink-0 font-mono text-xs tabular-nums text-muted-foreground">
                    {J.forHow} <Elapsed since={t.since} />
                  </span>
                </li>
              ))}
            </ul>
            {w.limitedUntil && (
              <StatusChip tone="warn" className="mt-2">
                {J.accountLimited(
                  new Date(w.limitedUntil).toLocaleString("pt-BR", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" }),
                )}
              </StatusChip>
            )}
            {w.leaving === "after" && (
              <StatusChip tone="warn" className="mt-2">
                {J.leaving}
              </StatusChip>
            )}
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
