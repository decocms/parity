/**
 * Catch the plan up with what the run already did. The orchestrator tracks work in its own
 * queue and cards, so a finished run can leave every plan row `pending` — and then every
 * progress surface (hub bars, board, `status` events) reads "Done 0". This reads the evidence the
 * run left on disk and PROPOSES moves; the caller applies them through the same setters a person
 * would use, so the `status` events fire.
 *
 * Rules that keep it from inventing progress:
 *  - it moves a row FORWARD (pending → partial → done, page pending|code → done), except the
 *    reopen above;
 *  - a row the run or a person settled as `as-is` / `upgrade` / `skipped` / `vanished` is never
 *    touched: those are decisions, and "done" would erase the reason;
 *  - a measured `fail` (the latest `verified`) always outranks an inferred `done`: no rule here sets
 *    `done` over it. "On a closed page" is only a CANDIDATE for done, applied when nothing
 *    measured it different from prod (an `inconclusive` reading does not block, it is shown);
 *  - the one backwards move: a `done` that an AUTOMATIC rule set (statusSource, or for older rows
 *    a `by: reconcile` done event) goes back to `partial` when its latest verification is `fail`.
 *    A `done` a person or the orchestrator chose is only listed, never reopened;
 *  - a component is `done` only with merge AND approval evidence (or a passing recorded
 *    verification, or its page closed); merge alone is `partial`;
 *  - `proposeEvidenceMoves` (below) covers runs where a transpile script ported most code before
 *    any card existed: ported = target file exists + build green; done = ported + on a closed
 *    page + no open finding. Missing data is a reason to HOLD, never a pass.
 */
import {
  AUTOMATIC_SOURCES,
  type ComponentStatus,
  type MigrationPlan,
  type PageStatus,
  type PlanComponent,
  type StatusSource,
  key,
} from "./plan.ts";

export interface ComponentMove {
  kind: "component";
  name: string;
  from: ComponentStatus;
  to: ComponentStatus;
  why: string;
  note?: string;
  /** What to record as the row's `statusSource` when applied. */
  source?: StatusSource;
  /** An automatic `done` sent back because a later measurement failed. */
  reopen?: boolean;
  /** Shown in the dry run next to the move. */
  warn?: string;
}
export interface PageMove {
  kind: "page";
  name: string;
  from: PageStatus;
  to: PageStatus;
  why: string;
}
export type PlanMove = ComponentMove | PageMove;

/** The slice of `migration.json` this reads. Everything optional: runs differ in what they wrote. */
export interface ReconcileState {
  pagesClosed?: { page?: string }[];
  decisions?: { component?: string; decision?: string; text?: string; why?: string }[];
}

type Ev = { type?: string; [k: string]: unknown };

const RANK: Record<string, number> = { pending: 0, partial: 1, done: 2 };

/**
 * Plan pages named by a `pagesClosed` entry. The orchestrator writes free text here: an exact
 * path, a glob (`/ajuda/*`), or a list (`PDPs: /a/p, /b/p`). Tokenise and match each.
 */
function closedPaths(entry: string, pages: string[]): string[] {
  const norm = (p: string) => p.replace(/\/+$/, "") || "/";
  const out = new Set<string>();
  for (const raw of entry.split(/[\s,;]+/)) {
    const tok = raw.replace(/[:)(]+$/, "");
    if (!tok.startsWith("/")) continue;
    if (tok.endsWith("/*")) {
      const prefix = tok.slice(0, -1);
      for (const p of pages) if (p.startsWith(prefix)) out.add(p);
    } else {
      for (const p of pages) if (p === tok || norm(p) === norm(tok)) out.add(p);
    }
  }
  return [...out];
}

/**
 * Did an automatic rule set this row's `done`? New rows say so in `statusSource`. Older rows carry
 * no source, so the only proof is a `status` event to done whose last writer was `reconcile`;
 * without it the row is treated as a decision (never reopened).
 */
function automaticDone(c: PlanComponent, events: Ev[]): boolean {
  if (c.statusSource) return AUTOMATIC_SOURCES.includes(c.statusSource);
  const last = events
    .filter((e) => e.type === "status" && e.kind === "component" && e.to === "done" && typeof e.name === "string" && key(e.name) === key(c.name))
    .pop();
  return last?.by === "reconcile";
}

export function proposePlanMoves(
  plan: MigrationPlan,
  state: ReconcileState,
  events: Ev[],
  held: Held[] = [],
): PlanMove[] {
  const moves: PlanMove[] = [];
  const pageMoves = new Map<string, PageMove>();
  const target = new Map<string, { to: ComponentStatus; why: string; note?: string; source?: StatusSource }>();
  const want = (name: string, to: ComponentStatus, why: string, source: StatusSource, note?: string) => {
    const k = key(name);
    const cur = target.get(k);
    // done beats partial; a recorded decision (set directly on `target`) beats both.
    if (cur && (RANK[cur.to] ?? 0) >= (RANK[to] ?? 0)) return;
    target.set(k, { to, why, source, ...(note ? { note } : {}) });
  };

  // Pages closed in migration.json.
  const paths = plan.pages.map((p) => p.path);
  const closed = new Set<string>();
  for (const c of state.pagesClosed ?? []) {
    for (const p of closedPaths(c.page ?? "", paths)) closed.add(p);
  }
  for (const page of plan.pages) {
    const cur = page.status ?? "pending";
    if (!closed.has(page.path) || cur === "done" || cur === "skipped") continue;
    pageMoves.set(page.path, {
      kind: "page",
      name: page.path,
      from: cur,
      to: "done",
      why: "closed in migration.json pagesClosed",
    });
    // A closed page met its parity gate with these components rendering: they are done unless a
    // decision (as-is/upgrade) already settled them differently — those rows are skipped below.
    for (const c of page.components ?? []) want(c, "done", `on closed page ${page.path}`, "page-closed");
  }

  // Merged PRs recorded in events, with the approval that came with them.
  const merged = new Map<string, boolean>(); // component key → approved
  for (const e of events) {
    if (!["commit", "card-closed", "card-merged"].includes(String(e.type))) continue;
    if (typeof e.component !== "string" || !(e.merged || e.sha || e.pr)) continue;
    const approved = e.qa === "pass" || e.approved === true;
    const k = key(e.component);
    merged.set(k, (merged.get(k) ?? false) || approved);
  }
  for (const c of plan.components) {
    const k = key(c.name);
    const passed = c.verified?.verdict === "pass";
    if (merged.has(k)) {
      if (merged.get(k) || passed) want(c.name, "done", "merged PR with QA approval", "reconcile");
      else want(c.name, "partial", "merged PR, no approval recorded", "reconcile");
    } else if (passed) want(c.name, "done", "recorded verification: pass", "verify");
  }

  // Delegated as-is / upgrade decisions that name their component.
  const decisions: NonNullable<ReconcileState["decisions"]> = [
    ...(state.decisions ?? []),
    ...(events.filter((e) => e.type === "decision") as NonNullable<ReconcileState["decisions"]>),
  ];
  for (const d of decisions) {
    if (!d?.component) continue;
    const m = /^\s*(as-is|upgrade)\b/i.exec(d.decision ?? d.text ?? "");
    if (m) target.set(key(d.component), { to: m[1]?.toLowerCase() as ComponentStatus, why: "recorded decision", source: "orchestrator", note: d.why });
  }

  for (const c of plan.components) {
    const failed = c.verified?.verdict === "fail";
    if (c.status === "done" && failed) {
      const at = c.verified?.at ?? "?";
      if (automaticDone(c, events)) {
        const prior = c.reference?.note?.trim();
        const why = `reopen: verification ${at} measured it different from ${c.verified?.against ?? "prod"}; its done was automatic`;
        moves.push({
          kind: "component", name: c.name, from: "done", to: "partial", why, reopen: true, source: "reconcile",
          note: [prior, `reopened ${at}: failed verification outranks an automatic done`].filter(Boolean).join(" — "),
        });
      } else {
        held.push({ name: c.name, why: `done set by ${c.statusSource ?? "a person or the orchestrator"} but latest verification is fail (${at}): left as is` });
      }
      continue;
    }
    const t = target.get(key(c.name));
    if (!t || t.to === c.status) continue;
    // Settled-by-decision rows stay; so does anything that would go backwards.
    if (["as-is", "upgrade", "skipped", "vanished"].includes(c.status)) continue;
    if ((RANK[t.to] ?? 3) <= (RANK[c.status] ?? 0) && t.to !== "as-is" && t.to !== "upgrade") continue;
    if ((t.to === "as-is" || t.to === "upgrade") && c.status === "done") continue;
    // A measured fail outranks every inferred done: the rule that proposed it did not see the audit.
    if (t.to === "done" && failed) {
      held.push({ name: c.name, why: `${t.why} would say done, but the latest verification is fail (${c.verified?.at ?? "?"})` });
      continue;
    }
    moves.push({
      kind: "component", name: c.name, from: c.status, to: t.to, why: t.why,
      ...(t.source ? { source: t.source } : {}),
      ...(t.note ? { note: t.note } : {}),
      ...(t.to === "done" && c.verified?.verdict === "inconclusive" ? { warn: "latest verification is inconclusive, not a pass" } : {}),
    });
  }
  return [...pageMoves.values(), ...moves];
}

/** What `proposeEvidenceMoves` can see. `null` = that source could not be read, which is not "empty". */
export interface EvidenceInputs {
  /** Component key → repo-relative file in the target repo. null = no target repo to look in. */
  targetFiles: Map<string, string> | null;
  /** The orchestrator's `phase` from migration.json, plus phase-change events. */
  state: ReconcileState & { phase?: string };
  events: Ev[];
  /** Issues of the latest closing report. null = no report found. */
  issues: { id?: string; check?: string; summary?: string; details?: string; accepted?: unknown }[] | null;
  /** migration.json `queue[]` entries (free prose or objects). */
  queue: unknown[];
  /** hunt/known.json items; null = file absent. */
  known: { id?: string; title?: string; status?: string; files?: string[]; fingerprint?: string }[] | null;
}
export interface Held {
  name: string;
  why: string;
}

// Phases that can only be entered once `build-green` passed (SKILL.md phase order).
const AFTER_BUILD = new Set([
  "content", "nav-strategy", "triage", "fix", "parity", "performance", "benchmark",
  "qa-sweep", "source-drift", "stack-review", "done",
]);

function mentions(text: string, c: { name: string; liveType?: string; selector?: string | null }): boolean {
  const t = text.toLowerCase();
  const word = (w: string) => new RegExp(`(^|[^a-z0-9])${w.toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`).test(t);
  return word(c.name) || Boolean(c.liveType && word(c.liveType)) || Boolean(c.selector && t.includes(c.selector.toLowerCase()));
}

/**
 * Evidence-based moves for rows no event spoke for. Returns what it moved AND what it held back
 * with the reason, so the dry-run explains every row it left alone.
 */
export function proposeEvidenceMoves(
  plan: MigrationPlan,
  inp: EvidenceInputs,
  skip: Set<string>,
): { moves: ComponentMove[]; held: Held[] } {
  const moves: ComponentMove[] = [];
  const held: Held[] = [];
  const buildGreen =
    AFTER_BUILD.has(inp.state.phase ?? "") ||
    inp.events.some((e) => e.type === "phase-change" && AFTER_BUILD.has(String(e.phase)));

  const paths = plan.pages.map((p) => p.path);
  const closed = new Set<string>(plan.pages.filter((p) => p.status === "done").map((p) => p.path));
  for (const c of inp.state.pagesClosed ?? []) for (const p of closedPaths(c.page ?? "", paths)) closed.add(p);

  const openQueue = inp.queue.filter(
    (q) => !/\b(closed|settled|done|merged|dropped)\b/i.test(typeof q === "string" ? q : JSON.stringify(q)),
  );

  for (const c of plan.components) {
    if (skip.has(key(c.name))) continue;
    if (!["pending", "partial"].includes(c.status)) continue; // as-is/upgrade/skipped/vanished/done stay
    const hold = (why: string) => held.push({ name: c.name, why });

    if (!inp.targetFiles) { hold("target repo not given: ported not evaluable"); continue; }
    const file = inp.targetFiles.get(key(c.name));
    if (!file) { hold("no target file"); continue; }
    if (!buildGreen) { hold(`target file ${file} exists, build not recorded green`); continue; }
    if (c.status === "pending") {
      moves.push({ kind: "component", name: c.name, from: "pending", to: "partial", source: "reconcile", why: `ported: ${file} exists, build green` });
    }

    const appears = plan.pages.filter((p) => (p.components ?? []).some((n) => key(n) === key(c.name)));
    if (!appears.length) { hold("not measured: on no page"); continue; }
    const page = appears.find((p) => closed.has(p.path));
    if (!page) { hold("not on any closed page"); continue; }
    if (c.verified?.verdict === "fail") { hold("recorded verification: fail"); continue; }
    if (!inp.issues) { hold("not measured: no closing report to check findings against"); continue; }

    const issue = inp.issues.find(
      (i) => !i.accepted && mentions(`${i.summary ?? ""} ${i.details ?? ""}`, c),
    );
    if (issue) { hold(`open finding: ${issue.check ?? "?"} ${c.name}`); continue; }
    if (openQueue.some((q) => mentions(typeof q === "string" ? q : JSON.stringify(q), c))) {
      hold("open queue card naming it"); continue;
    }
    const k = (inp.known ?? []).find(
      (i) => i.status === "open" && mentions(`${i.title ?? ""} ${i.fingerprint ?? ""} ${(i.files ?? []).join(" ")}`, c),
    );
    if (k) { hold(`open hunter item: ${k.id ?? k.title}`); continue; }

    moves.push({ kind: "component", name: c.name, from: c.status, to: "done", source: "reconcile", why: `ported, on closed page ${page.path}, no open finding`, ...(c.verified?.verdict === "inconclusive" ? { warn: "latest verification is inconclusive, not a pass" } : {}) });
  }
  // A pending row that reached `done` should show one move, not two.
  const done = new Set(moves.filter((m) => m.to === "done").map((m) => m.name));
  return { moves: moves.filter((m) => !(m.to === "partial" && done.has(m.name))), held };
}
