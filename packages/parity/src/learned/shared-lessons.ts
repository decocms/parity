/**
 * Shared lessons across migrations (#803): promote, the merged read, and the public-knowledge draft.
 *
 * The shared file has the local schema plus `origin` (on the lesson: who promoted it first; on each
 * evidence row: whose run proved it). Evidence travels with the lesson, so the reversal contract
 * holds across the share: `withdrawEvidence` withdraws this migration's rows in the shared file
 * too, and a shared lesson left with no live evidence retires there.
 */
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import {
  type Evidence,
  type Lesson,
  SETUP_TOPICS,
  isLive,
  readLessons,
  readLessonsFile,
  saveLessonsFile,
} from "./lessons.ts";
import { lessonsHome, sharedStore } from "./shared-home.ts";

/** Two migrations rarely word a lesson byte-identically; case, spacing and end punctuation aside they match. */
const norm = (s: string) =>
  s
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[\s.;:,!]+$/, "")
    .trim();
const key = (l: Pick<Lesson, "cue" | "action">) => `${norm(l.cue)}\u0000${norm(l.action)}`;
const rowKey = (e: Evidence) => `${e.origin ?? ""}\u0000${e.run}\u0000${e.ref}`;

/**
 * The words that name this migration's store: its repositories and its production address, the longest first.
 * Null when `migration.json` cannot be read, so a caller cannot mistake "not known" for "none".
 */
export function ownNames(dir: string): string[] | null {
  try {
    const { source, target } = JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"));
    // A checkout's path names folders of this machine; its last one is the repository's name.
    const from = String(source?.repo ?? "")
      .replace(/\/+$/, "")
      .replace(/\.git$/, "");
    const repo = /^[/~.]/.test(from) ? from.split("/").at(-1) : from;
    return (
      [target?.repo, source?.prodUrl, repo]
        .flatMap((s) => String(s ?? "").split(/[^\w-]+/))
        .filter((w) => w.length > 3 && !/^https?$/.test(w))
        // The longest first: `store` taken out of `oldstore` would leave half a name behind.
        .sort((a, b) => b.length - a.length)
    );
  } catch {
    return null;
  }
}

/**
 * What of a lesson may leave its migration. One written by a person goes as they wrote it. One the hub learned goes
 * only when a person asked for those (`promoteLessons`), and holds an agent's words about a store nobody re-read: only how a stack is run travels (never a selector or a cause,
 * which are about that store's pages), and without its hosts and the names in its repository and address.
 */
function shareable(dir: string, l: Lesson): Pick<Lesson, "cue" | "action" | "match"> | null {
  if (!l.match) return { cue: l.cue, action: l.action };
  if (!SETUP_TOPICS.has(l.match.topic)) return null;
  const own = ownNames(dir);
  if (!own) return null; // whose names to take out is not known
  const clean = (s: string) => scrub(s, own);
  const { topic, role, signature } = l.match;
  return {
    cue: clean(l.cue),
    action: clean(l.action),
    match: { topic, role, signature: signature && clean(signature) },
  };
}

export type PromoteResult =
  | { ok: false; reason: "no-home" | "no-stack" }
  | {
      ok: true;
      path: string;
      origin: string;
      added: number;
      merged: number;
      rows: number;
      /** Learned by the hub and could travel, but nobody asked for them (`learned`). */
      held: number;
    };

/**
 * Merge this migration's active lessons that still have live evidence into the shared file. Only
 * live rows travel: a withdrawn row proves nothing anywhere. A match is an ACTIVE shared lesson with
 * the same normalised cue + action; a retired one is never revived (nothing un-retires
 * automatically), so the lesson is added fresh beside it.
 *
 * `learned`: also the ones the hub learned. The record proves the change behind one, not its words, which an agent
 * wrote after reading pages nobody controls: a person reads them before another migration follows them.
 */
export function promoteLessons(dir: string, o: { learned?: boolean } = {}): PromoteResult {
  const store = sharedStore(dir);
  if (!store) return { ok: false, reason: lessonsHome(dir) ? "no-stack" : "no-home" };
  // ponytail: read-merge-write with no lock; two migrations promoting the same stack in the same
  // instant can lose one merge. Rerunning promote is idempotent, so a lock waits for a real collision.
  const shared = readLessonsFile(store.path);
  const at = new Date().toISOString();
  let added = 0;
  let merged = 0;
  let rows = 0;
  let held = 0;
  for (const l of readLessons(dir)) {
    const live = l.evidence.filter(isLive).map((e) => ({ ...e, origin: store.origin }));
    const out = shareable(dir, l);
    if (l.status !== "active" || !live.length || !out) continue;
    if (l.match && !o.learned) {
      held++;
      continue;
    }
    const r = mergeShared(shared, out, live, store.origin, at);
    if (r.added) added++;
    else if (r.rows) merged++;
    rows += r.rows;
  }
  if (added || merged) saveLessonsFile(store.path, shared);
  return { ok: true, path: store.path, origin: store.origin, added, merged, rows, held };
}

/**
 * One lesson into the shared list, in place: an ACTIVE shared lesson with the same normalised cue + action takes the
 * rows it lacks; otherwise it is added, first promoted by `origin`. A retired one is never revived. Each row carries
 * its own origin, so a reversal in one migration withdraws only that migration's rows (`withdrawEvidence`).
 * Also the door of `parity lesson accept`, which brings rows from several migrations at once.
 */
export function mergeShared(
  shared: Lesson[],
  out: Pick<Lesson, "cue" | "action" | "match">,
  live: Evidence[],
  origin: string,
  at: string,
): { added: boolean; rows: number } {
  const hit = shared.find((s) => s.status === "active" && key(s) === key(out));
  if (!hit) {
    const n = Math.max(0, ...shared.map((s) => Number(s.id.slice(2)))) + 1;
    shared.push({ id: `l-${n}`, ...out, evidence: live, status: "active", createdAt: at, origin });
    return { added: true, rows: live.length };
  }
  const seen = new Set(hit.evidence.map(rowKey));
  const fresh = live.filter((e) => !seen.has(rowKey(e)));
  hit.evidence.push(...fresh);
  return { added: false, rows: fresh.length };
}

export type ListedLesson = Lesson & { from: string };

/**
 * Local lessons first, then the shared ones for the same stack, each marked `local` or
 * `shared:<origin>`. A shared lesson that repeats an active local one (this migration promoted it)
 * is left out, so the prompt does not read the same lesson twice.
 */
export function mergedLessons(dir: string, all = false): ListedLesson[] {
  const keep = (l: Lesson) => all || l.status === "active";
  const local = readLessons(dir).filter(keep);
  const store = sharedStore(dir);
  if (!store) return local.map((l) => ({ ...l, from: "local" }));
  const mine = new Set(
    local
      .filter((l) => l.status === "active")
      .flatMap((l) => [l, shareable(dir, l) ?? l])
      .map(key),
  );
  const shared = readLessonsFile(store.path).filter((l) => keep(l) && !mine.has(key(l)));
  return [
    ...local.map((l) => ({ ...l, from: "local" })),
    ...shared.map((l) => ({ ...l, from: `shared:${l.origin ?? "?"}` })),
  ];
}

/**
 * Strip what could identify a client from lesson text bound for the public repo. Evidence never
 * gets this far — it is dropped whole, because refs embed paths and run ids. What is left to clean
 * is the prose: URLs, emails, bare hostnames, and any term the reviewer names in `redact`. A
 * pattern for "looks like a client name" would also eat React, VTEX and TanStack, so that last
 * part stays a person's list, and the draft still says it needs review.
 */
export function scrub(text: string, redact: string[] = []): string {
  let s = text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, "<url>")
    .replace(/\b[\w.+-]+@[\w-]+(\.[\w-]+)+\b/g, "<email>")
    .replace(/\bwww\.\S+/gi, "<host>")
    // A dotted name ending in a TLD is a host; `Header.tsx` and `migration.json` are not.
    .replace(
      /\b(?:[a-z0-9-]+\.)+(?:com|net|org|io|dev|app|store|shop|co|br|ar|mx|cl|pe|uy|pt|es|us|uk|de|fr|it|cx|site|online|tech|biz|info)\b(?::\d+)?/gi,
      "<host>",
    );
  for (const term of redact.map((t) => t.trim()).filter(Boolean)) {
    s = s.replace(new RegExp(term.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "gi"), "<client>");
  }
  return s;
}

/**
 * Markdown draft of the shared lessons seen in at least `min` distinct migrations (counting origins
 * with live evidence, active lessons only), across every stack in the home. Prints only: adoption
 * into `skills/knowledge/` is a reviewed PR, per the contract in `docs/lessons.md`.
 */
export function draftKnowledge(
  dir: string,
  opts: { min: number; redact?: string[] },
): { ok: false; reason: "no-home" } | { ok: true; markdown: string; count: number } {
  const home = lessonsHome(dir);
  if (!home) return { ok: false, reason: "no-home" };
  let files: string[] = [];
  try {
    files = readdirSync(join(home, "lessons"))
      .filter((f) => f.endsWith(".json"))
      .sort();
  } catch {
    /* an empty home drafts nothing */
  }
  const sections: string[] = [];
  let count = 0;
  for (const f of files) {
    const items = readLessonsFile(join(home, "lessons", f))
      .filter((l) => l.status === "active")
      .map((l) => ({ l, n: new Set(l.evidence.filter(isLive).map((e) => e.origin)).size }))
      .filter((x) => x.n >= opts.min);
    if (!items.length) continue;
    count += items.length;
    const [source, target] = f.replace(/\.json$/, "").split("__");
    sections.push(
      `## ${source} → ${target}\n\n${items
        .map(
          ({ l, n }) =>
            `- **When** ${scrub(l.cue, opts.redact)} → ${scrub(l.action, opts.redact)} _(seen in ${n} migrations)_`,
        )
        .join("\n")}`,
    );
  }
  const header = `<!-- Draft from shared lessons seen in >= ${opts.min} migrations. Review every line for client-identifying text before opening a PR; nothing here is adopted automatically (docs/lessons.md). -->\n\n# Lessons from migrations`;
  return { ok: true, markdown: `${header}\n\n${sections.join("\n\n")}\n`, count };
}
