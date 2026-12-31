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
 *   - no-file: no knowledge file names its signature (a literal search of every `skills/knowledge/**.md`);
 *   - not-loaded: a file names it, and the steps ledger of every dispatch that made the change shows no read of it.
 *     That is routing, not missing knowledge;
 *   - loaded: a file names it, and a dispatch that made the change read it;
 *   - unknown: no knowledge was read, the signature is too plain to look up, or a dispatch has no ledger (a run from
 *     before #904, or from the plugin's own hooks): a read nobody recorded is not a read nobody made.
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
import { migrationOrigin, ofAnOrganization, stackOf } from "./shared-home.ts";
import { ownNames } from "./shared-lessons.ts";

/** Seen in fewer migrations, a problem is one store's: it says nothing about the next migration. */
export const MIN_MIGRATIONS = 2;
/** Pointers listed per group; the rest are counted. */
const MAX_POINTERS = 10;
const MAX_EXAMPLES = 3;

export type GapKind = "no-file" | "not-loaded" | "loaded" | "unknown";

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
  dir: string;
}

export interface Pointer {
  folder: number;
  origin: string;
  line?: number;
  card?: string;
  change: string;
  dispatch?: string;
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
  /** Repo-relative knowledge files that name it. */
  files: string[];
  reads: { loaded: number; notLoaded: number; unknown: number };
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
      ...{ type: "failure", key: sig, term: sig, text, line: e.seq, card, role: r },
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
        const rule = keys.length === reasons.length ? keys[i]?.split("|")[1] : undefined;
        const sig = rule ? `rule ${rule}` : signatureOf(text);
        hits.push({
          ...base,
          ...{ type: "defect", key: sig, term: rule ?? sig, text, line: e.seq },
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
        ...{ type: "defect", key: sig, term: sig, text: String(e.reason), line: e.seq },
        ...{ card: String(e.card), change: String(e.of), role: knownRole(role(e.foundBy)) },
        maker: makerOf(events, [String(e.of)], e.ts),
      });
    }
  }
  if (silent) notes.push(`${silent} failure(s) with no signal or reason: nothing to group them by`);
  return hits;
}

function readFolder(path: string, n: number) {
  const folder: RepeatFolder = { n, events: 0, failures: 0, defects: 0, notes: [] };
  const out = { folder, hits: [] as Hit[], names: [] as string[], pages: [] as string[] };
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
  error?: string;
}

function readKnowledge(root: string | undefined): Knowledge {
  if (!root) return { files: [], error: "no skills/knowledge/ found (give --knowledge <dir>)" };
  const files: Knowledge["files"] = [];
  const walk = (d: string) => {
    for (const f of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, f.name);
      if (f.isDirectory()) walk(p);
      else if (f.name.endsWith(".md"))
        files.push({
          rel: relative(root, p).split(sep).join("/"),
          text: signatureOf(readFileSync(p, "utf8")),
        });
    }
  };
  try {
    walk(root);
  } catch (e) {
    return { root, files: [], error: `${(e as Error).message.split("\n")[0]}` };
  }
  // A folder with no file searched nothing: "no file names it" would be a pass by default.
  return files.length ? { root, files } : { root, files: [], error: "no .md file in it" };
}

/** Did this dispatch read one of these files? From its steps ledger; `unknown` without a whole one. */
function read(
  dir: string,
  dispatch: string | undefined,
  files: string[],
): "yes" | "no" | "unknown" {
  if (!dispatch) return "unknown";
  let ledger: ReturnType<typeof readWholeSteps>;
  try {
    ledger = readWholeSteps(dir, dispatch);
  } catch {
    return "unknown";
  }
  if (ledger.status !== "ok") return "unknown";
  const hit = ledger.steps.some((s) => {
    if (s.type !== "tool-start" || s.toolName !== "Read") return false;
    const p = String((s.input as { file_path?: unknown } | undefined)?.file_path ?? "").replace(
      /\\/g,
      "/",
    );
    return files.some((f) => p.endsWith(`/knowledge/${f}`));
  });
  // A gap may hold the read: only a whole ledger says "never read".
  return hit ? "yes" : ledger.gaps.length ? "unknown" : "no";
}

function gapOf(hits: Hit[], k: Knowledge): Pick<RepeatGroup, "gap" | "why" | "files" | "reads"> {
  const reads = { loaded: 0, notLoaded: 0, unknown: 0 };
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
  const files = k.files.filter((f) => names(f.text, term)).map((f) => f.rel);
  if (!files.length)
    return {
      gap: "no-file",
      why: `none of ${k.files.length} knowledge file(s) names it`,
      files,
      reads,
    };
  const makers = new Map<string, "yes" | "no" | "unknown">();
  for (const h of hits) {
    const at = `${h.dir}\u0000${h.maker ?? `?${h.line}`}`;
    if (!makers.has(at)) makers.set(at, read(h.dir, h.maker, files));
  }
  for (const v of makers.values())
    reads[v === "yes" ? "loaded" : v === "no" ? "notLoaded" : "unknown"]++;
  const of = `${makers.size} dispatch(es) that made the change`;
  if (reads.loaded)
    return {
      gap: "loaded",
      why: `${reads.loaded} of ${of} read it: the file did not prevent it`,
      files,
      reads,
    };
  if (!reads.unknown)
    return { gap: "not-loaded", why: `none of ${of} read it: a routing gap`, files, reads };
  return {
    gap: "unknown",
    why: `${reads.unknown} of ${of} left no whole steps ledger (or none is linked to the change)`,
    files,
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
  const words = new Set<string>();
  const pages = new Set<string>();
  paths.forEach((p, i) => {
    const r = readFolder(p, i + 1);
    folders.push(r.folder);
    all.push(...r.hits);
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
      }),
    );
    groups.push({
      id: `r-${createHash("sha256").update(key).digest("hex").slice(0, 10)}`,
      ...{ type: first.type, signature: first.key, migrations },
      cards: count((h) => (h.card ? `${h.origin}\u0000${h.card}` : undefined)),
      dispatches: count((h) => (h.dispatch ? `${h.origin}\u0000${h.dispatch}` : undefined)),
      roles: [...new Set(hits.map((h) => h.role))].sort(),
      stacks: [...new Set(hits.map((h) => h.stack))].sort(),
      ...gapOf(hits, k),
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
      })),
    })),
    single: r.single,
  };
}

const KIND: Record<GapKind, string> = {
  "no-file": "no knowledge file names it",
  "not-loaded": "a knowledge file names it, and the dispatches never read it (routing)",
  loaded: "a knowledge file names it, and a dispatch read it",
  unknown: "not known from the record",
};
const pointerLine = (p: Pointer) =>
  `folder ${p.folder} (${p.origin}) events line ${p.line ?? "?"}${p.card ? `, card ${p.card}` : ""}, change of ${p.change}${p.dispatch ? `, dispatch ${p.dispatch}` : ""}`;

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
    "no-file":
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
