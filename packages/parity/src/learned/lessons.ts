/**
 * `.parity/lessons.json` — evidence-gated lessons (#785).
 *
 * A lesson is a cue ("when you see X") and an action ("do Y") that a past run PROVED, so it carries
 * the evidence that proved it: `{ run, ref, at }`, where `ref` names a finding (an issue id, a sweep
 * fingerprint), a selector id or a verified component (`component:<name>`). Prose learnings and
 * learned selectors kept being applied after the finding behind them was reversed, because nothing
 * tied them to it. Here the tie is the whole contract:
 *
 *  - no evidence, no lesson: `addLesson` refuses an empty list. A lesson an agent "remembers" with
 *    nothing behind it is exactly the unfalsifiable memory this exists to keep out;
 *  - reversing a finding withdraws every evidence row that cites it (`withdrawEvidence`). The row
 *    stays in the file with `withdrawnAt`, so a review can see what the lesson once stood on;
 *  - a lesson left with no live evidence retires, with the reason. Retired lessons stay in the file
 *    and are never read back into a prompt. Nothing un-retires a lesson automatically: a confirmed
 *    finding again is new evidence for a new `lesson add`, a person's call.
 *
 * The pattern is ARTEX's `db/lessons.go` (admission rule from harness2, arXiv 2610.14224). What is
 * left out on purpose: an agent never records one (a model-written lesson citing its own run is
 * self-approval). It proposes, and the hub's code writes the lesson once a merge, a measurement and a QA
 * verdict it does not control prove it (`learnLesson`, called by `hub/shared-findings.ts`). And no adoption
 * loop. `docs/lessons.md` is the contract any such loop has to meet.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { emitEvent } from "../events.ts";
import { sharedStore } from "./shared-home.ts";

/**
 * Lesson text is read back into agent prompts, and a cue can quote a finding's summary, which is
 * target-controlled page text. One line, no control characters, capped: the same rule ARTEX
 * applies before a lesson reaches a prompt.
 */
const line = (max: number) =>
  z
    .string()
    .transform((s) =>
      s
        // biome-ignore lint/suspicious/noControlCharactersInRegex: stripping them is the point
        .replace(/[\u0000-\u001f\u007f]/g, " ")
        .replace(/\s+/g, " ")
        .trim(),
    )
    .pipe(z.string().min(1).max(max));
export const LESSON_TEXT = { cue: line(160), action: line(320) };

/** What a lesson the hub learned is about (#1073). The first four say how a store is run; the rest, one place in it. */
export const TOPICS = ["install", "build", "start", "test", "selector", "cause"] as const;
export type Topic = (typeof TOPICS)[number];
export const SETUP_TOPICS: ReadonlySet<Topic> = new Set(["install", "build", "start", "test"]);

const Evidence = z.object({
  run: z.string().min(1),
  ref: z.string().min(1),
  at: z.string(),
  withdrawnAt: z.string().optional(),
  withdrawnReason: z.string().optional(),
  /** Shared store only: the migration this row was promoted from (`migrationOrigin`). */
  origin: z.string().optional(),
  /** The hub's own rows: the merged PR, and the QA verdict that passed it. `run` is the measurement after the merge. */
  pr: z.string().optional(),
  qa: z.string().optional(),
});
export type Evidence = z.infer<typeof Evidence>;

const Lesson = z.object({
  id: z.string().regex(/^l-\d+$/),
  ...LESSON_TEXT,
  evidence: z.array(Evidence).default([]),
  status: z.enum(["active", "retired"]).default("active"),
  retiredReason: z.string().optional(),
  createdAt: z.string(),
  /** Shared store only: the migration that first promoted it. Per-row origins say who else saw it. */
  origin: z.string().optional(),
  /** The run finding (`f-…`) it was promoted from (`hub/shared-findings.ts`), and which dispatches it fits. */
  finding: z.string().optional(),
  match: z
    .object({
      topic: z.enum(TOPICS),
      role: z.string().optional(),
      signature: z.string().optional(),
      component: z.string().optional(),
      page: z.string().optional(),
    })
    .optional(),
});
export type Lesson = z.infer<typeof Lesson>;

const LessonsFile = z.object({ lessons: z.array(Lesson).default([]) });

const file = (dir: string) => join(dir, "lessons.json");
type Result<T> = { ok: true; value: T } | { ok: false; error: string };

export const isLive = (e: Evidence) => !e.withdrawnAt;

export function readLessonsFile(path: string): Lesson[] {
  if (!existsSync(path)) return [];
  return LessonsFile.parse(JSON.parse(readFileSync(path, "utf8"))).lessons;
}

export const readLessons = (dir: string) => readLessonsFile(file(dir));

/** Only these reach a prompt. A retired lesson is kept for review, never applied. */
export const activeLessons = (dir: string) => readLessons(dir).filter((l) => l.status === "active");

export function saveLessonsFile(path: string, lessons: Lesson[]): void {
  mkdirSync(dirname(path), { recursive: true });
  // Rename over the file so a crash mid-write cannot leave a torn JSON that loses every lesson.
  // The pid keeps two migrations writing one shared file from sharing a tmp file.
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ lessons }, null, 2)}\n`);
  renameSync(tmp, path);
}

const save = (dir: string, lessons: Lesson[]) => saveLessonsFile(file(dir), lessons);

/** `<run>:<ref>`. Run ids carry no colon (`newRunId`); a ref may (`component:Header`). */
function parseEvidence(spec: string, at = new Date().toISOString()): Evidence | null {
  const i = spec.indexOf(":");
  if (i <= 0 || i === spec.length - 1) return null;
  return { run: spec.slice(0, i).trim(), ref: spec.slice(i + 1).trim(), at };
}

const nextId = (lessons: Lesson[]) =>
  `l-${Math.max(0, ...lessons.map((l) => Number(l.id.slice(2)))) + 1}`;

/**
 * A finding of the run that the record proved: a new lesson, or one more row under the one it already is. A
 * retired one stays retired, and the same card proves a lesson once.
 */
export function learnLesson(
  dir: string,
  input: Pick<Lesson, "cue" | "action" | "match"> & {
    finding: string;
    evidence: Omit<Evidence, "at">;
  },
): void {
  const lessons = readLessons(dir);
  const at = new Date().toISOString();
  const { evidence, ...rest } = input;
  const row = { ...evidence, at };
  const had = lessons.find((l) => l.finding === input.finding);
  if (had) {
    if (had.status === "retired" || had.evidence.some((e) => e.ref === row.ref)) return;
    had.evidence.push(row);
  } else
    lessons.push(Lesson.parse({ id: nextId(lessons), ...rest, evidence: [row], createdAt: at }));
  save(dir, lessons);
  const id = (had ?? lessons.at(-1))?.id;
  emitEvent(dir, "lesson-learned", { id, finding: input.finding, ref: row.ref, run: row.run });
}

export function addLesson(
  dir: string,
  input: { cue: string; action: string; evidence: string[] },
): Result<Lesson> {
  const evidence = input.evidence.map((s) => parseEvidence(s));
  const bad = input.evidence.filter((_, i) => !evidence[i]);
  if (bad.length)
    return { ok: false, error: `evidence must be <run>:<ref>, got: ${bad.join(", ")}` };
  if (!evidence.length)
    return { ok: false, error: "a lesson needs at least one --evidence <run>:<ref>" };
  const lessons = readLessons(dir);
  const parsed = Lesson.safeParse({
    id: nextId(lessons),
    cue: input.cue,
    action: input.action,
    evidence,
    createdAt: new Date().toISOString(),
  });
  if (!parsed.success)
    return {
      ok: false,
      error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
    };
  save(dir, [...lessons, parsed.data]);
  return { ok: true, value: parsed.data };
}

export function retireLesson(dir: string, id: string, reason: string): Result<Lesson> {
  const lessons = readLessons(dir);
  const l = lessons.find((x) => x.id === id);
  if (!l) return { ok: false, error: `no lesson ${id}` };
  if (l.status === "retired") return { ok: false, error: `lesson ${id} is already retired` };
  if (!reason.trim())
    return { ok: false, error: "--reason is required: a silent retirement is a lost lesson" };
  l.status = "retired";
  l.retiredReason = reason.trim();
  save(dir, lessons);
  emitEvent(dir, "lesson-retired", { id, reason: l.retiredReason });
  return { ok: true, value: l };
}

/**
 * Withdraw every live row citing `ref` in one lessons file and retire what that leaves with none.
 * `origin` narrows it to one migration's rows: in the shared store a ref like
 * `dom-structure:/::desktop` names a different finding in every migration, so a reversal in one
 * must never withdraw what another proved.
 */
function withdrawInFile(
  path: string,
  ref: string,
  reason: string,
  origin?: string,
): { withdrawn: number; retired: string[] } {
  if (!existsSync(path)) return { withdrawn: 0, retired: [] };
  const lessons = readLessonsFile(path);
  const at = new Date().toISOString();
  const retired: string[] = [];
  let withdrawn = 0;
  for (const l of lessons) {
    let hit = false;
    for (const e of l.evidence) {
      if (e.ref !== ref || !isLive(e) || (origin && e.origin !== origin)) continue;
      e.withdrawnAt = at;
      e.withdrawnReason = reason;
      hit = true;
      withdrawn++;
    }
    if (hit && l.status === "active" && !l.evidence.some(isLive)) {
      l.status = "retired";
      l.retiredReason = `evidence withdrawn: ${ref} (${reason})`;
      retired.push(l.id);
    }
  }
  if (withdrawn) saveLessonsFile(path, lessons);
  return { withdrawn, retired };
}

/**
 * A finding was reversed (accepted as-is, or its verification failed): withdraw every live evidence
 * row that cites `ref`, in any run, and retire each lesson this leaves with none. A lesson that still
 * has other live evidence stays active — one reversal does not erase what other runs proved.
 * Returns how many rows it withdrew and the ids it retired. No lessons file is a no-op, never a write.
 *
 * With a shared home configured (#803) the same reversal reaches this migration's promoted rows
 * there too; those retired ids come back as `shared:l-<n>`. It lives here, not in the CLI, so every
 * door that reverses a finding (`accept`, `plan verify`, `plan audit`) carries it to the shared
 * store: a promoted lesson whose finding was reversed at home would otherwise keep teaching others.
 */
export function withdrawEvidence(
  dir: string,
  ref: string,
  reason: string,
): { withdrawn: number; retired: string[] } {
  const local = withdrawInFile(file(dir), ref, reason);
  const store = sharedStore(dir);
  const shared = store
    ? withdrawInFile(store.path, ref, reason, store.origin)
    : { withdrawn: 0, retired: [] };
  const retired = [...local.retired, ...shared.retired.map((id) => `shared:${id}`)];
  for (const id of retired) emitEvent(dir, "lesson-retired", { id, ref, reason });
  return { withdrawn: local.withdrawn + shared.withdrawn, retired };
}

/**
 * A component measured different from its reference: a lesson that cited its earlier pass
 * (`component:<plan name>`) no longer stands on it. Called from both doors that record a `fail`
 * (`parity plan verify` and `parity plan audit`).
 */
export const withdrawVerification = (dir: string, component: string, at: string) =>
  withdrawEvidence(dir, `component:${component}`, `verification failed ${at}`);

/**
 * `parity accept --id`: the user ruled the finding is not a defect, so a lesson that learned from
 * "fixing" it learned from nothing.
 */
export const withdrawAccepted = (dir: string, issueId: string) =>
  withdrawEvidence(dir, issueId, "finding accepted as-is");
