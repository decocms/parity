/**
 * The Sessions view: every agent the log knows about, grouped by role, each with its own slice of
 * events.jsonl. Pure (events in, view out) so the honesty rules are testable:
 *  - an agent is `running` only by the same rule the run overview and the Stop hook use
 *    (`liveRule`); an unmatched start from a dead session is `lost`, never running;
 *  - the main session has no `agent-start` of its own, so the orchestrator is one synthetic entry
 *    built from the events that carry no `agent`;
 *  - halts, usage-limit pauses and resumes are the `system` entry, not anybody's agent;
 *  - `running: 0` with entries is "nothing running"; no entries at all is "nothing ever ran". The
 *    view says both apart and the screen prints them apart.
 */
import type { MigrationEvent } from "../events.ts";
import { openHalts } from "../halts.ts";
import { type Run, pairRuns } from "../timeline/compute.ts";
import { type LostCause, NOISE_TYPES, liveRule, lostCause, runState, withJoined } from "./data.ts";
import { type Unpublished, type UnpublishedRead, belongsTo } from "./unpublished.ts";

export const ROLES = [
  "orchestrator",
  "porter",
  "fixer",
  "reviewer",
  "qa",
  "triager",
  "hunter",
  "runner",
  "other",
  "system",
] as const;
export type Role = (typeof ROLES)[number];

export interface SessionEntry {
  key: string;
  agent: string;
  role: Role;
  state: "running" | "finished" | "lost" | "halted";
  task: string;
  page?: string;
  component?: string;
  card?: string;
  round?: number;
  /** The joined computer it runs on, by the name its person gave; absent = the hub's own. */
  machine?: string;
  startedAt: string;
  stoppedAt?: string;
  ageMin: number;
  ok?: boolean;
  /** Someone stopped it (a pause, the hub closing): not a failure, and its task runs again. */
  aborted?: true;
  /**
   * Orchestrator only: the hub's own code runs this migration's loop (`run-loop-start`), so the entry is the migration
   * itself, not an agent anyone can talk to. Its task is then empty: the screen says the current step, in the overview's
   * words, not "phase: reconcile".
   */
  loop?: boolean;
  /** A stop that failed: why, as the stop event said it. What stopped the work, as opposed to what it went around. */
  reason?: string;
  /** `lost` only: the halt that explains it. Absent when nothing recorded why: then it stays "perdido". */
  halt?: LostCause;
  /** Not running: worktrees it worked in (matched by its card/component) that hold work no remote has. */
  unpublished?: Unpublished[];
  /**
   * The transcript the hook recorded for THIS session: a subagent's own (SubagentStop), the
   * orchestrator's from the dispatches it made. A path, never read here (src/hub/chat.ts reads it).
   * Never the dispatcher's file on a subagent: that showed the orchestrator's words as the agent's.
   */
  transcript?: string;
  /** This entry's events, oldest first, capped at TIMELINE. */
  timeline: MigrationEvent[];
  /**
   * Orchestrator only: NOISE_TYPES events left out of `timeline`, by type. Filtered before the cap,
   * or a day of watch heartbeats fills all TIMELINE slots; counted so the screen can say so.
   */
  hidden?: Record<string, number>;
}

export interface SessionsView {
  /** When the worktrees' unpublished work was last read; null = not read yet, so no entry lacking `unpublished` is evidence of none. */
  unpublishedReadAt: string | null;
  running: number;
  total: number;
  /** Non-empty groups only, in ROLES order. */
  groups: Array<{ role: Role; entries: SessionEntry[] }>;
}

const TIMELINE = 100;
const MAX_RUNS = 200;
const LIFECYCLE = new Set(["agent-start", "agent-stop", "agent-backgrounded", "agent-orphaned"]);
const SYSTEM = new Set([
  "halt-start",
  "halt-end",
  "paused",
  "resumed",
  "resume-gave-up",
  "resume-failed",
  "resume-skipped",
  "loop-stop",
  "run-parked",
  "stalled",
  "stale-background",
  "restart",
  "session-restart",
  "context-restart",
]);

const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const iso = (ms: number) => new Date(ms).toISOString();
// Agents that do one role's job under another name. Without these, reviewer, security, hunter
// and QA all landed in "Outros", which on a real run was 54 sessions in one undivided pile.
const ALIAS: Record<string, Role> = {
  security: "reviewer",
  "card-reviewer": "reviewer",
  sweeper: "qa",
  scout: "hunter",
  "parity-specialist": "hunter",
};
const roleOf = (agent: string): Role => {
  const k = agent.split(":").pop() ?? agent;
  if (ALIAS[k]) return ALIAS[k];
  return (ROLES as readonly string[]).includes(k) && k !== "system" ? (k as Role) : "other";
};

export function sessionsView(
  log: MigrationEvent[],
  now = Date.now(),
  read: UnpublishedRead = { items: [], readAt: null },
): SessionsView {
  const unpublished = read.items;
  const events = withJoined(log);
  const handed = new Map(log.flatMap((e) => (e.type === "worker-task-start" ? [[str(e.id), str(e.name)]] : [])));
  const { runs } = pairRuns(events);
  const live = liveRule(events, now);
  const status = runState(events, now).status;
  const entries: SessionEntry[] = [];
  // Each time parsed once, not once per run: runs × events parses were most of this view (#872).
  const times = events.map((e) => Date.parse(e.ts));

  const newest = new Map(
    unpublished.map((w) => [
      w,
      runs.reduce<(typeof runs)[number] | undefined>(
        (a, r) => (belongsTo(w, r) && (!a || r.startMs >= a.startMs) ? r : a),
        undefined,
      ),
    ]),
  );

  for (const r of runs.slice(-MAX_RUNS)) {
    const end = r.stopMs ?? now;
    const ids = new Set([r.id, r.agentId].filter(Boolean));
    const mine = events.filter((e, k) => {
      if (ids.has(str(e.id)) || ids.has(str(e.agentId))) return true;
      // An event that names its dispatch (a hub dispatch's commands, its approvals) is that dispatch's and nobody
      // else's. One that does not (older logs, the plugin's hooks) falls back to agent name inside the run's
      // window, which two concurrent agents of one type share.
      const d = str(e.dispatchId);
      if (d) return ids.has(d);
      if (LIFECYCLE.has(e.type) || e.agent !== r.agent) return false;
      const t = times[k] as number;
      return t >= r.startMs && t <= end;
    });
    const stop = [...mine].reverse().find((e) => e.type === "agent-stop");
    const state = r.stopMs !== undefined ? "finished" : live(r as Run) ? "running" : "lost";
    const halt = state === "lost" ? lostCause(events, r) : undefined;
    // A running agent's uncommitted work is just work in progress; only one that stopped has left it behind.
    // A slot's worktree is used by one agent after the other: what is in it now is the newest one's, and every
    // earlier run of it said "19 files not committed" while the next one worked.
    const left =
      state === "running" ? [] : unpublished.filter((w) => newest.get(w) === r);
    entries.push({
      key: r.key,
      agent: r.agent,
      role: roleOf(r.agent),
      state,
      ...(halt ? { halt } : {}),
      ...(left.length ? { unpublished: left } : {}),
      task: r.task,
      page: r.page,
      component: r.component,
      card: r.card,
      round: r.round,
      ...(handed.get(r.id) ? { machine: handed.get(r.id) } : {}),
      startedAt: iso(r.startMs),
      stoppedAt: r.stopMs !== undefined ? iso(r.stopMs) : undefined,
      ageMin: Math.max(0, Math.round((now - r.startMs) / 60000)),
      ok: r.ok,
      ...(stop?.status === "aborted" ? { aborted: true as const } : {}),
      ...(r.ok === false && str(stop?.reason) ? { reason: str(stop?.reason) } : {}),
      transcript: str(stop?.agentTranscript),
      timeline: mine.slice(-TIMELINE),
    });
  }

  // A command a dispatched agent ran writes no `agent`; its `dispatchId` says it was not the orchestrator.
  const dispatches = new Set(runs.flatMap((r) => (r.id ? [r.id] : [])));
  const main = events.filter(
    (e) => typeof e.agent !== "string" && !dispatches.has(str(e.dispatchId) ?? "") && !SYSTEM.has(e.type),
  );
  const own = main.filter((e) => !NOISE_TYPES.has(e.type));
  const hidden: Record<string, number> = {};
  for (const e of main) if (NOISE_TYPES.has(e.type)) hidden[e.type] = (hidden[e.type] ?? 0) + 1;
  if (main.length) {
    const first = (own[0] ?? main[0]) as MigrationEvent;
    const phase = str([...own].reverse().find((e) => e.type === "phase-change")?.phase);
    const loop = events.some((e) => e.type === "run-loop-start");
    const startMs = Date.parse(first.ts);
    entries.push({
      key: "orchestrator",
      agent: "orchestrator",
      role: "orchestrator",
      state:
        status === "running" || status === "waiting"
          ? "running"
          : status === "paused"
            ? "halted"
            : "finished",
      task: phase && !loop ? `phase: ${phase}` : "",
      ...(loop ? { loop } : {}),
      // PreToolUse runs in the dispatching session, so each agent-start names the orchestrator's file.
      transcript: str(
        [...events].reverse().find((e) => e.type === "agent-start" && str(e.transcript))
          ?.transcript,
      ),
      startedAt: first.ts,
      ageMin: Math.max(0, Math.round((now - startMs) / 60000)),
      timeline: own.slice(-TIMELINE),
      hidden,
    });
  }

  const sys = events.filter((e) => SYSTEM.has(e.type));
  if (sys.length) {
    const halts = openHalts(events);
    const first = sys[0] as MigrationEvent;
    entries.push({
      key: "system",
      agent: "system",
      role: "system",
      state: halts.length || status === "paused" ? "halted" : "finished",
      task: halts.length
        ? halts.map((h) => h.reason).join(", ")
        : (sys.at(-1) as MigrationEvent).type,
      startedAt: first.ts,
      ageMin: Math.max(0, Math.round((now - Date.parse(first.ts)) / 60000)),
      timeline: sys.slice(-TIMELINE),
    });
  }

  const rank = (e: SessionEntry) => (e.state === "running" ? 0 : e.state === "halted" ? 1 : 2);
  const groups = ROLES.map((role) => ({
    role,
    entries: entries
      .filter((e) => e.role === role)
      .sort((a, b) => rank(a) - rank(b) || b.startedAt.localeCompare(a.startedAt)),
  })).filter((g) => g.entries.length);
  return {
    unpublishedReadAt: read.readAt,
    // The orchestrator counts only as itself working; a subagent in flight is what "running" means here.
    running: entries.filter(
      (e) => e.state === "running" && e.role !== "orchestrator" && e.role !== "system",
    ).length,
    total: entries.length,
    groups,
  };
}
