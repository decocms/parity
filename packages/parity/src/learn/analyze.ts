/**
 * `parity learn`, the pure part: the event logs of one or more migrations in,
 * what they should teach the next migration out. No I/O, so every rule is
 * testable on fixture logs.
 *
 *  - Each agent run gets an outcome from its own stop event (`ok`, the
 *    `PARITY_RESULT` signal, a denial, an orphaned dispatch, or no stop at all).
 *  - Failures are clustered by what their signal says, across migrations, so
 *    "the same thing broke again somewhere else" becomes visible.
 *  - Each cluster is matched against `skills/knowledge/INDEX.md`: a recurring
 *    failure with no reference file is a gap; one with a file the agents did not
 *    load (`refsUsed`) is a routing problem, not a knowledge problem.
 *  - `probeGap`s (an agent had to write its own browser script) are clustered
 *    the same way: they are missing commands, the costliest kind of waste.
 *
 * Honesty rules, same as `parity timeline`: a run with no readable transcript
 * has tokens `null` ("not measured"), never 0, and every token sum says how
 * many runs it covers.
 */
import type { MigrationEvent } from "../events.ts";
import { type Run, pairRuns } from "../timeline/compute.ts";
import type { TranscriptUsage } from "../timeline/transcript.ts";
import { type KnowledgeEntry, bestCoverage } from "./knowledge.ts";
import { overlap, slug, tokenSet } from "./text.ts";

type Outcome = "ok" | "failed" | "denied" | "orphaned" | "unmatched" | "unknown";

export interface MigrationInput {
  name: string;
  events: MigrationEvent[];
  /** run key -> usage; null = looked for and unreadable; absent map = never looked. */
  usage?: Map<string, TranscriptUsage | null>;
}

export interface LearnRun {
  migration: string;
  key: string;
  agent: string;
  task: string;
  page?: string;
  target: string;
  outcome: Outcome;
  signal?: string;
  probeGap?: string;
  refsUsed: string[];
  startMs: number;
  stopMs?: number;
  durationMs?: number;
  /** Total billed tokens of the run's transcript; null = not measured. */
  tokens: number | null;
  /** Hand-written scripts the run executed (transcript); null = not measured. */
  scripts: number | null;
  /** A later run went back to the same target after this one did not succeed. */
  reworked: boolean;
}

type ClusterStatus = "gap" | "covered-not-loaded" | "covered";

export interface Cluster {
  id: string;
  kind: "failure" | "tool-gap";
  /** The most frequent raw text in the cluster. */
  label: string;
  examples: string[];
  words: string[];
  runs: string[];
  migrations: string[];
  agents: string[];
  pages: string[];
  first: { migration: string; ts: string };
  durationMs: number;
  tokens: { total: number; measuredRuns: number };
  coverage: { path: string; section: string; when: string; score: number } | null;
  /** Did any run of the cluster report loading the covering file? null when nothing covers it. */
  loaded: boolean | null;
  status: ClusterStatus;
  recurring: boolean;
}

interface MigrationSummary {
  name: string;
  events: number;
  from: string | null;
  runs: number;
  outcomes: Record<Outcome, number>;
  tokens: { total: number; measuredRuns: number };
  wastedTokens: { total: number; measuredRuns: number };
  scripts: { total: number; measuredRuns: number };
  /** Failures (with a signal) whose cluster already had a member in an earlier migration. */
  failuresSeenBefore: number;
  failuresWithSignal: number;
}

export interface LearnReport {
  migrations: MigrationSummary[];
  runs: LearnRun[];
  clusters: Cluster[];
  totals: {
    runs: number;
    failed: number;
    unexplained: number;
    reworked: number;
    failedMs: number;
    tokens: { total: number; measuredRuns: number };
    wastedTokens: { total: number; measuredRuns: number };
    scripts: { total: number; measuredRuns: number };
    gaps: number;
    coveredNotLoaded: number;
    covered: number;
    toolGaps: number;
  };
  notes: string[];
}

const NOT_OK: ReadonlySet<Outcome> = new Set(["failed", "denied", "orphaned", "unknown"]);
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
/**
 * Two signals are the same failure when they share at least 3 content words and
 * those are at least half of the shorter one (overlap coefficient). Jaccard
 * punishes a paraphrase for every extra word it adds; agents paraphrase a lot.
 */
const MIN_SHARED = 3;
const SIMILAR = 0.5;
const similarity = (a: Set<string>, b: Set<string>) => {
  const n = overlap(a, b);
  return n < MIN_SHARED ? 0 : n / Math.min(a.size, b.size);
};

function refsOf(e: MigrationEvent): string[] {
  const r = e.refsUsed;
  return Array.isArray(r) ? r.filter((x): x is string => typeof x === "string" && !!x) : [];
}

function targetOf(r: Run): string {
  if (r.card) return `card:${r.card}`;
  if (r.component) return `component:${r.component}`;
  // The task text itself, not a slug: a slug drops ids and numbers, and "fix card 3" is not "fix card 4".
  return `${r.agent}:${r.page ?? ""}:${r.task.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 80)}`;
}

function outcomeOf(r: Run, orphaned: Set<string>): Outcome {
  if (r.stopMs === undefined) return "unmatched";
  if (orphaned.has(r.key)) return "orphaned";
  if (r.ok === true) return "ok";
  if (r.ok === false) return r.signal === "denied" ? "denied" : "failed";
  return "unknown";
}

function runsOf(m: MigrationInput): LearnRun[] {
  const { runs } = pairRuns(m.events);
  const orphaned = new Set<string>();
  const refs = new Map<string, string[]>();
  for (const e of m.events) {
    const id = str(e.id);
    if (!id) continue;
    if (e.type === "agent-orphaned") orphaned.add(id);
    if (e.type === "agent-stop" && !refs.has(id) && refsOf(e).length) refs.set(id, refsOf(e));
  }
  const out: LearnRun[] = runs.map((r) => {
    const u = m.usage?.get(r.key);
    return {
      migration: m.name,
      key: r.key,
      agent: r.agent,
      task: r.task,
      page: r.page,
      target: targetOf(r),
      outcome: outcomeOf(r, orphaned),
      signal: r.signal,
      probeGap: r.probeGap,
      refsUsed: refs.get(r.key) ?? [],
      startMs: r.startMs,
      stopMs: r.stopMs,
      durationMs: r.durationMs,
      tokens: u ? u.tokens.total : null,
      scripts: u ? u.scripts : null,
      reworked: false,
    };
  });
  // Rework: a run that did not succeed, and the same target was dispatched again afterwards.
  const byTarget = new Map<string, LearnRun[]>();
  for (const r of out) byTarget.set(r.target, [...(byTarget.get(r.target) ?? []), r]);
  for (const list of byTarget.values()) {
    list.sort((a, b) => a.startMs - b.startMs);
    list.forEach((r, i) => {
      if (NOT_OK.has(r.outcome) && i < list.length - 1) r.reworked = true;
    });
  }
  return out;
}

const sum = (runs: LearnRun[], f: (r: LearnRun) => number | null) => {
  let total = 0;
  let measuredRuns = 0;
  for (const r of runs) {
    const v = f(r);
    if (v === null) continue;
    total += v;
    measuredRuns++;
  }
  return { total, measuredRuns };
};

interface Item {
  run: LearnRun;
  text: string;
  words: Set<string>;
}

/** Greedy single-link clustering, oldest first, so a cluster's first member is where it started. */
function cluster(items: Item[]): Item[][] {
  const groups: Item[][] = [];
  for (const it of [...items].sort(
    (a, b) => (a.run.stopMs ?? a.run.startMs) - (b.run.stopMs ?? b.run.startMs),
  )) {
    let best: Item[] | null = null;
    let bestSim = SIMILAR;
    for (const g of groups) {
      const sim = Math.max(...g.map((x) => similarity(x.words, it.words)));
      if (sim >= bestSim) {
        best = g;
        bestSim = sim;
      }
    }
    if (best) best.push(it);
    else groups.push([it]);
  }
  return groups;
}

function mostFrequent(xs: string[]): string {
  const c = new Map<string, number>();
  for (const x of xs) c.set(x, (c.get(x) ?? 0) + 1);
  return [...c].sort((a, b) => b[1] - a[1] || a[0].length - b[0].length)[0]?.[0] ?? "";
}

function toCluster(
  kind: Cluster["kind"],
  g: Item[],
  knowledge: KnowledgeEntry[],
  ids: Set<string>,
  recordsRefs: Set<string>,
): Cluster {
  const runs = g.map((x) => x.run);
  const words = new Map<string, number>();
  for (const x of g) for (const w of x.words) words.set(w, (words.get(w) ?? 0) + 1);
  const all = new Set(words.keys());
  const label = mostFrequent(g.map((x) => x.text));
  const cov = kind === "failure" ? bestCoverage(all, knowledge) : null;
  // "Not loaded" is only a finding where the log records refsUsed at all; an older log cannot say.
  const loaded = !cov
    ? null
    : runs.some((r) => r.refsUsed.some((p) => p.includes(cov.entry.path)))
      ? true
      : runs.some((r) => recordsRefs.has(r.migration))
        ? false
        : null;
  const migrations = [...new Set(runs.map((r) => r.migration))];
  const first = runs[0] as LearnRun;
  let id = `${kind === "failure" ? "F" : "T"}-${slug(label, 40)}`;
  for (let n = 2; ids.has(id); n++) id = `${id.replace(/~\d+$/, "")}~${n}`;
  ids.add(id);
  return {
    id,
    kind,
    label,
    examples: [...new Set(g.map((x) => x.text))].slice(0, 5),
    words: [...words]
      .sort((a, b) => b[1] - a[1])
      .map(([w]) => w)
      .slice(0, 12),
    runs: runs.map((r) => `${r.migration}/${r.key}`),
    migrations,
    agents: [...new Set(runs.map((r) => r.agent))],
    pages: [...new Set(runs.map((r) => r.page).filter((p): p is string => !!p))],
    first: {
      migration: first.migration,
      ts: new Date(first.stopMs ?? first.startMs).toISOString(),
    },
    durationMs: runs.reduce((a, r) => a + (r.durationMs ?? 0), 0),
    tokens: sum(runs, (r) => r.tokens),
    coverage: cov
      ? {
          path: cov.entry.path,
          section: cov.entry.section,
          when: cov.entry.when,
          score: Number(cov.score.toFixed(2)),
        }
      : null,
    loaded,
    status: !cov ? "gap" : loaded === false ? "covered-not-loaded" : "covered",
    recurring: runs.length >= 2,
  };
}

export function analyze(migrations: MigrationInput[], knowledge: KnowledgeEntry[]): LearnReport {
  const notes: string[] = [];
  const runs = migrations.flatMap(runsOf);
  const failing = runs.filter((r) => NOT_OK.has(r.outcome));
  const withSignal = failing.filter((r) => r.signal && r.signal !== "denied");
  const unexplained = failing.length - withSignal.length;
  const ids = new Set<string>();
  const recordsRefs = new Set(runs.filter((r) => r.refsUsed.length).map((r) => r.migration));

  const failureClusters = cluster(
    withSignal.map((run) => ({
      run,
      text: run.signal as string,
      words: tokenSet(run.signal as string),
    })),
  ).map((g) => toCluster("failure", g, knowledge, ids, recordsRefs));
  const toolClusters = cluster(
    runs
      .filter((r) => r.probeGap)
      .map((run) => ({
        run,
        text: run.probeGap as string,
        words: tokenSet(run.probeGap as string),
      })),
  ).map((g) => toCluster("tool-gap", g, knowledge, ids, recordsRefs));

  const rank = (c: Cluster) =>
    (c.recurring ? 1e6 : 0) + c.migrations.length * 1e4 + c.runs.length * 100;
  const clusters = [...failureClusters, ...toolClusters].sort((a, b) => rank(b) - rank(a));

  // Recurrence: of each migration's explained failures, how many had already
  // happened in a migration that started earlier — what shared memory could have prevented.
  const startOf = new Map(
    migrations.map((m) => [m.name, m.events[0] ? Date.parse(m.events[0].ts) : Number.NaN]),
  );
  const clusterOfRun = new Map<string, Cluster>();
  for (const c of failureClusters) for (const k of c.runs) clusterOfRun.set(k, c);

  const summaries: MigrationSummary[] = migrations.map((m) => {
    const mine = runs.filter((r) => r.migration === m.name);
    const outcomes: Record<Outcome, number> = {
      ok: 0,
      failed: 0,
      denied: 0,
      orphaned: 0,
      unmatched: 0,
      unknown: 0,
    };
    for (const r of mine) outcomes[r.outcome]++;
    const myStart = startOf.get(m.name) ?? Number.NaN;
    let seen = 0;
    let explained = 0;
    for (const r of mine) {
      const c = clusterOfRun.get(`${r.migration}/${r.key}`);
      if (!c) continue;
      explained++;
      const earlier = c.migrations.some(
        (o) => o !== m.name && (startOf.get(o) ?? Number.POSITIVE_INFINITY) < myStart,
      );
      if (earlier) seen++;
    }
    if (!m.usage) notes.push(`${m.name}: no transcripts read, tokens not measured`);
    return {
      name: m.name,
      events: m.events.length,
      from: m.events[0]?.ts ?? null,
      runs: mine.length,
      outcomes,
      tokens: sum(mine, (r) => r.tokens),
      wastedTokens: sum(
        mine.filter((r) => NOT_OK.has(r.outcome)),
        (r) => r.tokens,
      ),
      scripts: sum(mine, (r) => r.scripts),
      failuresSeenBefore: seen,
      failuresWithSignal: explained,
    };
  });

  if (unexplained)
    notes.push(
      `${unexplained} failed run(s) carried no signal: their PARITY_RESULT had no "signal", so they cannot be clustered`,
    );
  const silent = migrations.filter((m) => !recordsRefs.has(m.name)).map((m) => m.name);
  if (silent.length)
    notes.push(
      `${silent.join(", ")}: no run recorded refsUsed, so a covered failure there cannot be called "not loaded"`,
    );
  if (!knowledge.length) notes.push("knowledge index empty or not found: every failure is a gap");

  return {
    migrations: summaries,
    runs,
    clusters,
    totals: {
      runs: runs.length,
      failed: failing.length,
      unexplained,
      reworked: runs.filter((r) => r.reworked).length,
      failedMs: failing.reduce((a, r) => a + (r.durationMs ?? 0), 0),
      tokens: sum(runs, (r) => r.tokens),
      wastedTokens: sum(failing, (r) => r.tokens),
      scripts: sum(runs, (r) => r.scripts),
      gaps: failureClusters.filter((c) => c.status === "gap").length,
      coveredNotLoaded: failureClusters.filter((c) => c.status === "covered-not-loaded").length,
      covered: failureClusters.filter((c) => c.status === "covered").length,
      toolGaps: toolClusters.length,
    },
    notes,
  };
}
