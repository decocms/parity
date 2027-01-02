/**
 * Parity data -> the shape of deco Studio's task board, so the Board screen can look and behave
 * like it. Pure: the fold from events, the lane rules and the filters are all tested without a DOM.
 *
 * NOTICE: the lanes, their order and their meaning follow Studio's
 * `apps/web/src/layouts/task-board/config.tsx` (`STATUS_CONFIG`) and `column-guide.ts`; the lane
 * keys are the same `StudioStatus` values `src/board/studio.ts` mirrors pages with
 * (`LANE_TO_STUDIO`), so a card means the same thing here and in Studio. Studio's data layer is
 * not ported: this file is the adapter that replaces it.
 */
import type { HubEvent } from "./fold.ts";
import { foldActive, foldStatuses } from "./fold.ts";
import type { LibComponent, OwnerTask, PrState } from "./hub.ts";
import { agentKey } from "./personas.ts";
import { S } from "./strings.ts";

export const LANES = ["triage", "todo", "in_progress", "in_review", "done"] as const;
export type Lane = (typeof LANES)[number];

export const LANE_LABEL: Record<Lane, string> = S.board.lane;

/** What a lane is for, in a sentence (Studio's `columnSentence`, restated for a migration). */
export const LANE_GUIDE: Record<Lane, string> = S.board.laneGuide;

export type CardType = "component" | "task" | "hunter";
export type Priority = "urgent" | "high" | "medium" | "low";

export interface BoardCard {
  id: string;
  kind: CardType;
  title: string;
  /** What the card API resolves it by: the queue id (the title can be truncated here), else the title. */
  ref: string;
  lane: Lane;
  /** The raw status key for the one chip vocabulary (`statusWord`/`statusTone` in strings.ts). */
  status?: string;
  /** Why it is in `done` without being verified, or what is wrong with it. */
  badge?: "verified" | "as-is" | "upgrade" | "failed" | "deferred" | "PR";
  badgeText?: string;
  /** The PR badge's colour and link: GitHub's word on it, `unknown` when nobody could ask. */
  prState?: PrState;
  prUrl?: string;
  prAt?: string;
  /** migration.json's lagging status when GitHub says otherwise: shown, never hidden. */
  stale?: string;
  /** What the record says: a finding's severity, an owner task's priority. Absent = nobody rated it, and the card says nothing. */
  priority?: Priority;
  tags: string[];
  /** The agents on it right now: Studio's assignee avatar. */
  agents: string[];
  /** Hidden unless "show skipped" is on. */
  hidden: boolean;
  /** For the page filter. */
  pages: string[];
  by?: string;
}

export interface HunterCard {
  id?: string;
  title?: string;
  /** Normalized by the hub (parity/src/hub/queue.ts): `done` sits in Done. */
  status?: string;
  severity?: string;
  pr?: string;
  from?: string;
  prState?: PrState;
  prUrl?: string;
  prAt?: string;
  queueStatus?: string;
  note?: string;
}

const QUEUE_LANE: Record<string, Lane> = { done: "done", in_progress: "in_progress", in_review: "in_review", deferred: "triage" };

export interface BoardInput {
  library: LibComponent[];
  /** `plan.components[].verified`, by name. */
  verified: Map<string, "pass" | "fail" | "inconclusive" | null>;
  tasks: OwnerTask[];
  hunter: HunterCard[];
  events: HubEvent[];
}

/**
 * Plan status -> lane. A component is "done" in the plan when someone set it, which says nothing
 * about whether it was measured; so a done component with no passing verification waits in review
 * (the lane Studio uses for "built, awaiting confirmation"), and one whose verification failed goes
 * back to in progress. as-is / upgrade are deliberate decisions: done, with a badge saying which.
 */
export function laneOf(
  status: string,
  verified: "pass" | "fail" | "inconclusive" | null | undefined,
  working: boolean,
): { lane: Lane; badge?: BoardCard["badge"]; hidden?: boolean } {
  switch (status) {
    case "skipped":
    case "vanished":
      return { lane: "done", hidden: true };
    case "as-is":
      return { lane: "done", badge: "as-is" };
    case "upgrade":
      return verified === "pass" ? { lane: "done", badge: "upgrade" } : { lane: "in_review", badge: "upgrade" };
    case "done":
      if (verified === "pass") return { lane: "done", badge: "verified" };
      if (verified === "fail") return { lane: "in_progress", badge: "failed" };
      return { lane: "in_review" };
    case "partial":
      return { lane: "in_progress" };
    default:
      return { lane: working ? "in_progress" : "todo" };
  }
}

const TASK_LANE: Record<string, Lane | null> = {
  sent: "todo",
  pending: "todo",
  received: "todo",
  queued: "todo",
  deferred: "triage",
  "in-progress": "in_progress",
  done: "done",
  dropped: null,
};

/** A task's and a finding's status as the one chip vocabulary's key (`statusWord`); any other is "queued". */
const TASK_STATUS: Record<string, string> = { done: "resolved", "in-progress": "in-progress", deferred: "deferred", dropped: "skipped" };
const HUNTER_STATUS: Record<string, string> = { done: "resolved", deferred: "deferred", in_progress: "in-progress", in_review: "in_review" };

const CLOSED = new Set(["done", "closed", "resolved", "fixed"]);
const SEVERITY: Record<string, Priority> = { critical: "urgent", high: "high", medium: "medium", low: "low" };

export function buildCards(input: BoardInput): BoardCard[] {
  const status = foldStatuses(
    input.library.map((c) => ({ name: c.name, status: c.status ?? "pending" })),
    input.events,
  );
  const active = foldActive(input.events);
  const cards: BoardCard[] = [];

  // The Board is work, not the inventory: a component is a card only when something is open on it
  // (an agent, an owner task, a hunter finding naming it, a failed check). The full list is the
  // Components view; 200 inventory rows in "To do" read as 200 tasks.
  const openFinding = (name: string) =>
    input.tasks.some((t) => t.component === name && t.status !== "done" && t.status !== "dropped") ||
    (name.length >= 4 && input.hunter.some((h) => !CLOSED.has(String(h.status)) && h.title?.toLowerCase().includes(name.toLowerCase())));
  for (const c of input.library) {
    const s = status.get(c.name);
    const agents = active.get(c.name) ?? [];
    const v = input.verified.get(c.name);
    if (!agents.length && v !== "fail" && !openFinding(c.name)) continue;
    const { lane, badge, hidden } = laneOf(s?.status ?? c.status ?? "pending", v, agents.length > 0);
    cards.push({
      id: `c:${c.name}`,
      kind: "component",
      title: c.name,
      ref: c.name,
      lane,
      badge,
      // A badge already says verified / as-is / upgrade / failed; without one, say where it stands.
      status: badge ? undefined : agents.length ? "working" : lane === "in_review" ? "ported" : s?.status ?? c.status ?? "pending",
      tags: [c.scope === "global" ? "global" : "page"],
      agents,
      hidden: Boolean(hidden),
      pages: c.pages,
      by: s?.by,
    });
  }

  // An owner task names its PR by number only; the queue may know that PR's state.
  const prs = new Map(input.hunter.filter((h) => h.pr && h.prState).map((h) => [h.pr as string, h]));
  for (const t of input.tasks) {
    const known = t.pr ? prs.get(String(t.pr)) : undefined;
    const lane = TASK_LANE[t.status];
    if (lane === undefined) continue;
    cards.push({
      id: `t:${t.id}`,
      kind: "task",
      title: t.text,
      ref: t.text,
      lane: lane ?? "done",
      status: TASK_STATUS[t.status] ?? "queued",
      hidden: lane === null,
      badge: t.pr ? "PR" : t.status === "deferred" ? "deferred" : undefined,
      badgeText: t.pr ? `#${t.pr}` : t.reason,
      prState: t.pr ? (known?.prState ?? "unknown") : undefined,
      prUrl: known?.prUrl,
      prAt: known?.prAt,
      priority: "high", // the owner asked for it
      tags: t.component ? [t.component] : [],
      agents: t.agent ? [t.agent] : [],
      pages: t.page ? [t.page] : [],
    });
  }

  input.hunter.forEach((h, i) => {
    if (!h.title) return;
    cards.push({
      id: `h:${h.id ?? i}:${h.title.slice(0, 40)}`,
      kind: "hunter",
      title: h.title.slice(0, 160),
      ref: h.id ?? h.title,
      lane: QUEUE_LANE[String(h.status)] ?? "triage",
      status: HUNTER_STATUS[String(h.status)] ?? "queued",
      badge: h.pr ? "PR" : undefined,
      badgeText: h.pr ? `#${h.pr}` : undefined,
      prState: h.pr ? (h.prState ?? "unknown") : undefined,
      prUrl: h.prUrl,
      prAt: h.prAt,
      stale: h.queueStatus,
      priority: SEVERITY[String(h.severity)],
      tags: [...(h.from ? [h.from] : []), ...(h.note ? [h.note] : [])],
      agents: [],
      hidden: false,
      pages: [],
    });
  });
  return cards;
}

export interface Filters {
  search: string;
  types: Set<CardType>;
  page: string;
  agent: string;
  showHidden: boolean;
}

export const emptyFilters = (): Filters => ({
  search: "",
  types: new Set(),
  page: "",
  agent: "",
  showHidden: false,
});

/** Studio's filter semantics: free text over title and tags; an empty facet filters nothing. */
export function applyFilters(cards: BoardCard[], f: Filters): BoardCard[] {
  const q = f.search.trim().toLowerCase();
  return cards.filter((c) => {
    if (c.hidden && !f.showHidden) return false;
    if (f.types.size && !f.types.has(c.kind)) return false;
    // A shared component belongs to every page; a card with no page is not filtered out by one.
    if (f.page && c.pages.length && !c.pages.includes(f.page) && !c.tags.includes("global")) return false;
    if (f.agent && !c.agents.some((a) => agentKey(a) === f.agent)) return false;
    if (q && !`${c.title} ${c.tags.join(" ")}`.toLowerCase().includes(q)) return false;
    return true;
  });
}

const RANK: Record<Priority, number> = { urgent: 0, high: 1, medium: 2, low: 3 };
/** What matters most first; an unrated card sorts with the medium ones. */
export const byPriority = (a: Pick<BoardCard, "priority">, b: Pick<BoardCard, "priority">) => RANK[a.priority ?? "medium"] - RANK[b.priority ?? "medium"];

/** Cards by lane; inside a lane, working ones first, then priority, then name. */
export function groupByLane(cards: BoardCard[]): Record<Lane, BoardCard[]> {
  const out = Object.fromEntries(LANES.map((l) => [l, [] as BoardCard[]])) as Record<Lane, BoardCard[]>;
  for (const c of cards) out[c.lane].push(c);
  for (const l of LANES) {
    out[l].sort(
      (a, b) =>
        Number(b.agents.length > 0) - Number(a.agents.length > 0) ||
        byPriority(a, b) ||
        a.title.localeCompare(b.title),
    );
  }
  return out;
}

/** The status chip already says "Adiado"; the same word again as a badge is noise. The reason moves to the chip's tooltip. */
export const badgeRepeatsStatus = (c: Pick<BoardCard, "badge" | "status">) => c.badge === "deferred" && c.status === "deferred";

export const PR_CLS: Record<PrState, string> = {
  open: "border-tone-info/40 text-tone-info",
  draft: "border-border bg-muted text-muted-foreground",
  merged: "border-tone-ok/40 text-tone-ok",
  closed: "border-tone-bad/40 text-tone-bad",
  unknown: "border-dashed border-border text-muted-foreground",
};
export const PR_WORD: Record<PrState, string> = { open: "aberto", draft: "rascunho", merged: "mergeado", closed: "fechado sem merge", unknown: "estado desconhecido (GitHub inacessível)" };
/** On the chip itself: the colour alone read as "merged" (GitHub's purple is merged, ours is open). */
export const PR_SHORT: Record<PrState, string> = { ...PR_WORD, closed: "fechado", unknown: "" };

/** The PR badge: colour by state, and a tooltip that says what the colour means ("PR #58 · merged 31m ago"). */
export function prBadge(c: Pick<BoardCard, "prState" | "prUrl" | "prAt" | "badgeText">, now = Date.now()) {
  const st = c.prState ?? "unknown";
  const min = c.prAt ? Math.max(0, Math.round((now - Date.parse(c.prAt)) / 60000)) : null;
  const when = st === "merged" && min !== null ? ` há ${min < 60 ? `${min}m` : min < 1440 ? `${Math.floor(min / 60)}h` : `${Math.floor(min / 1440)}d`}` : "";
  return { cls: PR_CLS[st], title: `PR ${c.badgeText ?? ""} · ${PR_WORD[st]}${when}`.replace("PR  ·", "PR ·"), url: c.prUrl };
}
