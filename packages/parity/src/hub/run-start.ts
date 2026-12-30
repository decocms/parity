/**
 * The run loop started from the hub (#965 e): whether it may start, who conducts the migration, and what the
 * screens say about it. The loop itself is `run-loop.ts`, run in the hub's process by `server/hub.ts`.
 *
 * Two conductors can exist for one migration, and only one may act:
 *   - the hub's run loop, which holds `.parity/run-loop.lock` while its process lives (`leaseHolder`);
 *   - a Claude Code session running `/parity:migrate` (the plugin), which holds no lease file. Its trace is
 *     `pane.json`, written by the autonomy Stop hook with the tmux pane it lives in: a pane tmux still has is a
 *     session that can conduct at its next turn.
 * The hub refuses to start while the plugin's pane lives, and the plugin's dispatch guard
 * (`hooks/delegation-guard.mjs`) refuses every dispatch of the main thread while the run loop's lease is live.
 * Each side reads the other's mark, so whichever started first keeps the migration.
 */
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readQuestions } from "../questions.ts";
import { contractGate } from "./contract.ts";
import { readEvents } from "./data.ts";
import { leaseHolder } from "./run-router-input.ts";

/** Whether tmux still has a pane: `display-message` fails on one that is gone. Injected by tests. */
export type PaneAlive = (pane: string, socket?: string) => boolean;
const realPaneAlive: PaneAlive = (pane, socket) => {
  const bin = process.env.PARITY_TMUX_BIN ?? "tmux";
  const r = spawnSync(
    bin,
    [...(socket ? ["-S", socket] : []), "display-message", "-p", "-t", pane, "#{pane_id}"],
    { encoding: "utf8", timeout: 10_000 },
  );
  return r.status === 0 && r.stdout.trim().length > 0;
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
  if (!paneAlive(rec.pane, socket)) return null;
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
  questions: Array<{ id: string; question: string }>;
  /** Who holds the run's lease, when it runs. */
  by?: string;
  /** A plugin session that conducts this migration, said in words. */
  plugin: string | null;
  /** Why it may not start now; null = it may. */
  refusal: string | null;
}

/** What the run loop is doing, from the events it wrote and its lease. Never a guess beyond them. */
export function runView(dir: string, o: { now?: number; paneAlive?: PaneAlive } = {}): RunView {
  const now = o.now ?? Date.now();
  const events = readEvents(dir);
  const start = events.filter((e) => e.type === "run-loop-start").at(-1);
  const end = start && events.find((e) => e.type === "run-loop-end" && e.id === start.id);
  const holder = leaseHolder(dir);
  const plugin = pluginSession(dir, o.paneAlive);
  const refusal = runStartRefusal(dir, o.paneAlive);
  const open = () =>
    readQuestions(dir)
      .filter((q) => q.status === "open")
      .map((q) => ({ id: q.id, question: q.question ?? "" }));
  const base = { questions: [] as RunView["questions"], plugin, refusal };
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
