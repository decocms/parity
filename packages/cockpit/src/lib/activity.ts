/** The activity log as rows: what an event says, which are new to the reader, and the day each belongs to. Pure. */
import type { HubEvent } from "./hub.ts";
import { S, eventWord, phaseWord, statusWord, stopWord } from "./strings.ts";

/** Bookkeeping that would bury the signal; ticked on, it all shows. */
const NOISE = new Set(["state-set", "work", "measure", "build", "test", "check", "setup", "agent-backgrounded", "run", "parity", "plan-mutation", "section", "context-restart", "span", "span-start", "span-stop"]);

const str = (v: unknown, n = 200) => (typeof v === "string" ? v.slice(0, n) : v === undefined || v === null ? "" : String(v).slice(0, n));
const agentName = (e: HubEvent) => str(e.agent ?? e.by).replace(/^parity:/, "");
/** Only a path is a page: older events carry the run's free-text `currentPage` here. */
export const pageOf = (v: unknown) => (typeof v === "string" && /^\/\S*$/.test(v.trim()) ? v.trim() : "");

/** The commit message out of the logged git command, when the event carries no `message`. */
const commitMessage = (e: HubEvent) => str(e.message) || /-m\s+(?:"([^"]+)"|'([^']+)')/.exec(str(e.cmd, 400))?.slice(1).find(Boolean) || str(e.sha) || str(e.cmd, 400).replace(/^cd \S+ && /, "").slice(0, 110) || "commit";

export interface Row {
  key: string;
  ts: string;
  type: string;
  agent: string;
  what: string;
  component?: string;
  page?: string;
  result?: { ok: boolean; text: string };
  n: number;
  /** Line of its first event in the log; 0 from a source that does not number them. */
  seq: number;
  /** That event as logged. */
  event: HubEvent;
}

const day = (ts: string) => new Date(ts).toDateString();

/** A stop's `detail` is a sentence someone wrote; its `reason` is a code, said in words. Neither: the event's own word. */
const stopLine = (e: HubEvent) => str(e.detail) || (str(e.reason) ? stopWord(str(e.reason)) : "") || S.event[e.type] || e.type;

const FIELDS = ["text", "reason", "task", "name", "step", "key", "card"];
/** An event nobody wrote a line for: the fields that say what it was about, and its name when it has none of them. */
const fieldsLine = (e: HubEvent, keys: string[], n: number) =>
  keys.map((k) => (k === "step" ? phaseWord(str(e[k], n)) : str(e[k], n))).filter(Boolean).join(" · ") || e.type;
const move = (e: HubEvent) => `${str(e.name)}: ${statusWord(str(e.from)) || "—"} → ${statusWord(str(e.to))}`;

/**
 * One line for an event in the activity table of "Detalhes" (hub-dashboard.tsx). Names a person searches for
 * (a commit message, a page path, a task) stay as written; an event nobody mapped shows its fields, or its raw name.
 */
export function eventLine(e: HubEvent): string {
  const s = (v: unknown, n = 160) => str(v, n);
  switch (e.type) {
    case "decision": return s(e.text) || `${s(e.surface)} → ${s(e.decision)}`;
    case "commit": return `${s(e.page) ? `${s(e.page)} · ` : ""}${s(e.message ?? e.sha, 100) || S.feed.committed}`;
    case "phase-change": return S.feed.phase(s(e.phase ?? e.to), s(e.round));
    case "score": return `${S.feed.score(s(e.score), s(e.page))}${e.trend ? ` · ${s(e.trend, 90)}` : ""}`;
    case "status": return move(e);
    case "agent-start": return S.feed.started(s(e.task));
    case "agent-stop": return e.ok === false ? S.feed.stoppedBad : S.feed.finished;
    case "question-parked": return S.feed.parked(s(e.id));
    case "loop-stop": case "run-parked": case "paused": case "resumed": case "halt-start": case "halt-end": return stopLine(e);
    default: return fieldsLine(e, [...FIELDS, "page"], 90);
  }
}

/**
 * The line a row shows next to the event's badge, or nothing when it would only say the badge again (an event with
 * no field to tell, whose line is its raw name). Search still reads `eventLine`, so the name stays findable.
 */
export const shownLine = (type: string, line: string): string => (line === type || line === eventWord(type) ? "" : line);

/** Events to rows: a start is paired with its stop (one row, with the result), repeats within a day fold into ×n. */
/** @param words what the web hub says of an event in plain words (event-words.ts), over this file's own line */
export function activityRows(events: HubEvent[], noise: boolean, words?: (e: HubEvent) => Partial<Row> | null): Row[] {
  const idToAgent = new Map<string, string>();
  for (const e of events) if (e.type === "agent-backgrounded" && typeof e.id === "string" && typeof e.agentId === "string") idToAgent.set(e.id, e.agentId);
  const stops = new Map<string, HubEvent>();
  for (const e of events) if (e.type === "agent-stop") for (const k of [e.id, e.agentId]) if (typeof k === "string" && !stops.has(k)) stops.set(k, e);
  const paired = new Set<HubEvent>();
  const out: Row[] = [];
  for (const e of events) {
    if (e.type === "agent-stop") continue; // shown on its start's row; an unpaired stop is not worth a row
    if (!noise && NOISE.has(e.type)) continue;
    // The line number: a position in the capped feed shifts when old events fall off, and every row would look new.
    const base = { key: e.seq ? `#${e.seq}` : `${e.ts}-${e.type}-${out.length}`, seq: e.seq ?? 0, event: e, ts: e.ts, type: e.type, agent: agentName(e), page: pageOf(e.page) || undefined, component: str(e.component) || undefined, n: 1 };
    let row: Row;
    switch (e.type) {
      case "agent-start": {
        const stop = stops.get(str(e.id)) ?? stops.get(idToAgent.get(str(e.id)) ?? "");
        if (stop) paired.add(stop);
        row = { ...base, what: str(e.task), result: stop ? { ok: stop.ok !== false, text: stop.ok === false ? "erro" : "terminou" } : undefined };
        break;
      }
      case "decision": row = { ...base, what: `${str(e.surface)} → ${str(e.decision)}`, agent: agentName(e) || "orquestrador" }; break;
      case "commit": row = { ...base, what: commitMessage(e) + (e.pr ? ` · PR #${str(e.pr)}` : "") }; break;
      case "phase-change": row = { ...base, what: `${S.feed.phase(str(e.phase ?? e.to), str(e.round))}${e.note ? ` · ${str(e.note, 120)}` : ""}`, agent: "orquestrador" }; break;
      case "score": row = { ...base, what: `${S.feed.score(str(e.score), "")}${e.trend ? ` · ${str(e.trend, 100)}` : ""}`, result: { ok: true, text: str(e.score) } }; break;
      case "status": row = { ...base, what: move(e), component: str(e.kind) === "component" ? str(e.name) : undefined }; break;
      case "question-parked": row = { ...base, what: `pergunta registrada (${str(e.id)})${e.question ? `: ${str(e.question, 140)}` : ""}` }; break;
      case "loop-stop": case "run-parked": case "paused": case "resumed": row = { ...base, what: stopLine(e), agent: "orquestrador" }; break;
      case "halt-start": case "halt-end": row = { ...base, what: stopLine(e) }; break;
      case "ref-read": row = { ...base, what: `leu ${str(e.path)}` }; break;
      default: row = { ...base, what: fieldsLine(e, FIELDS, 100) };
    }
    row = { ...row, ...words?.(e) };
    const prev = out.at(-1);
    if (prev && prev.type === row.type && prev.agent === row.agent && prev.what === row.what && day(prev.ts) === day(row.ts)) {
      prev.n++;
      prev.ts = row.ts;
    } else out.push(row);
  }
  return out.reverse();
}

/**
 * What a reader who left the top at line `held` sees: the rows they had, and how many wait above them.
 * `null` = they are at the top. A log that restarted is shorter than the mark, which then means nothing.
 */
export function holdRows(rows: Row[], held: number | null, newest: number): { shown: Row[]; waiting: number } {
  if (held === null || newest < held) return { shown: rows, waiting: 0 };
  const shown = rows.filter((r) => r.seq <= held);
  // Nothing on screen (a filter only new items pass): nobody is reading, so there is nothing to hold.
  return shown.length ? { shown, waiting: rows.length - shown.length } : { shown: rows, waiting: 0 };
}

/** One group per local day, in the order the rows come. */
export function byDay(rows: Row[]): Array<{ day: string; rows: Row[] }> {
  const days = new Map<string, Row[]>();
  for (const r of rows) {
    const d = day(r.ts);
    const g = days.get(d);
    if (g) g.push(r);
    else days.set(d, [r]);
  }
  return [...days].map(([d, g]) => ({ day: d, rows: g }));
}
