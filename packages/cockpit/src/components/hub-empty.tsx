/**
 * The web hub's words for an empty Quadro, Tarefas and Lado a lado: what fills it, after which step, and the step the
 * run is on now, from the overview's own list (`setupSteps`). Web only: App.tsx hands them to the screens through
 * `EmptyNote` (hub-parts.tsx), so the MCP bundle carries none of this text.
 */
import { EMPTY, runNow } from "../lib/empty-words.ts";
import type { HubEvent } from "../lib/hub.ts";

function Note({ text, now }: { text: string; now: string }) {
  return (
    <div
      className="mx-auto mt-2 max-w-md space-y-1 text-center text-sm text-muted-foreground"
      data-testid="empty-note"
    >
      <p>{text}</p>
      <p className="font-medium text-foreground">{now}</p>
    </div>
  );
}

/** The notes for `EmptyNote`, one per screen that has an empty state to explain. */
export function emptyNotes(events: HubEvent[] | null, running: boolean) {
  const now = runNow(events, running);
  return {
    board: <Note text={EMPTY.board} now={now} />,
    openCards: <Note text={EMPTY.openCards} now={now} />,
    tasks: <p className="px-1 text-sm text-muted-foreground">{EMPTY.tasks}</p>,
  };
}

/** Lado a lado with no candidate: the hub makes the previews, so the advice is when, not a command to run. */
export function NoPreview({
  events,
  runStatus,
  onRescan,
  rescan,
}: { events: HubEvent[] | null; runStatus: string | null; onRescan: () => void; rescan: string }) {
  const stopped = runStatus === "stopped" || runStatus === "paused";
  return (
    <div className="mx-auto max-w-md p-8 text-center" data-testid="no-preview">
      <p className="text-sm font-medium">{EMPTY.sideTitle}</p>
      <p className="mt-1 text-sm text-muted-foreground">
        {EMPTY.side}
        {stopped ? ` ${EMPTY.sideStopped}` : ""}
      </p>
      <p className="mt-2 text-sm font-medium">{runNow(events, runStatus === "running")}</p>
      <button
        type="button"
        onClick={onRescan}
        className="mt-4 rounded-md border border-border px-3 py-1.5 text-sm hover:bg-accent"
      >
        {rescan}
      </button>
    </div>
  );
}
