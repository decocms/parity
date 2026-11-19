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
import { useLayoutEffect, useMemo, useRef, useState } from "react";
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
import { Badge } from "@ui/components/badge.tsx";
import {
  type BoardCard,
  type CardType,
  type Filters,
  LANES,
  LANE_GUIDE,
  LANE_LABEL,
  type Lane,
  applyFilters,
  emptyFilters,
  groupByLane,
  prBadge,
} from "../lib/studio-board.ts";
import { AgentAvatar } from "./agent-avatar.tsx";
import { Empty, hscroll } from "./hub-parts.tsx";

/** Lane header glyphs, as Studio's STATUS_CONFIG. */
const LANE_VISUAL: Record<Lane, { Icon: typeof Circle; cls: string }> = {
  triage: { Icon: AlertCircle, cls: "text-muted-foreground" },
  todo: { Icon: Circle, cls: "text-muted-foreground" },
  in_progress: { Icon: Loading02, cls: "text-primary" },
  in_review: { Icon: Eye, cls: "text-warning" },
  done: { Icon: CheckCircle, cls: "text-success" },
};

const TYPE_ICON: Record<CardType, { Icon: typeof Circle; label: string }> = {
  component: { Icon: Columns03, label: "Component" },
  task: { Icon: Zap, label: "Owner task" },
  hunter: { Icon: AlertOctagon, label: "Hunter finding" },
};

const PRIORITY_ICON = {
  urgent: { Icon: AlertOctagon, cls: "text-destructive" },
  high: { Icon: ArrowNarrowUp, cls: "text-warning" },
  medium: { Icon: Equal, cls: "text-muted-foreground" },
  low: { Icon: ArrowNarrowDown, cls: "text-muted-foreground" },
} as const;

const PILL = "inline-flex items-center rounded-md bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground";

/** The agent on a card, as Studio's assignee avatar: the persona's face. */
function Agents({ agents, card }: { agents: string[]; card: string }) {
  if (!agents.length) return <span className="size-5 rounded-full border border-dashed border-border" title="No agent on it" />;
  return (
    <span className="flex -space-x-1.5">
      {agents.slice(0, 3).map((a, i) => (
        <AgentAvatar key={`${a}-${i}`} agent={a} size="sm" now={card} className="ring-2 ring-card" />
      ))}
    </span>
  );
}

const BADGE: Record<NonNullable<BoardCard["badge"]>, { cls: string; label: string }> = {
  verified: { cls: "border-success/40 text-success", label: "verified" },
  "as-is": { cls: "border-warning/40 text-warning", label: "as-is" },
  upgrade: { cls: "border-primary/40 text-primary", label: "upgrade" },
  failed: { cls: "border-destructive/40 text-destructive", label: "failed check" },
  deferred: { cls: "border-warning/40 text-warning", label: "deferred" },
  PR: { cls: "border-success/40 text-success", label: "PR" },
};

/** The PR badge is coloured by the PR's state and opens the PR; the other badges are labels. */
function BadgeView({ c, b }: { c: BoardCard; b: { cls: string; label: string } }) {
  if (c.badge !== "PR") return <Badge variant="outline" className={`text-[10px] ${b.cls}`} title={c.badgeText}>{b.label}</Badge>;
  const p = prBadge(c);
  return (
    <Badge
      variant="outline"
      className={`text-[10px] ${p.cls} ${p.url ? "cursor-pointer hover:underline" : ""}`}
      title={p.title}
      data-pr-state={c.prState ?? "unknown"}
      onClick={p.url ? (e) => { e.stopPropagation(); window.open(p.url, "_blank", "noopener"); } : undefined}
    >
      {b.label}{c.badgeText ? ` ${c.badgeText}` : ""}
    </Badge>
  );
}

function Card({ c, onOpen }: { c: BoardCard; onOpen?: (c: BoardCard) => void }) {
  const T = TYPE_ICON[c.kind];
  const P = PRIORITY_ICON[c.priority];
  const b = c.badge ? BADGE[c.badge] : null;
  const attention = c.badge === "failed";
  // Every card opens: queue cards (upgrade batches, hunter findings, drift) resolve in the hub too.
  const Wrap = onOpen ? "button" : "div";
  return (
    <Wrap
      data-card-id={c.id}
      {...(Wrap === "button" ? { type: "button" as const, onClick: () => onOpen?.(c), "aria-label": `Open ${c.title}` } : {})}
      className={`group relative flex w-full shrink-0 flex-col gap-3 rounded-xl px-3.5 pt-3.5 pb-2.5 text-left ${
        attention ? "bg-destructive/5 shadow-edge-destructive" : "bg-card shadow-edge surface-interactive"
      }`}
    >
      <div className="flex items-start gap-2">
        <span className={`min-w-0 flex-1 text-[14px] font-[450] leading-snug line-clamp-2 wrap-anywhere ${c.kind === "component" ? "font-mono text-[13px]" : ""}`} title={c.title}>
          {c.title}
        </span>
        {c.agents.length > 0 && <Loading02 className="size-3.5 shrink-0 animate-spin text-primary" aria-label="agent running" />}
      </div>
      {c.stale && <span className="text-[11px] text-warning" data-stale={c.stale}>fila desatualizada: {c.stale}</span>}
      {c.tags.length > 0 && (
        <div className="flex flex-wrap items-center gap-x-2 gap-y-1.5">
          {c.tags.slice(0, 3).map((t) => <span key={t} className={PILL}>{t}</span>)}
          {c.tags.length > 3 && <span className={PILL}>+{c.tags.length - 3}</span>}
        </div>
      )}
      <div className="flex items-center gap-2 text-muted-foreground">
        <T.Icon className="size-3.5" aria-label={T.label} />
        <P.Icon className={`size-3.5 ${P.cls}`} aria-label={`${c.priority} priority`} />
        {b && <BadgeView c={c} b={b} />}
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
              const P = PRIORITY_ICON[c.priority];
              const b = c.badge ? BADGE[c.badge] : null;
              return (
                <li key={c.id} onClick={onOpen ? () => onOpen(c) : undefined} className={`flex items-center gap-2 px-3 py-2 text-sm ${onOpen ? "cursor-pointer hover:bg-accent/40" : ""}`}>
                  <T.Icon className="size-3.5 shrink-0 text-muted-foreground" aria-label={T.label} />
                  <span className={`min-w-0 flex-1 truncate ${c.kind === "component" ? "font-mono text-xs" : ""}`} title={c.title}>{c.title}</span>
                  {c.tags.slice(0, 2).map((t) => <span key={t} className={`${PILL} hidden sm:inline-flex`}>{t}</span>)}
                  {b && <BadgeView c={c} b={b} />}
                  <P.Icon className={`size-3.5 shrink-0 ${P.cls}`} />
                  <Agents agents={c.agents} card={c.title} />
                </li>
              );
            })}
            {!by[l].length && <li className="px-3 py-2 text-xs text-muted-foreground/60">—</li>}
          </ul>
        </section>
      ))}
    </div>
  );
}

const TYPE_CHIPS: CardType[] = ["component", "task", "hunter"];

export function StudioBoard({ cards, pages, agents, onOpen }: { cards: BoardCard[]; pages: string[]; agents: string[]; onOpen?: (c: BoardCard) => void }) {
  const [f, setF] = useState<Filters>(emptyFilters);
  const [view, setView] = useState<"board" | "list">("board");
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
  const toggleType = (t: CardType) =>
    setF((p) => {
      const types = new Set(p.types);
      if (!types.delete(t)) types.add(t);
      return { ...p, types };
    });
  if (!cards.length) return <Empty>Nothing on the board yet.</Empty>;
  return (
    <div className="flex flex-col md:min-h-0 md:flex-1">
      <div className="flex flex-wrap items-center gap-2 border-b border-border px-3 py-2">
        <label className="relative min-w-0 flex-1 basis-40 sm:max-w-xs">
          <SearchMd className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <input
            value={f.search}
            onChange={(e) => setF({ ...f, search: e.target.value })}
            placeholder="Search"
            aria-label="Search the board"
            className="h-8 w-full rounded-lg border border-input bg-background pr-2 pl-8 text-sm outline-none focus:ring-2 focus:ring-ring/20"
          />
        </label>
        <div className="flex gap-1" role="group" aria-label="Card types">
          {TYPE_CHIPS.map((t) => (
            <button key={t} type="button" aria-pressed={f.types.has(t)} onClick={() => toggleType(t)} className={`rounded-full border px-2.5 py-1 text-xs ${f.types.has(t) ? "border-primary/50 bg-primary/10 text-foreground" : "border-border text-muted-foreground"}`}>
              {TYPE_ICON[t].label}
            </button>
          ))}
        </div>
        <select value={f.page} onChange={(e) => setF({ ...f, page: e.target.value })} aria-label="Page" className="h-8 max-w-[40vw] rounded-lg border border-input bg-background px-2 font-mono text-xs">
          <option value="">All pages</option>
          {pages.map((p) => <option key={p} value={p}>{p}</option>)}
        </select>
        {agents.length > 0 && (
          <select value={f.agent} onChange={(e) => setF({ ...f, agent: e.target.value })} aria-label="Agent" className="h-8 rounded-lg border border-input bg-background px-2 text-xs">
            <option value="">Any agent</option>
            {agents.map((a) => <option key={a} value={a}>{a}</option>)}
          </select>
        )}
        {hiddenCount > 0 && (
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
            <input type="checkbox" checked={f.showHidden} onChange={(e) => setF({ ...f, showHidden: e.target.checked })} />
            skipped ({hiddenCount})
          </label>
        )}
        <div className="ml-auto flex rounded-lg bg-muted p-0.5" role="tablist" aria-label="View">
          {(["board", "list"] as const).map((v) => (
            <button key={v} type="button" role="tab" aria-selected={view === v} onClick={() => setView(v)} className={`rounded-md px-2.5 py-1 text-xs capitalize ${view === v ? "bg-background font-semibold shadow-sm" : "text-muted-foreground"}`}>{v}</button>
          ))}
        </div>
      </div>

      {view === "list" ? (
        <div className="min-h-0 flex-1 overflow-auto"><ListView by={by} onOpen={onOpen} /></div>
      ) : (
        <>
          {/* Phone: one lane per screen width, swiped between with scroll-snap; the tabs follow and jump. */}
          <div ref={hscroll} className="hscroll sticky top-0 z-10 flex gap-1 border-b border-border bg-background px-2 py-1.5 md:hidden" role="tablist" aria-label="Lanes">
            {LANES.map((l, i) => (
              <button key={l} type="button" role="tab" aria-selected={lane === l} onClick={() => lanesRef.current?.scrollTo({ left: i * lanesRef.current.clientWidth, behavior: "smooth" })} className={`shrink-0 rounded-full px-2.5 py-1 text-xs ${lane === l ? "bg-muted font-semibold" : "text-muted-foreground"}`}>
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
                  {!by[l].length && <p className="px-1 py-3 text-center text-xs text-muted-foreground/60">Nothing here</p>}
                </div>
              </div>
            ))}
          </div>
        </>
      )}
    </div>
  );
}
