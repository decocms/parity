import { type ComponentProps, type ComponentType, useEffect, useMemo, useState } from "react";
import { foldActive, foldStatuses } from "../lib/fold.ts";
import type { Read } from "../lib/app-screens.ts";
import { type CardDetail, type HubEvent, type HubOverview, type HunterQueueItem, type LibComponent, type OwnerTask, loadQueue } from "../lib/hub.ts";
import { buildCards } from "../lib/studio-board.ts";
import type { PlanOverview } from "../lib/hub.ts";
import { CardDetailPanel } from "./studio-card-detail.tsx";
import { StudioBoard } from "./studio-board.tsx";
import { ComponentsScreen } from "./hub-components.tsx";
import { PagesScreen } from "./hub-pages.tsx";
import { agentOptions } from "../lib/personas.ts";
import { S } from "../lib/strings.ts";
import { oneOf } from "../lib/url-state.ts";
import { useUrlState } from "../lib/use-url-state.ts";

/** One tab, two lenses on the same plan: components by status, or pages by how much of each is settled. */
export function BoardScreen({ hub, plan, library, events, tasks, pages, urls, onOpenPage, onSide, onChanged, start, read, work: Work = StudioBoard }: {
  /** The web hub's board, the whole plan (plan-board.tsx); the MCP bundle has no room for it and keeps `StudioBoard`. */
  work?: ComponentType<ComponentProps<typeof StudioBoard>>;
  /** The lens to open on, and what the plan's read answered (see PagesScreen). */
  start?: "work" | "components";
  read?: Read;
  hub?: HubOverview | null;
  plan: PlanOverview | null;
  urls: { prodUrl: string | null; candUrl: string | null };
  onSide: (c: CardDetail) => void;
  onChanged: () => void;
  tasks: OwnerTask[];
  library: LibComponent[];
  events: HubEvent[];
  pages: string[];
  onOpenPage: (path: string) => void;
}) {
  // The lens is `?lens=`: a tab click used to live only in state, so a reload fell back to "work".
  const [lens, setLens] = useUrlState("lens", oneOf(["work", "components", "pages"] as const, "work"), start);
  // The open card is in the URL (`#card=<name>`): a deep link, and the back button closes it.
  const fromHash = () => {
    const m = /^#card=(.+)$/.exec(location.hash);
    return m ? decodeURIComponent(m[1] as string) : null;
  };
  const [open, setOpen] = useState<string | null>(fromHash);
  useEffect(() => {
    const on = () => setOpen(fromHash());
    window.addEventListener("hashchange", on);
    return () => window.removeEventListener("hashchange", on);
  }, []);
  const openCard = (name: string | null) => {
    if (name) location.hash = `card=${encodeURIComponent(name)}`;
    else
      try {
        history.pushState(null, "", location.pathname + location.search);
      } catch {
        location.hash = ""; // a host's `srcdoc` view refuses another address, and the drawer could not be closed
      }
    setOpen(name);
  };
  // `null` until the first read answers: an empty board before that is "loading", not "nothing".
  const [queue, setQueue] = useState<HunterQueueItem[] | null>(null);
  // Lanes follow GitHub: re-read on every new event and every minute, so a merge moves its card without a reload.
  // Keyed on the newest event, not the count: the feed is capped, so at the cap the count stops moving.
  const last = events[events.length - 1];
  const eventTick = `${events.length}|${last?.ts}|${last?.type}`;
  // biome-ignore lint/correctness/useExhaustiveDependencies: eventTick is the trigger
  useEffect(() => {
    void loadQueue().then(setQueue);
  }, [eventTick]);
  useEffect(() => {
    const t = setInterval(() => void loadQueue().then(setQueue), 60000);
    return () => clearInterval(t);
  }, []);
  const cards = useMemo(
    () => buildCards({ library, verified: new Map((plan?.components ?? []).map((c) => [c.name, c.verified])), tasks, hunter: queue ?? [], events }),
    [library, plan, tasks, queue, events],
  );
  const agents = useMemo(() => agentOptions([...foldActive(events).values()].flat()), [events]);
  return (
    <div className="flex flex-col md:min-h-0 md:flex-1">
      <div className="flex gap-0.5 border-b border-border p-2" role="tablist" aria-label={S.lens.aria}>
        {(["work", "components", "pages"] as const).map((l) => (
          <button key={l} type="button" role="tab" aria-selected={lens === l} onClick={() => setLens(l)} className={`rounded-md px-3 py-1.5 text-xs max-md:min-h-11 ${lens === l ? "bg-muted font-semibold" : "text-muted-foreground"}`}>
            {S.lens[l]}
          </button>
        ))}
      </div>
      {lens === "work" ? (
        <div className="flex md:min-h-0 md:flex-1">
          {/* The card opens as a drawer over the board (fixed), so the lanes keep their width. */}
          <div className="flex min-w-0 flex-1 flex-col"><Work cards={cards} pages={pages} agents={agents} loading={queue === null || !hub} onOpen={(c) => openCard(c.ref)} /></div>
          {open && <CardDetailPanel name={open} status={foldStatuses(library.map((c) => ({ name: c.name, status: c.status ?? "pending" })), events).get(open)?.status} prodUrl={urls.prodUrl} candUrl={urls.candUrl} onClose={() => openCard(null)} onSide={onSide} onChanged={onChanged} />}
        </div>
      ) : lens === "components" ? (
        <div className="md:min-h-0 md:flex-1 md:overflow-auto"><ComponentsScreen plan={plan} library={library} events={events} index={hub?.siteIndex ?? null} /></div>
      ) : (
        <div className="md:min-h-0 md:flex-1 md:overflow-auto"><PagesScreen plan={plan} library={library} events={events} hub={hub} read={read} onOpen={onOpenPage} /></div>
      )}
    </div>
  );
}
