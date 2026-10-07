/**
 * `parity studio` — work the deco Studio task board from the terminal: list what is on it, read a
 * card, take one, move it, comment on it.
 *
 * `plan board --board studio` only ever PUSHED parity's own page cards, and `plan notes` only read
 * comments on those. Nothing listed the board itself, so an agent asked to "pick up the next task"
 * had no way to see one — the board a client and a team fill in was write-only from here.
 *
 * Writes are dry runs unless `--yes`, and a move into a column with an automation is refused
 * without `--allow-automation`: the board starts its agent on any card that lands there, and the
 * API does that silently.
 */

import { execFileSync } from "node:child_process";
import chalk from "chalk";
import {
  PARITY_COMMENT_PREFIX,
  STUDIO_LOGIN_HINT,
  type StudioConfig,
  type StudioTask,
  TASK_STATUSES,
  type ToolCaller,
  automatedColumns,
  callTool,
  findTask,
  listTasks,
  moveTask,
  postParityComment,
  studioConfigFromEnv,
  taskComments,
  taskPrs,
} from "../board/studio.ts";

/** Columns a task is finished in. Hidden from `tasks` by default — they are most of a real board. */
const CLOSED = new Set(["done", "archived", "merged"]);
const PRIORITY_RANK: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3, none: 4 };

function config(): StudioConfig | null {
  const cfg = studioConfigFromEnv();
  if (!cfg) {
    console.error(
      chalk.red(
        `Studio not configured — ${STUDIO_LOGIN_HINT}. The org comes from PARITY_STUDIO_URL (…/api/<org>/mcp/self) or PARITY_STUDIO_ORG.`,
      ),
    );
  }
  return cfg;
}

function fail(err: unknown): number {
  console.error(chalk.red(err instanceof Error ? err.message : String(err)));
  return 1;
}

function seq(t: StudioTask): string {
  return t.keySeq != null ? `#${t.keySeq}` : t.id;
}

function line(t: StudioTask): string {
  const tags = [t.type, t.priority && t.priority !== "none" ? t.priority : null]
    .filter(Boolean)
    .join("·");
  return `${chalk.bold(seq(t).padEnd(6))} ${t.status.padEnd(12)} ${chalk.dim(`[${tags}]`.padEnd(16))} ${t.title}${
    t.repo ? chalk.dim(`  ${t.repo}`) : ""
  }`;
}

async function resolveTask(
  cfg: StudioConfig,
  ref: string,
  call: ToolCaller,
): Promise<{ task: StudioTask; columns: string[] } | Error> {
  const board = await listTasks(cfg, call);
  const task = findTask(board.items, ref);
  if (!task)
    return new Error(`No task "${ref}" on this board. \`parity studio tasks\` lists them.`);
  return { task, columns: board.columns.map((c) => c.key) };
}

export async function studioTasksCommand(
  opts: {
    status?: string;
    repo?: string;
    type?: string;
    search?: string;
    all?: boolean;
    limit?: number;
    json?: boolean;
  },
  call: ToolCaller = callTool,
): Promise<number> {
  const cfg = config();
  if (!cfg) return 1;
  try {
    const board = await listTasks(cfg, call);
    const statuses = opts.status
      ?.split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const q = opts.search?.toLowerCase();
    const shown = board.items
      .filter((t) => (statuses ? statuses.includes(t.status) : opts.all || !CLOSED.has(t.status)))
      .filter((t) => !opts.repo || t.repo === opts.repo)
      .filter((t) => !opts.type || t.type === opts.type)
      .filter(
        (t) =>
          !q ||
          t.title.toLowerCase().includes(q) ||
          (t.description ?? "").toLowerCase().includes(q),
      )
      // Most urgent first, then oldest first within a priority — the order someone picking up work reads in.
      .sort(
        (a, b) =>
          (PRIORITY_RANK[a.priority ?? "none"] ?? 5) - (PRIORITY_RANK[b.priority ?? "none"] ?? 5) ||
          Number(a.keySeq ?? 0) - Number(b.keySeq ?? 0),
      );
    const limited = opts.limit ? shown.slice(0, opts.limit) : shown;
    if (opts.json) {
      console.log(
        JSON.stringify(
          { total: board.items.length, matched: shown.length, tasks: limited },
          null,
          2,
        ),
      );
      return 0;
    }
    if (board.items.length === 0) {
      console.log(chalk.yellow("The board is empty."));
      return 0;
    }
    for (const t of limited) console.log(line(t));
    const hidden = board.items.length - shown.length;
    console.log(
      chalk.dim(
        `  ${shown.length} of ${board.items.length} task(s)${limited.length < shown.length ? `, first ${limited.length} shown` : ""}${
          hidden > 0 && !statuses && !opts.all
            ? ` · ${hidden} done/archived/merged or filtered out (--all shows them)`
            : ""
        }`,
      ),
    );
    return 0;
  } catch (err) {
    return fail(err);
  }
}

export async function studioShowCommand(
  opts: { task: string; json?: boolean },
  call: ToolCaller = callTool,
): Promise<number> {
  const cfg = config();
  if (!cfg) return 1;
  try {
    const found = await resolveTask(cfg, opts.task, call);
    if (found instanceof Error) return fail(found);
    const { task } = found;
    // PRs are enrichment, not the task: a provider hiccup must not hide the card itself.
    const [comments, prs] = await Promise.all([
      taskComments(cfg, task.id, call),
      taskPrs(cfg, task.id, call).catch(() => null),
    ]);
    if (opts.json) {
      console.log(JSON.stringify({ task, comments, prs }, null, 2));
      return 0;
    }
    console.log(line(task));
    console.log(
      chalk.dim(
        `  id ${task.id}${task.statusSince ? ` · in ${task.status} since ${task.statusSince}` : ""}`,
      ),
    );
    if (task.description) console.log(`\n${task.description}\n`);
    if (prs === null) console.log(chalk.dim("  (could not read linked PRs)"));
    for (const pr of prs ?? []) {
      const state = pr.merged ? "merged" : pr.draft ? "draft" : (pr.state ?? "?");
      console.log(`  PR ${state.padEnd(7)} ${pr.url}${pr.title ? chalk.dim(`  ${pr.title}`) : ""}`);
    }
    const open = comments.filter((c) => !c.resolved);
    if (open.length) console.log(chalk.bold(`\nComments (${open.length} open)`));
    for (const c of open)
      console.log(`  ${chalk.dim(c.createdAt)}  ${c.body.replace(/\n/g, "\n  ")}`);
    return 0;
  } catch (err) {
    return fail(err);
  }
}

/** Who is taking the task, for the comment — the git identity is what an agent's commits carry too. */
function whoAmI(): string {
  try {
    return execFileSync("git", ["config", "user.name"], { encoding: "utf8" }).trim() || "parity";
  } catch {
    return "parity";
  }
}

async function guardedMove(
  cfg: StudioConfig,
  task: StudioTask,
  columns: string[],
  to: string,
  opts: { yes?: boolean; allowAutomation?: boolean; comment?: string },
  call: ToolCaller,
): Promise<number> {
  // The board's own columns when it sent them, else the known set: a status outside them is
  // accepted by nobody's UI, and the API is not guaranteed to reject it.
  const valid = columns.length ? columns : [...TASK_STATUSES];
  if (!valid.includes(to))
    return fail(new Error(`"${to}" is not a column of this board: ${valid.join(", ")}.`));
  if (task.status === to) {
    console.log(chalk.dim(`${seq(task)} is already in ${to}.`));
    return 0;
  }
  const automated = await automatedColumns(cfg, call);
  if (automated.includes(to) && !opts.allowAutomation) {
    return fail(
      new Error(
        `The "${to}" column has an automation: landing ${seq(task)} there starts the board's agent on it. Pass --allow-automation if that is the point.`,
      ),
    );
  }
  if (!opts.yes) {
    console.log(chalk.yellow("dry run — nothing changed. Pass --yes."));
    console.log(`  ${seq(task)} ${task.status} → ${to}  ${task.title}`);
    if (opts.comment)
      console.log(chalk.dim(`  and comment: ${PARITY_COMMENT_PREFIX} ${opts.comment}`));
    return 0;
  }
  await moveTask(cfg, task.id, to, call);
  if (opts.comment) await postParityComment(task.id, opts.comment, cfg, call);
  console.log(`${chalk.green("✓")} ${seq(task)} ${task.status} → ${to}  ${task.title}`);
  return 0;
}

/**
 * Take a task: move it to `in_progress` and say so on the card, so two people (or agents) do not
 * start the same thing. Only from `triage`/`todo` unless `--force` — taking a card someone already
 * moved on from is how work gets done twice.
 *
 * No assignee is set: the token this runs with cannot list the org's members, so there is no
 * reliable way to name the user. The comment carries the name instead.
 */
export async function studioTakeCommand(
  opts: { task: string; yes?: boolean; force?: boolean; allowAutomation?: boolean; by?: string },
  call: ToolCaller = callTool,
): Promise<number> {
  const cfg = config();
  if (!cfg) return 1;
  try {
    const found = await resolveTask(cfg, opts.task, call);
    if (found instanceof Error) return fail(found);
    const { task, columns } = found;
    if (!["triage", "todo"].includes(task.status) && !opts.force) {
      return fail(
        new Error(
          `${seq(task)} is in ${task.status}, not triage/todo — someone may already be on it. Pass --force to take it anyway.`,
        ),
      );
    }
    return await guardedMove(
      cfg,
      task,
      columns,
      "in_progress",
      {
        yes: opts.yes,
        allowAutomation: opts.allowAutomation,
        comment: `taken by ${opts.by ?? whoAmI()}`,
      },
      call,
    );
  } catch (err) {
    return fail(err);
  }
}

export async function studioMoveCommand(
  opts: { task: string; to: string; yes?: boolean; allowAutomation?: boolean; comment?: string },
  call: ToolCaller = callTool,
): Promise<number> {
  const cfg = config();
  if (!cfg) return 1;
  try {
    const found = await resolveTask(cfg, opts.task, call);
    if (found instanceof Error) return fail(found);
    return await guardedMove(cfg, found.task, found.columns, opts.to, opts, call);
  } catch (err) {
    return fail(err);
  }
}

export async function studioCommentCommand(
  opts: { task: string; body: string; yes?: boolean },
  call: ToolCaller = callTool,
): Promise<number> {
  const cfg = config();
  if (!cfg) return 1;
  const body = opts.body.trim();
  if (!body) return fail(new Error("Comment body cannot be empty."));
  try {
    const found = await resolveTask(cfg, opts.task, call);
    if (found instanceof Error) return fail(found);
    if (!opts.yes) {
      console.log(chalk.yellow("dry run — nothing posted. Pass --yes."));
      console.log(`  on ${seq(found.task)}: ${PARITY_COMMENT_PREFIX} ${body}`);
      return 0;
    }
    await postParityComment(found.task.id, body, cfg, call);
    console.log(`${chalk.green("✓")} commented on ${seq(found.task)}`);
    return 0;
  } catch (err) {
    return fail(err);
  }
}
