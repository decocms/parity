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
  // Only the structured `pr` field: a legacy row's free text mentions PRs it merely cites
  // ("follow-up of PR #12"), and a guessed PR would move the card on someone else's state.
  const pr = str(o.pr)?.replace(/^#/, "");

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

/**
 * `pr: "67,68,69"` (or `"#67, #68"`) is one card carried by several PRs. Strict on purpose: a
 * token is a bare number, `#n`, or a PR URL of THIS repo (`repo` = `owner/name`; no repo known
 * means no URL can be proven ours). Any other word ("follow-up of 12") makes the whole field
 * unreadable (`[]`, the card is left alone), and a URL of another repo is dropped. A digit run
 * inside a URL or a sentence is never a PR number here.
 * Mirrored in hooks/lib/queue-ops.mjs; tests/plugin/queue-from-gh.test.ts holds them to one table.
 */
export function prNumbers(pr: string | undefined, repo?: string): number[] {
  const out: number[] = [];
  for (const t of String(pr ?? "").split(/[\s,;]+/).filter(Boolean)) {
    const bare = /^#?(\d+)$/.exec(t);
    const url = /^https?:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/i.exec(t);
    if (!bare && !url) return [];
    if (url && url[1]?.toLowerCase() !== repo?.toLowerCase()) continue;
    const n = Number(bare?.[1] ?? url?.[2]);
    if (n > 0 && !out.includes(n)) out.push(n);
  }
  return out;
}

/**
 * Cards named by a PR's title or branch, and the PR appended to their `pr`: the PR is usually opened by
 * `runner`, whose dispatch names no card, so the id in the title is the only link there is. Tokens are
 * maximal `[a-z0-9]+(-[a-z0-9]+)*` runs (a hyphenated id stays whole; `+`, `/`, `:` separate ids). A token
 * equal to an id is an exact hit; only with no exact card does the longest id that is a prefix at a hyphen
 * boundary match (title CHECK-ZERO-4, no such card, card CHECK-ZERO), and `via` says so. An id needs a
 * digit or hyphen: a bare-word card ("A", "home") would match ordinary prose. Mutates `queue` rows;
 * `only` (queue sync: the ids that had no PR when the pass began) leaves every other card alone, while an eligible card still collects all its PRs. Mirrored in hooks/lib/queue-ops.mjs.
 */
export function linkPrCards(
  queue: unknown[],
  pr: { number: number; title?: string; headRefName?: string },
  opts: { repo?: string; only?: ReadonlySet<string> } = {},
): Array<{ card: string; via: string }> {
  const rows = queue.filter(
    (o): o is Record<string, unknown> =>
      !!o && typeof o === "object" && /[\d-]/.test(String((o as { id?: unknown }).id ?? "")) && !!String((o as { id?: unknown }).id).trim(),
  );
  const ids = rows.map((o) => String(o.id).trim().toLowerCase());
  const hits = new Map<string, string>();
  const text = `${pr.title ?? ""}\n${pr.headRefName ?? ""}`.toLowerCase();
  for (const tok of text.match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? []) {
    if (ids.includes(tok)) {
      hits.set(tok, "exact");
      continue;
    }
    const pre = ids.filter((i) => tok.startsWith(`${i}-`));
    const best = Math.max(0, ...pre.map((i) => i.length));
    for (const i of pre) if (i.length === best && !hits.has(i)) hits.set(i, `prefix:${tok}`);
  }
  const linked: Array<{ card: string; via: string }> = [];
  rows.forEach((o, k) => {
    const via = hits.get(ids[k] as string);
    if (!via) return;
    const raw = String(o.pr ?? "").trim();
    const own = prNumbers(raw, opts.repo);
    if (own.includes(pr.number) || (raw && !own.length) || (opts.only && !opts.only.has(String(o.id)))) return;
    o.pr = [...own, pr.number].join(",");
    linked.push({ card: String(o.id), via });
  });
  return linked;
}

/** The note `deriveLane` and the hook write for a PR closed unmerged; the only note they may also clear. */
export const CLOSED_NOTE = "PR closed without merge";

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
 *  - every PR merged (closed-superseded ones ignored): Done
 *  - all of the above except a `deferred` card with a reason: migration.json carries no timestamp,
 *    so a recorded deferral is taken as the later word and never overridden
 *  - every PR closed unmerged: back to To do, with a note; a done card is never demoted
 */
export function deriveLane(
  card: Pick<QueueCard, "status" | "reason">,
  prs: Array<{ state: PrWord; mergedAt?: string }>,
): DerivedLane {
  const own: DerivedLane = { status: card.status, prState: "unknown" };
  if (!prs.length || prs.some((p) => p.state === "unknown")) return own;
  const has = (s: PrWord) => prs.some((p) => p.state === s);
  const mergedAt = prs.map((p) => p.mergedAt).filter((x): x is string => !!x).sort().at(-1);
  // A recorded deferral (with its reason) is a decision, never overridden by a PR, open or merged.
  const kept = card.status === "deferred" && !!card.reason;
  if (has("open")) return { status: kept ? card.status : "in_review", prState: "open" };
  if (has("draft")) return { status: kept ? card.status : "in_progress", prState: "draft" };
  if (has("merged")) return { status: kept ? card.status : "done", prState: "merged", mergedAt };
  // Every PR closed unmerged. A done card (a legacy `CLOSED` row, a merged-then-reverted one) is
  // never demoted on that evidence, and a deferred one keeps its place.
  if (card.status === "deferred" || card.status === "done") return { ...own, prState: "closed" };
  return { status: "todo", prState: "closed", note: CLOSED_NOTE };
}
