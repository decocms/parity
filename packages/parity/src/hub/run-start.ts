/**
 * The run loop started from the hub (#965 e): whether it may start, who conducts the migration, and what the
 * screens say about it. The loop itself is `run-loop.ts`, run in the hub's process by `server/hub.ts`.
 *
 * Two conductors can exist for one migration, and only one may act:
 *   - the hub's run loop, which holds `.parity/run-loop.lock` while its process lives (`leaseHolder`);
 *   - a Claude Code session running `/parity:migrate` (the plugin), which holds no lease file. Its trace is
 *     `pane.json`, written by the autonomy Stop hook with the tmux pane it lives in: a pane tmux still has,
 *     and that is not back at a shell, is a session that can conduct at its next turn.
 * The hub refuses to start while the plugin's pane lives, and the plugin's dispatch guard
 * (`hooks/delegation-guard.mjs`) refuses every dispatch of the main thread while the run loop's lease is live.
 * Each side reads the other's mark, so of two that left theirs, the first keeps the migration. The plugin's mark
 * is incomplete: a session in its first turn (no Stop yet) or outside tmux has none, and agents it had already
 * dispatched go on after the hub takes the lease. A person ends that session first (`docs/migrate.md`).
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readQuestions } from "../questions.ts";
import { contractGate } from "./contract.ts";
import { readEvents } from "./data.ts";
import { leaseHolder } from "./run-router-input.ts";

/** Whether a pane still holds a session: tmux has it, and it is not back at a shell. Injected by tests. */
export type PaneAlive = (pane: string, socket?: string, mine?: boolean) => boolean;
const FORMAT = "#{pane_id} #{pane_pid} #{pane_current_command}";
/**
 * A pane back at its prompt: the session in it ended, and nothing deletes `pane.json` when one does. The name is
 * not enough (a session a script started reads as `bash` too), so the shell must also have no child.
 */
const SHELL = /^-?(ba|z|fi|da|k)?sh$/;
/** This process and the ones above it, up to the pane's shell. */
function lineage(): Set<string> {
  const out = new Set([String(process.pid)]);
  for (let pid = process.ppid; pid > 1 && !out.has(String(pid)); ) {
    out.add(String(pid));
    const r = spawnSync("ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" });
    pid = Number(r.stdout?.trim()) || 0;
  }
  return out;
}

/** `mine`: this process runs in that pane too, and it is no session: only something beside it is. */
const realPaneAlive: PaneAlive = (pane, socket, mine) => {
  const bin = process.env.PARITY_TMUX_BIN ?? "tmux";
  const r = spawnSync(
    bin,
    [...(socket ? ["-S", socket] : []), "display-message", "-p", "-t", pane, FORMAT],
    { encoding: "utf8", timeout: 10_000 },
  );
  const [id, pid = "", command = ""] = r.status === 0 ? r.stdout.trim().split(" ") : [];
  if (!id) return false;
  if (mine) {
    const r = spawnSync("pgrep", ["-P", pid], { encoding: "utf8", timeout: 10_000 });
    const own = lineage();
    if (r.status === 0) return r.stdout.split(/\s+/).some((p) => p && !own.has(p));
    return r.status !== 1;
  }
  // `pgrep` ends 1 when nothing matches; any other end is not a reading, and the pane counts as live.
  return !(
    SHELL.test(command) && spawnSync("pgrep", ["-P", pid], { timeout: 10_000 }).status === 1
  );
};

/** The plugin session that conducts this migration, said in words; null = none live. */
export function pluginSession(dir: string, paneAlive: PaneAlive = realPaneAlive): string | null {
  let rec: { pane?: unknown; socket?: unknown; ts?: unknown };
  try {
    rec = JSON.parse(readFileSync(join(dir, "pane.json"), "utf8"));
  } catch {
    return null;
  }
  if (typeof rec.pane !== "string" || !rec.pane) return null;
  const socket = typeof rec.socket === "string" && rec.socket ? rec.socket : undefined;
  // This very process runs in that pane, and not inside a Claude session (which sets CLAUDECODE for its
  // commands): the person ended the session and started the hub in the same terminal. Only for a mark older than
  // this process: with the hub in the background, a session opened in its terminal since writes a newer one.
  const older = Date.parse(String(rec.ts)) < Date.now() - process.uptime() * 1000;
  const mine =
    process.env.TMUX_PANE === rec.pane &&
    !process.env.CLAUDECODE &&
    (!socket || process.env.TMUX?.split(",")[0] === socket);
  if (mine && older) return null;
  if (!paneAlive(rec.pane, socket, mine)) return null;
  return `a Claude Code session in tmux pane ${rec.pane} conducts this migration with /parity:migrate (pane.json${typeof rec.ts === "string" ? `, ${rec.ts}` : ""})`;
}

/** Why the hub may not start the run loop now, or null. */
export function runStartRefusal(dir: string, paneAlive?: PaneAlive): string | null {
  const gate = contractGate(dir);
  if (gate) return gate;
  const holder = leaseHolder(dir);
  if (holder) return `the run loop already runs: ${holder} holds its lease`;
  const plugin = pluginSession(dir, paneAlive);
  if (plugin) return `${plugin}: end that session before the hub conducts it`;
  return null;
}

export interface RunView {
  /**
   * `idle`: never started. `running`: its lease is live. `limit`: running, and waiting on the account's usage
   * limit until `until`. `waiting`: it ended on a person (`questions`, or the contract). `paused`: paused, stopped
   * by a person's answer, or ended with no record of its end (its process died, the hub restarted).
   * `done`: the migration is done. `failed`: it could not go on, or made no progress and asked.
   */
  state: "idle" | "running" | "limit" | "waiting" | "paused" | "done" | "failed";
  reason: string;
  /** When the shown state began: the start, or the end, on record. */
  since?: string;
  until?: string;
  questions: Array<{ id: string; question: string; untrusted_client_note?: string }>;
  /** Who holds the run's lease, when it runs. */
  by?: string;
  /** A plugin session that conducts this migration, said in words. */
  plugin: string | null;
  /** Why it may not start now; null = it may. */
  refusal: string | null;
}

/** What the run loop is doing, from the events it wrote and its lease. Never a guess beyond them. */
export function runView(dir: string, o: { now?: number; paneAlive?: PaneAlive } = {}): RunView {
  const plugin = pluginSession(dir, o.paneAlive);
  const refusal = runStartRefusal(dir, o.paneAlive);
  return { ...runRecord(dir, o.now), plugin, refusal };
}

/** `runView` without what asks the machine for a live plugin session: for a read that is polled. */
export function runRecord(dir: string, now = Date.now()): Omit<RunView, "plugin" | "refusal"> {
  const events = readEvents(dir);
  const start = events.filter((e) => e.type === "run-loop-start").at(-1);
  const end = start && events.find((e) => e.type === "run-loop-end" && e.id === start.id);
  const holder = leaseHolder(dir);
  const open = () =>
    readQuestions(dir)
      .filter((q) => q.status === "open")
      .map((q) => ({
        id: q.id,
        question: q.question ?? "",
        untrusted_client_note: q.untrusted_client_note,
      }));
  const base = { questions: [] as RunView["questions"] };
  const text = (v: unknown) => (typeof v === "string" ? v : "");
  // The end is written just before the lease is let go: an end on record wins.
  if (holder && !end) {
    const wait = events
      .filter((e) => e.type === "run-loop-wait" && e.id === start?.id && e.for === "limit")
      .at(-1);
    const until = wait && Date.parse(text(wait.until));
    if (wait && until && until > now)
      return {
        ...base,
        state: "limit",
        reason: text(wait.reason),
        until: text(wait.until),
        since: wait.ts,
        by: holder,
      };
    return { ...base, state: "running", reason: `${holder} runs it`, since: start?.ts, by: holder };
  }
  if (!start) return { ...base, state: "idle", reason: "the run loop was never started" };
  if (!end)
    return {
      ...base,
      state: "paused",
      reason:
        "the run loop ended with no record of its end (its process stopped, or the hub restarted): start it again to go on from its record",
      since: start.ts,
    };
  const reason = text(end.reason);
  const at = { reason, since: end.ts };
  if (end.end === "stop" && end.why === "done") return { ...base, ...at, state: "done" };
  if (end.end === "waiting") return { ...base, ...at, state: "waiting", questions: open() };
  if (end.end === "paused" || end.end === "stop") return { ...base, ...at, state: "paused" };
  return { ...base, ...at, state: "failed", questions: open() };
}

/**
 * Answers that tell the run to go on: "Tentar de novo" and the ones that mean the same ("Já fiz", "Já fiz o merge",
 * "Entendi", "Aceitar a rodada e seguir"), and how the source's links navigate, whose two words mean nothing else. A run that ended on a person reads an answer only at its next start, so
 * without one the button's promise ("O passo roda outra vez") was kept only once someone also pressed "Retomar".
 * Anything else (a stop, a refusal, a typed value whose meaning the hub does not know) leaves the start to a person.
 */
const GOES_ON = new Set(["retry", "done", "merged", "seen", "advance", "spa", "reload"]);

/**
 * Whether answering `id` with `answer` should start the run again: it ended waiting on a person (or failed and
 * asked), and nothing else open still holds it. An end a person chose (`paused`, or a stop) is theirs to undo;
 * `run-loop-restarted` is the one question whose "retry" is exactly that undo. Read after the answer is written.
 */
export function answerResumesRun(dir: string, id: string, answer: string): boolean {
  if (!GOES_ON.has(answer.trim().toLowerCase())) return false;
  const events = readEvents(dir);
  const start = events.filter((e) => e.type === "run-loop-start").at(-1);
  const end = start && events.find((e) => e.type === "run-loop-end" && e.id === start.id);
  if (!end || leaseHolder(dir)) return false;
  const qs = readQuestions(dir);
  const mine = qs.find((q) => q.id === id);
  const onPerson = end.end === "waiting" || end.end === "failed" || end.end === "stuck";
  if (!onPerson && !(end.end === "stop" && mine?.code === "run-loop-restarted")) return false;
  return !qs.some((q) => q.id !== id && q.status === "open" && q.applied === "blocked");
}
