import { randomBytes } from "node:crypto";
/**
 * The owner inbox, CLI side. `.parity/inbox.jsonl` is append-only; its readers
 * are this file and `hooks/lib/inbox.mjs` (the Stop hook that delivers it). The
 * published CLI cannot import the plugin's hooks, so the ~20 lines of parsing
 * exist twice; `tests/plugin/inbox.test.ts` runs both over the same file.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface InboxItem {
  id: string;
  ts: string;
  text: string;
  from: string;
  via: string;
  /** "comment" = a note on a card for the agent working on it; "message" = a chat line to one
   *  session (`to`), relayed as is, never a card; absent = a task. */
  kind?: "comment" | "budget" | "message";
  /** `kind: "message"`: the session it is for — a dispatch id from events.jsonl, or `orchestrator`. */
  to?: string;
  /** `via: "chat"`: the display name of the person who wrote it in deco.chat. A label, never an identity; shown to agents only as `untrusted_by`. */
  untrusted_by?: string;
  /** `via: "chat"`: the deco.chat line it came from, so `parity chat say` can ack it `done` once answered. */
  chatMessage?: number;
  /** `kind: "budget"`: the new TOTAL of fix rounds the owner asks for. Written only by the hub's admin-gated route. */
  fixRounds?: number;
  reason?: string;
  /** Optional context a precise card can be made from (all additive; old lines lack them). */
  component?: string;
  page?: string;
  selector?: string;
  side?: "prod" | "cand";
  viewport?: string;
  /** Path to a screenshot of the spot. */
  screenshot?: string;
}

export type TaskContext = Partial<
  Pick<InboxItem, "kind" | "to" | "component" | "page" | "selector" | "side" | "viewport" | "screenshot">
>;

export interface TaskStatus {
  task: string;
  status: string;
  round?: number;
  reason?: string;
  pr?: number;
  agent?: string;
}

/** `t-` + base36 millis (zero-padded, so ids sort by time) + 4 random chars. */
export const newTaskId = (now = Date.now()) =>
  `t-${now.toString(36).padStart(9, "0")}${randomBytes(3).toString("hex").slice(0, 4)}`;

export function appendTask(
  dir: string,
  text: string,
  via = "cli",
  context: TaskContext = {},
): InboxItem {
  const given = Object.fromEntries(
    Object.entries(context).filter(([, v]) => typeof v === "string" && v),
  );
  const item: InboxItem = {
    id: newTaskId(),
    ts: new Date().toISOString(),
    text,
    from: "owner",
    via,
    ...given,
  };
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, "inbox.jsonl"), `${JSON.stringify(item)}\n`);
  return item;
}

/**
 * The owner raising the fix-round budget. Only the hub's admin route calls this: it has no CLI verb
 * and no MCP tool, so an agent cannot raise the limit that stops it. `text` is there because every
 * inbox reader drops a line without one.
 */
export function appendBudgetRequest(dir: string, fixRounds: number, reason: string | undefined, via = "hub"): InboxItem {
  const item: InboxItem = {
    id: newTaskId(),
    ts: new Date().toISOString(),
    text: `Orçamento de rounds: aumentar para ${fixRounds}${reason ? ` — ${reason}` : ""}`,
    from: "owner",
    via,
    kind: "budget",
    fixRounds,
    ...(reason ? { reason } : {}),
  };
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, "inbox.jsonl"), `${JSON.stringify(item)}\n`);
  return item;
}

/**
 * A person's line from the deco.chat thread, for the orchestrator to ANSWER. It is a `message`, not a
 * task: nothing about it becomes a card, and `hooks/lib/cards.mjs` frames it as untrusted text to
 * answer with `parity chat say`. The name goes under `untrusted_by`, never `from`.
 */
export function appendChatMessage(dir: string, text: string, by: string, chatMessage?: number): InboxItem {
  const item: InboxItem = {
    id: newTaskId(),
    ts: new Date().toISOString(),
    text,
    from: "owner",
    via: "chat",
    kind: "message",
    to: "orchestrator",
    untrusted_by: by,
    ...(chatMessage !== undefined ? { chatMessage } : {}),
  };
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, "inbox.jsonl"), `${JSON.stringify(item)}\n`);
  return item;
}

function jsonl(file: string): { rows: Record<string, unknown>[]; malformed: number } {
  const rows: Record<string, unknown>[] = [];
  let malformed = 0;
  if (!existsSync(file)) return { rows, malformed };
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      const r = JSON.parse(line);
      if (!r || typeof r !== "object") throw new Error("shape");
      rows.push(r);
    } catch {
      malformed++;
    }
  }
  return { rows, malformed };
}

export function readTasks(dir: string) {
  const inbox = jsonl(join(dir, "inbox.jsonl"));
  const items = inbox.rows.filter(
    (r) => typeof r.id === "string" && r.id && typeof r.text === "string",
  ) as unknown as InboxItem[];
  const events = jsonl(join(dir, "events.jsonl")).rows;
  // The latest `task-status` of an id wins; no event yet = `pending` (not delivered).
  const latest = new Map<string, TaskStatus>();
  for (const e of events) {
    if (e.type === "task-status" && typeof e.task === "string") {
      latest.set(e.task, { ...latest.get(e.task), ...(e as unknown as TaskStatus) });
    }
  }
  const tasks = items.map((i) => {
    const s = latest.get(i.id);
    return { ...i, status: s?.status ?? "pending", round: s?.round, reason: s?.reason, pr: s?.pr };
  });
  return { tasks, malformed: inbox.malformed };
}
