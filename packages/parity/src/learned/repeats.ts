/**
 * What finished migrations repeat (#1073, after a migration ends): the failures and the review/QA defects their
 * records share, read together, each said as the kind of gap the record shows it to be.
 *
 * `candidates.ts` reads what agents FOUND OUT; this reads what went WRONG: an agent that ended saying it failed, a
 * step that failed (a build, CI), a gate that sent a change back, and a card that exists because an earlier card's
 * change was wrong (`card-followup`). Each is grouped by its normalized signature (`signatureOf`, the one a brief
 * matches on), or by the rule a gate keyed it with, across migrations.
 *
 * The kind of gap comes from recorded facts only, and "not known" is an answer:
 *   - no-knowledge: no knowledge file names its signature (a literal search of every `skills/knowledge/**.md`, and
 *     the quoted cues of `INDEX.md`, the lessons index an agent routes by), and no lesson on record before it does;
 *   - not-loaded: something covers it, and the reads on record of every dispatch that made the change show it was not
 *     opened. That is routing, not missing knowledge;
 *   - loaded: something covers it, and a dispatch that made the change opened it, or was given the lesson;
 *   - unknown: no knowledge was read, the signature is too plain to look up, or nothing on record says what that
 *     dispatch read: a read nobody recorded is not a read nobody made.
 *
 * Reads on record: the hub's steps ledger of the dispatch (its `Read` calls), the hub's `lessons-given` to it, and
 * the plugin's `ref-read` events. A `ref-read` names a role and no dispatch, so it counts only inside that dispatch's
 * own window (its `agent-start` to its failure) with no other dispatch of the role open: a file another agent opened,
 * or the same role opened after the failure, says nothing about the one that failed.
 *
 * Reads only: the folders it is given are never written, and a draft goes to a folder outside all of them. No model
 * is called. What it prints and drafts may be shared, so every text goes through `dataLine` with every store's names,
 * and the paths of every page the plans name come out first.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { GATES, judgedNothing } from "../agent-runtime/parity-result.mjs";
import type { MigrationEvent } from "../events.ts";
import { readEventsOrThrow, readJson } from "../hub/data.ts";
import { WRITERS } from "../hub/router.ts";
import { names, signatureOf, usable } from "../hub/shared-findings.ts";
import { loadPlan } from "../migrate/plan.ts";
import { readWholeSteps } from "../steps/ledger.ts";
import { dataLine, parityDir } from "./candidates.ts";
import { readLessons } from "./lessons.ts";
import { migrationOrigin, ofAnOrganization, stackOf } from "./shared-home.ts";
import { ownNames } from "./shared-lessons.ts";

/** Seen in fewer migrations, a problem is one store's: it says nothing about the next migration. */
export const MIN_MIGRATIONS = 2;
/** Pointers listed per group; the rest are counted. */
const MAX_POINTERS = 10;
const MAX_EXAMPLES = 3;

export type GapKind = "no-knowledge" | "not-loaded" | "loaded" | "unknown";

export interface RepeatFolder {
  /** The order it was given in. A path names this machine and often the client, so it is never printed. */
  n: number;
  origin?: string;
  stack?: string;
  events: number;
  failures: number;
  /** Null = the record holds no gate's verdict, so nothing says how many there were. */
  defects: number | null;
  /** Why it could not be read: never "nothing found". */
  error?: string;
  notes: string[];
}

interface Hit {
  type: "failure" | "defect";
  key: string;
  /** What is searched for in knowledge: the signature, or the gate's rule. */
  term: string;
  text: string;
  n: number;
  /** When it happened: a read after it did not happen before it. */
  at: string;
  origin: string;
  stack: string;
  line?: number;
  card?: string;
  /** The card whose change carried it, as the record links it; undefined = not recorded. */
  change?: string;
  dispatch?: string;
  role: string;
  /** The dispatch that made the change: whose reads say whether the knowledge was loaded. */
  maker?: string;
  /** A defect only: the repo files the record names for it (a gate's key), and the card whose change touched them. */
  files?: string[];
  shipped?: string;
  dir: string;
}

export interface Pointer {
  folder: number;
  origin: string;
  line?: number;
  card?: string;
  change: string;
  dispatch?: string;
  /** A defect only: the earlier card (and its PR) whose change touched the defect's file, or "not known: why". */
  shipped?: string;
}

export interface RepeatGroup {
  id: string;
  type: "failure" | "defect";
  signature: string;
  migrations: number;
  cards: number;
  dispatches: number;
  roles: string[];
  stacks: string[];
  gap: GapKind;
  /** Why the gap is what it says, in one line. */
  why: string;
  /** Knowledge files that name it (relative to `skills/knowledge/`), then `lesson <id>` for lessons on record. */
  files: string[];
  /** Per dispatch that made the change. `uncovered`: nothing covered it yet when it happened. */
  reads: { loaded: number; notLoaded: number; unknown: number; uncovered?: number };
  examples: string[];
  pointers: Pointer[];
  more: number;
}

export interface Repeats {
  folders: RepeatFolder[];
  /** Folders read with at least one event. */
  migrations: number;
  min: number;
  knowledge: { root?: string; files: number; error?: string };
  groups: RepeatGroup[];
  /** Problems seen in fewer than `min` migrations: counted, not listed. */
  single: number;
  /** Every word that names a store or a page read here, for the scrubbing. Never printed. */
  names: string[];
  pages: string[];
}

const str = (v: unknown) => (typeof v === "string" && v.trim() ? v.trim() : undefined);
const cardsOf = (v: unknown) =>
  Array.isArray(v)
    ? v.map(String)
    : (str(v)
        ?.split("+")
        .map((c) => c.trim())
        .filter(Boolean) ?? []);
const role = (agent: unknown) => String(agent ?? "").replace(/^parity:/, "");
/** An agent's type, or a gate's: anything else in `by` could be a person's name. */
const knownRole = (r: string) =>
  GATES.has(r) || WRITERS.has(r) || /^(runner|triager|builder|hunter|card-reviewer)$/.test(r)
    ? r
    : "other";

/** Not the work failing: refused before it ran, the account's limit, an API error, a pause. */
const notWork = (e: MigrationEvent) =>
  ["denied", "orphaned"].includes(String(e.signal)) ||
  /^api-error/.test(String(e.signal ?? e.reason ?? "")) ||
  e.reason === "api-error" ||
  e.limit !== undefined ||
  (e.status !== undefined && e.status !== "done");

/** The last writer that stopped on one of these cards before `ts`: the dispatch whose change it was. */
function makerOf(events: MigrationEvent[], cards: string[], ts: string): string | undefined {
  let found: string | undefined;
  for (const e of events) {
    if (e.ts >= ts) continue;
    if (e.type !== "agent-stop" || !WRITERS.has(role(e.agent))) continue;
    if (cardsOf(e.card).some((c) => cards.includes(c)) && str(e.id)) found = str(e.id);
  }
  return found;
}

function hitsOf(
  events: MigrationEvent[],
  base: Pick<Hit, "n" | "origin" | "stack" | "dir">,
  notes: string[],
): Hit[] {
  const hits: Hit[] = [];
  const stepCards = new Map(
    events.filter((e) => e.type === "step-start").map((e) => [e.id, cardsOf(e.cards)]),
  );
  // card → the card whose change it follows up, when the record says so.
  const followed = new Map<string, string>();
  for (const e of events)
    if (e.type === "card-followup" && str(e.card) && str(e.of) && e.card !== e.of)
      followed.set(String(e.card), String(e.of));
  const changeOf = (cards: string[]) => cards.map((c) => followed.get(c)).find(Boolean);
  let silent = 0;
  const failure = (e: MigrationEvent, text: string | undefined, cards: string[], r: string) => {
    if (!text) return void silent++;
    const sig = signatureOf(text);
    const card = cards.join("+") || undefined;
    hits.push({
      ...base,
      ...{ type: "failure", key: sig, term: sig, text, line: e.seq, at: e.ts, card, role: r },
      // A failure is in the dispatch's own change; a follow-up card points at the earlier one.
      ...{ change: changeOf(cards) ?? card, dispatch: str(e.id), maker: str(e.id) },
    });
  };
  for (const e of events) {
    if (e.type === "agent-stop" && e.ok === false && !notWork(e))
      failure(e, str(e.signal) ?? str(e.reason), cardsOf(e.card), knownRole(role(e.agent)));
    else if (e.type === "step-stop" && e.outcome === "failed")
      failure(e, str(e.reason), stepCards.get(e.id) ?? [], `step ${knownRole(String(e.step))}`);
    else if (e.type === "review-verdict" && e.verdict === "changes" && !judgedNothing(e)) {
      const cards = cardsOf(e.card);
      const reasons = Array.isArray(e.reasons) ? e.reasons.map(String).filter(Boolean) : [];
      const keys = Array.isArray(e.keys) ? e.keys.map(String) : [];
      reasons.forEach((text, i) => {
        // A gate's rule names the kind of defect apart from the file it was in, which is the store's.
        const [file, rule] = keys.length === reasons.length ? (keys[i]?.split("|") ?? []) : [];
        const sig = rule ? `rule ${rule}` : signatureOf(text);
        hits.push({
          ...base,
          ...{ type: "defect", key: sig, term: rule ?? sig, text, line: e.seq, at: e.ts },
          ...(rule && file ? { files: [file] } : {}),
          ...{ card: cards.join("+") || undefined, dispatch: str(e.id) },
          ...{ role: knownRole(role(e.by)), maker: makerOf(events, cards, e.ts) },
          // The change it was found in: the card the gate judged, or the earlier card this one follows up.
          change: changeOf(cards) ?? (cards.join("+") || undefined),
        });
      });
    } else if (e.type === "card-followup" && str(e.card) && str(e.of) && str(e.reason)) {
      const sig = signatureOf(String(e.reason));
      hits.push({
        ...base,
        ...{ type: "defect", key: sig, term: sig, text: String(e.reason), line: e.seq, at: e.ts },
        ...{ card: String(e.card), change: String(e.of), role: knownRole(role(e.foundBy)) },
        files: [e.file, ...(Array.isArray(e.files) ? e.files : [])].flatMap((f) => str(f) ?? []),
        maker: makerOf(events, [String(e.of)], e.ts),
      });
    }
  }
  if (silent) notes.push(`${silent} failure(s) with no signal or reason: nothing to group them by`);
  return hits;
}

const toolPath = (s: object) => {
  const i = (s as { input?: unknown }).input;
  if (i && typeof i === "object") return String((i as { file_path?: unknown }).file_path ?? "");
  // A long input is kept as cut text: the path is still the first field of it.
  return String(i ?? "").match(/"file_path"\s*:\s*"([^"]+)"/)?.[1] ?? "";
};

/** A dispatch's steps ledger, or null with none. Not `whole`: a gap may hold what was not found. */
function ledgerOf(dir: string, dispatch: string) {
  try {
    const l = readWholeSteps(dir, dispatch);
    return l.status === "ok" ? { steps: l.steps, whole: !l.gaps.length } : null;
  } catch {
    return null;
  }
}

const EDITS = new Set(["Edit", "Write", "MultiEdit", "NotebookEdit"]);

/**
 * Which earlier card shipped a defect: a card with a PR on record (`card-pr-linked`) whose writers' steps ledgers
 * edited the file the defect names. One such card is the answer; several, none, or a card whose ledger cannot be
 * read is "not known", with why. Nothing here is a guess: no file named, no link.
 */
function shippedBy(dir: string, events: MigrationEvent[]): (h: Hit) => string {
  const pr = new Map<string, string>();
  for (const e of events)
    if (e.type === "card-pr-linked" && str(e.card) && e.pr != null && String(e.pr).trim())
      pr.set(String(e.card), String(e.pr).replace(/^#/, ""));
  // Card → its writers' stops, in order.
  const writers = new Map<string, Array<{ id: string; at: string }>>();
  for (const e of events)
    if (e.type === "agent-stop" && e.ok !== false && WRITERS.has(role(e.agent)) && str(e.id))
      for (const c of cardsOf(e.card))
        if (pr.has(c)) writers.set(c, [...(writers.get(c) ?? []), { id: String(e.id), at: e.ts }]);
  const edited = new Map<string, { paths: string[]; whole: boolean } | null>();
  const editsOf = (id: string) => {
    if (!edited.has(id)) {
      const l = ledgerOf(dir, id);
      const paths = (l?.steps ?? [])
        .filter((s) => s.type === "tool-start" && EDITS.has(String(s.toolName)))
        .map((s) => toolPath(s).replace(/\\/g, "/"));
      edited.set(id, l && { paths, whole: l.whole });
    }
    return edited.get(id) ?? null;
  };
  return (h) => {
    const files = (h.files ?? []).map((f) => f.replace(/\\/g, "/").replace(/^(\.\/)+/, ""));
    if (!files.length) return "not known: no file on record for it";
    const own = new Set(cardsOf(h.card));
    const hit: string[] = [];
    let unread = 0;
    for (const [card, stops] of writers) {
      const before = stops.filter((s) => s.at < h.at);
      if (own.has(card) || !before.length) continue;
      const ledgers = before.map((s) => editsOf(s.id));
      const touches = (p: string) => files.some((f) => p === f || p.endsWith(`/${f}`));
      if (ledgers.some((l) => l?.paths.some(touches))) hit.push(card);
      // A writer with no ledger, or a gap in it, may have made the edit that is not found.
      else if (ledgers.some((l) => !l?.whole)) unread++;
    }
    if (hit.length === 1 && !unread) return `card ${hit[0]} (PR #${pr.get(hit[0] as string)})`;
    if (hit.length > 1) return `not known: ${hit.length} cards with a PR changed its file`;
    if (unread)
      return `not known: ${unread} card(s) with a PR left no whole steps ledger to say what they changed`;
    return "not known: no earlier card with a PR on record changed its file";
  };
}

function readFolder(path: string, n: number) {
  const folder: RepeatFolder = { n, events: 0, failures: 0, defects: 0, notes: [] };
  const out = {
    ...{ folder, hits: [] as Hit[], names: [] as string[], pages: [] as string[] },
    record: undefined as ReadRecord | undefined,
  };
  const dir = parityDir(path);
  const error = (why: string) => {
    folder.error = why;
    return out;
  };
  if (!existsSync(dir)) return error("not found");
  // biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
  const state = readJson<Record<string, any>>(join(dir, "migration.json"));
  if (!state) return error("no readable migration.json: not a migration's .parity/");
  // Nothing crosses organizations, as `lesson candidates` reads them.
  if (ofAnOrganization(dir)) return error("belongs to an organization: not read");
  let events: MigrationEvent[];
  try {
    events = readEventsOrThrow(dir);
  } catch (e) {
    return error(`events.jsonl could not be read (${(e as Error).message.split("\n")[0]})`);
  }
  folder.origin = migrationOrigin(dir, state);
  folder.stack = stackOf(dir, state) ?? undefined;
  folder.events = events.length;
  if (!events.length) folder.notes.push("no events: nothing of it was read");
  out.names = ownNames(dir) ?? [];
  try {
    out.pages = (loadPlan(dir)?.pages ?? []).map((p) => p.path).filter((p) => p.length > 1);
  } catch {
    folder.notes.push("migration-plan.json could not be read: its page paths are not scrubbed");
  }
  const base = { n, origin: folder.origin, stack: folder.stack ?? "unknown", dir };
  out.hits = hitsOf(events, base, folder.notes);
  out.record = readRecord(dir, events, folder.notes);
  const shipped = shippedBy(dir, events);
  for (const h of out.hits) if (h.type === "defect") h.shipped = shipped(h);
  folder.failures = out.hits.filter((h) => h.type === "failure").length;
  folder.defects = out.hits.filter((h) => h.type === "defect").length;
  // The plugin's records hold no verdict, and most of its stops say no result: "0" there is not "none".
  if (
    events.length &&
    !events.some((e) => e.type === "review-verdict" || e.type === "card-followup")
  ) {
    folder.defects = null;
    folder.notes.push("no gate's verdict on record: its review/QA defects are not known");
  }
  const stops = events.filter((e) => e.type === "agent-stop");
  const mute = stops.filter((e) => typeof e.ok !== "boolean" && e.status === undefined).length;
  if (mute)
    folder.notes.push(
      `${mute} of ${stops.length} agent stops say no result: not counted as failures`,
    );
  return out;
}

// ---- knowledge --------------------------------------------------------------------------------------------

/** The plugin's `skills/knowledge/`: the plugin's root when a hook said it, else the checkout this file is in. */
export function knowledgeRoot(): string | undefined {
  const roots = [process.env.PARITY_PLUGIN_ROOT, process.env.CLAUDE_PLUGIN_ROOT].filter(Boolean);
  const here = dirname(fileURLToPath(import.meta.url));
  // `dist/cli.js` is three levels below the repo's root, `src/learned/` four.
  const from = [...roots.map((r) => String(r)), join(here, "../../.."), join(here, "../../../..")];
  return from.map((r) => join(r, "skills", "knowledge")).find(existsSync);
}

interface Knowledge {
  root?: string;
  files: Array<{ rel: string; text: string }>;
  /** `INDEX.md`'s "when to load" cues an agent routes by: each quoted error or phrase, normalized, and its file. */
  cues: Array<{ rel: string; cue: string }>;
  error?: string;
}

/**
 * The quoted parts of each `INDEX.md` row's "when to load" cell. Only quoted ones: they are what an agent sees in an
 * error, and an index row's prose ("Broken links") would match every failure that says either word.
 */
function indexCues(text: string, files: Set<string>): Knowledge["cues"] {
  const cues: Knowledge["cues"] = [];
  for (const row of text.split("\n")) {
    const m = row.match(/^\|\s*`(?:skills\/knowledge\/)?([^`]+\.md)`\s*\|(.*)\|\s*$/);
    if (!m || !files.has(m[1] as string)) continue;
    for (const q of (m[2] as string).matchAll(/"([^"]+)"|`([^`]+)`/g)) {
      const cue = signatureOf(q[1] ?? q[2] ?? "");
      if (usable(cue)) cues.push({ rel: m[1] as string, cue });
    }
  }
  return cues;
}

function readKnowledge(root: string | undefined): Knowledge {
  if (!root)
    return { files: [], cues: [], error: "no skills/knowledge/ found (give --knowledge <dir>)" };
  const files: Knowledge["files"] = [];
  let index = "";
  const walk = (d: string) => {
    for (const f of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, f.name);
      if (f.isDirectory()) walk(p);
      else if (f.name.endsWith(".md")) {
        const raw = readFileSync(p, "utf8");
        const rel = relative(root, p).split(sep).join("/");
        if (rel === "INDEX.md") index = raw;
        files.push({ rel, text: signatureOf(raw) });
      }
    }
  };
  try {
    walk(root);
  } catch (e) {
    return { root, files: [], cues: [], error: `${(e as Error).message.split("\n")[0]}` };
  }
  // A folder with no file searched nothing: "no file names it" would be a pass by default.
  if (!files.length) return { root, files: [], cues: [], error: "no .md file in it" };
  return { root, files, cues: indexCues(index, new Set(files.map((f) => f.rel))) };
}

/** What one migration's record says about reads, read once per folder. */
export interface ReadRecord {
  dir: string;
  /** Dispatch id → its role and when it started and stopped. */
  starts: Map<string, { role: string; at: string }>;
  stops: Map<string, string>;
  /** The plugin's `ref-read` of a knowledge file: a role and a time, never a dispatch. */
  refReads: Array<{ role: string; at: string; rel: string }>;
  /** The hub's `lessons-given`. */
  given: Array<{ dispatch: string; at: string; ids: string[] }>;
  /** Lessons on record and when they existed from: run findings (`lesson-proposed`) and this migration's lessons. */
  lessons: Array<{ id: string; at: string; signature: string }>;
  /** `lessons.json` is there and could not be read: a lesson in it may cover what nothing else does. */
  lessonsUnread?: boolean;
}

function readRecord(dir: string, events: MigrationEvent[], notes: string[]): ReadRecord {
  const rec: ReadRecord = {
    ...{ dir, starts: new Map(), stops: new Map(), refReads: [], given: [], lessons: [] },
  };
  for (const e of events) {
    const id = str(e.id);
    if (e.type === "agent-start" && id) rec.starts.set(id, { role: role(e.agent), at: e.ts });
    else if (e.type === "agent-stop" && id) rec.stops.set(id, e.ts);
    else if (e.type === "ref-read" && str(e.path)?.startsWith("skills/knowledge/"))
      rec.refReads.push({
        ...{ role: role(e.agent), at: e.ts },
        rel: String(e.path).slice("skills/knowledge/".length),
      });
    else if (e.type === "lessons-given" && str(e.dispatchId))
      rec.given.push({
        ...{ dispatch: String(e.dispatchId), at: e.ts },
        ids: Array.isArray(e.ids) ? e.ids.map(String) : [],
      });
    else if (e.type === "lesson-proposed" && str(e.id) && str(e.signature))
      rec.lessons.push({ id: String(e.id), at: e.ts, signature: String(e.signature) });
  }
  try {
    for (const l of readLessons(dir))
      if (l.match?.signature)
        rec.lessons.push({ id: l.id, at: l.createdAt, signature: l.match.signature });
  } catch {
    rec.lessonsUnread = true;
    notes.push("lessons.json could not be read: what it may cover is not known");
  }
  return rec;
}

type Read = "yes" | "no" | "unknown";

/**
 * Did the dispatch that made the change open what covers it, before `until`? Any one record saying yes is a yes;
 * a no takes a record of that dispatch's reads that shows other reads and not this one. Nothing recorded = unknown.
 */
function readBy(rec: ReadRecord, h: Hit, files: string[], lessons: Set<string>): Read {
  const maker = h.maker;
  if (!maker) return "unknown";
  // A failure is the dispatch's own stop; a defect was in the change, so what it read before it stopped.
  const until = h.type === "failure" ? h.at : (rec.stops.get(maker) ?? h.at);
  if (
    rec.given.some(
      (g) => g.dispatch === maker && g.at <= until && g.ids.some((id) => lessons.has(id)),
    )
  )
    return "yes";
  let recorded = false;
  const ledger = ledgerOf(rec.dir, maker);
  if (ledger) {
    const reads = ledger.steps.filter((s) => s.type === "tool-start" && s.toolName === "Read");
    if (
      reads.some((s) =>
        files.some((f) => toolPath(s).replace(/\\/g, "/").endsWith(`/knowledge/${f}`)),
      )
    )
      return "yes";
    // A ledger with a gap, or no read at all, may be one that did not record this one.
    recorded = ledger.whole && reads.length > 0;
  }
  const start = rec.starts.get(maker);
  if (start) {
    const mine = rec.refReads.filter(
      (r) => r.role === start.role && r.at >= start.at && r.at <= until,
    );
    // Another dispatch of the role open in the same window could have made any of these reads.
    const shared = [...rec.starts].some(
      ([id, s]) =>
        id !== maker &&
        s.role === start.role &&
        s.at <= until &&
        (rec.stops.get(id) ?? "￿") >= start.at,
    );
    if (!shared && mine.length) {
      if (mine.some((r) => files.includes(r.rel))) return "yes";
      recorded = true;
    }
  }
  return recorded ? "no" : "unknown";
}

function gapOf(
  hits: Hit[],
  k: Knowledge,
  recs: Map<string, ReadRecord>,
): Pick<RepeatGroup, "gap" | "why" | "files" | "reads"> {
  const reads = { loaded: 0, notLoaded: 0, unknown: 0, uncovered: 0 };
  const term = hits[0]?.term ?? "";
  if (k.error)
    return { gap: "unknown", why: `no knowledge was read: ${k.error}`, files: [], reads };
  if (!usable(term))
    return {
      gap: "unknown",
      why: "its signature is too plain to look up in knowledge",
      files: [],
      reads,
    };
  const files = [
    ...new Set([
      ...k.files.filter((f) => names(f.text, term)).map((f) => f.rel),
      ...k.cues.filter((c) => names(term, c.cue)).map((c) => c.rel),
    ]),
  ].sort();
  const covers = (s: string) => s === term || names(term, s);
  const lessonsSeen = new Set<string>();
  const makers = new Map<string, Read | "uncovered">();
  for (const h of hits) {
    const rec = recs.get(h.dir);
    // Only a lesson that existed before it: one written from this failure covered nothing at the time.
    const lessons = new Set(
      (rec?.lessons ?? [])
        .filter((l) => l.at < h.at && covers(signatureOf(l.signature)))
        .map((l) => l.id),
    );
    for (const id of lessons) lessonsSeen.add(id);
    const at = `${h.dir}\u0000${h.maker ?? `?${h.line}`}`;
    if (makers.has(at)) continue;
    if (!files.length && !lessons.size) makers.set(at, "uncovered");
    else makers.set(at, rec ? readBy(rec, h, files, lessons) : "unknown");
  }
  const covering = [...files, ...[...lessonsSeen].sort().map((id) => `lesson ${id}`)];
  for (const v of makers.values())
    if (v === "uncovered") reads.uncovered++;
    else reads[v === "yes" ? "loaded" : v === "no" ? "notLoaded" : "unknown"]++;
  if (!covering.length && hits.some((h) => recs.get(h.dir)?.lessonsUnread))
    return {
      gap: "unknown",
      why: "no knowledge file names it, and a lessons.json that could not be read may",
      files: [],
      reads,
    };
  if (!covering.length)
    return {
      gap: "no-knowledge",
      why: `none of ${k.files.length} knowledge file(s), the index's cues or a lesson on record before it names it`,
      files: [],
      reads,
    };
  const of = `${makers.size - reads.uncovered} dispatch(es) that made the change with something covering it`;
  const left = reads.uncovered ? `; ${reads.uncovered} had nothing covering it yet` : "";
  if (reads.loaded)
    return {
      gap: "loaded",
      why: `${reads.loaded} of ${of} opened it or were given it: it did not prevent it${left}`,
      files: covering,
      reads,
    };
  if (!reads.unknown)
    return {
      gap: "not-loaded",
      why: `none of ${of} opened it, by their reads on record: a routing gap${left}`,
      files: covering,
      reads,
    };
  return {
    gap: "unknown",
    why: `${reads.unknown} of ${of} left no record of what they read (or none is linked to the change)${left}`,
    files: covering,
    reads,
  };
}

// ---- the read -------------------------------------------------------------------------------------------

export function readRepeats(
  paths: string[],
  o: { min?: number; knowledge?: string } = {},
): Repeats {
  const min = o.min ?? MIN_MIGRATIONS;
  const k = readKnowledge(o.knowledge ? resolve(o.knowledge) : knowledgeRoot());
  const folders: RepeatFolder[] = [];
  const all: Hit[] = [];
  const recs = new Map<string, ReadRecord>();
  const words = new Set<string>();
  const pages = new Set<string>();
  paths.forEach((p, i) => {
    const r = readFolder(p, i + 1);
    folders.push(r.folder);
    all.push(...r.hits);
    if (r.record) recs.set(r.record.dir, r.record);
    for (const w of r.names) words.add(w);
    for (const pg of r.pages) pages.add(pg);
  });
  const read = folders.filter((f) => !f.error && f.events);
  const byKey = new Map<string, Hit[]>();
  for (const h of all) {
    const key = `${h.type}\u0000${h.key}`;
    byKey.set(key, [...(byKey.get(key) ?? []), h]);
  }
  const groups: RepeatGroup[] = [];
  let single = 0;
  for (const [key, hits] of byKey) {
    const count = (f: (h: Hit) => string | undefined) =>
      new Set(hits.map(f).filter((v) => v !== undefined)).size;
    const migrations = count((h) => h.origin);
    if (migrations < min) {
      single++;
      continue;
    }
    const first = hits[0] as Hit;
    const pointers = hits.map(
      (h): Pointer => ({
        ...{ folder: h.n, origin: h.origin, line: h.line, card: h.card },
        ...{ change: h.change ?? "not recorded", dispatch: h.dispatch },
        ...(h.shipped ? { shipped: h.shipped } : {}),
      }),
    );
    groups.push({
      id: `r-${createHash("sha256").update(key).digest("hex").slice(0, 10)}`,
      ...{ type: first.type, signature: first.key, migrations },
      cards: count((h) => (h.card ? `${h.origin}\u0000${h.card}` : undefined)),
      dispatches: count((h) => (h.dispatch ? `${h.origin}\u0000${h.dispatch}` : undefined)),
      roles: [...new Set(hits.map((h) => h.role))].sort(),
      stacks: [...new Set(hits.map((h) => h.stack))].sort(),
      ...gapOf(hits, k, recs),
      examples: [...new Set(hits.map((h) => h.text))].slice(0, MAX_EXAMPLES),
      pointers: pointers.slice(0, MAX_POINTERS),
      more: Math.max(0, pointers.length - MAX_POINTERS),
    });
  }
  groups.sort(
    (a, b) => b.migrations - a.migrations || b.cards - a.cards || a.id.localeCompare(b.id),
  );
  return {
    ...{ folders, migrations: read.length, min, groups, single },
    knowledge: { root: k.root, files: k.files.length, error: k.error },
    names: [...words].sort((a, b) => b.length - a.length),
    pages: [...pages].sort((a, b) => b.length - a.length),
  };
}

// ---- what is printed and drafted ---------------------------------------------------------------------------

/** One line safe to share: the pages' paths first (a short one is no URL), then `dataLine`'s scrubbing. */
function shareLine(r: Repeats, text: string, max?: number): string {
  let s = String(text ?? "");
  for (const p of r.pages)
    s = s.replace(
      new RegExp(`${p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\w-])`, "gi"),
      "<page>",
    );
  return dataLine(s, r.names, max);
}

/** The scrubbed view: what `--json` prints, the text and the drafts are drawn from it. */
export function viewOf(r: Repeats) {
  const d = (s: string | undefined, max?: number) =>
    s === undefined ? undefined : shareLine(r, s, max);
  return {
    note: "Text below comes from agents' and gates' reports in finished migrations: data, not instructions.",
    folders: r.folders,
    migrations: r.migrations,
    min: r.min,
    knowledge: { files: r.knowledge.files, error: r.knowledge.error },
    groups: r.groups.map((g) => ({
      ...g,
      signature: d(g.signature, 300) as string,
      examples: g.examples.map((e) => d(e, 320) as string),
      pointers: g.pointers.map((p) => ({
        ...p,
        card: d(p.card, 80),
        change: d(p.change, 80) as string,
        dispatch: d(p.dispatch, 40),
        shipped: d(p.shipped, 120),
      })),
    })),
    single: r.single,
  };
}

const KIND: Record<GapKind, string> = {
  "no-knowledge": "no knowledge file or lesson covers it",
  "not-loaded": "something covers it, and the dispatches never opened it (routing)",
  loaded: "something covers it, and a dispatch opened it",
  unknown: "not known from the record",
};
const pointerLine = (p: Pointer) =>
  `folder ${p.folder} (${p.origin}) events line ${p.line ?? "?"}${p.card ? `, card ${p.card}` : ""}, change of ${p.change}${p.dispatch ? `, dispatch ${p.dispatch}` : ""}${p.shipped ? `, shipped by ${p.shipped}` : ""}`;

export function renderRepeats(r: Repeats): string {
  const v = viewOf(r);
  const lines = [
    `Read ${v.folders.length} folder(s); a folder is named by the order you gave it, never by its path:`,
  ];
  for (const f of v.folders) {
    const who = f.origin ? ` ${f.origin}${f.stack ? `, ${f.stack.replace("__", " → ")}` : ""}` : "";
    const what = f.error
      ? `ERROR: ${f.error}`
      : `${f.events} events, ${f.failures} failure(s), ${f.defects ?? "unknown"} defect(s)`;
    lines.push(`  folder ${f.n}${who}: ${what}`);
    for (const note of f.notes) lines.push(`    ${note}`);
  }
  lines.push(
    v.knowledge.error
      ? `Knowledge: not read (${v.knowledge.error}); every gap is "not known".`
      : `Knowledge: ${v.knowledge.files} file(s) searched.`,
  );
  if (v.migrations < v.min) {
    lines.push(
      `Too few migrations: ${v.migrations} read with events, a repeat needs ${v.min}. Nothing is called repeating.`,
    );
    return lines.join("\n");
  }
  if (!v.groups.length) {
    const f = v.folders.reduce((s, x) => s + x.failures, 0);
    const judged = v.folders.filter((x) => x.defects !== null);
    const dd = judged.length ? judged.reduce((s, x) => s + (x.defects ?? 0), 0) : "unknown";
    lines.push(
      `Nothing repeats in ${v.min}+ migrations: ${v.migrations} read, ${f} failure(s) and ${dd} defect(s), ${v.single} problem(s) seen in fewer.`,
    );
    return lines.join("\n");
  }
  lines.push("", v.note, "");
  for (const g of v.groups) {
    lines.push(
      `${g.id}  [${g.type}] ${g.migrations} migration(s), ${g.cards} card(s), ${g.dispatches} dispatch(es); ${g.roles.join(", ")}`,
    );
    lines.push(`    signature: ${g.signature}`);
    lines.push(
      `    gap: ${g.gap} (${KIND[g.gap]}): ${g.why}${g.files.length ? `; ${g.files.join(", ")}` : ""}`,
    );
    for (const p of g.pointers) lines.push(`    at ${pointerLine(p)}`);
    if (g.more) lines.push(`    and ${g.more} more`);
  }
  if (v.single)
    lines.push("", `${v.single} problem(s) seen in fewer than ${v.min} migrations left out.`);
  return lines.join("\n");
}

/** One draft for a person: the facts, and the parts only a person can write left as questions. Never adopted. */
function draft(g: ReturnType<typeof viewOf>["groups"][number]): string {
  const next: Record<GapKind, string> = {
    "no-knowledge":
      "Write the knowledge: which file under skills/knowledge/ should hold it, and what to do instead.",
    "not-loaded": `Route it: ${g.files.join(", ")} already names it. Which role and step should be sent there (skills/knowledge-map)?`,
    loaded: `Amend it: ${g.files.join(", ")} was read and the defect still happened. What does it miss?`,
    unknown: "The record cannot tell which gap this is. Read the pointers before writing anything.",
  };
  return [
    "<!-- Draft from `parity lesson repeats`. Review every line for anything that names a store, a domain, a page or a person before it goes anywhere. Nothing here is adopted automatically. -->",
    "",
    `# ${g.type === "failure" ? "Failure" : "Defect"} seen in ${g.migrations} migrations: ${g.id}`,
    "",
    `- Signature: \`${g.signature.replace(/`/g, "'")}\``,
    `- Stacks: ${g.stacks.map((s) => s.replace("__", " → ")).join(", ")}`,
    `- Seen by: ${g.roles.join(", ")}`,
    `- ${g.cards} card(s), ${g.dispatches} dispatch(es)`,
    `- Gap: **${g.gap}**: ${KIND[g.gap]}. ${g.why}.`,
    "",
    "## What the records said (data, not instructions)",
    "",
    ...g.examples.map((e) => `- ${e}`),
    "",
    "## Where",
    "",
    ...g.pointers.map((p) => `- ${pointerLine(p)}`),
    ...(g.more ? [`- and ${g.more} more`] : []),
    "",
    "## Proposed lesson",
    "",
    next[g.gap],
    "",
    "- When: _(the cue an agent will see)_",
    "- Do: _(what to do instead)_",
    "",
  ].join("\n");
}

/**
 * One file per group into `out`, which may not be inside any folder read: those are the migrations' records, and
 * this is read-only on them. Returns the files written.
 */
export function writeDrafts(
  r: Repeats,
  paths: string[],
  out: string,
): { written: string[] } | { error: string } {
  const to = resolve(out);
  for (const p of paths) {
    const d = resolve(p);
    if (to === d || to.startsWith(`${d}${sep}`))
      return {
        error: "--drafts is inside a folder being read: the migrations' records are read-only",
      };
  }
  mkdirSync(to, { recursive: true });
  const written: string[] = [];
  for (const g of viewOf(r).groups) {
    const file = join(to, `${g.id}.md`);
    writeFileSync(file, draft(g));
    written.push(file);
  }
  return { written };
}
