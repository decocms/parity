/**
 * `parity tools`: which tools the agents used, which they were told to use and left, and why (#1081). Read by code
 * from what the hub already stores — every tool call of every dispatch in `.parity/steps/<dispatch>.jsonl`
 * (`steps/ledger.ts`), the dispatches and the hub's own steps in `events.jsonl` — so no second store exists.
 *
 * The rules it keeps:
 *  - Names and counts, and behind each line a few samples of the calls it counts (`CallSample`): who ran it, on
 *    which component, when, the first lines of the command, secrets redacted, and the call's id to open it in the
 *    session. A count nobody can open was the owner's question ("do we know what they did in those scripts?"). No
 *    output leaves the ledger, and a target ("the same page fetched by two agents") is a count and a short hash.
 *  - A ledger that was not read, or lost steps, is said with its count: its calls are not zero, they are unknown.
 *  - "Not used" is never "unused" without saying over how much: a command never seen says over how many
 *    dispatches, migrations and phases, and under a floor says there were not enough runs to tell.
 *  - The reason a tool was left is the code's when the code knows it (refused, failed, failed before, capability
 *    off); otherwise the agent's own word (`toolsSkipped` in PARITY_RESULT); otherwise "not said". Never guessed.
 *  - Usage is not a goal. Nothing here scores an agent for calling more.
 */
import { createHash } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { basename, join } from "node:path";
import type { ToolSkipped } from "../agent-runtime/parity-result.mjs";
import type { MigrationEvent } from "../events.ts";
import { fingerprint } from "../feedback.ts";
import { readEvents, readJsonl } from "../hub/data.ts";
import { redactSecrets } from "../hub/redact.ts";
import { WRITERS } from "../hub/router.ts";
import { type UsageLine, priceLines } from "../llm/usage.ts";
import { capabilitiesOff } from "../scope/capabilities.ts";
import { type Step, readWholeSteps } from "../steps/ledger.ts";
import { type RegistryEntry, resolveCommand } from "./registry.ts";
import {
  FILTERS,
  type HandKind,
  type Purpose,
  type ShellRead,
  namedCommands,
  readShell,
} from "./shell-usage.ts";

/**
 * Under these, "never seen" is "not enough runs to tell". Ours: one migration is one store and one stack, and the
 * first sample (26 dispatches of one page's fixes) already had a command its agents are told to use and never ran.
 */
export const NEVER_SEEN_FLOOR = { dispatches: 50, migrations: 2 };
/** A candidate needs at least this many calls behind it: two calls in a row are a coincidence. */
export const CANDIDATE_MIN = 5;
const JOIN_SHARE = 0.8;
const FAIL_SHARE = 0.3;
const FILTER_SHARE = 0.5;
const LARGE_CHARS = 16_000;
const SCRIPT_WINDOW = 3;
const COMMON_FAILURE = 5;
const TOP = 5;

/**
 * Commands that only make sense with a capability on. The capability registry names agents, not commands
 * (`scope/capabilities.ts`); these three are the commands those agents exist to run.
 */
const CAPABILITY_OF: Record<string, string> = {
  sweep: "browser-sweep",
  catalog: "catalog",
  cms: "cms-content",
};

/**
 * The commands whose exit code is their answer: 1 = it found what it looks for (a difference, a regression, a gap),
 * 2 = it could not judge. Read as failures, the command that works best looked like the one that fails most. Each is
 * what its own description in `cli.ts` says; a command that is not here fails with any code but 0.
 */
export const EXIT_ANSWERS = new Set([
  ...[
    "probe",
    "heatmap",
    "section",
    "html",
    "gate",
    "run",
    "bench",
    "plan audit",
    "open-states compare",
  ],
  ...[
    "overlay",
    "buy",
    "locate",
    "replay",
    "variance",
    "ab-detect",
    "design diff",
    "design changes",
  ],
  ...["coverage", "readiness", "drift", "deps", "route check", "css-modules"],
]);
/** It exited 1 because it broke: bad arguments (commander) or an exception nobody caught. */
const BROKE = /^(?:error: |[A-Z]?\w*Error: )/m;

/** The parity command that answers the same question as a kind of hand work, when one does. */
const ANSWERED_BY: Partial<Record<HandKind, string>> = {
  fetch: "html",
  "browser-script": "probe",
};

export type SkipReason =
  | "refused"
  | "failed"
  | "failed-before"
  | "capability-off"
  | NonNullable<ToolSkipped["why"]>
  | "said-no-reason"
  | "not-said";

/** One call behind a line, to open it: the hub links `task` + `call` to that moment of the session. */
export interface CallSample {
  /** The dispatch id: the session's key in the hub. */
  task: string;
  agent: string;
  /** The component, card or page the task was about, when its start says. */
  subject?: string;
  at: string;
  /** The first lines of the command (or the tool's file), cut and with secrets redacted. */
  text: string;
  /** The tool call's id in the session's transcript. */
  call?: string;
  failed?: true;
}

/** Purposes that are a script of the agent's own, or production read by hand: the "done by hand" lines. */
export const HAND_WORK: readonly Purpose[] = [
  "read-production",
  "measure",
  "measure-script",
  "fetch-store",
];
const OWN_SCRIPT = new Set<Purpose>(["read-production", "measure", "measure-script"]);
const SAMPLES = 6;

export interface CommandRow {
  command: string;
  calls: number;
  /** `--help` reads: not in `calls`. */
  help: number;
  dispatches: number;
  migrations: number;
  byRole: Record<string, number>;
  viaExec: number;
  failed: number;
  /** Its exit code was its answer (`EXIT_ANSWERS`): found a difference, could not judge. Neither is in `failed`. */
  differs: number;
  inconclusive: number;
  refused: Record<string, number>;
  /** Over the calls where it was the only parity command of the call; null = none was. */
  ms: { total: number; median: number; n: number } | null;
  outputChars: { total: number; median: number; max: number; n: number } | null;
  /** Calls with another parity command in the same shell call: their time and output are in nobody's figures. */
  shared: number;
  /** Calls whose output a filter in the same call cut (`| head`, `| jq`…). */
  filtered: number;
  hub: { steps: number; failed: number };
  told: { agents: string[]; phases: string[] };
  /** The newest calls it counts (never a `--help` read); only when asked (`ToolUsageOptions.samples`). */
  samples?: CallSample[];
}

export interface ToolUsageReport {
  noData: false;
  sources: Array<{ migration: string; dispatches: number; phasesRan: string[] }>;
  registry: { loaded: boolean; commands: number };
  dispatches: {
    total: number;
    read: number;
    /** Ledgers that are missing or could not be read: their calls are unknown, never zero. */
    notRead: Array<{ migration: string; id: string; status: string }>;
    /** Ledgers with steps lost (a gap with a count). */
    withGaps: Array<{ migration: string; id: string; lost: number }>;
  };
  phases: string[];
  tools: Array<{
    tool: string;
    calls: number;
    failed: number;
    differs: number;
    inconclusive: number;
    refused: number;
  }>;
  shell: { calls: number; unreadable: number; truncatedInput: number };
  commands: CommandRow[];
  roles: Array<{
    role: string;
    dispatches: number;
    shellCalls: number;
    parityCalls: number;
    commands: Record<string, number>;
    hand: Partial<Record<HandKind, number>>;
  }>;
  hand: Array<{
    kind: HandKind;
    calls: number;
    dispatches: number;
    byRole: Record<string, number>;
    answeredBy?: string;
  }>;
  /** What was done by hand, by what the call did (`HAND_WORK`), with the calls behind each. */
  work: Array<{
    purpose: Purpose;
    calls: number;
    dispatches: number;
    byRole: Record<string, number>;
    samples?: CallSample[];
  }>;
  refusals: { total: number; byReason: Record<string, number>; withoutCall: number };
  failures: {
    total: number;
    /** Failed calls that share one error, by a hash of the first line that says something: one cause behind many calls. */
    common: Array<{ cause: string; calls: number; dispatches: string[]; programs: string[] }>;
  };
  output: {
    /** Characters returned to the agents over the calls whose output is on record. */
    totalChars: number;
    /** Calls whose output was cut in the ledger: their size is the original's, from `truncated`. */
    truncated: number;
    bySource: Array<{
      source: string;
      chars: number;
      calls: number;
      share: number;
      /** Its largest outputs. */
      samples?: CallSample[];
    }>;
    largest: Array<{
      migration: string;
      dispatch: string;
      seq: number;
      source: string;
      program: string;
      chars: number;
    }>;
    repeated: Array<{ target: string; kind: "file" | "url"; reads: number; dispatches: number }>;
    /** The same file or page read by several agents of one card. `files` + `pages` = `targets`. */
    sameCard: Array<{
      card: string;
      targets: number;
      files: number;
      pages: number;
      reads: number;
      dispatches: string[];
    }>;
  };
  /**
   * The pilot of the typed tools (#1225): each role that was in it, with (`mcp`) and without (`shell`). Absent = no
   * dispatch was. Both rows are there even when one is empty, and its figures are null then: nothing was measured.
   */
  pilot?: PilotRow[];
  skipped: Array<{
    command: string;
    expected: number;
    used: number;
    notUsed: Partial<Record<SkipReason, number>>;
    /** Dispatches whose expectation was read from today's agent file: their brief was not recorded. */
    fromAgentFileNow: number;
  }>;
  neverSeen: Array<{
    command: string;
    agents: number;
    hub: number;
    people: "not recorded";
    verdict: "never-seen" | "not-enough-runs" | "phases-never-ran";
    over: { dispatches: number; migrations: number; phases: number };
    told: { agents: string[]; phases: string[] };
  }>;
  candidates: {
    joins: Array<{ first: string; next: string; times: number; of: number; dispatches: string[] }>;
    failing: Array<{
      command: string;
      calls: number;
      failed: number;
      refused: number;
      dispatches: string[];
    }>;
    scriptAfter: Array<{ command: string; times: number; of: number; dispatches: string[] }>;
    largeOutput: Array<{
      command: string;
      calls: number;
      medianChars: number;
      filtered: number;
      dispatches: string[];
    }>;
  };
  late: {
    /** Per command: who called it first on a card, in which phase, on how many cards. */
    firstBy: Array<{
      command: string;
      first: Array<{ role: string; phase: string; cards: number }>;
    }>;
    /** A refusal QA gave after running a command that no producer of that card ran before it. */
    foundLate: Array<{
      command: string;
      cards: number;
      toldToProducer: number;
      dispatches: string[];
    }>;
  };
  notes: string[];
}

/** Under this many finished dispatches in either group, the two say nothing about each other. Ours. */
export const PILOT_FLOOR = 10;
export interface PilotRow {
  role: string;
  tools: "mcp" | "shell";
  dispatches: number;
  /** Per dispatch, over the ones each figure could be read for (`over`). Null = none could, never zero. */
  calls: number | null;
  refused: number | null;
  minutes: number | null;
  costUsd: number | null;
  over: { calls: number; minutes: number; cost: number };
  /** Every figure of BOTH groups of this role stands on `PILOT_FLOOR` dispatches. Without it there is no comparison. */
  enough: boolean;
}

export type ToolUsageResult = ToolUsageReport | { noData: true; reason: string };

// ---- reading ------------------------------------------------------------------------------------

interface Dispatch {
  migration: string;
  dir: string;
  id: string;
  role: string;
  card?: string;
  /** The component, card or page its start names. */
  subject?: string;
  phase: string;
  startMs: number;
  expects: string[][] | null;
  expectsNow: boolean;
  toolsSkipped: ToolSkipped[];
  read: boolean;
  /** Its group in the pilot of the typed tools. */
  tools?: "mcp" | "shell";
  /** Only of one that ended, and only a full price: a floor in one group would read as a cheaper group. */
  ms?: number;
  costUsd?: number;
}

interface Call {
  d: Dispatch;
  seq: number;
  tsMs: number;
  tool: string;
  shell?: ShellRead;
  /** Resolved parity commands of the call (help reads left out), in order. */
  commands: string[];
  help: string[];
  viaExec: Set<string>;
  outcome: "ok" | "differs" | "inconclusive" | "failed" | "refused" | "open";
  refusal?: string;
  failCause?: string;
  outputChars: number | null;
  outputTruncated: boolean;
  durationMs: number | null;
  inputTruncated: boolean;
  targets: string[];
  /** The first lines of what it ran, redacted; the call's id in the transcript. */
  text: string;
  toolUseId?: string;
}

const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : undefined);
const str = (v: unknown) => (typeof v === "string" && v ? v : undefined);
const bare = (a: string) => a.replace(/^parity:/, "");
const hash = (s: string) => createHash("sha256").update(s).digest("hex").slice(0, 10);
const median = (xs: number[]) => {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  const h = s.length >> 1;
  return s.length % 2 ? (s[h] ?? 0) : ((s[h - 1] ?? 0) + (s[h] ?? 0)) / 2;
};
const inc = <K extends string>(o: Partial<Record<K, number>>, k: K, n = 1) => {
  o[k] = (o[k] ?? 0) + n;
};

/** A tool result's text: a string, or the SDK's content blocks. */
function textOf(v: unknown): string {
  if (typeof v === "string") return v;
  if (Array.isArray(v))
    return v.map((b) => (b && typeof b === "object" && "text" in b ? String(b.text) : "")).join("");
  return v === undefined || v === null ? "" : JSON.stringify(v);
}

/** The reason word of a refusal: the policy's action (`unreadable: …`), the SDK's type, else `other`. */
function refusalOf(s: Step): string {
  const r = str(s.reason) ?? "";
  const action = /^([a-z][a-z-]*):\s/.exec(r)?.[1];
  return action ?? str(s.reasonType) ?? "other";
}

function phaseAt(changes: Array<{ ms: number; phase: string }>, at: number): string {
  let phase = "(before first phase-change)";
  for (const c of changes) if (c.ms <= at) phase = c.phase;
  return phase;
}

/** Commands named in agents/*.md and the orchestrator's phase files, by file. Read at report time. */
function toldMap(kit: string | null): {
  agents: Map<string, string[][]>;
  phases: Map<string, string[][]>;
} {
  const read = (sub: string) => {
    const out = new Map<string, string[][]>();
    if (!kit) return out;
    const at = join(kit, sub);
    if (!existsSync(at)) return out;
    for (const f of readdirSync(at).filter((x) => x.endsWith(".md")))
      out.set(basename(f, ".md"), namedCommands(readFileSync(join(at, f), "utf8")));
    return out;
  };
  return { agents: read("agents"), phases: read("skills/migration-orchestrator/phases") };
}

export interface ToolUsageOptions {
  /** The CLI's commands (`registry()`); null = not loaded, and nothing is called "never seen". */
  registry: RegistryEntry[] | null;
  /** Where agents/ and skills/ are (`agentKitRoot()`); null = no "told" map, no fallback expectation. */
  kit: string | null;
  /** Put `samples` on each line (the hub's screen). Off, no command text leaves the ledger. */
  samples?: boolean;
}

export function toolUsage(
  sources: Array<{ dir: string; id?: string }>,
  opts: ToolUsageOptions,
): ToolUsageResult {
  const paths = opts.registry ? new Set(opts.registry.map((r) => r.path)) : null;
  const resolve = (words: string[]) => resolveCommand(words, paths);
  const told = toldMap(opts.kit);
  const notes: string[] = [];

  const dispatches: Dispatch[] = [];
  const calls: Call[] = [];
  const hubSteps: Array<{ migration: string; commands: string[]; failed: boolean }> = [];
  const verdicts: Array<{ migration: string; event: MigrationEvent }> = [];
  const notRead: ToolUsageReport["dispatches"]["notRead"] = [];
  const withGaps: ToolUsageReport["dispatches"]["withGaps"] = [];
  const srcOut: ToolUsageReport["sources"] = [];
  const offByMigration = new Map<string, Set<string>>();
  let deniedWithoutCall = 0;
  let olderHubSteps = 0;

  for (const [i, src] of sources.entries()) {
    const migration = src.id ?? (sources.length > 1 ? `m${i + 1}` : "this");
    const events = [...readEvents(src.dir)].sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
    const changes = events
      .filter((e) => e.type === "phase-change" && str(e.phase))
      .map((e) => ({ ms: Date.parse(e.ts), phase: e.phase as string }));
    try {
      offByMigration.set(migration, new Set(Object.keys(capabilitiesOff(src.dir))));
    } catch {
      notes.push(`${migration}: capabilities.json is invalid, so "capability off" is not read`);
    }
    const stops = new Map(
      events.filter((e) => e.type === "agent-stop" && str(e.id)).map((e) => [e.id as string, e]),
    );
    const stepStops = new Map(
      events.filter((e) => e.type === "step-stop" && str(e.id)).map((e) => [e.id as string, e]),
    );
    const cost = new Map(
      priceLines(readJsonl<Partial<UsageLine>>(join(src.dir, "llm-usage.jsonl"))).lines.flatMap(
        (l) =>
          l.dispatchId && typeof l.costUsd === "number" && !l.costPartial
            ? [[l.dispatchId, l.costUsd] as const]
            : [],
      ),
    );
    let mine = 0;
    for (const e of events) {
      if (e.type === "review-verdict") verdicts.push({ migration, event: e });
      if (e.type === "step-start" && e.command === "parity") {
        const stop = stepStops.get(String(e.id));
        // The commands it ran are recorded since #1081; before, the step's own name stands for its command.
        const recorded = Array.isArray(e.commands) ? e.commands.map(String) : null;
        if (!recorded) olderHubSteps++;
        const names = (recorded ?? [String(e.step)])
          .map((c) => resolve(c.split(" ")))
          .filter((c): c is string => c !== null);
        hubSteps.push({ migration, commands: names, failed: stop?.outcome === "failed" });
      }
      if (e.type !== "agent-start" || e.source !== "dispatch" || !str(e.id)) continue;
      mine++;
      const role = bare(String(e.agent ?? "unknown"));
      const startMs = Date.parse(e.ts);
      const ex = e.expects as { agent?: unknown; brief?: unknown } | undefined;
      const words = (v: unknown) =>
        Array.isArray(v) ? v.filter(Array.isArray).map((w) => (w as unknown[]).map(String)) : [];
      const fromFile = ex ? null : (told.agents.get(role) ?? null);
      const d: Dispatch = {
        migration,
        dir: src.dir,
        id: e.id as string,
        role,
        card: str(e.card),
        subject: str(e.component) ?? str(e.card) ?? str(e.page),
        phase: str(e.phase) ?? phaseAt(changes, startMs),
        startMs,
        expects: ex ? [...words(ex.agent), ...words(ex.brief)] : fromFile,
        expectsNow: !ex && fromFile !== null,
        toolsSkipped: (stops.get(e.id as string)?.toolsSkipped as ToolSkipped[] | undefined) ?? [],
        read: false,
        ...(e.tools === "mcp" || e.tools === "shell" ? { tools: e.tools } : {}),
        ms: num(stops.get(e.id as string)?.durationMs),
        costUsd: cost.get(e.id as string),
      };
      dispatches.push(d);
      let ledger: ReturnType<typeof readWholeSteps>;
      try {
        ledger = readWholeSteps(src.dir, d.id);
      } catch {
        notRead.push({ migration, id: d.id, status: "invalid id" });
        continue;
      }
      if (ledger.status !== "ok") {
        notRead.push({ migration, id: d.id, status: ledger.status });
        continue;
      }
      d.read = true;
      const lost = ledger.gaps.reduce((n, g) => n + g.count, 0);
      if (lost) withGaps.push({ migration, id: d.id, lost });
      const r = readCalls(d, ledger.steps, resolve);
      calls.push(...r.calls);
      deniedWithoutCall += r.deniedWithoutCall;
    }
    srcOut.push({
      migration,
      dispatches: mine,
      phasesRan: [...new Set(changes.map((c) => c.phase))],
    });
  }

  if (!dispatches.length)
    return {
      noData: true,
      reason: "no hub dispatch in events.jsonl (agent-start with source dispatch)",
    };
  const read = dispatches.filter((d) => d.read);
  if (!read.length)
    return {
      noData: true,
      reason: `${dispatches.length} dispatch(es), and no steps ledger could be read: their calls are unknown, not zero`,
    };

  if (notRead.length)
    notes.push(
      `${notRead.length} of ${dispatches.length} dispatch ledger(s) not read (missing or unreadable): every count below is a floor`,
    );
  if (withGaps.length)
    notes.push(
      `${withGaps.length} ledger(s) lost ${withGaps.reduce((n, g) => n + g.lost, 0)} step(s): their calls are not counted`,
    );
  if (!paths)
    notes.push(
      "the CLI registry was not loaded: commands are named by their first word, and none is called never seen",
    );
  if (olderHubSteps)
    notes.push(
      `${olderHubSteps} hub step(s) from an older log name no command: the step's own name was taken where it is one`,
    );
  notes.push(
    "a person's own calls of parity are not recorded anywhere: `people` reads `not recorded`, never 0",
  );
  notes.push(
    "the hub's direct calls outside a page-loop step (budget, plan, readiness) are not recorded either",
  );

  const keep = opts.samples === true;
  const report: ToolUsageReport = {
    noData: false,
    sources: srcOut,
    registry: { loaded: paths !== null, commands: paths?.size ?? 0 },
    dispatches: { total: dispatches.length, read: read.length, notRead, withGaps },
    phases: [...new Set(read.map((d) => d.phase))].sort(),
    tools: toolRows(calls),
    shell: {
      calls: calls.filter((c) => c.shell).length,
      unreadable: calls.filter((c) => c.shell?.unreadable).length,
      truncatedInput: calls.filter((c) => c.inputTruncated).length,
    },
    commands: commandRows(calls, hubSteps, opts.registry, told, keep),
    roles: roleRows(read, calls),
    hand: handRows(calls, paths),
    work: workRows(calls, keep),
    refusals: refusalRows(calls, deniedWithoutCall),
    failures: failureRows(calls),
    output: outputRows(calls, keep),
    ...(dispatches.some((d) => d.tools) ? { pilot: pilotRows(dispatches, calls) } : {}),
    skipped: skippedRows(read, calls, offByMigration, resolve),
    neverSeen: [],
    candidates: candidateRows(calls),
    late: lateRows(read, calls, verdicts),
    notes,
  };
  report.neverSeen = neverSeenRows(report, opts.registry, hubSteps, srcOut);
  if (report.shell.truncatedInput)
    notes.push(
      `${report.shell.truncatedInput} shell call(s) were cut in the ledger: what they ran may be read short`,
    );
  if (read.some((d) => d.expectsNow))
    notes.push(
      "dispatches from before #1081 recorded no expectation: theirs is read from today's agent file, and their brief is not known",
    );
  return report;
}

function readCalls(
  d: Dispatch,
  steps: Step[],
  resolve: (w: string[]) => string | null,
): { calls: Call[]; deniedWithoutCall: number } {
  const ends = new Map<string, Step>();
  const denied = new Map<string, Step>();
  for (const s of steps) {
    if (!s.toolUseId) continue;
    if (s.type === "tool-end") ends.set(s.toolUseId, s);
    if (s.type === "permission-denied") denied.set(s.toolUseId, s);
    // Asked of the owner: a `deny` refused it as surely as the policy did; `parked` stopped it until an answer.
    if (s.type === "permission-resolved" && (s.outcome === "deny" || s.outcome === "parked"))
      denied.set(s.toolUseId, { ...s, reason: `approval-${s.outcome}: ` });
  }
  const starts = new Set<string>();
  const out: Call[] = [];
  for (const s of steps) {
    if (s.type !== "tool-start" || !s.toolUseId) continue;
    starts.add(s.toolUseId);
    const tool = String(s.toolName ?? "unknown");
    const input = (s.input ?? {}) as Record<string, unknown>;
    const end = ends.get(s.toolUseId);
    const deny = denied.get(s.toolUseId);
    const inputTruncated = Boolean(s.truncated?.input);
    const call: Call = {
      d,
      seq: s.seq,
      tsMs: Date.parse(s.ts),
      tool,
      commands: [],
      help: [],
      viaExec: new Set(),
      outcome: deny ? "refused" : !end ? "open" : end.isError === true ? "failed" : "ok",
      refusal: deny ? refusalOf(deny) : undefined,
      outputChars: null,
      outputTruncated: false,
      durationMs: typeof end?.durationMs === "number" ? end.durationMs : null,
      inputTruncated,
      targets: [],
      text: firstLines(
        typeof input.command === "string"
          ? input.command
          : String(input.file_path ?? input.url ?? input.pattern ?? ""),
      ),
      toolUseId: s.toolUseId,
    };
    if (end && !deny) {
      const text = textOf(end.output);
      const cut = end.truncated?.output;
      call.outputChars = typeof cut === "number" ? cut : text.length;
      call.outputTruncated = typeof cut === "number";
      if (call.outcome === "failed") {
        // `Exit code 1` opens every failed command's text, and `[exec] exit 1` its summary's: a code is no cause.
        const line = text
          .split("\n")
          .find((l) => l.trim() && !/^(?:Error: )?Exit code \d+\s*$|^\[exec\] exit /.test(l));
        if (line) call.failCause = fingerprint("tool", line);
      }
    }
    if (tool === "Bash" && typeof input.command === "string") {
      const sh = readShell(input.command);
      call.shell = sh;
      for (const p of sh.parity) {
        const c = resolve(p.words) ?? "(unknown)";
        if (p.help) call.help.push(c);
        else {
          call.commands.push(c);
          if (p.viaExec) call.viaExec.add(c);
        }
      }
      call.targets = sh.targets;
      if (call.outcome === "failed") call.outcome = answerOf(call, textOf(end?.output));
    } else if (TYPED[tool]) {
      // The same command by another door: counted with it, or a told command would read as left.
      call.commands.push(TYPED[tool]);
      const said = textOf(end?.output);
      if (call.outcome === "ok" && said.startsWith("different:")) call.outcome = "differs";
      if (call.outcome === "ok" && said.startsWith("could not judge:"))
        call.outcome = "inconclusive";
    } else if (typeof input.file_path === "string") call.targets = [`file:${input.file_path}`];
    else if (typeof input.url === "string") call.targets = [`url:${input.url}`];
    // What a typed tool would not do is a refusal as the policy's is: counted as a failure it would flatter its group.
    if (/^mcp__(base|visual)__/.test(tool) && textOf(end?.output).startsWith("refused:")) {
      call.outcome = "refused";
      call.refusal ??= "tool";
      call.failCause = undefined;
    }
    out.push(call);
  }
  const withoutCall = [...denied.keys()].filter((k) => !starts.has(k)).length;
  return { calls: out, deniedWithoutCall: withoutCall };
}

/** The typed tools (`hub/agent-tools.ts`) that answer as a command does. */
const TYPED: Record<string, string> = {
  mcp__base__PROBE: "probe",
  mcp__visual__HEATMAP: "heatmap",
};

/** What a call that did not exit 0 says, when the code is a parity command's own and not of what ran around it. */
function answerOf(c: Call, text: string): Call["outcome"] {
  const code = /^(?:Error: )?Exit code (\d+)/.exec(text)?.[1];
  const ran = c.commands.filter((x) => x !== "exec");
  const own = c.shell?.programs.at(-1) === "parity" && ran.length > 0;
  if (!own || !ran.every((x) => EXIT_ANSWERS.has(x)) || BROKE.test(text)) return "failed";
  return code === "1" ? "differs" : code === "2" ? "inconclusive" : "failed";
}
/** It ran and gave its answer, "could not judge" included. */
const answered = (c: Call) => /^(ok|differs|inconclusive)$/.test(c.outcome);

/** The first three lines of a command, 240 characters at most, secrets redacted: enough to see what it did. */
function firstLines(text: string): string {
  const lines = redactSecrets(text)
    .split("\n")
    .filter((l) => l.trim());
  const head = lines.slice(0, 3).join("\n");
  const cut = head.length > 240 ? `${head.slice(0, 240)}…` : head;
  return lines.length > 3 && !cut.endsWith("…") ? `${cut}\n…` : cut;
}

const sampleOf = (c: Call): CallSample => ({
  task: c.d.id,
  agent: c.d.role,
  ...(c.d.subject ? { subject: c.d.subject } : {}),
  at: new Date(c.tsMs).toISOString(),
  text: c.text,
  ...(c.toolUseId ? { call: c.toolUseId } : {}),
  ...(c.outcome === "failed" ? { failed: true as const } : {}),
});

/**
 * The newest `SAMPLES` of `cs`, each task's newest first: six calls of the last porter would hide that the other
 * porters did the same.
 */
function newest(cs: Call[]): CallSample[] {
  const sorted = [...cs].sort((a, b) => b.tsMs - a.tsMs);
  const seen = new Set<string>();
  const first = sorted.filter((c) => !seen.has(c.d.id) && seen.add(c.d.id));
  const rest = sorted.filter((c) => !first.includes(c));
  return [...first, ...rest].slice(0, SAMPLES).map(sampleOf);
}

function workRows(calls: Call[], keep: boolean): ToolUsageReport["work"] {
  return HAND_WORK.flatMap((purpose) => {
    const cs = calls.filter((c) => c.shell?.purpose === purpose);
    if (!cs.length) return [];
    const byRole: Record<string, number> = {};
    for (const c of cs) inc(byRole, c.d.role);
    return [
      {
        purpose,
        calls: cs.length,
        dispatches: new Set(cs.map((c) => `${c.d.migration}/${c.d.id}`)).size,
        byRole,
        ...(keep ? { samples: newest(cs) } : {}),
      },
    ];
  }).sort((a, b) => b.calls - a.calls);
}

// ---- aggregates ---------------------------------------------------------------------------------

/** The parity command a call's time and output belong to: its only one, else `exec` alone, else none. */
function mainOf(c: Call): string | null {
  const inner = c.commands.filter((x) => x !== "exec");
  if (inner.length === 1) return inner[0] as string;
  if (!inner.length && c.commands.length === 1) return "exec";
  return null;
}

/** A filter ran after the parity command in the same call: part of its output was thrown away. */
function filtered(c: Call): boolean {
  const ps = c.shell?.programs ?? [];
  const at = ps.indexOf("parity");
  return at >= 0 && ps.slice(at + 1).some((p) => FILTERS.has(p));
}

function toolRows(calls: Call[]): ToolUsageReport["tools"] {
  const by = new Map<string, Omit<ToolUsageReport["tools"][number], "tool">>();
  for (const c of calls) {
    const r = by.get(c.tool) ?? { calls: 0, failed: 0, differs: 0, inconclusive: 0, refused: 0 };
    r.calls++;
    if (c.outcome !== "ok" && c.outcome !== "open") r[c.outcome]++;
    by.set(c.tool, r);
  }
  return [...by].map(([tool, r]) => ({ tool, ...r })).sort((a, b) => b.calls - a.calls);
}

function toldOf(command: string, told: ReturnType<typeof toldMap>) {
  const names = (m: Map<string, string[][]>) =>
    [...m]
      .filter(([, ws]) => ws.some((w) => w.join(" ") === command || w[0] === command))
      .map(([f]) => f)
      .sort();
  return { agents: names(told.agents), phases: names(told.phases) };
}

function commandRows(
  calls: Call[],
  hubSteps: Array<{ commands: string[]; failed: boolean }>,
  registry: RegistryEntry[] | null,
  told: ReturnType<typeof toldMap>,
  keep: boolean,
): CommandRow[] {
  const rows = new Map<
    string,
    CommandRow & {
      _d: Set<string>;
      _m: Set<string>;
      _ms: number[];
      _out: number[];
      _calls: Call[];
    }
  >();
  const row = (command: string) => {
    let r = rows.get(command);
    if (!r) {
      r = {
        command,
        calls: 0,
        help: 0,
        dispatches: 0,
        migrations: 0,
        byRole: {},
        viaExec: 0,
        failed: 0,
        differs: 0,
        inconclusive: 0,
        refused: {},
        ms: null,
        outputChars: null,
        shared: 0,
        filtered: 0,
        hub: { steps: 0, failed: 0 },
        told: toldOf(command, told),
        _calls: [],
        _d: new Set(),
        _m: new Set(),
        _ms: [],
        _out: [],
      };
      rows.set(command, r);
    }
    return r;
  };
  for (const c of calls) {
    for (const h of c.help) row(h).help++;
    const main = mainOf(c);
    for (const command of new Set(c.commands)) {
      const r = row(command);
      r.calls++;
      r._calls.push(c);
      r._d.add(`${c.d.migration}/${c.d.id}`);
      r._m.add(c.d.migration);
      inc(r.byRole, c.d.role);
      if (c.viaExec.has(command)) r.viaExec++;
      if (c.outcome === "failed" || c.outcome === "differs" || c.outcome === "inconclusive")
        r[c.outcome]++;
      if (c.outcome === "refused") inc(r.refused, c.refusal ?? "other");
      if (filtered(c)) r.filtered++;
      if (main === command) {
        if (c.durationMs !== null) r._ms.push(c.durationMs);
        if (c.outputChars !== null) r._out.push(c.outputChars);
      } else if (main === null) r.shared++;
    }
  }
  for (const s of hubSteps)
    for (const command of new Set(s.commands)) {
      const r = row(command);
      r.hub.steps++;
      if (s.failed) r.hub.failed++;
    }
  // Every command of the registry has a row: a zero is a measured zero only next to the dispatches it is over.
  for (const e of registry ?? []) if (!e.hidden) row(e.path);
  return [...rows.values()]
    .map(({ _d, _m, _ms, _out, _calls, ...r }) => ({
      ...r,
      ...(keep ? { samples: newest(_calls) } : {}),
      dispatches: _d.size,
      migrations: _m.size,
      ms: _ms.length
        ? { total: _ms.reduce((a, b) => a + b, 0), median: median(_ms), n: _ms.length }
        : null,
      outputChars: _out.length
        ? {
            total: _out.reduce((a, b) => a + b, 0),
            median: median(_out),
            max: Math.max(..._out),
            n: _out.length,
          }
        : null,
    }))
    .sort(
      (a, b) =>
        b.calls - a.calls || b.hub.steps - a.hub.steps || a.command.localeCompare(b.command),
    );
}

function roleRows(read: Dispatch[], calls: Call[]): ToolUsageReport["roles"] {
  const roles = [...new Set(read.map((d) => d.role))];
  return roles
    .map((role) => {
      const cs = calls.filter((c) => c.d.role === role);
      const commands: Record<string, number> = {};
      const hand: Partial<Record<HandKind, number>> = {};
      for (const c of cs) {
        for (const x of new Set(c.commands)) inc(commands, x);
        for (const k of c.shell?.hand ?? []) inc(hand, k);
      }
      return {
        role,
        dispatches: read.filter((d) => d.role === role).length,
        shellCalls: cs.filter((c) => c.shell).length,
        parityCalls: cs.filter((c) => c.commands.length).length,
        commands,
        hand,
      };
    })
    .sort((a, b) => b.shellCalls - a.shellCalls || a.role.localeCompare(b.role));
}

function handRows(calls: Call[], paths: Set<string> | null): ToolUsageReport["hand"] {
  const by = new Map<HandKind, { calls: number; d: Set<string>; byRole: Record<string, number> }>();
  for (const c of calls)
    for (const k of c.shell?.hand ?? []) {
      const r = by.get(k) ?? { calls: 0, d: new Set<string>(), byRole: {} };
      r.calls++;
      r.d.add(`${c.d.migration}/${c.d.id}`);
      inc(r.byRole, c.d.role);
      by.set(k, r);
    }
  return [...by]
    .map(([kind, r]) => {
      const answer = ANSWERED_BY[kind];
      return {
        kind,
        calls: r.calls,
        dispatches: r.d.size,
        byRole: r.byRole,
        ...(answer && (!paths || paths.has(answer)) ? { answeredBy: answer } : {}),
      };
    })
    .sort((a, b) => b.calls - a.calls);
}

function refusalRows(calls: Call[], withoutCall: number): ToolUsageReport["refusals"] {
  const byReason: Record<string, number> = {};
  for (const c of calls) if (c.outcome === "refused") inc(byReason, c.refusal ?? "other");
  return {
    total: calls.filter((c) => c.outcome === "refused").length,
    byReason,
    withoutCall,
  };
}

function failureRows(calls: Call[]): ToolUsageReport["failures"] {
  const failed = calls.filter((c) => c.outcome === "failed");
  const by = new Map<string, Call[]>();
  for (const c of failed) if (c.failCause) by.set(c.failCause, [...(by.get(c.failCause) ?? []), c]);
  return {
    total: failed.length,
    common: [...by]
      .filter(([, cs]) => cs.length >= COMMON_FAILURE)
      .map(([cause, cs]) => ({
        cause,
        calls: cs.length,
        dispatches: [...new Set(cs.map((c) => c.d.id))],
        programs: [
          ...new Set(
            cs.flatMap((c) =>
              c.commands.length
                ? c.commands.map((x) => `parity ${x}`)
                : (c.shell?.programs.slice(0, 1) ?? [c.tool]),
            ),
          ),
        ].slice(0, 8),
      }))
      .sort((a, b) => b.calls - a.calls),
  };
}

function sourceOf(c: Call): string {
  return c.shell ? `shell:${c.shell.purpose}` : `tool:${c.tool}`;
}

function outputRows(calls: Call[], keep: boolean): ToolUsageReport["output"] {
  const measured = calls.filter((c) => c.outputChars !== null);
  const total = measured.reduce((n, c) => n + (c.outputChars as number), 0);
  const by = new Map<string, { chars: number; calls: number; cs: Call[] }>();
  for (const c of measured) {
    const r = by.get(sourceOf(c)) ?? { chars: 0, calls: 0, cs: [] };
    r.chars += c.outputChars as number;
    r.calls++;
    r.cs.push(c);
    by.set(sourceOf(c), r);
  }
  const reads = new Map<string, { kind: "file" | "url"; reads: number; d: Set<string> }>();
  const onCard = new Map<string, Map<string, Set<string>>>();
  for (const c of calls)
    for (const t of new Set(c.targets)) {
      const r = reads.get(t) ?? {
        kind: t.startsWith("url:") ? "url" : "file",
        reads: 0,
        d: new Set<string>(),
      };
      r.reads++;
      r.d.add(`${c.d.migration}/${c.d.id}`);
      reads.set(t, r);
      if (!c.d.card) continue;
      const card = `${c.d.migration}/${c.d.card}`;
      const m = onCard.get(card) ?? new Map<string, Set<string>>();
      m.set(t, (m.get(t) ?? new Set()).add(c.d.id));
      onCard.set(card, m);
    }
  const sameCard = [...onCard].flatMap(([card, m]) => {
    const shared = [...m].filter(([, ds]) => ds.size > 1);
    if (!shared.length) return [];
    return [
      {
        card: card.split("/").slice(1).join("/"),
        targets: shared.length,
        // A page fetched by hand is what `card-pack.ts` hands over from the recording; a file, what it names.
        files: shared.filter(([t]) => !t.startsWith("url:")).length,
        pages: shared.filter(([t]) => t.startsWith("url:")).length,
        reads: shared.reduce((n, [, ds]) => n + ds.size, 0),
        dispatches: [...new Set(shared.flatMap(([, ds]) => [...ds]))],
      },
    ];
  });
  return {
    totalChars: total,
    truncated: measured.filter((c) => c.outputTruncated).length,
    bySource: [...by]
      .map(([source, { cs, ...r }]) => ({
        source,
        ...r,
        share: total ? r.chars / total : 0,
        ...(keep
          ? {
              samples: [...cs]
                .sort((a, b) => (b.outputChars as number) - (a.outputChars as number))
                .slice(0, SAMPLES)
                .map(sampleOf),
            }
          : {}),
      }))
      .sort((a, b) => b.chars - a.chars),
    largest: [...measured]
      .sort((a, b) => (b.outputChars as number) - (a.outputChars as number))
      .slice(0, TOP)
      .map((c) => ({
        migration: c.d.migration,
        dispatch: c.d.id,
        seq: c.seq,
        source: sourceOf(c),
        program: c.commands[0]
          ? `parity ${c.commands[0]}`
          : c.help[0]
            ? `parity ${c.help[0]} --help`
            : (c.shell?.programs[0] ?? c.tool),
        chars: c.outputChars as number,
      })),
    repeated: [...reads]
      .filter(([, r]) => r.reads > 2)
      .sort((a, b) => b[1].reads - a[1].reads)
      .slice(0, TOP)
      .map(([t, r]) => ({ target: hash(t), kind: r.kind, reads: r.reads, dispatches: r.d.size })),
    sameCard: sameCard.sort((a, b) => b.reads - a.reads),
  };
}

function pilotRows(all: Dispatch[], calls: Call[]): PilotRow[] {
  const by = new Map<Dispatch, Call[]>();
  for (const c of calls) if (c.d.tools) by.set(c.d, [...(by.get(c.d) ?? []), c]);
  const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : null);
  return [...new Set(all.filter((d) => d.tools).map((d) => d.role))].sort().flatMap((role) => {
    const rows = (["mcp", "shell"] as const).map((tools) => {
      const ds = all.filter((d) => d.role === role && d.tools === tools);
      // One still at work has made only part of its calls.
      const read = ds.filter((d) => d.read && d.ms !== undefined).map((d) => by.get(d) ?? []);
      const ms = ds.flatMap((d) => d.ms ?? []);
      const usd = ds.flatMap((d) => d.costUsd ?? []);
      return {
        role,
        tools,
        dispatches: ds.length,
        calls: mean(read.map((cs) => cs.length)),
        refused: mean(read.map((cs) => cs.filter((c) => c.outcome === "refused").length)),
        minutes: mean(ms.map((x) => x / 60_000)),
        costUsd: mean(usd),
        over: { calls: read.length, minutes: ms.length, cost: usd.length },
      };
    });
    const enough = rows.every((r) => Object.values(r.over).every((x) => x >= PILOT_FLOOR));
    return rows.map((r) => ({ ...r, enough }));
  });
}

function skippedRows(
  read: Dispatch[],
  calls: Call[],
  off: Map<string, Set<string>>,
  resolve: (w: string[]) => string | null,
): ToolUsageReport["skipped"] {
  const byDispatch = new Map<Dispatch, Call[]>();
  for (const c of calls) byDispatch.set(c.d, [...(byDispatch.get(c.d) ?? []), c]);
  const rows = new Map<string, ToolUsageReport["skipped"][number]>();
  for (const d of read) {
    const expected = new Set(
      (d.expects ?? [])
        .map((w) => resolve(w))
        .filter((c): c is string => c !== null && c !== "exec"),
    );
    const mine = byDispatch.get(d) ?? [];
    for (const command of expected) {
      const r = rows.get(command) ?? {
        command,
        expected: 0,
        used: 0,
        notUsed: {},
        fromAgentFileNow: 0,
      };
      rows.set(command, r);
      r.expected++;
      if (d.expectsNow) r.fromAgentFileNow++;
      const tries = mine.filter((c) => c.commands.includes(command));
      if (tries.some(answered)) {
        r.used++;
        continue;
      }
      const failedBefore = calls.some(
        (c) =>
          c.d.migration === d.migration &&
          c.d.startMs < d.startMs &&
          c.outcome === "failed" &&
          c.commands.includes(command),
      );
      const cap = CAPABILITY_OF[command.split(" ")[0] as string];
      // `parity-result.mjs` drops a leading `parity`; an event written by another hand may still carry it.
      const said = d.toolsSkipped.find(
        (s) =>
          resolve(
            String(s.tool)
              .replace(/^parity\s+/, "")
              .split(/\s+/),
          ) === command,
      );
      const reason: SkipReason = tries.some((c) => c.outcome === "refused")
        ? "refused"
        : tries.some((c) => c.outcome === "failed")
          ? "failed"
          : cap && off.get(d.migration)?.has(cap)
            ? "capability-off"
            : failedBefore
              ? "failed-before"
              : said
                ? (said.why ?? "said-no-reason")
                : "not-said";
      inc(r.notUsed, reason);
    }
  }
  return [...rows.values()].sort(
    (a, b) => b.expected - b.used - (a.expected - a.used) || a.command.localeCompare(b.command),
  );
}

function neverSeenRows(
  r: ToolUsageReport,
  registry: RegistryEntry[] | null,
  hubSteps: Array<{ commands: string[] }>,
  sources: ToolUsageReport["sources"],
): ToolUsageReport["neverSeen"] {
  if (!registry) return [];
  const over = {
    dispatches: r.dispatches.read,
    migrations: sources.length,
    phases: r.phases.length,
  };
  const enough =
    over.dispatches >= NEVER_SEEN_FLOOR.dispatches &&
    over.migrations >= NEVER_SEEN_FLOOR.migrations;
  const ran = new Set(sources.flatMap((s) => s.phasesRan));
  const used = new Set(r.commands.filter((c) => c.calls > 0).map((c) => c.command));
  const byHub = new Set(hubSteps.flatMap((s) => s.commands));
  return (
    registry
      .filter((e) => !e.hidden && !used.has(e.path) && !byHub.has(e.path))
      // A group is called through its subcommands: it is unused only when they all are.
      .filter((e) => !e.group || ![...used, ...byHub].some((u) => u.startsWith(`${e.path} `)))
      .map((e) => {
        const row = r.commands.find((c) => c.command === e.path);
        const t = row?.told ?? { agents: [], phases: [] };
        // Told only in phases none of these migrations reached: a phase that never ran is not evidence.
        // One phase file can hold several phases (`triage-fix.md`): it ran when any of its names did.
        const phaseRan = (file: string) => ran.has(file) || file.split("-").some((p) => ran.has(p));
        const phasesNeverRan = t.phases.length > 0 && !t.agents.length && !t.phases.some(phaseRan);
        return {
          command: e.path,
          agents: 0,
          hub: 0,
          people: "not recorded" as const,
          verdict: phasesNeverRan
            ? ("phases-never-ran" as const)
            : enough
              ? ("never-seen" as const)
              : ("not-enough-runs" as const),
          over,
          told: t,
        };
      })
  );
}

function candidateRows(calls: Call[]): ToolUsageReport["candidates"] {
  const byDispatch = new Map<Dispatch, Call[]>();
  for (const c of calls) byDispatch.set(c.d, [...(byDispatch.get(c.d) ?? []), c]);
  const totals = new Map<
    string,
    {
      calls: number;
      failed: number;
      refused: number;
      filtered: number;
      out: number[];
      d: Set<string>;
    }
  >();
  const pairs = new Map<string, { times: number; d: Set<string> }>();
  const after = new Map<string, { times: number; d: Set<string> }>();
  for (const [d, cs] of byDispatch) {
    const ordered = [...cs].sort((a, b) => a.seq - b.seq);
    const shells = ordered.filter((c) => c.shell);
    for (const [i, c] of shells.entries()) {
      const main = mainOf(c);
      for (const x of new Set(c.commands)) {
        const t = totals.get(x) ?? {
          calls: 0,
          failed: 0,
          refused: 0,
          filtered: 0,
          out: [],
          d: new Set<string>(),
        };
        t.calls++;
        if (c.outcome === "failed") t.failed++;
        if (c.outcome === "refused") t.refused++;
        if (filtered(c)) t.filtered++;
        if (main === x && c.outputChars !== null) t.out.push(c.outputChars);
        t.d.add(d.id);
        totals.set(x, t);
      }
      if (!main || main === "exec") continue;
      const values = new Set(
        (c.shell?.parity ?? []).flatMap((p) => p.values).filter((v) => v.length >= 4),
      );
      // The next parity call on the same target: a pair always run together is one command's work.
      const next = shells.slice(i + 1).find((n) => mainOf(n) && mainOf(n) !== "exec");
      const nextMain = next && mainOf(next);
      if (
        next &&
        nextMain &&
        nextMain !== main &&
        next.shell?.parity.some((p) => p.values.some((v) => values.has(v)))
      ) {
        const k = `${main}\n${nextMain}`;
        const p = pairs.get(k) ?? { times: 0, d: new Set<string>() };
        p.times++;
        p.d.add(d.id);
        pairs.set(k, p);
      }
      // A script of its own right after, about the same target: the command did not answer, or not well enough.
      const script = shells
        .slice(i + 1, i + 1 + SCRIPT_WINDOW)
        .find(
          (n) =>
            OWN_SCRIPT.has(n.shell?.purpose ?? "other") &&
            n.shell &&
            n.shell.code.some((code) => [...values].some((v) => code.includes(v))),
        );
      if (script) {
        const a = after.get(main) ?? { times: 0, d: new Set<string>() };
        a.times++;
        a.d.add(d.id);
        after.set(main, a);
      }
    }
  }
  const ids = (s: Set<string>) => [...s].slice(0, 10);
  return {
    joins: [...pairs]
      .map(([k, p]) => {
        const [first, next] = k.split("\n") as [string, string];
        return {
          first,
          next,
          times: p.times,
          of: totals.get(first)?.calls ?? 0,
          dispatches: ids(p.d),
        };
      })
      .filter((p) => p.times >= CANDIDATE_MIN && p.times / Math.max(1, p.of) >= JOIN_SHARE)
      .sort((a, b) => b.times - a.times),
    failing: [...totals]
      .filter(([, t]) => t.calls >= CANDIDATE_MIN && (t.failed + t.refused) / t.calls >= FAIL_SHARE)
      .map(([command, t]) => ({
        command,
        calls: t.calls,
        failed: t.failed,
        refused: t.refused,
        dispatches: ids(t.d),
      }))
      .sort((a, b) => b.failed + b.refused - (a.failed + a.refused)),
    scriptAfter: [...after]
      .filter(([, a]) => a.times >= 3)
      .map(([command, a]) => ({
        command,
        times: a.times,
        of: totals.get(command)?.calls ?? 0,
        dispatches: ids(a.d),
      }))
      .sort((a, b) => b.times - a.times),
    largeOutput: [...totals]
      .filter(
        ([, t]) =>
          t.calls >= CANDIDATE_MIN &&
          (median(t.out) >= LARGE_CHARS || t.filtered / t.calls >= FILTER_SHARE),
      )
      .map(([command, t]) => ({
        command,
        calls: t.calls,
        medianChars: median(t.out),
        filtered: t.filtered,
        dispatches: ids(t.d),
      }))
      .sort((a, b) => b.medianChars - a.medianChars),
  };
}

function lateRows(
  read: Dispatch[],
  calls: Call[],
  verdicts: Array<{ migration: string; event: MigrationEvent }>,
): ToolUsageReport["late"] {
  // First call of each command on each card.
  const first = new Map<string, Map<string, Call>>();
  for (const c of [...calls].sort((a, b) => a.tsMs - b.tsMs)) {
    if (!c.d.card || c.outcome === "refused") continue;
    const card = `${c.d.migration}/${c.d.card}`;
    for (const x of c.commands) {
      const m = first.get(x) ?? new Map<string, Call>();
      if (!m.has(card)) m.set(card, c);
      first.set(x, m);
    }
  }
  const firstBy = [...first]
    .map(([command, m]) => {
      const by = new Map<string, number>();
      for (const c of m.values()) {
        const k = `${c.d.role}\n${c.d.phase}`;
        by.set(k, (by.get(k) ?? 0) + 1);
      }
      return {
        command,
        first: [...by]
          .map(([k, cards]) => {
            const [role, phase] = k.split("\n") as [string, string];
            return { role, phase, cards };
          })
          .sort((a, b) => b.cards - a.cards),
      };
    })
    .sort((a, b) => a.command.localeCompare(b.command));

  const byId = new Map(read.map((d) => [`${d.migration}/${d.id}`, d]));
  const late = new Map<string, { cards: Set<string>; told: number; d: Set<string> }>();
  for (const { migration, event: v } of verdicts) {
    if (bare(String(v.by ?? "")) !== "qa" || v.verdict !== "changes" || !str(v.id)) continue;
    const qa = byId.get(`${migration}/${v.id}`);
    if (!qa?.card) continue;
    const ran = new Set(calls.filter((c) => c.d === qa && answered(c)).flatMap((c) => c.commands));
    const producers = read.filter(
      (d) =>
        d.migration === migration &&
        d.card === qa.card &&
        WRITERS.has(d.role) &&
        d.startMs < qa.startMs,
    );
    if (!producers.length) continue;
    for (const command of ran) {
      if (command === "exec" || command === "(unknown)") continue;
      if (calls.some((c) => producers.includes(c.d) && c.commands.includes(command))) continue;
      const l = late.get(command) ?? { cards: new Set<string>(), told: 0, d: new Set<string>() };
      if (!l.cards.has(qa.card)) {
        l.cards.add(qa.card);
        // Told: its producer was told to run it and did not; else it was available to it, untold.
        if (
          producers.some((p) =>
            (p.expects ?? []).some((w) => w.join(" ") === command || w[0] === command),
          )
        )
          l.told++;
      }
      l.d.add(qa.id);
      for (const p of producers) l.d.add(p.id);
      late.set(command, l);
    }
  }
  return {
    firstBy,
    foundLate: [...late]
      .map(([command, l]) => ({
        command,
        cards: l.cards.size,
        toldToProducer: l.told,
        dispatches: [...l.d].slice(0, 10),
      }))
      .sort((a, b) => b.cards - a.cards),
  };
}
