/**
 * Catch the plan up with what the run already did. The orchestrator tracks work in its own
 * queue and cards, so a finished run can leave every plan row `pending` — and then every
 * progress surface (hub bars, board, `status` events) reads "Done 0". This reads the evidence the
 * run left on disk and PROPOSES moves; the caller applies them through the same setters a person
 * would use, so the `status` events fire.
 *
 * Rules that keep it from inventing progress:
 *  - it only moves a row FORWARD (pending → partial → done, page pending|code → done);
 *  - a row the run or a person settled as `as-is` / `upgrade` / `skipped` / `vanished` is never
 *    touched: those are decisions, and "done" would erase the reason;
 *  - a component is `done` only with merge AND approval evidence (or a passing recorded
 *    verification, or its page closed); merge alone is `partial`.
 */
import { type ComponentStatus, type MigrationPlan, type PageStatus, key } from "./plan.ts";

export interface ComponentMove {
  kind: "component";
  name: string;
  from: ComponentStatus;
  to: ComponentStatus;
  why: string;
  note?: string;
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

export function proposePlanMoves(
  plan: MigrationPlan,
  state: ReconcileState,
  events: Ev[],
): PlanMove[] {
  const moves: PlanMove[] = [];
  const pageMoves = new Map<string, PageMove>();
  const target = new Map<string, { to: ComponentStatus; why: string; note?: string }>();
  const want = (name: string, to: ComponentStatus, why: string, note?: string) => {
    const k = key(name);
    const cur = target.get(k);
    // done beats partial; a recorded decision (set directly on `target`) beats both.
    if (cur && (RANK[cur.to] ?? 0) >= (RANK[to] ?? 0)) return;
    target.set(k, { to, why, ...(note ? { note } : {}) });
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
    for (const c of page.components ?? []) want(c, "done", `on closed page ${page.path}`);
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
      if (merged.get(k) || passed) want(c.name, "done", "merged PR with QA approval");
      else want(c.name, "partial", "merged PR, no approval recorded");
    } else if (passed) want(c.name, "done", "recorded verification: pass");
  }

  // Delegated as-is / upgrade decisions that name their component.
  const decisions: NonNullable<ReconcileState["decisions"]> = [
    ...(state.decisions ?? []),
    ...(events.filter((e) => e.type === "decision") as NonNullable<ReconcileState["decisions"]>),
  ];
  for (const d of decisions) {
    if (!d?.component) continue;
    const m = /^\s*(as-is|upgrade)\b/i.exec(d.decision ?? d.text ?? "");
    if (m) target.set(key(d.component), { to: m[1]?.toLowerCase() as ComponentStatus, why: "recorded decision", note: d.why });
  }

  for (const c of plan.components) {
    const t = target.get(key(c.name));
    if (!t || t.to === c.status) continue;
    // Settled-by-decision rows stay; so does anything that would go backwards.
    if (["as-is", "upgrade", "skipped", "vanished"].includes(c.status)) continue;
    if ((RANK[t.to] ?? 3) <= (RANK[c.status] ?? 0) && t.to !== "as-is" && t.to !== "upgrade") continue;
    if ((t.to === "as-is" || t.to === "upgrade") && c.status === "done") continue;
    moves.push({ kind: "component", name: c.name, from: c.status, to: t.to, why: t.why, ...(t.note ? { note: t.note } : {}) });
  }
  return [...pageMoves.values(), ...moves];
}
