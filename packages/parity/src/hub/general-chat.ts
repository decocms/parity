/**
 * The hub's general chat: one Claude Code session that belongs to no migration. The owner asks it
 * what they would ask an agent on this machine — set something up, start or check a migration,
 * hand a running orchestrator a task, "how are they all going" — without opening a terminal here.
 *
 * Each message is one `claude -p` turn on the same session (`--session-id` the first time,
 * `--resume` after), so the conversation keeps its context across messages and hub restarts. The
 * turn's stream-json goes to `stream.jsonl`, and the owner's message is written into the same file
 * first, in the transcript's own `user` shape: one append-only file in order, read by the same
 * `parseChat` the Sessões screen uses, with no second store to merge.
 *
 * It runs with bypassed permissions on the hub's machine — a shell, in effect — so sending is
 * behind the admin token, like launching a migration.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { alive } from "./dir-lock.ts";
import { type ChatItem, newestItems, parseChat } from "./chat.ts";

export interface ChatMigration {
  id: string;
  name: string;
  dir: string;
}

export interface GeneralChatView {
  items: ChatItem[];
  /** A turn is running: the composer waits, the screen polls. */
  running: boolean;
  /** The last turn ended with a non-zero exit (its stderr tail says why). */
  error?: string;
}

const MAX_ITEMS = 400;

interface Session {
  id: string;
  started: boolean;
  pid?: number;
}

const read = (f: string): Session | null => {
  try {
    return JSON.parse(readFileSync(f, "utf8"));
  } catch {
    return null;
  }
};

function pluginDir(): string | null {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
  return existsSync(join(root, ".claude-plugin", "plugin.json")) ? root : null;
}

/** What the session knows about this hub, given on every turn: the list can change between them. */
export function chatSystemPrompt(migrations: ChatMigration[]): string {
  const rows = migrations.length
    ? migrations.map((m) => `- ${m.name} (id ${m.id}): ${m.dir}`).join("\n")
    : "- (none yet)";
  return [
    "You are the parity hub's general assistant, talking to the owner of these site migrations from the hub's chat screen. Reply in the owner's language, plainly; your text is what they read.",
    "Migrations this hub serves (each dir is a target repo's .parity):",
    rows,
    "To tell a running migration's orchestrator something or ask it a question: `parity task add \"<text>\" --dir <dir> --to orchestrator` (it answers in that migration's Sessões chat). New work for a migration: `parity task add \"<text>\" --dir <dir>` (an owner task; `parity task ls --dir <dir>` shows its status).",
    "For status, read the files instead of guessing: <dir>/migration.json (phase, round), `parity plan status --dir <dir>`, the tail of <dir>/events.jsonl, <dir>/questions.jsonl (open questions).",
    "Never edit a migration's state files by hand and never answer its parked questions for the owner: say what you found and what you would do.",
  ].join("\n");
}

export function generalChat(root: string) {
  const file = join(root, "session.json");
  const stream = join(root, "stream.jsonl");
  const exitFile = join(root, "exit");
  const stderr = join(root, "stderr.log");

  const running = (s: Session | null) => !!s?.pid && alive(s.pid) && !existsSync(exitFile);

  function view(): GeneralChatView {
    const s = read(file);
    const items = existsSync(stream) ? parseChat(readFileSync(stream, "utf8")) : [];
    const code = existsSync(exitFile) ? readFileSync(exitFile, "utf8").trim() : "";
    let error: string | undefined;
    if (code && code !== "0") {
      const tail = existsSync(stderr) ? readFileSync(stderr, "utf8").trim().split("\n").slice(-3).join("\n") : "";
      error = `exit ${code}${tail ? `: ${tail}` : ""}`;
    }
    return { items: newestItems(items, MAX_ITEMS), running: running(s), ...(error ? { error } : {}) };
  }

  function send(text: string, migrations: ChatMigration[]): { ok: true } | { ok: false; error: string; status: number } {
    if (!text.trim()) return { ok: false, error: "empty message", status: 400 };
    mkdirSync(root, { recursive: true });
    const prev = read(file);
    if (running(prev)) return { ok: false, error: "still answering the last message", status: 409 };
    const s: Session = prev ?? { id: randomUUID(), started: false };
    appendFileSync(
      stream,
      `${JSON.stringify({ type: "user", timestamp: new Date().toISOString(), uuid: randomUUID(), message: { content: text } })}\n`,
    );
    const q = (v: string) => `'${v.replace(/'/g, `'\\''`)}'`;
    const msgFile = join(root, "message.txt");
    const sysFile = join(root, "system.txt");
    writeFileSync(msgFile, text);
    writeFileSync(sysFile, chatSystemPrompt(migrations));
    const plugin = pluginDir();
    const args = [
      q(process.env.PARITY_CLAUDE_BIN ?? "claude"),
      "-p",
      `"$(cat ${q(msgFile)})"`,
      "--output-format stream-json --verbose",
      s.started ? `--resume ${s.id}` : `--session-id ${s.id}`,
      `--append-system-prompt "$(cat ${q(sysFile)})"`,
      `--model ${q(process.env.PARITY_CHAT_MODEL ?? process.env.PARITY_ORCHESTRATOR_MODEL ?? "claude-opus-5-5")}`,
      // Headless: nobody can answer a permission prompt. The admin token is the gate instead.
      "--permission-mode bypassPermissions",
      `--disallowedTools ${q("Bash(git push --force:*)")} ${q("Bash(git push -f:*)")}`,
      plugin ? `--plugin-dir ${q(plugin)}` : "",
    ].filter(Boolean);
    // Gone before the child exists: a stale exit file would read as "this turn already ended".
    rmSync(exitFile, { force: true });
    const sh = `${args.join(" ")} >> ${q(stream)} 2> ${q(stderr)}; echo $? > ${q(exitFile)}`;
    const child = spawn("sh", ["-c", sh], { cwd: homedir(), detached: true, stdio: "ignore", env: process.env });
    child.unref();
    writeFileSync(file, `${JSON.stringify({ ...s, started: true, pid: child.pid }, null, 2)}\n`);
    return { ok: true };
  }

  return { view, send };
}
