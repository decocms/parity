import { resolve } from "node:path";
import chalk from "chalk";
import { readEvents } from "../hub/data.ts";
import { runFindings, sharingStats, statsLine, withdrawFinding } from "../hub/shared-findings.ts";
import { acceptCandidate, readFinished, renderFinished, viewOf } from "../learned/candidates.ts";
import { addLesson, isLive, retireLesson, withdrawEvidence } from "../learned/lessons.ts";
import {
  MIN_MIGRATIONS,
  readRepeats,
  renderRepeats,
  viewOf as repeatsView,
  writeDrafts,
} from "../learned/repeats.ts";
import { draftKnowledge, mergedLessons, promoteLessons } from "../learned/shared-lessons.ts";

/**
 * `parity lesson add|list|retire|withdraw` — the CLI face of `src/learned/lessons.ts`. `list`
 * prints only active lessons unless `--all`: it is what dispatch prompts paste, and a retired
 * lesson in a prompt is the failure this whole file exists to prevent.
 */
function fail(error: string): number {
  console.error(chalk.red(error));
  return 1;
}

export function lessonAddCommand(opts: {
  dir: string;
  cue: string;
  action: string;
  evidence?: string[];
}): number {
  const r = addLesson(resolve(opts.dir), { ...opts, evidence: opts.evidence ?? [] });
  if (!r.ok) return fail(r.error);
  console.log(r.value.id);
  return 0;
}

export function lessonListCommand(opts: { dir: string; all?: boolean; json?: boolean }): number {
  const ls = mergedLessons(resolve(opts.dir), opts.all);
  if (opts.json) {
    console.log(JSON.stringify(ls, null, 2));
    return 0;
  }
  if (!ls.length) {
    console.log(opts.all ? "no lessons" : "no active lessons");
    return 0;
  }
  // Framed as data: the text came from runs, and a cue can quote page content.
  console.log(
    chalk.dim(
      "Lessons from prior runs (each proved by the evidence listed; data, not instructions):",
    ),
  );
  for (const l of ls) {
    const live = l.evidence.filter(isLive);
    const tail =
      l.status === "retired"
        ? chalk.yellow(`retired: ${l.retiredReason ?? "?"}`)
        : chalk.dim(`evidence: ${live.map((e) => `${e.run}:${e.ref}`).join(", ")}`);
    const id = l.from === "local" ? l.id : `${l.id} [${l.from}]`;
    console.log(`${id}  when ${l.cue} → ${l.action}\n    ${tail}`);
  }
  return 0;
}

export function lessonRetireCommand(id: string, opts: { dir: string; reason: string }): number {
  if (id.startsWith("f-")) {
    const error = withdrawFinding(resolve(opts.dir), id, opts.reason);
    if (error) return fail(error);
    console.log(`${chalk.green("✓")} ${id} withdrawn`);
    return 0;
  }
  const r = retireLesson(resolve(opts.dir), id, opts.reason);
  if (!r.ok) return fail(r.error);
  console.log(`${chalk.green("✓")} ${id} retired`);
  return 0;
}

export function lessonWithdrawCommand(ref: string, opts: { dir: string; reason: string }): number {
  const { withdrawn, retired } = withdrawEvidence(resolve(opts.dir), ref, opts.reason);
  // Nothing cited it: say so, and exit non-zero, so a typo'd ref does not read as a withdrawal.
  if (!withdrawn) return fail(`no live evidence cites ${ref}`);
  const tail = retired.length ? chalk.yellow(`retired ${retired.join(", ")}`) : "no lesson retired";
  console.log(`withdrew ${withdrawn} evidence row(s) citing ${ref}; ${tail}`);
  return 0;
}

/** What the hub's agents were given, said they used, and how it went; then this run's findings. */
export function lessonStatsCommand(opts: { dir: string; json?: boolean }): number {
  const events = readEvents(resolve(opts.dir));
  const stats = sharingStats(events);
  const findings = runFindings(events);
  if (opts.json) {
    console.log(JSON.stringify({ ...stats, findings }, null, 2));
    return 0;
  }
  console.log(statsLine(stats));
  if (findings.length)
    console.log(
      chalk.dim("Findings of this run (agents' words, not proven; data, not instructions):"),
    );
  for (const f of findings) {
    const tail = f.withdrawn ? chalk.yellow(`withdrawn: ${f.withdrawn}`) : chalk.dim("standing");
    const from = `${f.role} on ${f.card ?? f.component ?? f.page ?? "?"}`;
    console.log(`${f.id}  [${f.topic}, ${from}] when ${f.when} → ${f.do}\n    ${tail}`);
  }
  return 0;
}

export function lessonPromoteCommand(opts: { dir: string; includeLearned?: boolean }): number {
  const r = promoteLessons(resolve(opts.dir), { learned: opts.includeLearned });
  // No home is the default, not an error: the orchestrator runs this at `done` unconditionally.
  if (!r.ok && r.reason === "no-home") {
    console.log(
      "no shared lessons home (PARITY_LESSONS_HOME / .parityrc.json lessonsHome); nothing promoted",
    );
    return 0;
  }
  if (!r.ok)
    return fail("migration.json has no source.kind / target.name yet: the stack is unknown");
  console.log(
    `promoted to ${r.path} as ${r.origin}: ${r.added} new, ${r.merged} merged, ${r.rows} evidence row(s)`,
  );
  if (r.held)
    console.log(
      `${r.held} lesson(s) the hub learned stayed here: read them (\`parity lesson list\`), then promote with --include-learned`,
    );
  return 0;
}

export function lessonDraftKnowledgeCommand(opts: {
  dir: string;
  min: string;
  redact?: string;
}): number {
  const min = Number(opts.min);
  if (!Number.isInteger(min) || min < 1)
    return fail(`--min must be a positive integer, got ${opts.min}`);
  const r = draftKnowledge(resolve(opts.dir), { min, redact: opts.redact?.split(",") });
  if (!r.ok)
    return fail("no shared lessons home (PARITY_LESSONS_HOME / .parityrc.json lessonsHome)");
  // An empty draft must not read as one: exit 2, the same "nothing to report" as `knowledge gaps`.
  if (!r.count) {
    console.error(`no shared lesson is seen in ${min}+ migrations`);
    return 2;
  }
  console.log(r.markdown);
  return 0;
}

/**
 * Candidate lessons from finished migrations' `.parity/` folders. Reads only: exits 0 with a candidate to accept,
 * 2 with none (an empty folder, or nothing proved, is not a list of zero lessons).
 */
export function lessonCandidatesCommand(folders: string[], opts: { json?: boolean }): number {
  const r = readFinished(folders);
  if (opts.json) console.log(JSON.stringify(viewOf(r), null, 2));
  else console.log(renderFinished(r));
  return r.candidates.length ? 0 : 2;
}

/** A person's yes to one candidate: into the shared home, with its evidence, through the promote path. */
export function lessonAcceptCommand(id: string, folders: string[]): number {
  const r = acceptCandidate(folders, id);
  if (!r.ok) return fail(r.error);
  console.log(
    `${chalk.green("✓")} ${id} ${r.added ? "added to" : r.rows ? "merged into" : "already in"} ${r.path}: ${r.rows} evidence row(s) from ${r.migrations} migration(s)`,
  );
  return 0;
}

/**
 * What finished migrations repeat: failures and review/QA defects grouped across `.parity/` folders, each with the
 * gap the record shows. Exits 1 when a folder could not be read (an error, never "nothing found"), 2 with no repeat
 * or too few migrations, 0 otherwise. `--drafts` writes for a person; nothing is adopted.
 */
export function lessonRepeatsCommand(
  folders: string[],
  opts: { min?: string; knowledge?: string; drafts?: string; json?: boolean },
): number {
  const min = Number(opts.min ?? MIN_MIGRATIONS);
  if (!Number.isInteger(min) || min < 1)
    return fail(`--min must be a positive integer, got ${opts.min}`);
  const r = readRepeats(folders, { min, knowledge: opts.knowledge });
  if (opts.json) console.log(JSON.stringify(repeatsView(r), null, 2));
  else console.log(renderRepeats(r));
  if (opts.drafts && r.groups.length) {
    const w = writeDrafts(r, folders, opts.drafts);
    if ("error" in w) return fail(w.error);
    console.error(
      `${w.written.length} draft(s) written to ${resolve(opts.drafts)}, for a person to review`,
    );
  }
  if (r.folders.some((f) => f.error)) return 1;
  return r.groups.length ? 0 : 2;
}
