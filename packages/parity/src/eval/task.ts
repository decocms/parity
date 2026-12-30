import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { z } from "zod";
import { FlowName, Viewport } from "../types/schema.ts";

/**
 * One evaluation task (`parity eval`): a fixed start, a fixed reference and a frozen production, so
 * two agents can be measured on the same work. The file may live anywhere, and for a private store
 * it must live outside this repository.
 *
 * The task's DIRECTORY is also the parity config of the score: `parity run` is started there, so a
 * `.parityignore` beside the task applies and one in the candidate's checkout never does.
 */

// Full SHAs only: a short one cannot be fetched from a remote, and can become ambiguous.
export const Sha = z.string().regex(/^[0-9a-f]{40}$/, "must be a full 40-character commit SHA");
const Path = z
  .string()
  .regex(/^\/[^,\s]*$/, "must be a path that starts with / (no comma or space)");
/** Values that become a git argument: a leading dash would be read as an option. */
const NotAFlag = z.string().regex(/^[^-]/, "must not start with a dash");

const EvalTask = z
  .object({
    id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "lowercase letters, digits and dashes"),
    /** Git URL, or a path relative to the task file. */
    repo: NotAFlag,
    start: Sha,
    reference: Sha,
    pages: z.array(Path).min(1),
    /** Scored like `pages`, but whoever runs the agent must not show them to it. */
    heldOutPages: z.array(Path).default([]),
    viewports: z.array(Viewport).min(1),
    flows: z.array(FlowName).default([]),
    /** A `parity run --record` directory, relative to the task file. Absent = not recorded yet. */
    golden: z
      .object({ path: z.string().min(1), sha256: z.string() })
      .strict()
      .optional(),
    prompt: z.string().min(1),
    models: z.array(z.string()).min(1),
    budgetUsd: z.number().positive(),
    /** Ceilings of `parity eval run`. Optional here so `score` keeps reading older tasks; `run` refuses a task without them. */
    maxTurns: z.number().int().positive().optional(),
    maxMinutes: z.number().positive().optional(),
    /** Optional only when `acceptance` decides (a task that improves on production). */
    targetScore: z.number().min(0).max(100).optional(),
    /** Shell commands, run in the checkout with `PORT` set. `start` must listen on it. */
    serve: z
      .object({
        install: z.string().optional(),
        build: z.string().optional(),
        start: z.string().min(1),
      })
      .strict(),
    acceptance: z
      .object({
        /** Runs in the checkout with `BASE_URL` set, while the candidate is being served. */
        command: z.string().min(1),
        /** Taken from `reference` first: the agent's own copy of the test decides nothing. */
        files: z.array(NotAFlag).default([]),
      })
      .strict()
      .optional(),
    /** See `serverSeen` in authenticity.ts. */
    acceptUnobservedServer: z.boolean().default(false),
  })
  // A misspelled key is an error: `targetscore` read as "no target" would change the verdict.
  .strict()
  .refine((t) => t.targetScore !== undefined || t.acceptance, {
    message: "a task needs targetScore, acceptance, or both: with neither, nothing can fail",
  });
export type EvalTask = z.infer<typeof EvalTask>;

export interface LoadedTask {
  task: EvalTask;
  dir: string;
  /** Of the file's bytes: runs scored with different versions of a task are not compared. */
  sha256: string;
}

export function loadTask(file: string): LoadedTask {
  const raw = readFileSync(file, "utf8");
  const parsed = EvalTask.safeParse(JSON.parse(raw));
  if (!parsed.success) throw new Error(`${file}: ${z.prettifyError(parsed.error)}`);
  return {
    task: parsed.data,
    dir: dirname(resolve(file)),
    sha256: createHash("sha256").update(raw).digest("hex"),
  };
}

/** SHA-256 over every file of a recording (relative path and content), in a stable order. */
export function hashGolden(dir: string): string {
  const files = readdirSync(dir, { recursive: true, withFileTypes: true })
    .filter((e) => e.isFile())
    .map((e) => relative(dir, join(e.parentPath, e.name)))
    .sort();
  const h = createHash("sha256");
  for (const f of files) {
    const body = createHash("sha256")
      .update(readFileSync(join(dir, f)))
      .digest("hex");
    h.update(`${f}\0${body}\n`);
  }
  return h.digest("hex");
}

/** The golden's directory, or why this task cannot be scored yet. */
export function resolveGolden({ task, dir }: LoadedTask): { path: string } | { missing: string } {
  if (!task.golden) return { missing: "golden not recorded: the task has no `golden`" };
  const path = isAbsolute(task.golden.path) ? task.golden.path : join(dir, task.golden.path);
  if (!existsSync(path)) return { missing: `golden not recorded: ${path} does not exist` };
  const actual = hashGolden(path);
  return actual === task.golden.sha256
    ? { path }
    : {
        missing: `golden hash mismatch: the task pins ${task.golden.sha256}, ${path} is ${actual}`,
      };
}
