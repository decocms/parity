/**
 * What a page loop writes down. `router-input.ts` is its reader, and the two have to agree: an ending the
 * reader does not understand is a step that runs for ever, or one that passes without having passed.
 */
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { brief } from "../agent-runtime/redact.mjs";
import { proofGate } from "../commands/qa.ts";
import { agentIssues, applyCardReview, readCardReview } from "../commands/sweep.ts";
import { type MigrationEvent, emitEvent } from "../events.ts";
import { normPath } from "../migrate/coverage.ts";
import { loadPlan } from "../migrate/plan.ts";
import { writeStateAtomic } from "../migrate/state-file.ts";
import { inScope, resolveRoutesScope } from "../scope/routes.ts";
import { pairRuns } from "../timeline/compute.ts";
import { readEvents, readJson } from "./data.ts";
import { withWriteLock } from "./dir-lock.ts";
import { patchOverlay } from "./queue-overlay.ts";
import { type RouterCard, type RouterRun, idOf, sorted } from "./router.ts";

// biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
export type Json = Record<string, any>;
/** `aborted`: we stopped it, so it counts as no attempt. */
export type StepOutcome = NonNullable<RouterRun["outcome"]> | "aborted";

// ---- migration.json -------------------------------------------------------------------------------

export function patchState(
  dir: string,
  keys: string[],
  f: (state: Json) => void,
  by = "page-loop",
): void {
  withWriteLock(dir, () => {
    const state = JSON.parse(readFileSync(join(dir, "migration.json"), "utf8")) as Json;
    f(state);
    writeStateAtomic(dir, state);
  });
  for (const key of keys) emitEvent(dir, "state-set", { key, by });
}

export function setRound(dir: string, round: number): void {
  if (Number(readJson<Json>(join(dir, "migration.json"))?.round ?? 0) >= round) return;
  patchState(dir, ["round"], (s) => {
    s.round = Math.max(Number(s.round) || 0, round);
  });
}

/**
 * `state.gates[<pr>]`, which is what `parity route check` judges the diff against. Written whole, from the
 * runs that judged THIS diff, just before that check: a gate left there by an earlier version of the PR
 * would be an approval nobody gave.
 */
export function setGates(
  dir: string,
  pr: number,
  route: string[],
  runs: RouterRun[],
  cards: RouterCard[],
): void {
  const ids = new Set(cards.map(idOf));
  const gate: Json = { pr, route: route.map((step) => ({ step })), steps: {} };
  // In the router's order: the reader puts what a person answered after everything else, however old it is.
  const inTime = sorted(
    runs,
    (r) => r.startMs,
    (r) => r.id,
  );
  for (const step of route) {
    const last = inTime.filter((r) => r.step === step && r.cards.some((c) => ids.has(c))).at(-1);
    // No run and still past: the router took the approval recorded before this loop.
    const ok = last ? last.outcome === "ok" : cards.every((c) => c.recorded.includes(step));
    if (step === "reviewer") gate.review = ok ? "approved" : "changes";
    else if (step === "security") gate.security = ok ? "approved" : "changes";
    else if (step === "qa") gate.qa = ok ? "identical" : "differs";
    else if (step === "deterministic")
      gate.qa ??= { mode: "deterministic", verdict: ok ? "identical" : "inconclusive" };
    else gate.steps[step] = ok ? "passed" : "failed";
  }
  // Only the count of qa's cycles is carried over: it is no approval. Any other gate already there judged an
  // earlier version of the PR, and `route check` would take it for one of this diff.
  patchState(dir, ["gates"], (s) => {
    const cycles = s.gates?.[pr]?.qaCycles;
    s.gates = {
      ...s.gates,
      [pr]: { ...(cycles === undefined ? {} : { qaCycles: cycles }), ...gate },
    };
  });
}

// ---- steps ----------------------------------------------------------------------------------------

export function startStep(
  dir: string,
  s: {
    id: string;
    step: string;
    cards: string[];
    page: string;
    round: number;
    /** The PR head it judged: two verdicts on one commit must agree (`feedback-signals.ts`). */
    sha?: string;
    /** `parity` when it ran a parity command: its failure is parity's, not GitHub's or the deploy's. */
    command?: "parity" | "target";
    /** The parity commands it runs, by name only (`heatmap`, `route check`). */
    commands?: string[];
  },
): void {
  emitEvent(dir, "step-start", s);
}

export function stopStep(
  dir: string,
  s: {
    id: string;
    step: string;
    page: string;
    outcome: StepOutcome;
    reason?: string;
    /** A page to read, apart from `reason`: the redaction there takes a long path for a secret. */
    logUrl?: string;
  },
): void {
  emitEvent(dir, "step-stop", {
    ...s,
    reason: s.reason && brief(s.reason, 600),
    logUrl: s.logUrl && plainUrl(s.logUrl),
  });
}
/** Without the places a URL carries a credential in: the user, the query, the fragment. */
function plainUrl(url: string): string | undefined {
  if (!/^https?:/.test(url) || !URL.canParse(url)) return undefined;
  const { origin, pathname } = new URL(url);
  return origin + pathname;
}

/** An agent's end, when its dispatch did not write one: it never started, or its worker is gone. */
export function closeAgent(
  dir: string,
  a: { id: string; agent: string; cards?: string[]; page: string; round?: number },
  status: string,
  reason = "",
): void {
  const mine = readEvents(dir).filter((e) => e.id === a.id);
  if (mine.some((e) => e.type === "agent-stop")) return;
  const agent = `parity:${a.agent.replace(/^parity:/, "")}`;
  const about = { agent, id: a.id, card: a.cards?.join("+") || undefined, round: a.round };
  if (!mine.some((e) => e.type === "agent-start"))
    emitEvent(dir, "agent-start", { ...about, page: a.page, source: "page-loop" });
  emitEvent(dir, "agent-stop", {
    ...about,
    ok: false,
    status,
    signal: `${status}: ${brief(reason, 140)}`,
    reason: brief(reason, 300),
    source: "page-loop",
  });
}

/**
 * Close what an earlier loop of this page left open. Only the holder of the page's lease may: it is what
 * says the earlier loop is gone. Without this the page would wait for a dead agent for hours.
 */
export function closeLost(dir: string, page: string): number {
  const events = readEvents(dir);
  const here = (p: unknown) => typeof p === "string" && normPath(p) === normPath(page);
  const ours = new Set(
    events.flatMap((e) => (e.type === "agent-start" && e.source === "dispatch" ? [e.id] : [])),
  );
  const why = "its loop ended without closing it";
  const agents = pairRuns(events).runs.filter(
    (r) => r.stopMs === undefined && r.id && ours.has(r.id) && here(r.page),
  );
  for (const r of agents)
    closeAgent(
      dir,
      { id: r.id as string, agent: r.agent, page, round: r.round, cards: r.card?.split("+") },
      "lost",
      why,
    );
  const stopped = new Set(events.flatMap((e) => (e.type === "step-stop" ? [e.id] : [])));
  const steps = events.filter((e) => e.type === "step-start" && !stopped.has(e.id) && here(e.page));
  for (const e of steps)
    stopStep(dir, { id: String(e.id), step: String(e.step), page, outcome: "lost", reason: why });
  return agents.length + steps.length;
}

// ---- cards ----------------------------------------------------------------------------------------

/** Put a PR on the cards it carries. By the branch the loop made: a finding's id cannot be read back from a branch name. */
export function linkPr(dir: string, cards: RouterCard[], pr: number): void {
  const raw = (readJson<Json>(join(dir, "migration.json"))?.queue ?? []) as Json[];
  patchOverlay(
    dir,
    Object.fromEntries(
      cards.map((c) => {
        const row = raw.find((r) => (r?.id ?? r?.title) === idOf(c));
        const was = {
          pr: row?.pr ?? null,
          status: row?.status ?? null,
          prState: row?.prState ?? null,
        };
        return [idOf(c), { pr: String(pr), status: "in_review", prState: "open", was }];
      }),
    ),
  );
  for (const c of cards)
    emitEvent(dir, "card-pr-linked", { card: idOf(c), pr, by: "page-loop", via: "branch" });
}

/** Close cards whose defect is not there. `done`, like a merged one: a finding filed again opens a new card. */
export function closeNotThere(dir: string, cards: RouterCard[]): void {
  const raw = (readJson<Json>(join(dir, "migration.json"))?.queue ?? []) as Json[];
  patchOverlay(
    dir,
    Object.fromEntries(
      cards.map((c) => {
        const row = raw.find((r) => (r?.id ?? r?.title) === idOf(c));
        const was = { status: row?.status ?? null, note: row?.note ?? null };
        const note = "Closed with no change: neither its author nor QA found the defect.";
        return [idOf(c), { status: "done", note, was }];
      }),
    ),
  );
  // No PR will close the owner's task (`parity queue sync` does, on a merge), so its card does here.
  for (const c of cards)
    if (c.from === "owner")
      emitEvent(dir, "task-status", {
        ...{ task: idOf(c), status: "done", by: "page-loop" },
        reason: "Nada mudou: o agente e o QA olharam a página e ela já está como você pediu.",
      });
}

/** A writer that says it ended well and lists no file it changed. A list left out says nothing. */
export const foundNothing = (r: Json): boolean =>
  r.ok === true && !r.pr_url && Array.isArray(r.files_changed) && !r.files_changed.length;

/** The fields of the last `PARITY_RESULT` line, as the agent wrote them. */
export function resultOf(reply = ""): Json {
  const line = reply
    .split("\n")
    .filter((l) => /PARITY_RESULT:\s*\{/.test(l))
    .at(-1);
  try {
    return JSON.parse(line?.replace(/^.*?PARITY_RESULT:\s*/, "") ?? "{}") ?? {};
  } catch {
    return {};
  }
}

/** The triager plans each card's route in its reply; the filing comes two steps later, maybe in another process. */
export function saveRoutes(issues: string, text = ""): void {
  const line = text
    .split("\n")
    .filter((l) => l.includes("PARITY_RESULT:"))
    .at(-1);
  try {
    const said = JSON.parse(line?.replace(/^.*?PARITY_RESULT:\s*/, "") ?? "");
    const { routes, deferred, blocked } = said;
    if (routes) writeFileSync(routesFile(issues), JSON.stringify(routes, null, 2));
    writeFileSync(leftOutFile(issues), JSON.stringify({ deferred, blocked }, null, 2));
  } catch {
    /* no routes to read: the cards then get the full chain, which is the default for missing data */
  }
}
const routesFile = (issues: string) => join(dirname(issues), "routes.json");
const leftOutFile = (issues: string) => join(dirname(issues), "left-out.json");

/**
 * The round is triaged again on a newer measurement: what the older triage left would be filed as this one's, and the
 * review that held its drafts would hold these, by id.
 */
export function dropTriage(issues: string): void {
  const review = join(dirname(issues), "card-review.json");
  for (const f of [issues, review, routesFile(issues), leftOutFile(issues)])
    rmSync(f, { force: true });
}

interface LeftOut {
  kind: "deferred" | "blocked";
  page?: string;
  reason: string;
}
/** What a triage saw and did not draft, from its file and from its reply: agents write it in either, as a line or an object. */
function leftOut(issues: string): LeftOut[] {
  const files = [readJson<Json>(issues), readJson<Json>(leftOutFile(issues))];
  const items = (["deferred", "blocked"] as const).flatMap((kind) =>
    files
      .flatMap((f) => f?.[kind] ?? [])
      .flatMap((x: unknown): LeftOut[] => {
        const o = x && typeof x === "object" ? (x as Json) : undefined;
        const text = o
          ? [o.id, o.summary ?? o.what, o.reason, o.status].filter(Boolean).join(": ")
          : x;
        const reason = brief(text || (o ? JSON.stringify(o) : ""), kind === "blocked" ? 600 : 240);
        const page = typeof o?.page === "string" ? o.page : /^\/[^\s:,;]*/.exec(reason)?.[0];
        return reason ? [{ kind, ...(page ? { page: brief(page, 200) } : {}), reason }] : [];
      }),
  );
  return [...new Map(items.map((i) => [leftOutKey(i), i])).values()];
}
const leftOutKey = (i: LeftOut) => `${i.kind} ${i.page ?? ""} ${i.reason}`.toLowerCase();

/** What the triages of `page` left for a person to decide, by round. */
export const leftToOwner = (events: MigrationEvent[], page: string) =>
  events.flatMap((e) =>
    e.type === "findings-left-out" && normPath(String(e.page)) === page && Array.isArray(e.items)
      ? (e.items as LeftOut[])
          .filter((i) => i.kind === "blocked")
          .map((i) => ({ round: Number(e.round), reason: i.reason }))
      : [],
  );

/** Left-out items in one event. The rest are counted, and said by the next filing that still has them. */
const MAX_LEFT_OUT = 20;
/**
 * Said once per page: a triage repeats in each round what it does not draft. Not what it leaves for a person: that is
 * asked with its round (`leftToOwner`), so a round that asks it again says it again.
 */
export function sayLeftOut(dir: string, issues: string, page: string, round: number): void {
  const said = new Set(
    readEvents(dir).flatMap((e) =>
      e.type === "findings-left-out" && e.page === page && Array.isArray(e.items)
        ? (e.items as LeftOut[]).map(leftOutKey)
        : [],
    ),
  );
  const items = leftOut(issues)
    .filter((i) => i.kind === "blocked" || !said.has(leftOutKey(i)))
    // What was never said first: the repeats must not take its place in the event.
    .sort((a, b) => Number(said.has(leftOutKey(a))) - Number(said.has(leftOutKey(b))));
  if (!items.length) return;
  emitEvent(dir, "findings-left-out", {
    ...{ page, round, count: items.length, items: items.slice(0, MAX_LEFT_OUT) },
    text: items
      .slice(0, 3)
      .map((i) => i.reason)
      .join("; "),
  });
}

/**
 * A page the triage left to its own loop, which answers 404 and is not in the plan: no loop has it, so nobody would
 * build it. It becomes a card of the page that links to it. One the migration does not cover is not ours to build.
 */
function unplanned(dir: string, issues: string): Array<{ id: string; path: string; why: string }> {
  const pages = loadPlan(dir)?.pages;
  const routes = resolveRoutesScope(dir);
  if (!pages || routes.state === "invalid") return [];
  const known = new Set(pages.map((p) => normPath(p.path)));
  return leftOut(issues).flatMap((i) => {
    if (!i.page?.startsWith("/") || !/\b404\b/.test(i.reason)) return [];
    const path = normPath(i.page);
    if (known.has(path) || (routes.state === "valid" && !inScope(path, routes.scope))) return [];
    return [{ id: `triage:unplanned:${path}`, path, why: i.reason }];
  });
}

/** The filed findings as cards of the queue. A finding already there is left alone; one that was done comes back as a new card. */
export function addCards(
  dir: string,
  issues: string,
  page: string,
  round: number,
  /** The source that found them: `triage`, or the round's `verify` and `hunt`. */
  from = "triage",
): string[] {
  const raw = JSON.parse(readFileSync(issues, "utf8"));
  const parsed = agentIssues.parse(Array.isArray(raw) ? raw : raw?.issues);
  const review = readCardReview(dirname(issues));
  const routes = existsSync(routesFile(issues)) ? (readJson<Json>(routesFile(issues)) ?? {}) : {};
  const { proven } = proofGate(applyCardReview(parsed, review).issues, (p) =>
    existsSync(p.startsWith("/") ? p : join(dirname(issues), p)),
  );
  const added: string[] = [];
  patchState(dir, ["queue"], (s) => {
    const queue: Json[] = Array.isArray(s.queue) ? s.queue : [];
    const overlay = readJson<Json>(join(dir, "queue-sync.json"))?.cards ?? {};
    /** The id a finding gets as a card now; null = an open card has it. */
    const idFor = (finding: string): string | null => {
      const had = queue.filter(
        (c) => c?.id === finding || String(c?.id).startsWith(`${finding}@r`),
      );
      const done = (c: Json) => (overlay[c.id]?.status ?? c.status) === "done";
      if (had.some((c) => !done(c))) return null;
      const id = had.length ? `${finding}@r${round}` : finding;
      return had.some((c) => c.id === id) ? null : id;
    };
    for (const i of proven) {
      if (review.hold.has(i.id)) continue;
      const id = idFor(i.id);
      if (!id) continue;
      const plan = routes[i.id] ?? {};
      queue.push({
        id,
        title: i.summary,
        status: "todo",
        severity: i.severity,
        page: i.page || page,
        component: i.check || undefined,
        kind: plan.kind,
        route: plan.route,
        routeReason: plan.routeReason,
        round,
        from,
        // Where the finding is written in full, for the agent that fixes it.
        findings: `${relative(dir, issues)}#${i.id}`,
      });
      added.push(id);
    }
    for (const u of from === "triage" ? unplanned(dir, issues) : []) {
      const id = idFor(u.id);
      if (!id) continue;
      queue.push({
        ...{ id, title: `${u.path}: link responde 404 no candidato e a página não está no plano` },
        ...{ status: "todo", severity: "high", page, round, from, routeReason: u.why },
      });
      added.push(id);
    }
    s.queue = queue;
  });
  return added;
}
