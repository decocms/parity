/**
 * What one agent finds out, the others know (#1073), in two levels:
 *
 *   - A FINDING is an agent's word: how this store installs, builds, starts or tests, a selector, a cause. The hub
 *     gives it to the next dispatch it fits, on any worker, at once, and says that nobody proved it. It lives in
 *     `events.jsonl` (`lesson-proposed`), which many loops append to without a lock, and never leaves the migration.
 *   - A LESSON (`learned/lessons.ts`) is a finding the record proved: a card it served was merged, the page reached
 *     its target in a measurement taken after that merge, and its judges passed. No agent controls any of the three.
 *
 * Both go into the prompt from here, on the hub: a container's agent has none of the hub's disk, and N workers must
 * read the same set. What an agent reports comes back in the text of its result, which every worker returns.
 *
 * Which ones fit is decided by rules and never by a model. No fit = the prompt is the one it was, byte for byte.
 */
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import { z } from "zod";
import { GATES } from "../agent-runtime/parity-result.mjs";
import { brief } from "../agent-runtime/redact.mjs";
import { type MigrationEvent, emitEvent } from "../events.ts";
import {
  LESSON_TEXT,
  type Lesson,
  SETUP_TOPICS,
  TOPICS,
  type Topic,
  isLive,
  learnLesson,
  readLessons,
  retireLesson,
  withdrawEvidence,
} from "../learned/lessons.ts";
import { mergedLessons } from "../learned/shared-lessons.ts";
import { skillPart } from "../llm/skill.ts";
import { wrapUntrusted } from "../llm/untrusted.ts";
import { belowTarget, measuredBelow } from "../migrate/milestones.ts";
import { key } from "../migrate/plan.ts";
import { HERE } from "./container-brief.ts";
import { readEvents, readJson } from "./data.ts";
import { withWriteLock } from "./dir-lock.ts";
import { type Json, resultOf } from "./page-loop-record.ts";
import { prNumbers } from "./queue.ts";
import { admitDispatch, releaseDispatch } from "./run-ceiling.ts";
import {
  type RouterCard,
  type RouterResults,
  type RouterState,
  WRITERS,
  belongs,
  idOf,
} from "./router.ts";
import type { TaskResult, WorkerTask } from "./worker.ts";

/** A brief is read whole by a model each time: a few, and a cap in characters whatever their length. */
const MAX_GIVEN = 5;
const MAX_CHARS = 2_000;
/** Of one report. */
const MAX_PROPOSED = 3;
/** One agent's "this is wrong" ends an unproven finding; a proved lesson takes two cards. */
export const WRONG_TO_RETIRE = 2;
/** Closed cards on each side before a rate says anything. PROVISIONAL: our number, nothing measured it. */
export const ENOUGH_CASES = 10;

const isSetup = (t: Topic) => SETUP_TOPICS.has(t);
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x) => typeof x === "string") : []);

// ---- signatures -------------------------------------------------------------------------------------

/**
 * One error whoever hit it: without its place in a file, its numbers, its quotes and the machine's own paths. An
 * error's code (`TS2322`) stays, and so does the module or the element it names: those are the difference between
 * two problems.
 */
export function signatureOf(text: string): string {
  return (
    stripVTControlCharacters(text)
      // A finding is compared as the JSON it is stored in, where a new line is two characters.
      .replace(/\\[nrt]/g, " ")
      .replace(/\\"/g, "")
      .trim()
      .replace(/^\S+?(?:\(\d+,\d+\)|:\d+(?::\d+)?):?\s+/, "")
      .replace(/(?<![\w.:~/-])\/[\w.@+~-]+(?:\/[\w.@+~-]+)+/g, "<path>")
      .toLowerCase()
      .replace(/\b(?=[a-f]*\d)[0-9a-f]{8,}\b/g, "#")
      .replace(/\b\d+(?:[.,:]\d+)*(?:px|ms|kb|mb|s)?\b/g, "#")
      .replace(/["'`]/g, "")
      .replace(/\s+/g, " ")
      .trim()
      .replace(/[.:;,]+$/, "")
  );
}
/** One plain word ("button") is in every brief: it would make every problem a known one. */
export const usable = (sig: string) => sig.length >= 8 && /[^a-z]/.test(sig);
/** As a whole, and not inside a longer word. The events keep an output on one line, so there are no lines to compare. */
export const names = (text: string, sig: string) =>
  usable(sig) &&
  new RegExp(`(?<![\\w-])${sig.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`).test(text);

/** A check's id or an error's code alone: it names a kind of problem, and every card of a page may have that one. */
const broad = (sig: string) => /^[\w-]+$/.test(sig);

/**
 * Which problem it answers: its first signature that names one, else its topic and its cue. Two answers to one
 * problem are one entry in a brief (`matchKnown`), and one candidate across migrations (`learned/candidates.ts`).
 */
export const problemOf = (topic: Topic, signatures: string[], when: string) =>
  signatures.find((s) => !broad(s)) ?? `${topic} ${signatureOf(when)}`;

// ---- the findings of this run -------------------------------------------------------------------------

/** A card (or, in porting, a component) whose work stood on the finding. */
interface Claim {
  card?: string;
  component?: string;
}
export interface Finding {
  /** `f-<hash>` of what it says: the same finding from two workers is one. */
  id: string;
  topic: Topic;
  when: string;
  do: string;
  signature?: string;
  role: string;
  card?: string;
  page?: string;
  component?: string;
  at: string;
  /** Still standing: proposed by, or used in, work nobody refused since. */
  claims: Claim[];
  withdrawn?: string;
}

const cardsOf = (v: unknown): string[] =>
  Array.isArray(v)
    ? v.map(String)
    : (str(v)
        ?.split("+")
        .map((c) => c.trim())
        .filter(Boolean) ?? []);

/** What one event says was refused: the cards, or the component of a port. */
function refusedBy(e: MigrationEvent, stepCards: Map<unknown, string[]>): Claim[] {
  const cards = (ids: string[]) => ids.map((card) => ({ card }));
  if (e.type === "review-verdict" && e.verdict === "changes" && e.detail !== "inconclusive")
    return cards(cardsOf(e.card));
  if (e.type === "step-stop" && e.outcome === "changes") return cards(stepCards.get(e.id) ?? []);
  // Its PR was closed without a merge, or somebody took the card back.
  if (e.type === "status" && e.kind === "queue" && e.to === "todo") return cards(cardsOf(e.name));
  if (e.type === "port-end" && e.step === "land" && e.outcome === "rejected")
    return str(e.component) ? [{ component: str(e.component) }] : [];
  return [];
}
const stepCardsOf = (events: MigrationEvent[]) =>
  new Map(events.filter((e) => e.type === "step-start").map((e) => [e.id, cardsOf(e.cards)]));

/** Pure: every finding on record, and whether it still stands. */
export function runFindings(events: MigrationEvent[]): Finding[] {
  const all = new Map<string, Finding>();
  /** An agent or a person said it is wrong: the same words again do not bring it back. */
  const wrong = new Set<string>();
  const stepCards = stepCardsOf(events);
  for (const e of events) {
    // Neither a card nor a component (a page's triage): nothing that could be refused stands on it.
    const component = str(e.component);
    const cards = cardsOf(e.card);
    const claims: Claim[] = cards.length
      ? cards.map((card) => ({ card }))
      : component
        ? [{ component }]
        : [];
    if (e.type === "lesson-proposed") {
      const p = Proposed.safeParse(e);
      if (!p.success) continue;
      const had = all.get(p.data.id);
      const now = had && !had.withdrawn ? had : { ...p.data, at: e.ts, claims: [] };
      now.claims = [...now.claims, ...claims];
      all.set(now.id, wrong.has(now.id) && had ? had : now);
    } else if (e.type === "lessons-used") {
      for (const id of strings(e.used)) all.get(id)?.claims.push(...claims);
      for (const id of strings(e.wrong)) {
        const f = all.get(id);
        if (!f) continue;
        wrong.add(id);
        f.withdrawn ??= `${e.agent} on ${e.card ?? e.component ?? "?"} found it wrong`;
      }
    } else if (e.type === "lesson-withdrawn") {
      const f = all.get(String(e.id));
      if (!f) continue;
      wrong.add(f.id);
      f.withdrawn ??= String(e.reason ?? "withdrawn");
    }
    for (const no of refusedBy(e, stepCards))
      for (const f of all.values()) {
        const left = f.claims.filter((c) =>
          no.card ? c.card !== no.card : !!c.card || c.component !== no.component,
        );
        if (left.length === f.claims.length) continue;
        f.claims = left;
        // The refused work was the cause's own test. How the store is installed does not fall with a fix.
        if (f.topic === "cause" && !left.length)
          f.withdrawn ??= `the work it stood on was refused (${no.card ?? no.component})`;
      }
  }
  return [...all.values()];
}

const Proposed = z.object({
  id: z.string().regex(/^f-[0-9a-f]{10}$/),
  topic: z.enum(TOPICS),
  when: LESSON_TEXT.cue,
  do: LESSON_TEXT.action,
  signature: z.string().optional(),
  role: z.string(),
  card: z.string().optional(),
  page: z.string().optional(),
  component: z.string().optional(),
});

// ---- which ones fit ------------------------------------------------------------------------------------

export interface Receiver {
  agent: string;
  card?: string;
  page?: string;
  component?: string;
  /** What it was given to solve: a gate's reasons, a log, its findings. Page content, only ever compared. */
  signals: string[];
}
export interface Given {
  id: string;
  text: string;
  /** Its signature is in what the agent has to solve. */
  known: boolean;
  proved: boolean;
}
interface Known {
  id: string;
  topic: Topic;
  when: string;
  do: string;
  signatures: string[];
  role?: string;
  page?: string;
  component?: string;
  from: string;
  at: string;
  proved: boolean;
  /** Work on two cards (or components) stands on it, so it is not one agent's word alone. */
  seconded: boolean;
}

/**
 * A lesson recorded by hand says no topic. What it stands on does: a component of this plan, or the check of an
 * issue id (`dom-structure:/::desktop`, without the page it was seen on).
 */
function fromLesson(l: Lesson & { from: string }): Known {
  const local = l.from === "local";
  const refs = l.match ? [] : l.evidence.filter(isLive).map((e) => e.ref);
  const component = refs.find((r) => r.startsWith("component:"))?.slice("component:".length);
  return {
    id: local ? l.id : `shared:${l.id}`,
    topic: l.match?.topic ?? "cause",
    when: l.cue,
    do: l.action,
    signatures: [
      ...(l.match?.signature ? [l.match.signature] : []),
      ...refs
        .filter((r) => !r.startsWith("component:"))
        .map((r) => signatureOf(r.split(/:(?=\/)/)[0] ?? "")),
    ],
    role: l.match?.role,
    page: l.match?.page,
    // Another store's component of the same name is another component.
    component: l.match?.component ?? (local ? component : undefined),
    from: local ? "proved in this migration" : "proved in another migration of this stack",
    at: l.createdAt,
    proved: true,
    seconded: true,
  };
}
const fromFinding = (f: Finding): Known => ({
  ...{ id: f.id, topic: f.topic, when: f.when, do: f.do, role: f.role, page: f.page },
  ...{ component: f.component, at: f.at, proved: false },
  signatures: f.signature ? [f.signature] : [],
  seconded: new Set(f.claims.map((c) => c.card ?? c.component)).size > 1,
  from: `not proven yet, from ${f.role} on ${f.card ?? f.component ?? f.page ?? "this migration"}`,
});

/** 0 = it does not fit. 3 = the same problem, 2 = the same check, component or page, 1 = how this store is run. */
function fit(k: Known, to: Receiver, given: string): number {
  // A judge never hears from the ones it judges what to think of their work, only how its own role ran the store.
  if (GATES.has(to.agent)) return isSetup(k.topic) && k.role === to.agent ? 1 : 0;
  const hits = k.signatures.filter((s) => names(given, s));
  if (hits.length) return hits.every(broad) ? 2 : 3;
  // It fits every card, so one injected or wrong report would reach every writer: until a second card stands on it,
  // it stays with the role that ran the command.
  if (isSetup(k.topic))
    return (WRITERS.has(to.agent) || to.agent === "builder") && (k.seconded || k.role === to.agent)
      ? 1
      : 0;
  if (k.component) return to.component && key(k.component) === key(to.component) ? 2 : 0;
  return k.topic === "selector" && k.page && k.page === to.page ? 2 : 0;
}

/** Cards on which agents said a proved lesson is wrong. */
export const wrongOn = (events: MigrationEvent[], id: string) =>
  new Set(
    events.flatMap((e) =>
      e.type === "lessons-used" && strings(e.wrong).includes(id)
        ? [String(e.card ?? e.component)]
        : [],
    ),
  ).size;

/** Pure: what a dispatch gets, in order, inside the bounds. The same record gives the same list to every worker. */
export function matchKnown(
  lessons: Array<Lesson & { from: string }>,
  events: MigrationEvent[],
  to: Receiver,
): Given[] {
  const learned = new Set(lessons.map((l) => l.finding));
  const known = [
    ...lessons
      .filter((l) => l.status === "active")
      .map(fromLesson)
      .filter((k) => wrongOn(events, k.id) < WRONG_TO_RETIRE),
    // One that became a lesson is given as that, and one whose lesson retired is not given at all.
    ...runFindings(events)
      .filter((f) => !f.withdrawn && !learned.has(f.id))
      .map(fromFinding),
  ];
  const given = signatureOf(to.signals.join("\n"));
  const fits = known
    .map((k) => ({ k, score: fit(k, to, given) }))
    .filter((x) => x.score > 0)
    .sort(
      (a, b) =>
        b.score - a.score ||
        Number(b.k.proved) - Number(a.k.proved) ||
        b.k.at.localeCompare(a.k.at) ||
        a.k.id.localeCompare(b.k.id),
    );
  const out: Given[] = [];
  const seen = new Set<string>();
  let size = 0;
  for (const { k, score } of fits) {
    // Two answers to one problem: the first in the order stands, the other comes when that one is withdrawn.
    const same = problemOf(k.topic, k.signatures, k.when);
    const text = `- ${k.id} (${k.topic}; ${k.from}): when ${k.when} → ${k.do}`;
    if (seen.has(same) || size + text.length > MAX_CHARS) continue;
    seen.add(same);
    size += text.length;
    out.push({ id: k.id, text, known: score === 3, proved: k.proved });
    if (out.length === MAX_GIVEN) break;
  }
  return out;
}

/** What goes after the prompt. Nothing fits = nothing, not even a heading. */
export function knownSection(given: Given[]): string {
  if (!given.length) return "";
  const same = given.filter((g) => g.known).map((g) => g.id);
  return [
    "",
    "",
    skillPart("dispatch", "known"),
    ...(same.length ? ["", skillPart("dispatch", "known-problem", { ids: same.join(", ") })] : []),
    "",
    skillPart("dispatch", "known-rule"),
    wrapUntrusted("earlier-findings", given.map((g) => g.text).join("\n")),
  ].join("\n");
}

// ---- around a dispatch -----------------------------------------------------------------------------------

/**
 * Lend an agent's task with what is known, and write down what it found. The one door of every loop that takes
 * reports. Sharing is a help: when it breaks, the task runs as it would have without it.
 */
export async function lendKnowing(
  dir: string,
  task: WorkerTask,
  signals: string[],
  lend: (t: WorkerTask) => Promise<TaskResult>,
): Promise<TaskResult> {
  const job = task.job;
  if ("argv" in job) return lend(task);
  // The run's dollar ceiling, here too: a remote worker's `dispatch()` runs on a machine without this log.
  const over = admitDispatch(dir, { id: task.id, maxBudgetUsd: job.maxBudgetUsd });
  if (over)
    return { status: "parked", reason: over.reason, questionId: over.questionId, costUsd: 0 };
  try {
    return await lendWith(dir, { ...task, job }, signals, lend);
  } finally {
    releaseDispatch(dir, task.id);
  }
}

async function lendWith(
  dir: string,
  task: WorkerTask & { job: Exclude<WorkerTask["job"], { argv: string[] }> },
  signals: string[],
  lend: (t: WorkerTask) => Promise<TaskResult>,
): Promise<TaskResult> {
  const { agent, prompt, task: about } = task.job;
  const { card, page, component } = about ?? {};
  const by = { dispatchId: task.id, agent, card, page, component };
  let given: Given[] = [];
  let section = "";
  try {
    given = matchKnown(mergedLessons(dir, true), readEvents(dir), { ...by, signals });
    section = knownSection(given);
  } catch (e) {
    given = [];
    console.error(`[findings] ${task.id}: nothing was given: ${(e as Error).message}`);
  }
  if (given.length)
    emitEvent(dir, "lessons-given", {
      ...by,
      ids: given.map((g) => g.id),
      known: given.filter((g) => g.known).map((g) => g.id),
    });
  const job = { ...task.job, prompt: `${prompt}${section}`, shares: true as const };
  const out = await lend({ ...task, job });
  try {
    if (out.status === "done") takeReport(dir, by, resultOf(out.text), given);
  } catch (e) {
    console.error(`[findings] ${task.id}: its report was not kept: ${(e as Error).message}`);
  }
  return out;
}

/**
 * Paths of the machine the agent worked on. Of no use to the next one, and a path under `.parity/` in a brief is
 * one the hub reads and sends to a container (`shipBrief`): an agent's words must never name a file there.
 */
function withoutLocalPaths(dir: string, text: string): string {
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  const source = str(readJson<Json>(join(dir, "migration.json"))?.source?.repo);
  const roots = [dirname(dir), homedir(), tmpdir(), ...(source ? [source] : [])]
    .flatMap((p) => [p, real(p)])
    .concat(HERE, "/app/task-")
    .filter((p) => p.length > 3)
    .sort((a, b) => b.length - a.length)
    .map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  return text.replace(new RegExp(`(?:${roots.join("|")})[\\w.@+~/-]*`, "g"), "<path>");
}

/**
 * What an injected page would have an agent pass on: a place to fetch from, or a command fed to another. This
 * machine's own address is how a store is started. The frame around a finding only advises; this is not kept at all.
 */
const FETCHES =
  /\b[a-z][\w+.-]*:\/\/(?!(?:localhost|127\.0\.0\.1|\[::1\])(?![\w.@-]))|(?<![\w./@-])(?:[\w-]+\.)+[a-z]{2,}(?::\d+)?\/|\b[\w.-]+@[\w.-]+:|--(?:registry|index-url)\b/i;
const PIPES = /(?<!\|)\|(?!\|)|\$\(|<\(/;
const unsafe = (topic: Topic, when: string, act: string) =>
  FETCHES.test(act) || (isSetup(topic) && (FETCHES.test(when) || PIPES.test(act)));

const Found = z.object({
  topic: z.enum(TOPICS),
  when: z.string(),
  do: z.string(),
  signature: z.string().optional(),
});

function takeReport(
  dir: string,
  by: { dispatchId: string; agent: string; card?: string; page?: string; component?: string },
  said: Json,
  given: Given[],
): void {
  // Only what it was given: an agent has no say on what it did not read.
  const of = (v: unknown) => given.map((g) => g.id).filter((id) => strings(v).includes(id));
  const wrong = of(said.lessonsWrong);
  const used = of(said.lessonsUsed).filter((id) => !wrong.includes(id));
  if (used.length || wrong.length) emitEvent(dir, "lessons-used", { ...by, used, wrong });
  for (const raw of (Array.isArray(said.found) ? said.found : []).slice(0, MAX_PROPOSED)) {
    const p = Found.safeParse(raw);
    // Work that failed explains no cause; that the store builds with some flag it may still have seen.
    if (!p.success || (p.data.topic === "cause" && said.ok === false)) continue;
    if (unsafe(p.data.topic, p.data.when, p.data.do)) {
      console.error(
        `[findings] ${by.dispatchId}: a ${p.data.topic} finding names an address or a pipe: not kept`,
      );
      continue;
    }
    // Redacted, one line, cut: the same rule as everything else an agent says that is kept.
    const clean = (s: string, max: number) => brief(withoutLocalPaths(dir, s), max);
    const when = clean(p.data.when, 160);
    const act = clean(p.data.do, 320);
    const sig = signatureOf(clean(p.data.signature ?? "", 300));
    const { agent: role, ...about } = by;
    const finding = {
      ...{ id: idFor(p.data.topic, usable(sig) ? sig : signatureOf(when), act), role, ...about },
      ...{ topic: p.data.topic, when, do: act, signature: usable(sig) ? sig : undefined },
    };
    if (Proposed.safeParse(finding).success) emitEvent(dir, "lesson-proposed", finding);
  }
}
const idFor = (topic: string, sig: string, act: string) =>
  `f-${createHash("sha256")
    .update(JSON.stringify([topic, sig, signatureOf(act)]))
    .digest("hex")
    .slice(0, 10)}`;

/** A person's word, from `parity lesson retire f-…`. */
export function withdrawFinding(dir: string, id: string, reason: string): string | null {
  const f = runFindings(readEvents(dir)).find((x) => x.id === id);
  if (!f) return `no finding ${id}`;
  if (f.withdrawn) return `finding ${id} is already withdrawn`;
  if (!reason.trim()) return "--reason is required";
  emitEvent(dir, "lesson-withdrawn", { id, reason: brief(reason, 300) });
  return null;
}

// ---- what the record proves --------------------------------------------------------------------------------

/** What one page loop knows when it looks: `loadRouterInput`'s answer. */
export interface Record_ {
  state: Pick<RouterState, "page" | "plan" | "cards" | "runs" | "target">;
  results: {
    reading: Pick<NonNullable<RouterResults["reading"]>, "groups" | "runId" | "atMs"> | null;
  };
}

/**
 * The verdicts of the judges on a card, the last of each. Its QA may be the pixel check alone, as in `setGates`.
 * A judge that sent it back is a no; no QA yes on record is a gap, which an older record may simply not have.
 */
function judgedBy(card: string, runs: RouterState["runs"]): { qa: string } | "refused" | null {
  const last = new Map<string, RouterState["runs"][number]>();
  for (const r of [...runs].sort((a, b) => a.startMs - b.startMs))
    if (/^(build|gate|deterministic|reviewer|qa|security)$/.test(r.step) && r.cards.includes(card))
      last.set(r.step, r);
  if ([...last.values()].some((r) => /^(changes|failed)$/.test(r.outcome ?? ""))) return "refused";
  const qa = [last.get("qa"), last.get("deterministic")].find((r) => r?.outcome === "ok");
  return qa ? { qa: `${qa.step} ${qa.id}` } : null;
}

/** Done once and found again (`addCards` names it `<id>@r<round>`), or taken back: the change did not hold. */
export const reversed = (id: string, cards: RouterCard[]) => {
  const card = cards.find((c) => idOf(c) === id);
  return (
    cards.some((c) => idOf(c).startsWith(`${id}@r`)) ||
    (!!card && (card.status !== "done" || !!card.prClosed))
  );
};

/** What the record says of one card a finding stood on. */
export type ClaimVerdict = { card: string } & (
  | { proof: { run: string; pr: string; qa: string } }
  | { refuted: string }
  | { missing: string[] }
);

/**
 * Pure: the one bar a finding clears to become a lesson, card by card, on one page: the card was merged, a measurement
 * taken after the merge has the page at its target, its judges passed with a QA yes, and nothing reversed it.
 * `learnFromRecord` writes a lesson for each proof; `parity lesson candidates` reads finished migrations with it, and
 * an older record that lacks a field gets `missing` (what to look for) instead of a guess either way. A card of
 * another page is not this page's to judge: it is left out, not refuted.
 */
export function judgeClaims(f: Finding, { state, results }: Record_): ClaimVerdict[] {
  const { cards, runs, target } = state;
  const { reading } = results;
  const row = state.plan.pages.find((p) => p.path === state.page);
  if (!row) return [];
  const out: ClaimVerdict[] = [];
  for (const { card: id } of f.claims) {
    const card = cards.find((c) => idOf(c) === id);
    if (!id || !card || !belongs(card, row)) continue;
    if (reversed(id, cards)) {
      out.push({ card: id, refuted: "its card is not done, came back or its PR was closed" });
      continue;
    }
    const judged = judgedBy(id, runs);
    if (judged === "refused") {
      out.push({ card: id, refuted: "a judge sent it back" });
      continue;
    }
    // A reading from before the merge measured the site without the change: it says nothing either way.
    const after = !!reading && card.mergedAtMs !== undefined && reading.atMs > card.mergedAtMs;
    if (after && target !== null && measuredBelow(reading, target).length) {
      out.push({ card: id, refuted: "its page is under its target after the merge" });
      continue;
    }
    const pr = prNumbers(card.pr).at(-1);
    const missing = [
      ...(card.mergedAtMs === undefined ? ["when its PR was merged"] : []),
      ...(!pr ? ["its PR"] : []),
      ...(!reading ? ["a measurement of its page with a time"] : []),
      ...(reading && belowTarget(reading, target ?? 0).some((g) => g.score === null)
        ? ["a score in that measurement"]
        : []),
      ...(reading && card.mergedAtMs !== undefined && !after
        ? ["a measurement after the merge"]
        : []),
      ...(target === null ? ["the page's target"] : []),
      ...(!judged ? ["a QA verdict that passed it"] : []),
    ];
    if (missing.length || !reading || !judged || !pr) out.push({ card: id, missing });
    else out.push({ card: id, proof: { run: reading.runId, pr: String(pr), qa: judged.qa } });
  }
  return out;
}

/**
 * Turn what the record proves into lessons, take back what it reversed, and write down how each closed card went.
 * Called by a page's loop, at its start and its end. Everything it decides on was written by the hub or by GitHub.
 */
export function learnFromRecord(dir: string, { state, results }: Record_): void {
  withWriteLock(dir, () => {
    const events = readEvents(dir);
    const { cards, runs } = state;

    for (const l of readLessons(dir)) {
      if (l.status !== "active") continue;
      for (const e of l.evidence)
        if (e.pr && isLive(e) && reversed(e.ref, cards))
          withdrawEvidence(dir, e.ref, "the change behind it was reversed");
      if (wrongOn(events, l.id) >= WRONG_TO_RETIRE)
        retireLesson(dir, l.id, `agents on ${WRONG_TO_RETIRE} cards found it wrong`);
    }
    for (const f of runFindings(events)) {
      if (f.withdrawn) continue;
      const back = f.claims.filter((c) => c.card && reversed(c.card, cards));
      // Before a merge a card is not done either: only one the record calls closed can have been reversed.
      const closed = back.filter((c) => hasOutcome(events, c.card as string));
      if (f.topic === "cause" && closed.length && closed.length === f.claims.length) {
        const reason = "the change it stood on was reversed";
        emitEvent(dir, "lesson-withdrawn", { id: f.id, reason });
        continue;
      }
      for (const v of judgeClaims(f, { state, results })) {
        if (!("proof" in v)) continue;
        const { topic, role, signature, component, page } = f;
        learnLesson(dir, {
          ...{ finding: f.id, cue: f.when, action: f.do },
          match: { topic, role, signature, component, page },
          evidence: { ref: v.card, ...v.proof },
        });
      }
    }
    for (const c of cards) {
      const id = idOf(c);
      if (c.status !== "done" || c.mergedAtMs === undefined || hasOutcome(events, id)) continue;
      const writes = runs.filter((r) => WRITERS.has(r.step) && r.cards.includes(id)).length;
      // Merged, and none of the hub's agents wrote it: it says nothing about what they were given.
      if (!writes) continue;
      const stepCards = stepCardsOf(events);
      const refused = events.some((e) => refusedBy(e, stepCards).some((x) => x.card === id));
      const ids = (type: string, k: string) => [
        ...new Set(
          events
            .filter(
              (e) =>
                e.type === type && WRITERS.has(String(e.agent)) && cardsOf(e.card).includes(id),
            )
            .flatMap((e) => strings(e[k])),
        ),
      ];
      emitEvent(dir, "lesson-outcome", {
        ...{ card: id, kind: c.kind, firstPass: writes === 1 && !refused },
        ...{ given: ids("lessons-given", "ids"), used: ids("lessons-used", "used") },
      });
    }
  });
}
const hasOutcome = (events: MigrationEvent[], card: string) =>
  events.some((e) => e.type === "lesson-outcome" && e.card === card);

// ---- does it help ---------------------------------------------------------------------------------------------

interface Side {
  closed: number;
  firstPass: number;
}
export interface SharingStats {
  dispatchesGiven: number;
  dispatchesUsed: number;
  dispatchesWrong: number;
  with: Side;
  without: Side;
}

/** Pure: what was given, what agents said they used, and how the cards they closed went. */
export function sharingStats(events: MigrationEvent[]): SharingStats {
  const of = (type: string) => events.filter((e) => e.type === type);
  const closed = of("lesson-outcome");
  const side = (given: boolean): Side => {
    const mine = closed.filter((e) => strings(e.given).length > 0 === given);
    return { closed: mine.length, firstPass: mine.filter((e) => e.firstPass === true).length };
  };
  return {
    dispatchesGiven: of("lessons-given").length,
    dispatchesUsed: of("lessons-used").filter((e) => strings(e.used).length).length,
    dispatchesWrong: of("lessons-used").filter((e) => strings(e.wrong).length).length,
    with: side(true),
    without: side(false),
  };
}

export function statsLine(s: SharingStats): string {
  if (!s.dispatchesGiven) return "no lesson or finding was given to a dispatch yet";
  const few = Math.min(s.with.closed, s.without.closed) < ENOUGH_CASES;
  const side = (x: Side) =>
    `${x.firstPass} of ${x.closed}${few ? "" : ` (${Math.round((100 * x.firstPass) / x.closed)}%)`}`;
  return [
    `given to ${s.dispatchesGiven} dispatches, ${s.dispatchesUsed} said they used one, ${s.dispatchesWrong} that one was wrong`,
    `cards closed at first pass: ${side(s.with)} with, ${side(s.without)} without`,
    ...(few ? [`not enough data to compare (${ENOUGH_CASES} closed cards on each side)`] : []),
  ].join("; ");
}
