/**
 * Under a session's header, in words: what the migration is doing now (its own entry, in a run the hub drives), or
 * what an agent did and how long it took. Web only, like the rest of the Sessões kit (hub-session-ask.tsx).
 */
import { type SetupStep, setupSteps } from "../lib/home.ts";
import type { HubEvent, SessionsView } from "../lib/hub.ts";
import { LEAD } from "../lib/session-words.ts";

type Entry = SessionsView["groups"][number]["entries"][number];

const TONE: Record<SetupStep["state"], string> = {
  done: "text-tone-ok",
  running: "text-tone-ok",
  failed: "text-tone-bad",
  waiting: "text-tone-warn",
  stopped: "text-tone-warn",
  pending: "text-muted-foreground",
  unknown: "text-muted-foreground",
};

/**
 * The migration itself: its loop is the hub's code, so there is no conversation to read, and "o orquestrador ainda
 * não despachou nenhum agente" was false while an agent had already run. What it shows instead is the overview's own
 * list of setup steps (`setupSteps`), from this entry's events, with the one it is on first.
 */
function Migration({ e }: { e: Entry }) {
  const steps = setupSteps(e.timeline as unknown as HubEvent[], e.state === "running");
  const seen = steps.filter((s) => s.state !== "pending" && s.state !== "unknown");
  const now = steps.find((s) => s.state === "running" || s.state === "waiting") ?? null;
  const last = seen.at(-1) ?? null;
  return (
    <section className="mt-3 rounded-lg border border-border p-3 text-sm" data-testid="loop-lead">
      <p className="font-medium">
        {now
          ? LEAD.now(now.label)
          : last
            ? LEAD.last(last.label, LEAD.state[last.state])
            : LEAD.notYet}
      </p>
      <p className="mt-1 text-xs text-muted-foreground">{LEAD.loopNote}</p>
      {seen.length > 0 && (
        <ol className="mt-2 space-y-0.5 text-xs">
          {seen.map((s) => (
            <li key={s.id} className="flex gap-2">
              <span className="min-w-0 flex-1 truncate">{s.label}</span>
              <span className={TONE[s.state]}>{LEAD.state[s.state]}</span>
            </li>
          ))}
        </ol>
      )}
    </section>
  );
}

export function SessionLead({ e }: { e: Entry }) {
  if (e.loop) return <Migration e={e} />;
  // The header says the task in a line; what the agent was told, word for word, stays here.
  if (!e.task || e.role === "system") return null;
  return (
    <details className="mt-2 text-xs text-muted-foreground" data-testid="task-prompt">
      <summary className="cursor-pointer hover:text-foreground">{LEAD.prompt}</summary>
      <p className="mt-1 whitespace-pre-wrap break-words rounded-md bg-muted p-2 font-mono">
        {e.task}
      </p>
    </details>
  );
}
