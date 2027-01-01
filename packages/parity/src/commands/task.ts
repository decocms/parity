import { resolve } from "node:path";
import chalk from "chalk";
import { noReader } from "../hub/session-ask.ts";
import { type TaskContext, appendTask, readTasks } from "../task/inbox.ts";
import { wakeSession } from "../task/wake.ts";

/**
 * `parity task add "<text>"` / `parity task ls` — the owner's inbox. `add`
 * appends to `<dir>/inbox.jsonl` (the autonomy Stop hook delivers it to the
 * orchestrator, which queues it as an owner card and records `task-status`
 * events); `ls` folds those events back into one status per task.
 */
export interface TaskOptions extends TaskContext {
  dir: string;
  wake?: boolean; // commander's `--no-wake` sets false
  via?: string;
  json?: boolean;
  /** A comment on a card (`--component` required), not a task. */
  comment?: boolean;
}

export function taskAddCommand(text: string, opts: TaskOptions): number {
  if (!text.trim()) {
    console.error(chalk.red("task text is empty"));
    return 1;
  }
  const dir = resolve(opts.dir);
  if (opts.side && opts.side !== "prod" && opts.side !== "cand") {
    console.error(chalk.red(`--side must be prod or cand, got "${opts.side}"`));
    return 1;
  }
  if (opts.comment && !opts.component) {
    console.error(chalk.red("--comment needs --component <name> (the card it is on)"));
    return 1;
  }
  // In a run the hub drives, nothing reads a message to an ended session or to `orchestrator`: refused here
  // rather than written into a file that only the plugin's hooks read (session-ask.ts).
  const unread = opts.to ? noReader(dir, opts.to) : null;
  if (unread) {
    console.error(chalk.red(unread));
    return 1;
  }
  const { component, page, selector, side, viewport, screenshot } = opts;
  const item = appendTask(dir, text.trim(), opts.via ?? "cli", {
    // --to: a chat line for one session, relayed as is — not a task, not a card.
    kind: opts.to ? "message" : opts.comment ? "comment" : undefined,
    to: opts.to,
    component,
    page,
    selector,
    side,
    viewport,
    screenshot,
  });
  console.log(item.id);
  if (opts.wake !== false) {
    const w = wakeSession(dir);
    console.error(
      chalk.dim(
        w === "woken"
          ? "woke the idle session"
          : `session not woken (${w}); the next turn end delivers it`,
      ),
    );
  }
  return 0;
}

export function taskLsCommand(opts: TaskOptions): number {
  const { tasks, malformed } = readTasks(resolve(opts.dir));
  if (opts.json) {
    console.log(JSON.stringify({ tasks, malformed }, null, 2));
    return 0;
  }
  if (!tasks.length) console.log("no tasks");
  for (const t of tasks) {
    const extra = [
      t.round !== undefined ? `round ${t.round}` : "",
      t.pr ? `PR #${t.pr}` : "",
      t.reason ?? "",
    ]
      .filter(Boolean)
      .join(" — ");
    console.log(
      `${t.id}  ${t.status.padEnd(11)} ${t.text}${extra ? chalk.dim(`  (${extra})`) : ""}`,
    );
  }
  if (malformed) console.error(chalk.yellow(`${malformed} unreadable inbox line(s) skipped`));
  return 0;
}
