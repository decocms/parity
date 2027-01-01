import type { StepProgressRead } from "../../../parity/src/step-progress.ts";
import { SETUP_STEPS, type SetupStep } from "./home.ts";
import type { HubEvent, Question } from "./hub.ts";
import { STEP as W } from "./strings.ts";

/** `GET /api/step-progress`: by step, only what a live process wrote. */
export type StepsProgress = Record<string, StepProgressRead>;

// Web-only words (the MCP bundle has no step line and no room): a try, why it stopped, time left.
const mins = (ms: number) => {
  const m = Math.round(ms / 60_000);
  return m < 1 ? "menos de 1 min" : m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min`;
};
const WHY: Array<[RegExp, string]> = [
  [/heap out of memory|out of memory|ENOMEM/i, "o parity ficou sem memória"],
  [/exit null|SIGKILL|SIGSEGV|node::|core dumped/i, "o processo do parity caiu"],
  [/too long|timed? ?out|timeout/i, "passou do tempo"],
  [/usage limit|rate limit|limit reached/i, "a conta chegou ao limite de uso"],
  [/github|credential|permission|403|401/i, "faltou acesso ao GitHub"],
];
const whyStopped = (reason: unknown) =>
  typeof reason !== "string" ? "foi interrompida" : (WHY.find(([re]) => re.test(reason))?.[1] ?? "deu erro");

/**
 * The counted work left of a running step, at its own pace: not before 3 items and a minute counted, nor once it fell
 * behind that pace. Its own line, apart from `stepLine`, which is cut to its box on a phone.
 */
const ESTIMATE_MIN_ITEMS = 3;
const ESTIMATE_MIN_MS = 60_000;
export function stepLeft(s: SetupStep, progress: StepsProgress | null | undefined, now = Date.now()): string | null {
  const p = progress?.[s.id];
  // Only this try's count (as `stepLine`): a file an earlier try left is not this one's pace.
  if (s.state !== "running" || !p || (s.startedAt && Date.parse(p.at) < Date.parse(s.startedAt))) return null;
  if (p.done === undefined || p.total === undefined || p.since === undefined || p.from === undefined) return null;
  // A check takes a millisecond or two minutes: the pace of the first ones says nothing about the rest.
  if (p.what === "checks") return null;
  const counted = p.done - p.from;
  const spent = Date.parse(p.at) - Date.parse(p.since);
  if (p.done >= p.total || counted < ESTIMATE_MIN_ITEMS || !(spent >= ESTIMATE_MIN_MS)) return null;
  const rest = (spent / counted) * (p.total - p.done) - Math.max(0, now - Date.parse(p.at));
  return rest > 0 ? `faltam cerca de ${mins(rest)}` : null;
}

/**
 * A step that ran more than once, said whole: which try this is, why the one before stopped and after how long, and
 * the time of every try together. The duration beside the step is this try's alone: "8min, pronto" over a first try
 * that ran 30 minutes and failed hid the failure and most of the time. Null for a first try.
 *
 * The total is the time the tries worked, summed: between two tries the run stood waiting for an answer (a failed
 * step asks after its second failure), and three tries of a recording that worked 55 minutes read "2 h 44 min no
 * total". A try with no end on record ends at the last event before the next one began (its process died).
 */
export function stepRetry(s: SetupStep, events: HubEvent[] | null, now = Date.now()): string | null {
  const def = SETUP_STEPS.find((x) => x.id === s.id);
  if (!def || !events) return null;
  const tries: Array<{ from: number; end: HubEvent | null; last: number; paused?: boolean }> = [];
  for (const e of events) {
    const at = Date.parse(e.ts);
    if (e.type === PAUSED && e.step === s.id) {
      const t = tries.at(-1);
      if (t) t.paused = true;
    } else if (e.type === def.start || (e.type === "run-step-start" && e.step === s.id)) {
      // A step that writes its own start as well as the loop's: one try, not two.
      const last = tries.at(-1);
      if (last && !last.end && at - last.from < 1000) continue;
      tries.push({ from: at, end: null, last: at });
    } else {
      const t = tries.at(-1);
      if (!t || t.end) continue;
      if (e.type === def.end) t.end = e;
      t.last = at;
    }
  }
  if (tries.length < 2) return null;
  const worked = (t: (typeof tries)[number], i: number) =>
    (t.end ? Date.parse(t.end.ts) : i === tries.length - 1 && s.state === "running" ? now : t.last) - t.from;
  const prev = tries.at(-2) as (typeof tries)[number];
  const cur = tries.at(-1) as (typeof tries)[number];
  const n = tries.length;
  const done = cur.end !== null || s.state === "running";
  return [
    prev.paused
      ? `${n}ª tentativa; a ${n - 1}ª foi pausada após ${mins(worked(prev, n - 2))}`
      : `${n}ª tentativa; a ${n - 1}ª parou após ${mins(worked(prev, n - 2))} porque ${prev.end ? whyStopped(prev.end.reason) : "foi interrompida"}`,
    ...(done ? [`${mins(tries.reduce((a, t, i) => a + Math.max(0, worked(t, i)), 0))} no total`] : []),
  ].join(" · ");
}

/** What the run loop writes after the end of a step's try that the run's stop ended (`run-loop.ts`). */
const PAUSED = "run-step-paused";

/**
 * The log as the overview's state reads it: the end a paused try wrote (most often "failed", "exit null") reads as
 * waiting, so its row says "esperando", with the time it worked, and the card does not say it failed: it waits for
 * someone to resume the run. Only here, in the web app: the MCP bundle has no room for it, and the router already counts
 * such a try as no failure (`pausedTry`).
 */
export function pausedAsWaiting(events: HubEvent[]): HubEvent[] {
  const ends = new Set<HubEvent>();
  for (let i = 0; i < events.length; i++) {
    const m = events[i] as HubEvent;
    if (m.type !== PAUSED) continue;
    const def = SETUP_STEPS.find((x) => x.id === m.step);
    for (let j = i - 1; j >= 0 && def; j--) {
      const e = events[j] as HubEvent;
      if (e.type === def.end && !(def.done as readonly string[]).includes(String(e.status)))
        ends.add(e);
      if (
        e.type === def.end ||
        e.type === def.start ||
        (e.type === "run-step-start" && e.step === def.id)
      )
        break;
    }
  }
  return ends.size ? events.map((e) => (ends.has(e) ? { ...e, status: "waiting" } : e)) : events;
}

/** A step whose last try the run's stop ended: how long it had worked, and what happens next. Null otherwise. */
export function stepPaused(s: SetupStep, events: HubEvent[] | null): string | null {
  if (s.state !== "waiting" || !s.startedAt || !events) return null;
  const from = Date.parse(s.startedAt);
  const mark = events.find((e) => e.type === PAUSED && e.step === s.id && Date.parse(e.ts) >= from);
  return mark
    ? `pausada após ${mins(Date.parse(mark.ts) - from)}; recomeça quando a migração for retomada`
    : null;
}

/**
 * The second line of a setup step: what it does now while it runs, what it found once done. Null = nothing known, and
 * the row shows its state alone. Only the web app imports this (an MCP host has no progress route).
 */
export function stepLine(
  s: SetupStep,
  events: HubEvent[] | null,
  progress: StepsProgress | null | undefined,
): string | null {
  if (s.state === "running") {
    const p = progress?.[s.id];
    // Written before this try began: an earlier one's, whatever process has its pid now.
    if (!p || (s.startedAt && Date.parse(p.at) < Date.parse(s.startedAt))) return null;
    if (s.id === "golden" && GOLDEN[p.what]) return goldenLine(p);
    const count = p.total === undefined ? "" : ` ${W.of(p.done ?? 0, p.total)}`;
    return [`${W.doing[p.what]}${count}`, p.label].filter(Boolean).join(" · ");
  }
  if (s.state !== "done") return null;
  const type = SETUP_STEPS.find((x) => x.id === s.id)?.end;
  const end = type && (events ?? []).filter((e) => e.type === type).at(-1);
  return end ? found(s.id, end) : null;
}

/**
 * The recording of the store runs for up to an hour on a large one, in parts always in this order (`golden-step.ts`,
 * then `parity run --record`): "captura 12 de 42" gave no sense of where in it it was. The count is of photos (each
 * page, at each viewport, twice: production is recorded against itself), so it is said as photos, not pages.
 */
const GOLDEN: Partial<Record<StepProgressRead["what"], string>> = {
  "ab-test": "vendo se há teste A/B",
  flow: "navegando na loja",
  capture: "fotografando as páginas",
  checks: "conferindo as fotos",
  varies: "vendo o que muda sozinho na loja",
};
const PARTS = Object.keys(GOLDEN);
function goldenLine(p: StepProgressRead): string {
  const of = p.what === "capture" ? "fotos" : p.what === "checks" ? "verificações" : null;
  const count = p.total === undefined || !of ? "" : `: ${W.of(p.done ?? 0, p.total)} ${of}`;
  const part = `parte ${PARTS.indexOf(p.what) + 1} de ${PARTS.length}`;
  return [part, `${GOLDEN[p.what]}${count}`, p.label].filter(Boolean).join(" · ");
}

/**
 * A step that failed: why, and what happens next. The run tries a failed step again by itself until it failed twice in
 * a row; then it asks (`run: <step>`), and the line says the answer is what it waits on, not a retry. The row's note
 * (as `stepRetry`): it wraps, where the second line is cut to its box on a phone. Null for a step that did not fail.
 */
export function stepFailed(s: SetupStep, events: HubEvent[] | null, questions: Question[] = []): string | null {
  if (s.state !== "failed") return null;
  const type = SETUP_STEPS.find((x) => x.id === s.id)?.end;
  const end = type ? (events ?? []).filter((e) => e.type === type).at(-1) : undefined;
  const hit =
    typeof end?.reason === "string"
      ? WHY.find(([re]) => re.test(end.reason as string))?.[1]
      : undefined;
  const why = hit ?? "falhou";
  const asks = questions.some((q) => q.status === "open" && q.blocks === `run: ${s.id}`);
  return asks ? `${why}; espera a sua resposta` : `${why}; vai tentar de novo`;
}

const text = (v: unknown) => (typeof v === "string" && v ? v : null);

/** From the end event alone. A field it does not have (an older hub's) is left out, never a zero. */
function found(id: string, e: HubEvent): string | null {
  const n = (v: unknown, words: (n: number) => string) => (typeof v === "number" ? [words(v)] : []);
  switch (id) {
    case "inventory": {
      if (e.status === "skipped") return W.noStore;
      const said = [...n(e.routes, W.routes), ...n(e.templates, W.templates), ...n(e.sections, W.sections)];
      if (e.status === "partial") said.push(W.partial);
      return said.join(", ") || null;
    }
    case "target-repo":
      return text(e.repo);
    case "plan":
      return n((e.pages as { inScope?: unknown } | undefined)?.inScope, W.planned)[0] ?? null;
    case "golden": {
      if (e.status === "kept") return W.kept;
      const missing = Array.isArray(e.missing) ? e.missing.length : 0;
      return [...n(e.pages, W.recorded), ...(missing ? [W.missing(missing)] : [])].join(", ") || null;
    }
    case "template":
      return e.status === "adopted" ? W.adopted : e.status === "skipped" ? W.noTemplate : text(e.template);
    case "workflows":
      return text(e.productionUrl);
    default:
      return null;
  }
}
