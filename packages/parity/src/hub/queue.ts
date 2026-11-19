/**
 * One reader for `migration.json` `queue` items. Older runs wrote free text
 * (`{"card":"CLOSED 2026-11-17: R5-A fixed by PR #31 …"}`) and signalled closure only as a
 * "CLOSED <date>:" prefix; new runs write `{id, title, status, severity, pr, …}`. Structured
 * fields win; the text is only read for what they leave out. Default is `todo`, never `done`:
 * an unreadable item must not look finished.
 */
export type QueueStatus = "todo" | "in_progress" | "in_review" | "done" | "deferred";

/** A label from the triager, for the board and the timeline; policy comes from what the change touches, not from this. */
export const CARD_KINDS = [
  "style",
  "content",
  "logic",
  "perf",
  "cls-fallback",
  "sensitive",
] as const;
export type CardKind = (typeof CARD_KINDS)[number];

export interface RouteStep {
  step: string;
  agent?: string;
  reason?: string;
}

export interface QueueCard {
  id?: string;
  title: string;
  status: QueueStatus;
  severity?: string;
  pr?: string;
  closedAt?: string;
  page?: string;
  component?: string;
  reason?: string;
  from?: string;
  kind?: CardKind;
  /** The triager's plan, in order: each step carries why it is there (`phases/triage-fix.md`). */
  route?: RouteStep[];
  routeReason?: string;
  /** The fix round that carried the card (`migration.json` writes it on triaged cards). */
  round?: number;
}

const STATUSES: Record<string, QueueStatus> = {
  todo: "todo",
  open: "todo",
  queued: "todo",
  in_progress: "in_progress",
  "in-progress": "in_progress",
  wip: "in_progress",
  in_review: "in_review",
  "in-review": "in_review",
  review: "in_review",
  done: "done",
  closed: "done",
  resolved: "done",
  fixed: "done",
  deferred: "deferred",
};

const str = (v: unknown) =>
  typeof v === "string" && v.trim() ? v.trim() : typeof v === "number" ? String(v) : undefined;

// A bare string is a step with no stated reason; an object without a `step` is not a step.
const parseRouteStep = (r: unknown): RouteStep | null => {
  if (typeof r === "string") return r.trim() ? { step: r.trim() } : null;
  const o = r as Record<string, unknown> | null;
  const step = o && typeof o === "object" ? str(o.step) : undefined;
  return step ? { step, agent: str(o?.agent), reason: str(o?.reason) } : null;
};

export function parseQueueItem(raw: unknown): QueueCard | null {
  if (typeof raw === "string") return parseQueueItem({ card: raw });
  if (!raw || typeof raw !== "object") return null;
  const o = raw as Record<string, unknown>;
  const text = str(o.title) ?? str(o.card);
  if (!text) return null;

  let status = STATUSES[(str(o.status) ?? "").toLowerCase()];
  let closedAt = str(o.closedAt);
  const closed = /^\s*CLOSED(?:\s+(\d{4}-\d{2}-\d{2}))?\s*:\s*/i.exec(text);
  if (closed && !status) {
    status = "done";
    closedAt ??= closed[1];
  }
  if (!status && /\b(IN PROGRESS|WIP)\b/.test(text)) status = "in_progress";

  const severity =
    str(o.severity)?.toLowerCase() ??
    /\[?\b(critical|high|medium|low)\b\]?/i.exec(text)?.[1]?.toLowerCase();
  const pr = str(o.pr)?.replace(/^#/, "") ?? /\bPRs?\s*#(\d+)/i.exec(text)?.[1];

  return {
    id: str(o.id),
    title: closed && !str(o.title) ? text.slice(closed[0].length) : text,
    status: status ?? "todo",
    severity,
    pr,
    closedAt,
    page: str(o.page),
    component: str(o.component),
    reason: str(o.reason),
    from: str(o.from),
    // An unknown kind is dropped, never guessed: a card with no kind gets the full chain.
    kind: CARD_KINDS.find((k) => k === str(o.kind)?.toLowerCase()),
    route: Array.isArray(o.route)
      ? o.route.map(parseRouteStep).filter((x): x is RouteStep => !!x)
      : undefined,
    routeReason: str(o.routeReason),
    round: typeof o.round === "number" && Number.isFinite(o.round) ? o.round : undefined,
  };
}

export const parseQueue = (items: unknown): QueueCard[] =>
  (Array.isArray(items) ? items : []).map(parseQueueItem).filter((c): c is QueueCard => c !== null);

/** `pr: "67,68,69"` (or `"#67, #68"`) is one card carried by several PRs; every number counts. */
export const prNumbers = (pr: string | undefined): number[] =>
  [...new Set((pr?.match(/\d+/g) ?? []).map(Number).filter((n) => n > 0))];

type PrWord = "open" | "draft" | "merged" | "closed" | "unknown";

export interface DerivedLane {
  status: QueueStatus;
  /** The card's PRs as one word: any open beats draft beats merged beats closed. `unknown` when nothing could be read. */
  prState: PrWord;
  /** The latest merge among its PRs. */
  mergedAt?: string;
  note?: string;
}

/**
 * The card's status from the strongest evidence, which is GitHub, not whoever last edited
 * `migration.json` (the orchestrator updates the queue when it remembers; the PR state is always
 * right). One function for both the board (read) and `parity queue sync` (write), so they never
 * disagree. Anything less than a full read of the PRs falls back to the queue's own word: a
 * `gh` that is down must not move a card.
 *  - any PR open: In review (a newer PR on a merged card pulls it back); drafts only: In progress
 *  - every PR merged (closed-superseded ones ignored): Done, unless the queue says `deferred` with
 *    a reason: the migration.json carries no timestamp, so a recorded deferral is taken as the
 *    later word, never overridden
 *  - every PR closed unmerged: back to To do, with a note
 */
export function deriveLane(
  card: Pick<QueueCard, "status" | "reason">,
  prs: Array<{ state: PrWord; mergedAt?: string }>,
): DerivedLane {
  const own: DerivedLane = { status: card.status, prState: "unknown" };
  if (!prs.length || prs.some((p) => p.state === "unknown")) return own;
  const has = (s: PrWord) => prs.some((p) => p.state === s);
  const mergedAt = prs.map((p) => p.mergedAt).filter((x): x is string => !!x).sort().at(-1);
  if (has("open")) return { status: "in_review", prState: "open" };
  if (has("draft")) return { status: "in_progress", prState: "draft" };
  if (has("merged")) {
    const kept = card.status === "deferred" && !!card.reason;
    return { status: kept ? "deferred" : "done", prState: "merged", mergedAt };
  }
  if (card.status === "deferred") return { ...own, prState: "closed" };
  return { status: "todo", prState: "closed", note: "PR closed without merge" };
}
