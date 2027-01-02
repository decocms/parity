/**
 * The Board screen, in deco Studio's task-board design: lanes, cards, filters bar, board/list toggle.
 *
 * NOTICE: presentational pieces ported from Studio (`apps/web/src/layouts/task-board/`):
 *   - `TaskCard`  (index.tsx: TaskCard, CardFooter, TagPill, AssigneeDisplay, PriorityIcon)
 *   - `Lane`      (index.tsx: Lane, laneHeader; config.tsx: STATUS_CONFIG icons and colours)
 *   - `ListRow`   (index.tsx: ListGroupTree, ListRow) and the filters bar (filters-search.ts semantics)
 * Studio's data layer (`@/sdk`, router, analytics, admin / PR / rerun actions, drag and drop) is not
 * ported; `lib/studio-board.ts` adapts parity's plan, tasks and events to the card shape instead.
 * Cards are read-only here: nothing on this screen changes the plan.
 */
import { useContext, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  AlertOctagon,
  ArrowNarrowDown,
  ArrowNarrowUp,
  CheckCircle,
  Circle,
  Columns03,
  Equal,
  Eye,
  Loading02,
  SearchMd,
  Zap,
} from "@untitledui/icons";
import {
  type BoardCard,
  type CardType,
  type Filters,
  LANES,
  LANE_GUIDE,
  LANE_LABEL,
  type Lane,
  type Priority,
  applyFilters,
  badgeRepeatsStatus,
  groupByLane,
  PR_SHORT,
  prBadge,
} from "../lib/studio-board.ts";
import { flag, oneOf, pickFrom, setOf, text } from "../lib/url-state.ts";
import { useUrlState } from "../lib/use-url-state.ts";
import { AgentAvatar } from "./agent-avatar.tsx";
import { EmptyNote, Skeleton, StatusChip, hscroll } from "./hub-parts.tsx";
import { S, statusTone, statusWord } from "../lib/strings.ts";

/** Lane header glyphs, as Studio's STATUS_CONFIG. */
const LANE_VISUAL: Record<Lane, { Icon: typeof Circle; cls: string }> = {
  triage: { Icon: AlertCircle, cls: "text-muted-foreground" },
  todo: { Icon: Circle, cls: "text-muted-foreground" },
  in_progress: { Icon: Loading02, cls: "text-primary" },
  in_review: { Icon: Eye, cls: "text-tone-warn" },
  done: { Icon: CheckCircle, cls: "text-tone-ok" },
};

const TYPE_ICON: Record<CardType, { Icon: typeof Circle; label: string }> = {
  component: { Icon: Columns03, label: S.board.type.component },
  task: { Icon: Zap, label: S.board.type.task },
  hunter: { Icon: AlertOctagon, label: S.board.type.hunter },
};

const PRIORITY_ICON = { urgent: AlertOctagon, high: ArrowNarrowUp, medium: Equal, low: ArrowNarrowDown } as const;

const PRIORITY_TONE = { urgent: "bad", high: "bad", medium: "warn", low: "neutral" } as const;
/** How much a card matters, in an icon and words, so colour is never the only sign. Nothing for a card nobody rated; quiet once it is done. */
export function PriorityChip({ c }: { c: { kind: string; lane: string; priority?: Priority } }) {
  if (!c.priority) return null;
  const Icon = PRIORITY_ICON[c.priority];
  return <StatusChip tone={c.lane === "done" ? "neutral" : PRIORITY_TONE[c.priority]} dot={<Icon aria-hidden className="size-3.5" />}>{S.board.rated(c.kind, S.board.priority[c.priority])}</StatusChip>;
}

const PILL = "inline-flex items-center rounded-md bg-muted px-1.5 py-0.5 text-xs text-muted-foreground";

/** The agent on a card, as Studio's assignee avatar: the persona's face. */
function Agents({ agents, card }: { agents: string[]; card: string }) {
  if (!agents.length) return <span className="size-5 rounded-full border border-dashed border-border" title={S.board.noAgent} />;
  return (
    <span className="flex -space-x-1.5">
      {agents.slice(0, 3).map((a, i) => (
        <AgentAvatar key={`${a}-${i}`} agent={a} size="sm" now={card} className="ring-2 ring-card" />
      ))}
    </span>
  );
}

/** The card's badge, in the one chip vocabulary (StatusChip + statusWord/statusTone). A PR takes its colour from GitHub's state and opens the PR. */
const BADGE_STATUS: Record<NonNullable<BoardCard["badge"]>, string> = { verified: "verified", "as-is": "as-is", upgrade: "upgrade", failed: "failed", deferred: "deferred", PR: "merged" };

function BadgeView({ c }: { c: BoardCard }) {
  if (c.badge !== "PR") {
    const k = BADGE_STATUS[c.badge as NonNullable<BoardCard["badge"]>];
    return <StatusChip tone={statusTone(k)} title={c.badgeText}>{statusWord(k)}</StatusChip>;
  }
  const p = prBadge(c);
  return (
    <span
      data-pr-state={c.prState ?? "unknown"}
      onClick={p.url ? (e) => { e.stopPropagation(); window.open(p.url, "_blank", "noopener"); } : undefined}
      className={p.url ? "cursor-pointer hover:underline" : undefined}
    >
      <StatusChip tone="neutral" toneClass={p.cls} title={p.title}>PR{c.badgeText ? ` ${c.badgeText}` : ""}{PR_SHORT[c.prState ?? "unknown"] ? ` · ${PR_SHORT[c.prState ?? "unknown"]}` : ""}</StatusChip>
    </span>
  );
}

function Card({ c, onOpen }: { c: BoardCard; onOpen?: (c: BoardCard) => void }) {
  const T = TYPE_ICON[c.kind];
  const attention = c.badge === "failed";
  // Every card opens: queue cards (upgrade batches, hunter findings, drift) resolve in the hub too.
  const Wrap = onOpen ? "button" : "div";
  return (
    <Wrap
      data-card-id={c.id}
      {...(Wrap === "button" ? { type: "button" as const, onClick: () => onOpen?.(c), "aria-label": S.board.open(c.title) } : {})}
      className={`group relative flex w-full shrink-0 flex-col gap-3 rounded-xl px-3.5 pt-3.5 pb-2.5 text-left ${
        attention ? "bg-destructive/5 shadow-edge-destructive" : "bg-card shadow-edge surface-interactive"
      }`}
    >
      <div className="flex items-start gap-2">
        <span className={`min-w-0 flex-1 text-[14px] font-[450] leading-snug line-clamp-2 wrap-anywhere ${c.kind === "component" ? "font-mono text-[13px]" : ""}`} title={c.title}>
          {c.title}
        </span>
        {c.agents.length > 0 && <Loading02 className="size-3.5 shrink-0 animate-spin text-primary" aria-label={S.board.agentRunning} />}
      </div>
      {c.stale && <span className="text-xs text-tone-warn" data-stale={c.stale}>{S.board.staleQueue(c.stale)}</span>}
      {(c.status || c.priority) && (
        <div className="flex flex-wrap items-center gap-1.5">
          <PriorityChip c={c} />
          {c.status && <StatusChip tone={statusTone(c.status)} title={badgeRepeatsStatus(c) ? c.badgeText : undefined}>{statusWord(c.status)}</StatusChip>}
        </div>
      )}
      {c.tags.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
          {c.tags.slice(0, 3).map((t) => <span key={t} className={PILL}>{t}</span>)}
          {c.tags.length > 3 && <span className={PILL}>+{c.tags.length - 3}</span>}
        </div>
      )}
      <div className="flex items-center gap-2 text-muted-foreground">
        <T.Icon className="size-3.5" aria-label={T.label} />
        {c.badge && !badgeRepeatsStatus(c) && <BadgeView c={c} />}
        <span className="ml-auto"><Agents agents={c.agents} card={c.title} /></span>
      </div>
    </Wrap>
  );
}

function LaneHeader({ lane, n }: { lane: Lane; n: number }) {
  const { Icon, cls } = LANE_VISUAL[lane];
  return (
    <div className="flex items-center gap-2 px-1 pb-2" title={LANE_GUIDE[lane]}>
      <Icon className={`size-4 ${cls}`} />
      <span className="text-sm font-medium">{LANE_LABEL[lane]}</span>
      <span className="font-mono text-xs text-muted-foreground">{n}</span>
    </div>
  );
}

function ListView({ by, onOpen }: { by: Record<Lane, BoardCard[]>; onOpen?: (c: BoardCard) => void }) {
  return (
    <div className="mx-auto w-full max-w-4xl space-y-4 p-3">
      {LANES.map((l) => (
        <section key={l}>
          <LaneHeader lane={l} n={by[l].length} />
          <ul className="divide-y divide-border overflow-hidden rounded-xl bg-card shadow-edge">
            {by[l].map((c) => {
              const T = TYPE_ICON[c.kind];
              return (
                <li key={c.id} onClick={onOpen ? () => onOpen(c) : undefined} className={`flex items-center gap-2 px-3 py-2 text-sm max-sm:flex-wrap ${onOpen ? "cursor-pointer hover:bg-accent/40" : ""}`}>
                  <T.Icon className="size-3.5 shrink-0 text-muted-foreground" aria-label={T.label} />
                  <span className={`min-w-0 flex-1 truncate max-sm:basis-[85%] ${c.kind === "component" ? "font-mono text-xs" : ""}`} title={c.title}>{c.title}</span>
                  {c.tags.slice(0, 2).map((t) => <span key={t} className={`${PILL} hidden sm:inline-flex`}>{t}</span>)}
                  {c.status && <StatusChip tone={statusTone(c.status)} title={badgeRepeatsStatus(c) ? c.badgeText : undefined}>{statusWord(c.status)}</StatusChip>}
                  {c.badge && !badgeRepeatsStatus(c) && <BadgeView c={c} />}
                  <PriorityChip c={c} />
                  <Agents agents={c.agents} card={c.title} />
                </li>
              );
            })}
            {!by[l].length && <li className="px-3 py-2 text-xs text-muted-foreground">—</li>}
          </ul>
        </section>
      ))}
    </div>
  );
}

const TYPE_CHIPS: CardType[] = ["component", "task", "hunter"];

export function StudioBoard({ cards, pages, agents, onOpen, loading }: { cards: BoardCard[]; pages: string[]; agents: Array<{ value: string; label: string }>; onOpen?: (c: BoardCard) => void; loading?: boolean }) {
  const note = useContext(EmptyNote).board;
  // Filters and view are in the URL (`board.*`), prefixed: other screens filter by agent too, and a
  // screen's keys stay in the URL after leaving it.
  const [search, setSearch] = useUrlState("board.q", text);
  const [types, setTypes] = useUrlState("board.kind", setOf(TYPE_CHIPS));
  const [pageRaw, setPage] = useUrlState("board.page", text);
  const [agentRaw, setAgent] = useUrlState("board.agent", text);
  const [showHidden, setShowHidden] = useUrlState("board.hidden", flag);
  const f: Filters = useMemo(
    () => ({ search, types, page: pickFrom(pageRaw, pages), agent: pickFrom(agentRaw, agents.map((a) => a.value)), showHidden }),
    [search, types, pageRaw, pages, agentRaw, agents, showHidden],
  );
  const [view, setView] = useUrlState("board.view", oneOf(["board", "list"] as const, "board"));
  const [lane, setLane] = useState<Lane>("todo");
  const by = useMemo(() => groupByLane(applyFilters(cards, f)), [cards, f]);
  // FLIP: a card that changed lane slides from where it was and flashes once. Cards are remounted
  // when their lane changes, so they are matched by id, not by element.
  const boardRef = useRef<HTMLDivElement | null>(null);
  const lanesRef = useRef<HTMLDivElement | null>(null);
  const prev = useRef<Map<string, DOMRect>>(new Map());
  useLayoutEffect(() => {
    const root = boardRef.current;
    if (!root) return;
    const now = new Map<string, DOMRect>();
    const calm = matchMedia("(prefers-reduced-motion: reduce)").matches;
    for (const el of root.querySelectorAll<HTMLElement>("[data-card-id]")) {
      const r = el.getBoundingClientRect();
      const id = el.dataset.cardId as string;
      now.set(id, r);
      const was = prev.current.get(id);
      if (calm || !was) continue;
      const dx = was.left - r.left;
      const dy = was.top - r.top;
      if (Math.abs(dx) < 2 && Math.abs(dy) < 2) continue;
      el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], { duration: 320, easing: "ease-out" });
      el.classList.add("anim-flash");
      setTimeout(() => el.classList.remove("anim-flash"), 1600);
    }
    prev.current = now;
  });
  const hiddenCount = cards.filter((c) => c.hidden).length;
  const toggleType = (t: CardType) => {
    const next = new Set(types);
    if (!next.delete(t)) next.add(t);
    setTypes(next);
  };
  // While the queue is still being read an empty board is "not here yet", not "nothing": skeleton lanes, never a result.
  if (!cards.length && loading)
    return (
      <div className="grid gap-3 p-3 md:grid-cols-5" aria-busy aria-label={S.board.loading}>
        {LANES.map((l) => <div key={l} className="space-y-2"><Skeleton className="h-5 w-24" /><Skeleton className="h-20" /><Skeleton className="h-20" /></div>)}
      </div>
    );
  if (!cards.length)
    return (
      <div className="mx-auto max-w-md p-8 text-center">
        <p className="text-sm font-medium">{S.board.empty}</p>
        {note ?? <p className="mt-1 text-sm text-muted-foreground">{S.board.emptyWhy}</p>}
      </div>
    );
  return (
    <div className="flex flex-col md:min-h-0 md:flex-1">
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
        <label className="relative min-w-0 flex-1 basis-40 sm:max-w-xs">
          <SearchMd className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            value={f.search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={S.board.search}
            aria-label={S.board.searchAria}
            className="h-8 w-full rounded-lg border border-input max-md:h-11 bg-background pr-2 pl-8 text-sm outline-none focus:ring-2 focus:ring-ring/20"
          />
        </label>
        <div className="flex gap-1" role="group" aria-label={S.board.types}>
          {TYPE_CHIPS.map((t) => (
            <button key={t} type="button" aria-pressed={f.types.has(t)} onClick={() => toggleType(t)} className={`rounded-full border px-2.5 py-1 text-xs max-md:min-h-11 ${f.types.has(t) ? "border-primary/50 bg-primary/10 text-foreground" : "border-border text-muted-foreground"}`}>
              {TYPE_ICON[t].label}
            </button>
          ))}
        </div>
        <select value={f.page} onChange={(e) => setPage(e.target.value)} aria-label={S.board.page} className="h-8 max-md:h-11 max-w-[40vw] rounded-lg border border-input bg-background px-2 font-mono text-xs">
          <option value="">{S.board.allPages}</option>
          {pages.map((p) => <option key={p} value={p}>{p}</option>)}
        </select>
        {agents.length > 0 && (
          <select value={f.agent} onChange={(e) => setAgent(e.target.value)} aria-label={S.board.agent} className="h-8 max-md:h-11 rounded-lg border border-input bg-background px-2 text-xs">
            <option value="">{S.board.anyAgent}</option>
            {agents.map((a) => <option key={a.value} value={a.value}>{a.label}</option>)}
          </select>
        )}
        {hiddenCount > 0 && (
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <input type="checkbox" checked={f.showHidden} onChange={(e) => setShowHidden(e.target.checked)} />
            {S.board.skipped(hiddenCount)}
          </label>
        )}
        <div className="ml-auto flex rounded-lg bg-muted p-0.5" role="tablist" aria-label={S.board.view}>
          {(["board", "list"] as const).map((v) => (
            <button key={v} type="button" role="tab" aria-selected={view === v} onClick={() => setView(v)} className={`rounded-md px-2.5 py-1 text-xs ${view === v ? "bg-background font-semibold shadow-sm" : "text-muted-foreground"}`}>{v === "board" ? S.board.viewBoard : S.board.viewList}</button>
          ))}
        </div>
      </div>

      {view === "list" ? (
        <div className="min-h-0 flex-1 overflow-auto"><ListView by={by} onOpen={onOpen} /></div>
      ) : (
        <>
          {/* Phone: one lane per screen width, swiped between with scroll-snap; the tabs follow and jump. */}
          <div ref={hscroll} className="hscroll sticky top-0 z-10 flex gap-1 border-b border-border bg-background px-2 py-1.5 md:hidden" role="tablist" aria-label={S.board.lanes}>
            {LANES.map((l, i) => (
              <button key={l} type="button" role="tab" aria-selected={lane === l} onClick={() => lanesRef.current?.scrollTo({ left: i * lanesRef.current.clientWidth, behavior: "smooth" })} className={`shrink-0 rounded-full px-2.5 py-1 text-xs max-md:min-h-11 ${lane === l ? "bg-muted font-semibold" : "text-muted-foreground"}`}>
                {LANE_LABEL[l]} <span className="font-mono">{by[l].length}</span>
              </button>
            ))}
          </div>
          <div
            ref={(el) => {
              boardRef.current = el;
              lanesRef.current = el;
            }}
            onScroll={(e) => {
              const el = e.currentTarget;
              if (window.innerWidth < 768) setLane(LANES[Math.max(0, Math.min(LANES.length - 1, Math.round(el.scrollLeft / el.clientWidth)))] as Lane);
            }}
            className="flex gap-3 p-3 max-md:snap-x max-md:snap-mandatory max-md:overflow-x-auto max-md:overscroll-x-contain max-md:[scrollbar-width:none] md:min-h-0 md:flex-1 md:overflow-auto"
          >
            {LANES.map((l) => (
              <div key={l} className="min-w-0 max-md:w-full max-md:shrink-0 max-md:snap-center md:min-w-[240px] md:flex-1">
                <div className="hidden md:block"><LaneHeader lane={l} n={by[l].length} /></div>
                <div className="flex flex-col gap-2 md:rounded-2xl md:bg-muted/40 md:p-2">
                  {by[l].map((c) => <Card key={c.id} c={c} onOpen={onOpen} />)}
                  {!by[l].length && <p className="px-1 py-3 text-center text-xs text-muted-foreground">{S.board.nothingHere}</p>}
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
