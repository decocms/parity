import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { loadPlan } from "../migrate/plan.ts";
import { listBenchResults } from "../server/cockpit-api.ts";
import { listDir, listTasks, readEvents, readJson, readQuestions, runningAgents } from "./data.ts";
import { parseQueue } from "./queue.ts";

/**
 * Everything the board knows about ONE component, for its detail panel. A field with nothing behind
 * it is `null` or an empty list and the panel says "not measured yet": a card that looks complete
 * with nothing in it would be the one failure this screen must not have.
 *
 * Matching by name (hunter findings, QA issues, queue cards, questions) is a heuristic — those
 * artifacts do not carry a component id — so each such row says where it came from and the panel
 * labels the group "possibly related".
 */
export interface CardDetail {
  name: string;
  scope: string | null;
  status: string;
  liveType: string | null;
  selector: string | null;
  pages: string[];
  verification: { at: string; verdict: string; against: string; note?: string } | null;
  reference: { url?: string; selector?: string | null; design?: string | null; designNode?: { file: string; nodeId: string } | null } | null;
  /** Agents working on it now, with when each started. */
  activeAgents: Array<{ agent: string; since: string; ageMin: number }>;
  bench: Array<{
    file: string;
    viewport: string;
    clean: boolean;
    at: string | null;
    deltas: Array<{ key: string; prop: string; prod: string; cand: string; deltaPx: number | null }>;
    motion: Array<{ kind: string; detail: string }>;
  }>;
  related: Array<{ source: "hunter" | "qa" | "queue"; id?: string; severity?: string; title: string; detail?: string }>;
  timeline: Array<{ ts: string; kind: "status" | "agent" | "decision" | "commit" | "event"; text: string; by?: string; ok?: boolean }>;
  questions: Array<{ id: string; question?: string; options?: string[]; blocks?: string }>;
  /** Comments on the card, oldest first, each with how it was delivered. */
  thread: Array<{
    ts: string;
    text: string;
    /** `owner` for a comment typed in the hub, else the agent that wrote it. */
    who: string;
    /** true = handed to a running agent; false = waits for the next agent on this card; absent = not an agent-bound comment. */
    relayed?: boolean;
    agent?: string;
    /** The owner task this comment became, with its status. */
    task?: { id: string; status: string };
  }>;
  hasShot: boolean;
}

/** `Redesign/RedesignHeader` -> `redesign-redesignheader`: the file a card's thread lives in. */
const cardSlug = (name: string) =>
  name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

const lc = (s: unknown) => (typeof s === "string" ? s.toLowerCase() : "");

export function componentCard(dir: string, output: string, name: string, now = Date.now()): CardDetail | null {
  const plan = loadPlan(dir);
  const c = plan?.components.find((x) => x.name === name);
  if (!plan || !c) return queueCard(dir, name, now);
  const needle = name.toLowerCase();
  // Whole-name match, not substring: `banners` must not claim every sentence with "banners" inside a word.
  const word = new RegExp(`(^|[^a-z0-9])${needle.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}([^a-z0-9]|$)`);
  const mentions = (...xs: unknown[]) => xs.some((x) => word.test(lc(typeof x === "string" ? x : JSON.stringify(x ?? ""))));
  const events = readEvents(dir);

  // Timeline: what the log says happened to this component, oldest first.
  const timeline: CardDetail["timeline"] = [];
  const stops = new Map<string, (typeof events)[number]>();
  for (const e of events) if (e.type === "agent-stop" && typeof e.id === "string") stops.set(e.id, e);
  for (const e of events) {
    if (e.type === "status" && e.kind === "component" && e.name === name) {
      timeline.push({ ts: e.ts, kind: "status", text: `${e.from ?? "?"} → ${e.to}`, by: typeof e.by === "string" ? e.by : undefined });
    } else if (e.type === "agent-start" && e.component === name) {
      const stop = typeof e.id === "string" ? stops.get(e.id) : undefined;
      timeline.push({
        ts: e.ts,
        kind: "agent",
        text: `${e.agent ?? "agent"} ${stop ? "finished" : "started"}${typeof e.task === "string" ? `: ${e.task.slice(0, 120)}` : ""}`,
        by: typeof e.agent === "string" ? e.agent : undefined,
        ok: stop && typeof stop.ok === "boolean" ? stop.ok : undefined,
      });
    } else if (e.type === "decision" && mentions(e.text)) {
      timeline.push({ ts: e.ts, kind: "decision", text: String(e.text).slice(0, 240) });
    } else if (e.type === "commit" && (e.component === name || mentions(e.message, e.cmd))) {
      timeline.push({ ts: e.ts, kind: "commit", text: String(e.message ?? e.cmd ?? "commit").slice(0, 160) });
    } else if (e.component === name && e.type !== "agent-stop") {
      timeline.push({ ts: e.ts, kind: "event", text: e.type });
    }
  }
  if (c.verified) {
    timeline.push({
      ts: c.verified.at,
      kind: "event",
      text: `verification ${c.verified.verdict} against ${c.verified.against}${c.verified.note ? ` — ${c.verified.note}` : ""}`,
    });
  }
  timeline.sort((a, b) => a.ts.localeCompare(b.ts));

  // Bench evidence for the component: the latest per viewport.
  const benchDir = join(output, "bench");
  const bench: CardDetail["bench"] = [];
  for (const b of listBenchResults(benchDir)) {
    if (b.component !== name) continue;
    const raw = readJson<{
      geometry?: { deltas?: CardDetail["bench"][number]["deltas"] };
      motion?: { findings?: Array<{ kind: string; detail: string }> } | null;
    }>(join(benchDir, b.file));
    let at: string | null = null;
    try {
      at = new Date(statSync(join(benchDir, b.file)).mtimeMs).toISOString();
    } catch {
      /* unreadable mtime: no date, still the result */
    }
    bench.push({
      file: b.file,
      viewport: b.viewport,
      clean: b.clean,
      at,
      deltas: raw?.geometry?.deltas ?? [],
      motion: raw?.motion?.findings ?? [],
    });
  }

  // Findings that name it (heuristic: see the file header).
  const related: CardDetail["related"] = [];
  const huntDir = join(dir, "hunt");
  const hunts = listDir(huntDir, ".json")
    .filter((f) => /^round-\d+\.json$/.test(f))
    .sort((a, b) => Number.parseInt(b.replace(/\D/g, ""), 10) - Number.parseInt(a.replace(/\D/g, ""), 10));
  const latestHunt = hunts[0] ? readJson<{ findings?: Array<Record<string, unknown>> }>(join(huntDir, hunts[0])) : null;
  for (const f of latestHunt?.findings ?? []) {
    if (mentions(f.title, f.fingerprint, f.evidence)) {
      related.push({ source: "hunter", id: String(f.id ?? ""), severity: String(f.severity ?? ""), title: String(f.title ?? ""), detail: String(f.disposition ?? "") });
    }
  }
  const qaDir = join(dir, "qa");
  for (const file of listDir(qaDir, ".json").slice(0, 6)) {
    for (const i of readJson<{ issues?: Array<Record<string, unknown>> }>(join(qaDir, file))?.issues ?? []) {
      if (mentions(i.summary, i.title)) related.push({ source: "qa", id: String(i.id ?? ""), severity: String(i.severity ?? ""), title: String(i.summary ?? i.title ?? ""), detail: file });
    }
  }
  const queue = parseQueue(readJson<{ queue?: unknown }>(join(dir, "migration.json"))?.queue);
  for (const q of queue) {
    if (mentions(q.title)) related.push({ source: "queue", id: q.id, severity: q.severity ?? "", title: q.title.slice(0, 200), detail: q.status });
  }

  const questions = readQuestions(dir)
    // A question blocks a card only when it says so: its free text mentioning a component is not that.
    .filter((q) => q.status === "open" && mentions(q.blocks))
    .map((q) => ({ id: q.id, question: q.question, options: q.options, blocks: q.blocks }));

  const active = runningAgents(events, now).running.filter((a) => a.component === name);
  const host = (() => {
    try {
      return new URL(plan.url).host;
    } catch {
      return "";
    }
  })();
  // The thread: `.parity/cards/<slug>.jsonl` lines plus `card-comment` events, one row per
  // (ts, text), with the owner task a comment became looked up by its text.
  const tasks = listTasks(dir, events).filter((t) => t.component === name);
  const thread = new Map<string, CardDetail["thread"][number]>();
  const addRow = (r: Record<string, unknown>) => {
    if (typeof r.text !== "string" || typeof r.ts !== "string") return;
    const key = `${r.ts}|${r.text}`;
    const prev = thread.get(key);
    const task = tasks.find((t) => t.text === r.text);
    thread.set(key, {
      ts: r.ts,
      text: r.text,
      who: typeof r.agent === "string" && r.agent ? r.agent : typeof r.from === "string" ? r.from : "owner",
      relayed: typeof r.relayed === "boolean" ? r.relayed : prev?.relayed,
      agent: typeof r.agent === "string" ? r.agent : prev?.agent,
      task: task ? { id: task.id, status: task.status } : prev?.task,
    });
  };
  const file = join(dir, "cards", `${cardSlug(name)}.jsonl`);
  try {
    for (const l of readFileSync(file, "utf8").split("\n")) {
      if (!l.trim()) continue;
      try {
        addRow(JSON.parse(l) as Record<string, unknown>);
      } catch {
        /* torn line */
      }
    }
  } catch {
    /* no thread yet */
  }
  for (const e of events) if (e.type === "card-comment" && e.component === name) addRow(e as unknown as Record<string, unknown>);

  return {
    name,
    scope: c.scope,
    status: c.status,
    liveType: c.liveType ?? null,
    selector: c.reference?.selector ?? c.selector ?? null,
    pages: plan.pages.filter((p) => p.components?.includes(name)).map((p) => p.path),
    verification: c.verified ? { at: c.verified.at, verdict: c.verified.verdict, against: c.verified.against, note: c.verified.note } : null,
    reference: c.reference
      ? {
          url: c.reference.url,
          selector: c.reference.selector,
          design: c.reference.design,
          // Added to ComponentReference by the Figma source; absent in older plans.
          designNode: (c.reference as { designNode?: { file: string; nodeId: string } }).designNode ?? null,
        }
      : null,
    activeAgents: active.map((a) => ({ agent: a.agent, since: a.startedAt, ageMin: a.ageMin })),
    bench,
    related,
    timeline,
    questions,
    thread: [...thread.values()].sort((a, b) => a.ts.localeCompare(b.ts)),
    hasShot: Boolean(host) && existsSync(join(dir, host)),
  };
}

/**
 * A queue card that is not a plan component (framework-upgrade batches, hunter findings, drift
 * items): the board lists it, so opening it must not 404. Matched by `id` or exact `title`; the
 * detail is what the queue and the log know about it — no bench, no verification of its own.
 */
export function queueCard(dir: string, name: string, now = Date.now()): CardDetail | null {
  const queue = parseQueue(readJson<{ queue?: unknown }>(join(dir, "migration.json"))?.queue);
  const q = queue.find((x) => x.id === name || x.title === name);
  if (!q) return null;
  const events = readEvents(dir);
  const mine = (e: Record<string, unknown>) => (q.id !== undefined && e.card === q.id) || e.task === q.title;
  const stops = new Map<string, (typeof events)[number]>();
  for (const e of events) if (e.type === "agent-stop" && typeof e.id === "string") stops.set(e.id, e);
  const timeline: CardDetail["timeline"] = [];
  const activeAgents: CardDetail["activeAgents"] = [];
  for (const e of events) {
    if (e.type === "agent-start" && mine(e as unknown as Record<string, unknown>)) {
      const stop = typeof e.id === "string" ? stops.get(e.id) : undefined;
      const agent = typeof e.agent === "string" ? e.agent : "agent";
      timeline.push({ ts: e.ts, kind: "agent", text: `${agent} ${stop ? "finished" : "started"}`, by: agent, ok: stop && typeof stop.ok === "boolean" ? stop.ok : undefined });
      if (!stop) activeAgents.push({ agent, since: e.ts, ageMin: Math.round((now - Date.parse(e.ts)) / 60000) });
    } else if (e.type === "commit" && typeof e.message === "string" && q.id && e.message.includes(q.id)) {
      timeline.push({ ts: e.ts, kind: "commit", text: e.message.slice(0, 160) });
    }
  }
  const detail = [q.reason, q.route?.map((r) => r.agent ?? r.step).join(" → "), q.pr ? `PR #${q.pr}` : undefined]
    .filter(Boolean)
    .join(" · ");
  return {
    name: q.title,
    scope: "card",
    status: q.status,
    liveType: null,
    selector: null,
    pages: q.page ? [q.page] : [],
    verification: null,
    reference: null,
    activeAgents,
    bench: [],
    related: [{ source: "queue", id: q.id, severity: q.severity ?? "", title: q.title.slice(0, 200), detail }],
    timeline: timeline.sort((a, b) => a.ts.localeCompare(b.ts)),
    questions: [],
    thread: [],
    hasShot: false,
  };
}
