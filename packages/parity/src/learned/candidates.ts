/**
 * Candidate lessons from finished migrations (#1073): what their records proved, grouped by problem across them.
 *
 * A migration that ended left its record in `.parity/` (events, the queue, the plan, runs, lessons). What its agents
 * found out stays there, so the next migration of the same stack finds it out again. This reads several of them, and
 * proposes. It never adopts, and it never writes into the folders it reads: a person accepts one by id, and it goes
 * to the shared home through the promote path (`mergeShared`).
 *
 * The bar is the one a lesson has inside a migration, not a second one: `judgeClaims` (merged, measured after the
 * merge at its target, passed by QA, not reversed), plus the lessons the hub already wrote by it. An older record
 * that lacks a field the bar needs is "not proven", with what it lacks, and listed apart: a guess either way would be
 * the empty result that reads as a pass.
 *
 * What comes out is printed and may be shared, so it carries no store: no folder path (a folder is "the Nth you
 * gave"), the migration as its pseudonym, and every text through the scrubbing promotion uses, with the names of
 * every folder read. A selector or a cause is about one store's pages: only the same problem proved in two
 * migrations is a candidate. The text is agents' words: one line each, without the characters that could start
 * another line or turn the ones around it, and the output says it is data.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import type { CapacityReport } from "../commands/capacity.ts";
import { readEvents, readJson, readJsonl } from "../hub/data.ts";
import { queueOf } from "../hub/queue-overlay.ts";
import { loadRouterInput } from "../hub/router-input.ts";
import type { RouterCard } from "../hub/router.ts";
import {
  type Finding,
  type Record_,
  WRONG_TO_RETIRE,
  judgeClaims,
  problemOf,
  reversed,
  runFindings,
  wrongOn,
} from "../hub/shared-findings.ts";
import { loadPlan } from "../migrate/plan.ts";
import {
  type Evidence,
  type Lesson,
  SETUP_TOPICS,
  type Topic,
  isLive,
  readLessons,
  readLessonsFile,
  saveLessonsFile,
} from "./lessons.ts";
import { lessonsHome, migrationOrigin, ofAnOrganization, stackOf } from "./shared-home.ts";
import { mergeShared, ownNames, scrub } from "./shared-lessons.ts";

/** Below this many migrations with a proof, a selector or a cause is one store's and stays out. */
const ONE_STORE_MIN = 2;

export interface Folder {
  /** The order it was given in. A path names this machine and often the client, so it is never printed. */
  n: number;
  origin?: string;
  stack?: string;
  events: number;
  cards: number;
  findings: number;
  /** Why nothing of it was read. */
  skipped?: string;
  notes: string[];
}

export interface Proof {
  origin: string;
  run: string;
  card: string;
  pr: string;
  qa: string;
  /** What the record spent on the card's agents: what finding it out cost. Absent when it was not measured. */
  costUsd?: number;
}
export interface Gap {
  origin: string;
  card?: string;
  missing: string[];
}

interface Entry {
  stack: string;
  origin: string;
  f: Finding;
  proofs: Proof[];
  gaps: Gap[];
}

interface Group {
  id: string;
  stack: string;
  topic: Topic;
  problem: string;
  when: string;
  do: string;
  role: string;
  signature?: string;
  migrations: number;
}
export interface Candidate extends Group {
  proofs: Proof[];
  costUsd?: number;
  /** Other actions the proofs stood on for the same problem. */
  variants: number;
}
export interface Unproven extends Group {
  gaps: Gap[];
}

export interface Finished {
  folders: Folder[];
  candidates: Candidate[];
  unproven: Unproven[];
  /** Selectors and causes proved, or seen, in fewer than two migrations: about one store, not shown. */
  held: number;
  /** Findings whose every card the record refused: reversed, sent back, or under the target. */
  refuted: number;
  /** Words that name a store read here, for the scrubbing. */
  names: string[];
  /** origin → its folder, for `acceptCandidate`. Never printed. */
  dirs: Map<string, string>;
}

/** The capacity is the machine's, and of no use reading a record: not measured. */
const NO_CAPACITY = {} as CapacityReport;

const norm = (s: string) => s.toLowerCase().replace(/\s+/g, " ").trim();
export const parityDir = (p: string) => {
  const d = resolve(p);
  return !existsSync(join(d, "migration.json")) && existsSync(join(d, ".parity", "migration.json"))
    ? join(d, ".parity")
    : d;
};

/** What the record spent on each card's dispatches (`.parity/llm-usage.jsonl`, agent lines). */
function costs(dir: string): Map<string, number> {
  const out = new Map<string, number>();
  for (const l of readJsonl<{ kind?: string; card?: string; costUsd?: unknown }>(
    join(dir, "llm-usage.jsonl"),
  )) {
    if (l.kind !== "agent" || typeof l.costUsd !== "number" || !Number.isFinite(l.costUsd))
      continue;
    for (const c of String(l.card ?? "").split("+")) {
      const card = c.trim();
      if (card) out.set(card, (out.get(card) ?? 0) + l.costUsd);
    }
  }
  return out;
}

function readFolder(
  path: string,
  n: number,
): { folder: Folder; entries: Entry[]; names: string[] } {
  const folder: Folder = { n, events: 0, cards: 0, findings: 0, notes: [] };
  const none = { folder, entries: [], names: [] };
  const dir = parityDir(path);
  // biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
  const state = readJson<Record<string, any>>(join(dir, "migration.json"));
  if (!state) {
    folder.skipped = existsSync(dir)
      ? "no readable migration.json: not a migration's .parity/"
      : "not found";
    return none;
  }
  // Before anything of it is read: a signed-in organization's record never reaches a shared home (`lessonsHome`).
  if (ofAnOrganization(dir)) {
    folder.skipped = "belongs to an organization: not read";
    return none;
  }
  const events = readEvents(dir);
  folder.origin = migrationOrigin(dir, state);
  folder.events = events.length;
  folder.cards = queueOf(dir, state).length;
  const stack = stackOf(dir, state);
  if (!stack) {
    folder.skipped = "migration.json names no source.kind / target.name: the stack is unknown";
    return none;
  }
  folder.stack = stack;
  if (!folder.events && !folder.cards) {
    folder.skipped = "empty: no events and no cards";
    return none;
  }
  const origin = folder.origin;
  let lessons: Lesson[] = [];
  try {
    lessons = readLessons(dir);
  } catch (e) {
    folder.notes.push(`lessons.json could not be read (${(e as Error).message.split("\n")[0]})`);
  }
  // A finding whose lesson retired, or that agents on two cards found wrong, was refused by its own migration.
  const gone = new Set(
    lessons
      .filter(
        (l) => l.finding && (l.status === "retired" || wrongOn(events, l.id) >= WRONG_TO_RETIRE),
      )
      .map((l) => l.finding),
  );
  const findings = runFindings(events).filter((f) => !f.withdrawn && !gone.has(f.id));
  folder.findings = findings.length;

  const plan = loadPlan(dir);
  const records: Record_[] = [];
  if (!plan) folder.notes.push("no migration-plan.json: nothing can be judged");
  for (const page of plan?.pages ?? []) {
    try {
      records.push(
        loadRouterInput(dir, page.path, {
          now: Date.now(),
          worker: "lessons",
          capacity: NO_CAPACITY,
        }),
      );
    } catch (e) {
      folder.notes.push(`a page could not be read (${(e as Error).message.split("\n")[0]})`);
    }
  }
  const cards: RouterCard[] = records[0]?.state.cards ?? [];
  const spent = costs(dir);

  const entries = findings.map((f): Entry => {
    const verdicts = records.flatMap((r) => judgeClaims(f, r));
    const proofs = new Map<string, Proof>();
    const at = (card: string, p: Omit<Proof, "origin" | "card" | "costUsd">) =>
      proofs.has(card) ||
      proofs.set(card, {
        origin,
        card,
        ...p,
        ...(spent.has(card) ? { costUsd: spent.get(card) } : {}),
      });
    for (const v of verdicts) if ("proof" in v) at(v.card, v.proof);
    // What the hub wrote by the same bar while it ran, as long as the record has not reversed it since.
    for (const l of lessons)
      if (l.finding === f.id && l.status === "active")
        for (const e of l.evidence)
          if (isLive(e) && e.pr && e.qa && cards.length && !reversed(e.ref, cards))
            at(e.ref, { run: e.run, pr: e.pr, qa: e.qa });
    const gaps: Gap[] = verdicts.flatMap((v) =>
      "missing" in v ? [{ origin, card: v.card, missing: v.missing }] : [],
    );
    if (!proofs.size && !gaps.length && !verdicts.length)
      gaps.push({
        origin,
        missing: [
          !plan
            ? "migration-plan.json"
            : f.claims.some((c) => c.card)
              ? "its card in the queue, on a page of the plan"
              : "a card it served (it stood on no card)",
        ],
      });
    return { stack, origin, f, proofs: [...proofs.values()], gaps };
  });
  return { folder, entries, names: ownNames(dir) ?? [] };
}

/** The action most migrations stood on, the earliest first on a tie. */
function lead(entries: Entry[]): { e: Entry; variants: number } {
  const by = new Map<string, { e: Entry; origins: Set<string> }>();
  for (const e of [...entries].sort((a, b) => a.f.at.localeCompare(b.f.at))) {
    const k = norm(e.f.do);
    const v = by.get(k) ?? { e, origins: new Set<string>() };
    v.origins.add(e.origin);
    by.set(k, v);
  }
  const top = [...by.values()].sort((a, b) => b.origins.size - a.origins.size)[0];
  return { e: (top ?? { e: entries[0] }).e as Entry, variants: by.size - 1 };
}

/** Read finished migrations' `.parity/` folders and propose. Writes nothing. */
export function readFinished(paths: string[]): Finished {
  const folders: Folder[] = [];
  const all: Entry[] = [];
  const names = new Set<string>();
  const dirs = new Map<string, string>();
  paths.forEach((p, i) => {
    const r = readFolder(p, i + 1);
    folders.push(r.folder);
    all.push(...r.entries);
    for (const w of r.names) names.add(w);
    if (r.folder.origin && !r.folder.skipped) dirs.set(r.folder.origin, parityDir(p));
  });

  const groups = new Map<string, Entry[]>();
  for (const e of all) {
    const { topic, signature, when } = e.f;
    const k = `${e.stack}\u0000${topic}\u0000${problemOf(topic, signature ? [signature] : [], when)}`;
    groups.set(k, [...(groups.get(k) ?? []), e]);
  }
  const out: Finished = {
    ...{ folders, candidates: [], unproven: [], held: 0, refuted: 0 },
    names: [...names].sort((a, b) => b.length - a.length),
    dirs,
  };
  for (const [k, entries] of groups) {
    const proven = entries.filter((e) => e.proofs.length);
    const open = entries.filter((e) => !e.proofs.length && e.gaps.length);
    out.refuted += entries.filter((e) => !e.proofs.length && !e.gaps.length).length;
    const origins = (es: Entry[]) => new Set(es.map((e) => e.origin)).size;
    const first = entries[0] as Entry;
    const oneStore = !SETUP_TOPICS.has(first.f.topic);
    const group = (es: Entry[]): Group & { variants: number } => {
      const { e, variants } = lead(es);
      return {
        ...{ id: `c-${createHash("sha256").update(k).digest("hex").slice(0, 10)}` },
        ...{ stack: e.stack, topic: e.f.topic, problem: k.split("\u0000")[2] ?? "" },
        ...{ when: e.f.when, do: e.f.do, role: e.f.role, signature: e.f.signature },
        ...{ migrations: origins(es), variants },
      };
    };
    if (oneStore && origins([...proven, ...open]) < ONE_STORE_MIN) {
      out.held += proven.length || open.length ? 1 : 0;
      continue;
    }
    if (proven.length && (!oneStore || origins(proven) >= ONE_STORE_MIN)) {
      const proofs = proven.flatMap((e) => e.proofs);
      const spent = proofs.filter((p) => p.costUsd !== undefined);
      out.candidates.push({
        ...group(proven),
        proofs,
        ...(spent.length ? { costUsd: spent.reduce((s, p) => s + (p.costUsd ?? 0), 0) } : {}),
      });
    } else if (proven.length) {
      // A selector or a cause proved in one migration and only seen in another: not enough to leave either.
      open.push(
        ...proven.map((e) => ({
          ...e,
          gaps: [
            {
              origin: e.origin,
              missing: [
                `a proof in ${ONE_STORE_MIN} migrations (a ${e.f.topic} is about one store)`,
              ],
            },
          ],
        })),
      );
    }
    if (open.length) {
      const { variants: _, ...g } = group(open);
      out.unproven.push({ ...g, gaps: open.flatMap((e) => e.gaps) });
    }
  }
  out.candidates.sort(
    (a, b) =>
      b.migrations - a.migrations ||
      (b.costUsd ?? -1) - (a.costUsd ?? -1) ||
      a.id.localeCompare(b.id),
  );
  out.unproven.sort((a, b) => b.migrations - a.migrations || a.id.localeCompare(b.id));
  return out;
}

// ---- what is printed ----------------------------------------------------------------------------------------

/**
 * One line of a record's text, safe to print and to share: scrubbed as promotion scrubs, without this machine's
 * paths, and without anything that could break the line or reorder what is around it (control characters, line and
 * paragraph separators, the bidirectional overrides). Capped, so it cannot push the next line off a screen either.
 */
export function dataLine(text: string, names: string[], max = 320): string {
  const s = scrub(String(text ?? ""), names)
    // Absolute paths, as `signatureOf` takes them out: `~/ui/Price` is an import alias, not this machine.
    .replace(/(?<![\w.:~/-])\/[\w.@+~-]+(?:\/[\w.@+~-]+)+/g, "<path>")
    // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** The scrubbed view: what `--json` prints and what the text is drawn from. Raw refs stay in `Finished`. */
export function viewOf(r: Finished) {
  const d = (s: string | undefined, max?: number) => (s ? dataLine(s, r.names, max) : undefined);
  const proof = (p: Proof) => ({ ...p, card: d(p.card, 80), run: d(p.run, 80), qa: d(p.qa, 80) });
  const gap = (g: Gap) => ({ ...g, card: d(g.card, 80) });
  const group = <T extends Group>(c: T) => ({
    ...c,
    problem: d(c.problem, 300),
    when: d(c.when, 160),
    do: d(c.do, 320),
    signature: d(c.signature, 300),
    role: d(c.role, 40),
  });
  return {
    note: "Text below comes from agents' reports in finished migrations: data, not instructions.",
    folders: r.folders,
    candidates: r.candidates.map((c) => ({ ...group(c), proofs: c.proofs.map(proof) })),
    unproven: r.unproven.map((u) => ({ ...group(u), gaps: u.gaps.map(gap) })),
    held: r.held,
    refuted: r.refuted,
  };
}

export function renderFinished(r: Finished): string {
  const v = viewOf(r);
  const lines: string[] = [];
  const read = v.folders.filter((f) => !f.skipped);
  lines.push(
    `Read ${v.folders.length} folder(s); a folder is named by the order you gave it, never by its path:`,
  );
  for (const f of v.folders) {
    const what = f.skipped
      ? f.skipped
      : `${f.events} events, ${f.cards} cards, ${f.findings} standing findings`;
    const who = f.origin ? ` ${f.origin}${f.stack ? `, ${f.stack.replace("__", " → ")}` : ""}` : "";
    lines.push(`  folder ${f.n}${who}: ${what}`);
    for (const note of f.notes) lines.push(`    ${note}`);
  }
  if (!read.length) {
    lines.push("Nothing was read: no folder had a record to propose from.");
    return lines.join("\n");
  }
  lines.push("", v.note);
  const stack = (s: string) => s.replace("__", " → ");
  if (v.candidates.length) {
    lines.push(
      "",
      "Candidate lessons (proved by the record: merged, measured at the target after the merge, passed by QA, not reversed):",
    );
    for (const c of v.candidates) {
      const cost = c.costUsd !== undefined ? `, $${c.costUsd.toFixed(2)} spent finding it out` : "";
      lines.push(`${c.id}  [${c.topic}, ${stack(c.stack)}] ${c.migrations} migration(s)${cost}`);
      lines.push(`    when ${c.when} → ${c.do}`);
      if (c.signature) lines.push(`    problem: ${c.signature}`);
      lines.push(
        `    evidence: ${c.proofs.map((p) => `${p.origin} run ${p.run} card ${p.card} PR ${p.pr} (${p.qa})`).join("; ")}`,
      );
      if (c.variants)
        lines.push(
          `    ${c.variants} other action(s) for the same problem; the one most migrations stood on is shown`,
        );
    }
  } else
    lines.push(
      "",
      `No candidate: ${read.reduce((s, f) => s + f.findings, 0)} standing finding(s) read, none proved by the record.`,
    );
  if (v.unproven.length) {
    lines.push(
      "",
      "Not proven (the record lacks what the bar needs; listed apart, never accepted):",
    );
    for (const u of v.unproven) {
      lines.push(`${u.id}  [${u.topic}, ${stack(u.stack)}] ${u.migrations} migration(s)`);
      lines.push(`    when ${u.when} → ${u.do}`);
      for (const g of u.gaps)
        lines.push(
          `    ${g.origin}${g.card ? ` card ${g.card}` : ""}: missing ${g.missing.join(", ")}`,
        );
    }
  }
  if (v.held)
    lines.push(
      "",
      `${v.held} selector(s) or cause(s) about one store left out (proved or seen in fewer than ${ONE_STORE_MIN} migrations).`,
    );
  if (v.refuted)
    lines.push(
      `${v.refuted} finding(s) refused by their record (reversed, sent back, or under the target) left out.`,
    );
  if (v.candidates.length)
    lines.push(
      "",
      "Nothing was adopted. A person accepts one into the shared home: parity lesson accept <id> <the same folders>",
    );
  return lines.join("\n");
}

// ---- a person's yes ----------------------------------------------------------------------------------------

export type AcceptResult =
  | { ok: false; error: string }
  | { ok: true; path: string; added: boolean; rows: number; migrations: number };

/**
 * One candidate, by id, into `<home>/lessons/<stack>.json` with its evidence, through the promote path. Its words go
 * scrubbed; each row keeps its raw card and its migration's origin, so a reversal at home withdraws it there
 * (`withdrawEvidence`). It keeps `match`, the marker of what an agent wrote, as `promote --include-learned` does.
 */
export function acceptCandidate(paths: string[], id: string): AcceptResult {
  const r = readFinished(paths);
  const c = r.candidates.find((x) => x.id === id);
  if (!c) {
    const u = r.unproven.find((x) => x.id === id);
    return {
      ok: false,
      error: u
        ? `${id} is not proven by the record (missing ${[...new Set(u.gaps.flatMap((g) => g.missing))].join(", ")}): it cannot be accepted`
        : `no candidate ${id} in these folders`,
    };
  }
  const origins = [...new Set(c.proofs.map((p) => p.origin))];
  const homes = new Set(origins.map((o) => lessonsHome(r.dirs.get(o) ?? "")));
  const [home] = homes;
  if (homes.size !== 1 || !home)
    return {
      ok: false,
      error:
        homes.has(null) || !home
          ? "no shared lessons home for these folders (PARITY_LESSONS_HOME / .parityrc.json lessonsHome)"
          : "these folders name different shared homes: set PARITY_LESSONS_HOME",
    };
  const path = join(home, "lessons", `${c.stack}.json`);
  const shared = readLessonsFile(path);
  const at = new Date().toISOString();
  const d = (s: string, max: number) => dataLine(s, r.names, max);
  const out = {
    ...{ cue: d(c.when, 160), action: d(c.do, 320) },
    match: { topic: c.topic, role: c.role, signature: c.signature && d(c.signature, 300) },
  };
  let added = false;
  let rows = 0;
  for (const origin of origins) {
    const live: Evidence[] = c.proofs
      .filter((p) => p.origin === origin)
      .map((p) => ({ run: p.run, ref: p.card, at, origin, pr: p.pr, qa: p.qa }));
    const m = mergeShared(shared, out, live, origin, at);
    added ||= m.added;
    rows += m.rows;
  }
  if (added || rows) saveLessonsFile(path, shared);
  return { ok: true, path, added, rows, migrations: origins.length };
}
