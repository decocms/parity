/**
 * The hub's client. Every request goes through `base()`: the app is served either at `/` (one
 * migration) or under `/m/<id>/` (several), and the same screens must work in both.
 *
 * Reads are plain GETs; the hub's only writes are `TASK_ADD`, `ANSWER_QUESTION` (through its tool
 * route) and `POST /api/shot`. `parity cockpit` adds the plan writes (`setComponentStatus`), offered
 * only when `/api/context` says `writes`.
 */
import type { AccountWeek } from "../../../parity/src/llm/week-value.ts";
import type { GoLiveList } from "./go-live-list.ts";
import type { ApprovalItem, ApprovalsView } from "../../../parity/src/hub/approvals.ts";
import type { ContractItem, ContractView } from "../../../parity/src/hub/contract.ts";
import type { QuestionWords } from "../../../parity/src/hub/question-words.ts";
import type { RunView } from "../../../parity/src/hub/run-start.ts";
import { type StreamStatus, httpBase, source } from "./api.ts";
import { mergeWords } from "./home.ts";
import { canCompare, panesApart } from "./session.ts";

export type { StreamStatus };
import type { ComponentMeasure } from "../../../parity/src/migrate/progress.ts";
import type { LostCause } from "../../../parity/src/hub/data.ts";
import type { SessionEntry, SessionsView } from "../../../parity/src/hub/sessions.ts";
import type { Unpublished } from "../../../parity/src/hub/unpublished.ts";
import type { ChatItem, SessionCall, SessionChat } from "../../../parity/src/hub/chat.ts";
import type { PageScores, WhereView } from "../../../parity/src/hub/where.ts";
import type { UsageSummary } from "../../../parity/src/llm/usage.ts";
import type { AgentsReport } from "../../../parity/src/timeline/agents.ts";
import type { Coverage, CoverageRow } from "../../../parity/src/migrate/coverage.ts";
import type { Inventory, InventoryProgress, TemplateProgress } from "../../../parity/src/migrate/inventory.ts";
import type { AppRow, AppsView } from "../../../parity/src/migrate/app-decisions.ts";
import type { CellState, ScenarioCell, ScenarioMatrix, ScenarioRunRef } from "../../../parity/src/hub/scenarios.ts";
import type { ChecklistView } from "../../../parity/src/qa/checklist.ts";
import type { LoopView } from "./loop.ts";
import type { StepsProgress } from "./step-line.ts";
import { hubFetch, pageHeaders } from "./session.ts";

export type { LostCause, Unpublished };
export type { CellState, ChecklistView, ScenarioCell, ScenarioMatrix, ScenarioRunRef };
export type { AgentsReport, ChatItem, ComponentMeasure, Coverage, CoverageRow, SessionCall, SessionChat, SessionEntry, SessionsView, UsageSummary };

/** Kept for the screens that build a URL themselves (shots, links): the http scope prefix. */
export const base = httpBase;

const get = <T>(path: string) => source().json<T>(path);

/** Shots are images the hub serves over HTTP; a host view cannot load them (no network), so it shows none. */
export const canShots = () => source().kind === "http";
/** Drawn inside an MCP host: no network, no admin token, and only the tools of `routeToTool`. */
export const inHost = () => source().kind === "mcp-bridge";

export interface HubEvent {
  ts: string;
  type: string;
  /** Line number in events.jsonl — the stream's resume cursor. Absent from sources that predate it. */
  seq?: number;
  [k: string]: unknown;
}

export interface PhaseStep {
  id: string;
  label: string;
  state: "done" | "current" | "skipped" | "upcoming";
}
export interface RoundStep {
  id: string;
  label: string;
  state: "done" | "current" | "upcoming";
}
export interface Agent {
  agent: string;
  task: string;
  page?: string;
  component?: string;
  startedAt: string;
  ageMin: number;
}
export interface RoundSummary {
  round: number;
  from: "event" | "file";
  ts?: string;
  score?: number;
  scoreDelta?: number;
  golden?: string;
  prs?: Array<{ n: number; title?: string }>;
  cardsClosed?: number;
  cardsOpened?: number;
  hunt?: { tested?: number; found?: number; filed?: number };
  decisions?: Array<{ surface: string; decision: string }>;
  deferred?: Array<{ item: string; reason: string }>;
  next?: string[];
  text?: string;
  file?: string;
  /** An optimize run's round (absent from an older hub, and in any other run). */
  optimize?: {
    cause: string | null;
    causeTitle?: string;
    pr?: number;
    status: string;
    kept: boolean;
    reason: string;
    /** `heap`: JS heap MB on each side, when memory was read (#1069). */
    pages: Array<{ at: string; before: number | null; after: number | null; heap?: { before: number | null; after: number | null } }>;
  };
}
/** Why an optimize run's rounds ended, with its numbers (src/hub/optimize.ts, `OptimizeStop`). */
export interface OptimizeStop {
  kind: string;
  reason: string;
  numbers: Record<string, number | string | null>;
}
export interface HubOverview {
  hasState: boolean;
  state: {
    phase?: string;
    stage?: string;
    round?: number;
    budget?: { fixRounds?: number; used?: number };
    currentPage?: string;
    /** Every page being worked now; absent from an older hub. */
    currentPages?: string[];
    target?: string;
    /** The source's stack id (`vtex-io`, `figma`…) and the target's id (`faststore-v4`…); absent from an older hub. */
    stack?: string;
    platform?: string;
    pagesClosed?: number;
  } | null;
  runState: {
    status: "running" | "waiting" | "paused" | "stopped" | "no-events";
    lastEventAt: string | null;
    ageMin: number | null;
    reason: string | null;
    waitingFor?: { agent: string; task: string; ageMin: number };
    /** Halts still open, newest facts only (PR #679). */
    halts?: Array<{ reason: string; sinceMin: number; sentence: string; resetAt?: string }>;
  };
  scores: Array<{ ts: string; page?: string; score?: number; trend?: string }>;
  verdict: { status?: string; score?: number } | null;
  /**
   * The one score every surface shows (#816): the declared closing run, else the newest full run
   * against prod with a caveat. Absent from an older server, which only had the score events.
   */
  scoreOfRecord?: ScoreOfRecord;
  agents: Agent[];
  /** Starts whose session ended: counted, never listed as running. */
  lostAgents: number;
  /** Each lost agent with the halt that explains it, when the log has one (absent on an older hub). */
  lost?: Array<{ agent: string; task: string; card?: string; component?: string; halt?: LostCause }>;
  /** Worktrees holding commits no remote has or uncommitted changes (absent on an older hub). */
  unpublished?: Unpublished[];
  /** `findings`: open queue cards by severity; null when no card was ever filed (not "zero"). */
  counts: { queue: number; findings?: Record<string, number> | null; deferred?: number; openQuestions: number; tasks: Record<string, number> };
  phases: PhaseStep[];
  round: { steps: RoundStep[]; current: string } | null;
  stepSince: string | null;
  summaries: RoundSummary[];
  /** Absent while an optimize run's rounds go on, in any other run, and from an older hub. */
  optimizeStop?: OptimizeStop;
  loop: LoopView | null;
  /** Where the migration is, in the server's words (`hub/where.ts`); absent from an older hub. */
  where?: WhereView;
  components: ComponentMeasure | null;
  siteIndex: SiteIndexSummary | null;
  /**
   * Counts only (#770); the rows are `GET /api/coverage`. `inconclusive` = no inventory at all, or no run report read, which
   * must read as "nothing compared", never as 0% or 100%. `score` is null when the verdict was.
   */
  coverage?: {
    inconclusive: boolean;
    runs: number;
    pages: { total: number; covered: number; partial: number; unseen: number; waived?: number };
    routes: { total: number; covered: number; partial: number; unseen: number } | null;
    score: number | null;
    /** The run `score` came from (#816); absent from an older server. */
    scoreRun?: string | null;
  };
  /** The newest owner request to raise the round budget: applied at once; `requested` is one an older hub only recorded. */
  budgetRequest?: { fixRounds: number; ts: string; status: "requested" | "applied" } | null;
}
export interface ReadinessItem {
  id: string;
  label: string;
  status: "pass" | "fail" | "unknown";
  detail: string;
  evidence?: string;
  link?: string;
  /** Stable name of `detail` when it names a command or a file (`readiness-parts.ts`); the screen words it by this. */
  code?: string;
}
/** An item the capability registry or the QA profile (or `--site content`) turned off. Never in `items`, never a pass. */
export interface ExcludedItem {
  id: string;
  label: string;
  reason: string;
}
export interface Readiness {
  ready: boolean;
  checkedAt: string;
  items: ReadinessItem[];
  /** Turned off by the capability registry or the QA profile: never judged, never a pass. Absent = none. */
  excluded?: ExcludedItem[];
  /** Standalone QA only: the profile it was judged under, where runs were read, and what went wrong reading `qa.json`. */
  standalone?: { profile: string; site?: string; output: string; alsoFound?: string; error?: string };
  /** A migration's go-live list (cutover items with who and proof), shown apart from the scores. */
  goLiveList?: GoLiveList;
}
export interface SiteIndexSummary {
  scanned: number;
  total: number;
  located: number;
  unseen: number;
  /** Nothing to look for (no section key or selector): neither seen nor unseen. */
  unlocatable?: number;
  running: boolean;
  complete: boolean;
  bounded: boolean;
  unreadable: number;
  etaMin: number | null;
  legacyCandidates: string[];
  singlePage: string[];
}

export interface Progress {
  components: {
    total: number;
    byStatus: Record<string, number>;
    settled: string[];
    accepted: { asIs: string[]; upgrade: string[] };
    settledByStatus: { done: string[]; skipped: string[]; vanished: string[] };
    remaining: Array<{ name: string; status: string }>;
    measure: ComponentMeasure;
  };
  pages: { total: number; byStatus: Record<string, number> };
}
/** Where two loads of production in the recording differed (`src/migrate/prod-varies.ts`). */
export interface PageVaries {
  state: "steady" | "varies" | "unsteady" | "unchecked";
  regions: number;
}
export interface PlanOverview {
  source: { prodUrl: string | null };
  target: { name: string | null };
  progress: Progress | null;
  /** `status` is the page-level gate; `measure` is the component ruler on that page. */
  /** `varies`: production's own variation on the page (#908); absent from a hub older than it. */
  pages: Array<{ path: string; kind: string; status: string; measure: ComponentMeasure; varies?: PageVaries }>;
  components: Array<{ name: string; scope: string; status: string; verified: "pass" | "fail" | "inconclusive" | null; verifiedAt: string | null; inUse: boolean }>;
}
export interface LibComponent {
  name: string;
  scope: string;
  status: string | null;
  disposition: string;
  liveType: string | null;
  selector: string | null;
  pages: string[];
  verdict: string | null;
  verifiedAt: string | null;
  /** `false`: the verdict is a QA's word on a pull request. Absent from a hub older than it, with the two below. */
  measured?: boolean;
  diffPct?: number | null;
  verdictNote?: string | null;
  inUse: boolean;
  reach: number | null;
}
export interface OwnerTask {
  id: string;
  ts: string;
  text: string;
  via?: string;
  status: string;
  round?: number;
  reason?: string;
  pr?: number;
  agent?: string;
  component?: string;
  page?: string;
  selector?: string;
  side?: string;
  viewport?: string;
  screenshot?: string;
}
export interface Question {
  id: string;
  status?: string;
  question?: string;
  options?: string[];
  applied?: string;
  blocks?: string;
  /** What the client wrote, when the question is about their note. Shown as theirs (`ClientNote`), never as parity's text. */
  untrusted_client_note?: string;
  /** Names the content on screen: sent back with the answer, which is refused when the question changed since. */
  revision?: string;
  kind?: string;
  phase?: string;
  /** How the hub says it (`hub/question-words.ts`), attached by `QUESTIONS`. An older hub's have none. */
  words?: QuestionWords;
}

/** `GET /api/approvals` (packages/parity/src/hub/approvals.ts). */
export type { ApprovalItem, ApprovalsView };
export const loadApprovals = () => get<ApprovalsView>("/api/approvals");

/**
 * `writes`: served as `parity cockpit` (loopback), so the plan-decision controls are live. Absent or
 * false on the hub and inside an MCP host (HUB_CONTEXT never sets it): no write control renders there.
 * `legacy`: the path of the pre-React cockpit page, when this server has it.
 */
export interface HubContext {
  prodUrl: string | null;
  candUrl: string | null;
  hasPlan: boolean;
  writes?: boolean;
  legacy?: string;
}
export const loadContext = () => get<HubContext>("/api/context");
let contextP: Promise<HubContext | null> | null = null;
/** Read once per page: the capability does not change while the server runs. */
export const contextOnce = () => (contextP ??= loadContext());

/**
 * Set a component's status (and, for as-is / upgrade, the reason) through the cockpit's
 * `POST /api/plan/component` — the same function as `parity plan set-status`. Only `parity cockpit`
 * mounts the route; callers render the control only when `contextOnce()` says `writes`.
 */
export async function setComponentStatus(name: string, status: string, note?: string): Promise<{ ok: true } | { error: string }> {
  if (source().kind !== "http") return { error: "plan writes happen in the local cockpit, not inside a host" };
  try {
    const r = await hubFetch(`${base()}/api/plan/component`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name, status, ...(note ? { note } : {}) }),
    });
    if (r.ok) return { ok: true };
    const b = await r.json().catch(() => null);
    return { error: b?.error ?? `HTTP ${r.status}` };
  } catch (err) {
    return { error: (err as Error).message };
  }
}
/** `GET /api/coverage`: the ledger with its rows (src/migrate/coverage.ts). */
export const loadCoverage = () => get<Coverage>("/api/coverage");
export const loadScenarios = (run?: string) =>
  get<ScenarioMatrix>(`/api/scenarios${run ? `?run=${encodeURIComponent(run)}` : ""}`);
export const loadChecklist = () => get<ChecklistView>("/api/qa/checklist");
export const checklistEvidenceUrl = (file: string) => `${base()}/api/qa/checklist/evidence?file=${encodeURIComponent(file)}`;

/** A file the person attached, as the record route takes it. */
export async function fileToEvidence(f: File): Promise<{ name: string; data: string }> {
  const buf = new Uint8Array(await f.arrayBuffer());
  let bin = "";
  for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
  return { name: f.name, data: btoa(bin) };
}

/** Record a QA checklist verdict (cockpit only: `POST /api/qa/checklist/record`). */
export async function recordChecklistItem(body: { id: string; status: string; note?: string; evidence?: Array<{ name: string; data: string; side?: string }> }): Promise<{ ok: true } | { error: string }> {
  if (source().kind !== "http") return { error: "a checklist é registrada no cockpit local" };
  try {
    const r = await hubFetch(`${base()}/api/qa/checklist/record`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    if (r.ok) return { ok: true };
    const b = await r.json().catch(() => null);
    return { error: b?.error ?? `HTTP ${r.status}` };
  } catch (err) {
    return { error: (err as Error).message };
  }
}
/** A scenario capture's screenshot, by the run and the file name the matrix gave. */
export const scenarioShotUrl = (run: string, file: string) =>
  `${base()}/api/scenarios/shot?run=${encodeURIComponent(run)}&file=${encodeURIComponent(file)}`;

/** Owner waiver of an uncovered page (`POST /api/coverage/waive`, cockpit only): same function as `parity coverage waive`. */
export async function waiveCoveragePage(path: string, reason: string): Promise<{ ok: true } | { error: string }> {
  if (source().kind !== "http") return { error: "waivers happen in the local cockpit, not inside a host" };
  try {
    const r = await hubFetch(`${base()}/api/coverage/waive`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path, reason }),
    });
    if (r.ok) return { ok: true };
    const b = await r.json().catch(() => null);
    return { error: b?.error ?? `HTTP ${r.status}` };
  } catch (err) {
    return { error: (err as Error).message };
  }
}
/** The owner's decision on one app (`POST /api/inventory/app`): the local cockpit takes it as is, the hub with the admin token. */
export async function decideApp(app: string, decision: string, reason: string, admin = ""): Promise<{ ok: true } | { error: string }> {
  if (source().kind !== "http") return { error: "decisions happen in the local cockpit, not inside a host" };
  try {
    const r = await hubFetch(`${base()}/api/inventory/app`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(admin && admin !== "session" ? { "x-parity-admin": admin } : {}) },
      body: JSON.stringify({ app, decision, reason }),
    });
    if (r.ok) return { ok: true };
    const b = await r.json().catch(() => null);
    return { error: b?.error ?? `HTTP ${r.status}` };
  } catch (err) {
    return { error: (err as Error).message };
  }
}
/** A candidate preview the hub found running (or just stopped); see src/hub/previews.ts. */
export interface Preview {
  id: string;
  label: string;
  url: string;
  up: boolean;
  worktree?: string;
  pr?: number;
  /** It serves the migration's branch: every page that was ported. */
  site?: boolean;
}
/** Re-scanned by the hub on every call; null in a host that has no such route. */
export const loadPreviews = () => get<{ prodUrl: string | null; previews: Preview[] }>("/api/previews");
/** The preview a person most likely means: main when it is up, else the newest PR preview. */
export const defaultPreview = (list: Preview[]): Preview | undefined => list.find((p) => p.up && p.id === "main") ?? list.find((p) => p.up && p.site) ?? list.find((p) => p.up);
/**
 * A site through the hub's scoped, authenticated proxy (works from a phone), in a pane or in a tab. Signed in, the
 * hub answers with the pane's address on the compared sites' own origin; with none, the site's own address is all there is.
 */
export const siteLink = (url: string, mobile = false) =>
  canCompare() ? `${base()}${panesApart() ? "/api/pane" : "/proxy"}?url=${encodeURIComponent(url)}${mobile ? "&viewport=mobile" : ""}` : url;
/** The origin this migration's panes are on, or its pattern (lib/pane.ts), signed in. */
export const loadPaneOrigin = async () => (await get<{ origin?: string }>("/api/pane"))?.origin ?? null;

/** What each running setup step does now; the hub answers from a few small files, so it is polled. */
export const loadStepProgress = () => get<StepsProgress>("/api/step-progress");
export const loadHub = () => get<HubOverview>("/api/hub");
/**
 * Whether a failed tool call was the hub saying no, from the text a host passes on: MCP clients put the HTTP
 * status and the hub's body in it, and a tool names the migration this session cannot see. "Studio did not
 * answer" (`unreachable`, a 503) and any wording not known here are failures, not refusals.
 */
export const isRefusal = (error: string): boolean =>
  /\bunauthori[sz]ed\b|\bforbidden\b|\b(?:HTTP|status|code)\b\D{0,12}\b(?:401|403|409)\b|\bcode\W{1,8}(?:none|ended|not-member|org-changed|role|origin)\b|^no migration "/i.test(error) ||
  // A host may pass on only the body's `error`: the hub's words (hub-sign-in.ts DENIED_TEXT; hub.ts for the 409 and the role).
  /entre com o Studio|sua sessão terminou|não faz parte de uma organização|aberta em outra organização|só administradores/.test(error);
/** The overview for the MCP App's polling. Null = this read failed, which says nothing about the ones before it. */
export async function pollHub(): Promise<HubOverview | "refused" | null> {
  const r = await tool<HubOverview>("RUN_OVERVIEW");
  return "error" in r ? (isRefusal(r.error) ? "refused" : null) : r;
}
export const loadPlanOverview = () => get<PlanOverview>("/api/overview");
/** This one, the tasks and the questions: null = the read failed, never an empty list. */
export const loadComponents = () => get<LibComponent[]>("/api/components");
/** `GET /api/time` (src/timeline/time.ts). Only the fields the panel reads. */
export type HaltReason = "usage-limit" | "auth" | "machine-down" | "waiting-owner" | "ci" | "crash" | "stuck" | "unknown";
export type TimeReport =
  | { noData: true; reason: string }
  | {
      noData: false;
      window: { from: number; to: number };
      wallMs: number;
      activeMs: number;
      haltMs: { totalMs: number; byReason: Partial<Record<HaltReason, number>> };
      halts: Array<{ from: number; to: number; ms: number; reason: HaltReason }>;
      rounds: Array<{ round: number; from: number; wallMs: number; activeMs: number; haltMs: { totalMs: number } }>;
      notes: string[];
    };
export const loadTime = () => get<TimeReport>("/api/time");

/** One call behind a line of the tools panel (`CallSample` in src/timeline/tool-usage.ts): opens in Sessões. */
export interface ToolSample { task: string; agent: string; subject?: string; at: string; text: string; call?: string; failed?: true }
/** `GET /api/tools` (src/timeline/tool-usage.ts): counts, and the newest calls behind each line. Only the fields the panel reads. */
export type ToolsReport =
  | { noData: true; reason: string }
  | {
      noData: false;
      dispatches: { total: number; read: number };
      shell: { calls: number };
      commands: Array<{ command: string; calls: number; failed: number; /** Absent from an older hub, which counts both as failed. */ differs?: number; inconclusive?: number; refused: Record<string, number>; byRole: Record<string, number>; hub: { steps: number }; samples?: ToolSample[] }>;
      hand: Array<{ kind: string; calls: number; dispatches: number; answeredBy?: string }>;
      /** Absent from a hub older than the split by what a call did. */
      work?: Array<{ purpose: string; calls: number; dispatches: number; byRole: Record<string, number>; samples?: ToolSample[] }>;
      output: { totalChars: number; bySource: Array<{ source: string; chars: number; calls?: number; share: number; samples?: ToolSample[] }> };
      /** The pilot of the typed tools: figures per dispatch, null = not measured. Absent = no dispatch was in it. */
      pilot?: Array<{ role: string; tools: "mcp" | "shell"; dispatches: number; calls: number | null; refused: number | null; minutes: number | null; costUsd: number | null; enough: boolean }>;
      skipped: Array<{ command: string; expected: number; used: number; notUsed: Record<string, number> }>;
      neverSeen: Array<{ command: string; verdict: "never-seen" | "not-enough-runs" | "phases-never-ran"; over: { dispatches: number; migrations: number; phases: number } }>;
      candidates: { joins: unknown[]; failing: unknown[]; scriptAfter: unknown[]; largeOutput: unknown[] };
      late: { foundLate: Array<{ command: string; cards: number }> };
      notes: string[];
    };
export const loadTools = () => get<ToolsReport>("/api/tools");

/** `GET /api/inventory` (#1066): `inventory: null` = never run; `progress.measured: false` = not measured. */
export type { Inventory, InventoryProgress, TemplateProgress };
/** `apps` (#1067): absent from a hub older than the apps; `state: "not-read"` is never "no apps". */
export type { AppRow, AppsView };
export const loadInventory = () => get<{ inventory: Inventory | null; progress: InventoryProgress; apps?: AppsView }>("/api/inventory");

/**
 * `GET /api/cost?by=worker` (#1072), only the fields the first screen reads. A hub without the route answers nothing, and
 * the panel is not drawn. `totalUsd` null = some part is unknown: `knownUsd` is then a floor, never the total.
 * `workerWait` absent = no joined worker here (or an older hub); null = not recorded, never zero.
 */
type CostPart = { machine: { seconds: number; price: string }; workerWait?: { seconds: number } | null };
export type CostRead =
  | { noData: true; reason: string }
  | { noData: false; total: CostPart & { model: { calls: number; unpriced: number }; totalUsd: number | null; knownUsd: number }; rows?: Array<CostPart & { key: string }> };
export const loadCost = () => get<CostRead>("/api/cost?by=worker");

export type Estimate =
  | { status: "none"; reason: string; timedRuns: number }
  | { status: "done" }
  | { status: "range"; lowMs: number; highMs: number; slots: number; batches: number; timedRuns: number; pooled: string[] };
export interface PageAttainment {
  path: string;
  /** `null` = never measured (or the newest measurement did not finish). */
  score: number | null;
  /** Its groups in words, from the server; absent from an older hub. */
  said?: string;
  runId: string | null;
  atTarget: boolean;
  /** Measured against the recording of the store that was replaced since: not measured against the one in use yet. */
  beforeRecording?: true;
}
export interface Attainment {
  target: number;
  pages: PageAttainment[];
  /** The newest run that compared EVERY page, and how many are at target in it; `runId: null` = no run did. */
  together: { runId: string | null; atTarget: number; total: number };
  complete: { atTarget: number; total: number; measured: number; pct: number };
  done: boolean;
}
export interface MilestoneView {
  id: string;
  name: string;
  pages: string[];
  missing: string[];
  flows: string[];
  /** Score every page must reach together. Absent: the milestone has no score gate. */
  target?: number;
  attainment?: Attainment;
  /** `target` was written but is not a number from 0 to 100: shown, never a silently dropped gate. */
  targetInvalid?: boolean;
  measure: { components: ComponentMeasure; flows: { passing: number; total: number; pct: number | null } } | null;
  openCards: number;
  /** `excluded`: items the capability registry or the QA profile turned off (not in `total`, never a pass). */
  readiness: { ready: boolean; pass: number; fail: number; unknown: number; total: number; excluded?: number };
  estimate: Estimate;
}
export interface Capacity {
  slots: number;
  limitedBy: "memory" | "cpu" | "swap" | "disk" | "max" | "unknown";
  unknown: string[];
  advice?: string;
  /** What `parity capacity` measured (`null` = unreadable). Absent from a hub that predates the machine chips. */
  inputs?: MachineInputs;
  /** The per-resource terms `decideCapacity` judged by; `swapCap` is null unless swap is high AND RAM short. */
  terms?: { memSlots: number; cpuSlots: number; swapCap: number | null; diskSlots: number };
  params?: { reserveGB: number; perAgentGB: number; reserveDiskGB: number; perAgentDiskGB: number; swapThreshold: number; maxParallel: number; reserveCores?: number };
  /** Its mode, its ceiling, and the rule that holds it. This and the two below: absent from an older hub. */
  limits?: MachineLimits;
  /** Agents it runs now. */
  running?: number;
  /** The computers that joined beside this one, with any that stopped answering (`silent`). */
  others?: OtherMachine[];
}
export type MachineMode = "shared" | "dedicated";
export interface MachineLimits {
  mode: MachineMode;
  setBy: "person" | "default";
  max: number;
  rule: "manual" | "budget" | "local" | "machine";
}
/** A joined computer: its capacity once it said one, else only its name. `machine`: its credential's id. */
export interface OtherMachine extends Partial<Omit<Capacity, "others">> {
  machine: string;
  name: string;
  silent?: true;
  seenAt: string;
  leaving?: "after" | "now" | null;
  limitedUntil?: string;
  commandsOnly?: true;
  /** What it said it lacks for this migration's tasks (`JoinedView.lacks`): the hub sends it none that need it. */
  lacks?: { packageManager?: string; sandbox?: true };
}
export interface MachineInputs {
  cores: number | null;
  load1: number | null;
  availableGB: number | null;
  swapUsedGB: number | null;
  swapTotalGB: number | null;
  freeDiskGB: number | null;
  totalGB?: number | null;
}
export interface MilestonesReport {
  source: string;
  hasPlan: boolean;
  active: string | null;
  capacity: Capacity;
  milestones: MilestoneView[];
}
export const loadMilestones = () => get<MilestonesReport>("/api/milestones");
export type SettingKey = "notifyUrl" | "publicUrl" | "prodUrl" | "candUrl" | "adminToken" | "token" | "chatUrl" | "chatRoom" | "chatBotId" | "chatBotToken" | "chatSigningSecret" | "machinePrices" | "machineModes";
export interface SettingView {
  key: SettingKey;
  secret: boolean;
  set: boolean;
  source: "flag" | "env" | "file" | null;
  /** Given by the process (flag/env): read-only here. */
  locked: boolean;
  /** Only for a key that is not a secret. */
  value?: string;
}
export interface SettingsView {
  persisted: boolean;
  adminConfigured: boolean;
  canWrite: boolean;
  keys: SettingView[];
  /** Only when the request carried an admin token: whether the hub accepts it. */
  admin?: boolean;
  /** An older hub has no `chat`, or no `lastCheck`: both read as "never checked", never as connected. */
  chat?: {
    configured: boolean;
    /** The room's last final refusal (a 4xx), in words. */
    error: { status: number; at: number; words: string } | null;
    /** The last "Testar", null = never. */
    lastCheck?: { ok: boolean; status: number; at: number; words: string } | null;
    /** The last correctly signed delivery from deco.chat, null = none yet. */
    lastInboundAt?: number | null;
    /** One room for the whole hub, and several organizations in it: the bot says nothing at all. */
    off?: boolean;
  };
  /** Operators only: migrations with no `orgId`, which nobody can open. */
  unowned?: string[];
}
/** The hub's settings; secrets come back as `{set, source}`, never as a value. Scoped inside a migration, which the server answers too. */
export const loadSettings = () => get<SettingsView>("/api/hub-settings");

/** Asks the hub whether `admin` is its admin token, before the tab remembers it. null = the hub could not be reached (never "yes"). */
export async function checkAdmin(admin: string): Promise<boolean | null> {
  try {
    const r = await hubFetch("/api/hub-settings", { headers: { "x-parity-admin": admin } });
    if (!r.ok) return null;
    return ((await r.json().catch(() => ({}))) as SettingsView).admin === true;
  } catch {
    return null;
  }
}

/** A write needs the admin token. The error text comes from the server and never carries a submitted value. */
export async function saveSettings(admin: string, patch: { set?: Partial<Record<SettingKey, string>>; clear?: SettingKey[] }): Promise<{ view: SettingsView } | { error: string }> {
  try {
    const r = await hubFetch("/api/hub-settings", { method: "PUT", headers: { "content-type": "application/json", "x-parity-admin": admin }, body: JSON.stringify(patch) });
    const j = (await r.json().catch(() => ({}))) as SettingsView & { error?: string };
    return r.ok ? { view: j } : { error: j.error ?? `HTTP ${r.status}` };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

export async function testNotify(admin: string): Promise<{ ok: true } | { error: string }> {
  try {
    const r = await hubFetch("/api/hub-settings/test-notify", { method: "POST", headers: { "x-parity-admin": admin } });
    const j = (await r.json().catch(() => ({}))) as { error?: string };
    return r.ok ? { ok: true } : { error: j.error ?? `HTTP ${r.status}` };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

export async function testChat(admin: string): Promise<{ ok: true } | { error: string }> {
  try {
    const r = await hubFetch("/api/hub-settings/test-chat", { method: "POST", headers: { "x-parity-admin": admin } });
    const j = (await r.json().catch(() => ({}))) as { error?: string };
    return r.ok ? { ok: true } : { error: j.error ?? `HTTP ${r.status}` };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

/** The pasted room link; the hub derives the address and the room id from it and answers with what it understood. */
export async function saveChatRoom(admin: string, link: string): Promise<{ view: SettingsView; room: string } | { error: string }> {
  try {
    const r = await hubFetch("/api/hub-settings/chat-room", { method: "PUT", headers: { "content-type": "application/json", "x-parity-admin": admin }, body: JSON.stringify({ link }) });
    const j = (await r.json().catch(() => ({}))) as SettingsView & { error?: string; room?: string };
    return r.ok && j.room ? { view: j, room: j.room } : { error: j.error ?? `HTTP ${r.status}` };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

export interface ChatMigrationView {
  id: string;
  name: string;
  mention: string[];
  thread: boolean;
}
export const loadChatMigrations = () => get<{ migrations: ChatMigrationView[] }>("/api/hub-chat");
export async function saveChatMention(admin: string, id: string, mention: string[]): Promise<{ mention: string[] } | { error: string }> {
  try {
    const r = await hubFetch(`/api/hub-chat/${encodeURIComponent(id)}`, { method: "PUT", headers: { "content-type": "application/json", "x-parity-admin": admin }, body: JSON.stringify({ mention }) });
    const j = (await r.json().catch(() => ({}))) as { mention?: string[]; error?: string };
    return r.ok ? { mention: j.mention ?? mention } : { error: j.error ?? `HTTP ${r.status}` };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

/** This machine: how many agents it can run at once. Unscoped in the wizard, scoped in a migration. */
export const loadCapacity = () => get<Capacity>("/api/capacity");

export const loadReadiness = () => get<Readiness>("/api/readiness");

/** Owner-only: the admin token (the one that launches) rides in a header a cross-site page cannot send. */
export async function raiseBudget(admin: string, fixRounds: number, reason: string): Promise<{ ok: true } | { error: string }> {
  try {
    const r = await hubFetch(`${base()}/api/budget`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-parity-admin": admin },
      body: JSON.stringify({ fixRounds, reason }),
    });
    const j = await r.json().catch(() => ({}));
    return r.ok ? { ok: true } : { error: j?.error ?? `HTTP ${r.status}` };
  } catch (e) {
    return { error: (e as Error).message };
  }
}
/** Null = the log could not be read, which is not "nothing happened". */
export const loadEvents = () => get<HubEvent[]>("/api/events");

/** Where a poller stands in the event log (NEW_SINCE in packages/parity/src/hub/tools.ts). */
export interface EventCursor {
  next: number;
  mark: string | null;
}
/**
 * Everything after `cursor`; with none, the backfill. `replace`: these items take the place of what the
 * caller holds. Null = it could not be read, which is not "nothing new": keep the cursor and try again.
 */
export async function loadNewEvents(cursor?: EventCursor): Promise<{ items: HubEvent[]; cursor: EventCursor; replace: boolean } | null> {
  let at = cursor;
  let replace = !cursor;
  let items: HubEvent[] = [];
  for (;;) {
    const r = await tool<EventCursor & { items: HubEvent[]; reset: boolean; more: boolean }>("NEW_SINCE", at ? { since: at.next, ...(at.mark ? { mark: at.mark } : {}) } : {});
    if ("error" in r) return null;
    if (r.reset) {
      replace = true;
      items = [];
    }
    items.push(...r.items);
    at = { next: r.next, mark: r.mark };
    if (!r.more) return { items, cursor: at, replace };
  }
}
export const loadRoundText = (name: string) => source().text(`/api/rounds/${encodeURIComponent(name)}`);

/** Live events: SSE over http; a no-op in a host, where the app polls instead. */
export const subscribeEvents = (onEvent: (e: HubEvent) => void, since?: number, onStatus?: (s: StreamStatus) => void): (() => void) =>
  source().subscribe(onEvent, since, onStatus);

export const loadSessions = () => get<SessionsView>("/api/sessions");
/** The newest page. */
export const loadChat = (key: string) => get<SessionChat>(`/api/sessions/chat?${new URLSearchParams({ key })}`);
/**
 * The page before `before` (a page's `older`). "moved": the cursor is of another transcript (the session went on
 * in a new file), so asking again cannot work. The tool on both sides: its error says which failure it was.
 */
export async function loadOlderChat(key: string, before: string): Promise<SessionChat | "moved" | null> {
  const r = await tool<SessionChat>("SESSION_CHAT", { key, before });
  if ("error" in r) return r.error.includes("not a cursor") ? "moved" : null;
  return r;
}
/** One tool call's whole input and output. */
export const loadCall = (key: string, call: string) => get<SessionCall>(`/api/sessions/chat?${new URLSearchParams({ key, call })}`);

export const loadUsage = () => get<UsageSummary>("/api/usage");
export const loadAgents = () => get<AgentsReport>("/api/agents");

/** The highest `seq` in a backfill — where the live stream should resume. */
export const lastSeq = (events: HubEvent[]): number => events.reduce((m, e) => (typeof e.seq === "number" && e.seq > m ? e.seq : m), 0);

/** Call a hub tool; the parsed JSON on success, `{error}` otherwise. */
export async function tool<T = unknown>(name: string, args: Record<string, unknown> = {}): Promise<T | { error: string }> {
  const r = await source().call(name, args);
  if (r.isError) return { error: r.text || "failed" };
  try {
    return JSON.parse(r.text) as T;
  } catch (err) {
    return { error: (err as Error).message };
  }
}

export const loadTasks = async () => {
  const r = await tool<OwnerTask[]>("TASK_LIST");
  return Array.isArray(r) ? r : null;
};
export const loadQuestions = async () => {
  const r = await tool<Question[] | { questions?: Question[] }>("QUESTIONS");
  const list = Array.isArray(r) ? r : "questions" in (r as object) ? (r as { questions?: Question[] }).questions : null;
  return list ?? null;
};

export interface TaskInput {
  text: string;
  kind?: "comment" | "message";
  /** `kind: "message"`: the session key, or `orchestrator`. */
  to?: string;
  component?: string;
  page?: string;
  selector?: string;
  side?: "prod" | "cand";
  viewport?: string;
  screenshot?: string;
}
export const addTask = (t: TaskInput) => tool<{ ok: boolean; id: string; wake?: string }>("TASK_ADD", { ...t });

export async function takeShot(body: {
  prod: { url: string; selector?: string };
  cand: { url: string; selector?: string };
  viewport: string;
}): Promise<{ screenshot: string } | { error: string }> {
  if (!canShots()) return { error: "screenshots are taken in the browser hub, not inside a host" };
  try {
    const r = await hubFetch(`${base()}/api/shot`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    const b = await r.json();
    return r.ok ? b : { error: b?.error ?? `HTTP ${r.status}` };
  } catch (err) {
    return { error: (err as Error).message };
  }
}

export const shotUrl = (path: string) => (canShots() ? `${base()}/${path}` : "");

/** `3m`, `2h 10m`, `4d` — how long ago / how long it has been going. */
export function ago(iso: string | null | undefined, now = Date.now()): string {
  if (!iso) return "—";
  const m = Math.max(0, Math.round((now - Date.parse(iso)) / 60000));
  if (m < 1) return "just now";
  if (m < 60) return `${m}m`;
  if (m < 1440) return `${Math.floor(m / 60)}h ${m % 60}m`;
  return `${Math.floor(m / 1440)}d`;
}

/** One card of the home grid (`GET /api/migrations`, never scoped). */
export type ScoreOfRecord =
  | { measured: true; score: number | null; status?: string; runId: string; path: string; declared: boolean; caveat?: string; reported?: ReportedScore }
  | { measured: false; reason: string; reported?: ReportedScore };

/** A round-summary's own score when it named no run: the orchestrator's word, shown beside the measured one. */
export interface ReportedScore { round?: number; score: number; adjusted?: number }

export interface MigrationCard {
  id: string;
  name: string;
  kind: "local" | "remote";
  /** Set by the server on a migration the config archived, only when the list was asked for them. */
  archived?: boolean;
  reachable: boolean;
  site: string | null;
  state: { phase?: string; round?: number; budget?: { fixRounds?: number; used?: number } } | null;
  runState: HubOverview["runState"] | null;
  /** The hub's own run loop, on a migration of this machine it ever ran (`RunView.state`); absent otherwise. */
  run?: RunView["state"];
  scores: Array<{ score?: number }>;
  scoreOfRecord?: ScoreOfRecord;
  /** The pages with a score, the ones in hand first; absent from an older hub. */
  pageScores?: PageScores[];
  phases: PhaseStep[];
  counts: { openQuestions?: number; tasks?: Record<string, number> } | null;
  agents: number;
}

export const loadMigrations = (withArchived = false) => get<MigrationCard[]>(withArchived ? "/api/migrations?archived=1" : "/api/migrations");
/** How many migrations the config keeps off the list; null from a hub that predates archiving. */
export const loadArchivedCount = async () => (await get<{ count: number }>("/api/migrations/archived"))?.count ?? null;

/** Owner tasks the run has not finished with: what "waiting on the owner's side" means on a card. */
export const pendingTasks = (tasks: Record<string, number> | undefined): number =>
  Object.entries(tasks ?? {}).reduce((n, [k, v]) => (k === "done" || k === "dropped" ? n : n + v), 0);

// ── The new-migration wizard (unscoped routes) ──────────────────────────────────────────────────
export interface SiteEntry {
  provider: "fleet" | "web";
  site?: string;
  brand?: string;
  host?: string;
  org?: string;
  guess?: boolean;
  title?: string;
}
export interface Detection {
  prodUrl: string;
  platform: string;
  commerce: string;
  vtexAccount?: string;
  decoSite?: string;
  checkout: string;
  login: string;
  sitemap: { present: boolean; url?: string; childSitemaps?: number; sampled?: number };
  evidence: Record<string, string[]>;
  suggestedKind: string;
  suggestedSource?: string;
  suggestedTarget?: string;
  alternativeTargets?: string[];
  /** A VTEX IO store: the FastStore target the hub recommends (`intake/recommend.ts`). */
  faststore?: { target: string };
  note?: string;
}
export interface TargetInfo {
  id: string;
  label: string;
  platformLogin: boolean;
}
export interface DesignFrameInfo {
  id: string;
  name?: string;
  type: string;
  width?: number;
  height?: number;
}
export interface DesignPageInfo {
  id: string;
  name?: string;
  frames: DesignFrameInfo[];
}
export interface DesignUploaded {
  path: string;
  name: string;
  size: number;
  pages: DesignPageInfo[];
  published: { fileId: string; images: number; skippedImages: string[] } | null;
  publishError?: string;
}
export interface Capabilities {
  launch: boolean;
  /** Signed in: what the launch would refuse now (no Claude or GitHub account for the organization). */
  blocked?: { error: string; fix: "accounts" };
  design?: { upload: boolean; maxBytes: number; publish: boolean };
  fleet: { enabled: boolean; note?: string };
  web: { enabled: boolean; note?: string };
}

async function intakeCall<T>(path: string, body?: unknown, admin?: string): Promise<T | { error: string; errors?: string[] }> {
  try {
    const r = await hubFetch(`/api/intake/${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: { "content-type": "application/json", ...(admin ? { "x-parity-admin": admin } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const j = await r.json();
    return r.ok ? (j as T) : { error: j?.error ?? j?.errors?.join("; ") ?? `HTTP ${r.status}`, errors: j?.errors };
  } catch (e) {
    return { error: (e as Error).message };
  }
}
export const intakeCapabilities = () => intakeCall<Capabilities>("capabilities");
export const intakeSites = (q: string) => intakeCall<{ entries: SiteEntry[] }>(`sites?q=${encodeURIComponent(q)}`);

// ── The organization's own list of stores (store-source.ts) ─────────────────────────────────────
/** One store of the list, as the hub validated it: `url` is an origin, the text is one bounded line. */
export interface StoreRow {
  name: string;
  url: string;
  host: string;
  platform?: string;
  status?: string;
  logo?: string;
}
/** What the form reads. `configured: false` for no list, one turned off, and any failure to ask. */
export type StoreRows = { configured: false } | { configured: true; rows: StoreRow[]; error?: string };
export async function loadStoreRows(): Promise<StoreRows> {
  try {
    const r = await hubFetch("/api/store-source/rows");
    return r.ok ? ((await r.json()) as StoreRows) : { configured: false };
  } catch {
    return { configured: false };
  }
}
export interface StoreSourceFields {
  enabled: boolean;
  shape: "json" | "mcp";
  url: string;
  tool?: string;
  args?: Record<string, unknown>;
  map?: Partial<Record<"list" | "name" | "url" | "platform" | "status" | "logo", string>>;
}
/** The settings screen's view: never the credential, only whether one is kept. */
export type StoreSourceView = { configured: false; persisted: boolean; canWrite?: boolean } | ({ configured: true; persisted: boolean; hasCredential: boolean; updatedAt: string; canWrite?: boolean } & StoreSourceFields);
/** The admin's calls: GET, PUT (fields, and `credential` to replace it or null to drop it), DELETE, and the test. */
export async function storeSourceCall<T = StoreSourceView>(admin: string, method: "GET" | "PUT" | "DELETE" | "POST", body?: unknown): Promise<T | { error: string }> {
  try {
    const r = await hubFetch(method === "POST" ? "/api/store-source/test" : "/api/store-source", {
      method,
      headers: { "content-type": "application/json", "x-parity-admin": admin },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const j = await r.json().catch(() => ({}));
    return r.ok ? (j as T) : { error: (j as { error?: string }).error ?? `HTTP ${r.status}` };
  } catch (e) {
    return { error: (e as Error).message };
  }
}
/** `hasRepo`: the form's own field. Without the code there is no store access to ask about; with it, the hub is told only what the person said. */
export const intakeDetect = (url: string, hasRepo: boolean) => intakeCall<Detection>(`detect?url=${encodeURIComponent(url)}&repo=${hasRepo ? "yes" : "none&config=none"}`);
export const intakeTargets = () => intakeCall<TargetInfo[]>("targets");
export const intakeDraft = (intake: unknown, name?: string) => intakeCall<{ path: string }>("draft", { intake, name });
/** What a launch answers. With `start`, `started: false` still means the migration exists: `step` says what did not happen. */
export interface Launched {
  id: string;
  conductor: "hub" | "plugin";
  session?: string;
  targetDir: string;
  migrate: string;
  started?: boolean;
  step?: "contract" | "run";
  error?: string;
  /** What fixes it: the organization's accounts, in the settings. */
  fix?: "accounts";
}
/** `start`: launch, confirm the contract as this request's person, and start the run (the form's one click). */
export const intakeLaunch = (intake: unknown, admin: string, name: string, start: boolean) =>
  intakeCall<Launched>("launch", { intake, name, start }, admin === "session" ? "" : admin);

/**
 * Streams a .fig to the hub. XMLHttpRequest, not fetch: it is the one API that reports upload
 * progress, and a form submit is out (the page's CSP says `form-action 'none'`). The File is sent
 * as is, so the browser streams it from disk instead of reading it into memory.
 */
export function uploadDesign(file: File, name: string, admin: string, publish: boolean, onProgress: (fraction: number) => void): Promise<DesignUploaded | { error: string }> {
  return new Promise((resolve) => {
    const xhr = new XMLHttpRequest();
    xhr.open("POST", `/api/intake/design?name=${encodeURIComponent(name)}${publish ? "&publish=1" : ""}`);
    xhr.setRequestHeader("content-type", "application/octet-stream");
    xhr.setRequestHeader("x-parity-admin", admin);
    for (const [k, v] of Object.entries(pageHeaders())) xhr.setRequestHeader(k, v);
    xhr.upload.onprogress = (e) => e.lengthComputable && onProgress(e.loaded / e.total);
    xhr.onerror = () => resolve({ error: "the upload was interrupted (the file may be over the hub's size limit)" });
    xhr.onload = () => {
      let j: Record<string, unknown> = {};
      try {
        j = JSON.parse(xhr.responseText);
      } catch {
        /* not JSON */
      }
      resolve(xhr.status === 200 ? (j as unknown as DesignUploaded) : { error: String(j.error ?? `HTTP ${xhr.status}`) });
    };
    xhr.send(file);
  });
}

/** The migration's design pages and top-level frames (`GET /api/design/pages`); null = no design. */
export const loadDesignPages = () => get<{ kind: "local" | "remote"; pages: DesignPageInfo[] }>("/api/design/pages");
/** A frame rendered by the hub (cached PNG). Empty inside a host: the bridge cannot carry an image. */
export const designFrameUrl = (node: string, scale = 1) => (canShots() ? `${base()}/api/design/frame?node=${encodeURIComponent(node)}&scale=${scale}` : "");

/** A queue item as the hub's CARDS tool normalizes it (free-text CLOSED-prefixed items included). */
export interface HunterQueueItem {
  id?: string;
  title?: string;
  status?: "todo" | "in_progress" | "in_review" | "done" | "deferred";
  severity?: string;
  pr?: string;
  closedAt?: string;
  from?: string;
  /** From `gh pr view`, cached by the hub; `unknown` until the first answer. */
  prState?: PrState;
  prUrl?: string;
  prAt?: string;
  /** Set when the PRs say a different lane than migration.json: what the file still claims. */
  queueStatus?: string;
  note?: string;
}
export type PrState = "open" | "draft" | "merged" | "closed" | "unknown";
/** The work queue (owner and hunter cards) from `migration.json`, through the hub's CARDS tool. */
export async function loadQueue(): Promise<HunterQueueItem[]> {
  const r = await tool<{ queue?: HunterQueueItem[] }>("CARDS");
  return "error" in r ? [] : (r.queue ?? []);
}

/** `GET /api/card` — see src/hub/card.ts. Every empty field means "not measured yet". */
export interface CardDetail {
  name: string;
  scope: string | null;
  status: string;
  liveType: string | null;
  selector: string | null;
  pages: string[];
  verification: { at: string; verdict: string; against: string; note?: string } | null;
  reference: { url?: string; selector?: string | null; design?: string | null; designNode?: { file: string; nodeId: string } | null } | null;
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
  /** `text` is the raw line; the rest is what the web app words it from (card-words.ts). */
  timeline: Array<{ ts: string; kind: "status" | "agent" | "decision" | "commit" | "event"; text: string; by?: string; ok?: boolean; type?: string; step?: string; outcome?: string; attempt?: number; reason?: string; count?: number; untested?: string; ended?: boolean }>;
  questions: Array<{ id: string; question?: string; options?: string[]; blocks?: string; untrusted_client_note?: string }>;
  thread: Array<{ ts: string; text: string; who: string; relayed?: boolean; agent?: string; task?: { id: string; status: string } }>;
  hasShot: boolean;
  /** The hub's pictures of it at the end of each agent task (src/hub/component-shot.ts). Absent from an older hub. */
  shots?: Array<{ ts: string; id: string; agent: string; attempt?: number; sha?: string; page?: string; viewport: "mobile" | "desktop"; side: "prod" | "cand"; target?: "component" | "page"; open?: true; from?: "recording" | "capture"; file?: string; why?: string; detail?: string }>;
  shooting?: boolean;
  /** Only on a queue card: the panel then uses the queue layout. */
  queue?: QueueDetail;
}
export interface QueueDetail {
  id?: string;
  kind?: string;
  severity?: string;
  round?: number;
  from?: string;
  visual: boolean;
  pr: {
    number: number;
    state: PrState;
    url?: string;
    title?: string;
    additions?: number;
    deletions?: number;
    files?: number;
    checks?: { pass: number; fail: number; pending: number };
    mergedAt?: string;
    mergeSha?: string;
    gates: Array<{ reviewer?: string; qa?: string; security?: string; cycles?: number; steps?: Record<string, string>; mergeSha?: string }>;
  } | null;
  /** Every PR of the card (`pr` is the first); absent from an older hub. */
  prs?: NonNullable<QueueDetail["pr"]>[];
  problem: { body: string | null; source: string | null; files: string[] };
  done: { commits: Array<{ ts: string; message: string; sha?: string }>; notes: Array<{ ts: string; agent: string; note: string; ok?: boolean }>; deferred: string[] };
  route: { reason: string | null; steps: Array<{ step: string; agent?: string; reason?: string; ran: boolean }>; check: { ts: string; verdict: string; missing: string[] } | null };
  runs: Array<{ agent: string; ts: string; durationMs?: number; ok?: boolean; lastRequestTokens?: number }>;
}
export const loadCard = (name: string) => get<CardDetail>(`/api/card?name=${encodeURIComponent(name)}`);
export const componentShotUrl = (name: string) => (canShots() ? `${base()}/api/plan/component/shot?name=${encodeURIComponent(name)}` : "");

export interface RoutesView {
  state: "none" | "valid" | "invalid";
  scope?: { allow: string[]; deny: string[]; updatedBy?: string; updatedAt?: string };
  reason?: string;
  canEdit: boolean;
  preview?: RoutesPreview;
}
export interface RoutesPreview {
  plan: { in: string[]; out: string[] };
  seen: { in: string[]; out: string[] };
}
export const loadRoutes = () => get<RoutesView>("/api/routes");

async function scopeCall<T>(path: string, body: unknown, admin?: string): Promise<T | { error: string }> {
  try {
    const r = await hubFetch(`${base()}${path}`, {
      method: admin ? "PUT" : "POST",
      headers: { "content-type": "application/json", ...(admin ? { "x-parity-admin": admin } : {}) },
      body: JSON.stringify(body),
    });
    const j = await r.json().catch(() => ({}));
    return r.ok ? j : { error: j?.error ?? `HTTP ${r.status}` };
  } catch (e) {
    return { error: (e as Error).message };
  }
}
/** `GET /api/contract` (packages/parity/src/hub/contract.ts). */
export type { ContractItem };
export type ContractRead = ContractView & { canConfirm: boolean };
export const loadContract = () => get<ContractRead>("/api/contract");
export function showContractValue({ value: v, from }: Pick<ContractItem, "value" | "from">): string {
  // Um nulo registrado é resposta: só os dois limites de PR o aceitam, e ali é "sem limite".
  if (v === null || v === undefined) return from === "unset" ? "padrão da execução" : "sem limite";
  if (typeof v === "string") return v;
  if (Array.isArray(v) && v.every((x) => typeof x === "string")) return v.length ? v.join(", ") : "nenhum";
  // Quem mergeia (`autonomy.contract.merge`): onde o hub mergeia, dito na tela da execução.
  if (typeof v === "object" && "by" in v) return mergeWords(v);
  // O que a linha de base de uma otimização mede (`optimize-pages`, src/hub/contract.ts).
  if (typeof v === "object" && "ceiling" in v) {
    const o = v as { floor: number; ceiling: number; runs: number; branch: string };
    return `uma página por template, de ${o.floor} a ${o.ceiling}; celular e computador; ${o.runs} execuções; trabalho na branch ${o.branch}`;
  }
  // Onde as rodadas de uma otimização param (`optimize-budget`, src/hub/optimize.ts).
  if (typeof v === "object" && "usd" in v && "target" in v) {
    const o = v as { target: number; rounds: number; minutes: number; usd: number };
    return `meta ${o.target} no Lighthouse; até ${o.rounds} rodadas, ${o.minutes} minutos e US$ ${o.usd}`;
  }
  return JSON.stringify(v);
}
/** The owner's one confirmation of what the screen showed (`revision`); with sign-in the session is the owner. */
export async function confirmContract(admin: string, revision: string): Promise<ContractRead | { error: string }> {
  try {
    const r = await hubFetch(`${base()}/api/contract/confirm`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(admin && admin !== "session" ? { "x-parity-admin": admin } : {}) },
      body: JSON.stringify({ revision }),
    });
    const j = await r.json().catch(() => ({}));
    return r.ok ? j : { error: j?.error ?? `HTTP ${r.status}` };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

/** One computer joined with `parity worker join` (packages/parity/src/hub/joined-workers.ts, `JoinedView`). */
export interface JoinedWorkerView extends OtherMachine {
  id: string;
  memoryGB?: number;
  cpus?: number;
  browser: boolean;
  roles: string[];
  parallel: number;
  joinedAt: string;
  leaving: "after" | "now" | null;
  /** Whose model account its agents run on: its own (`--own-account`), or the hub's. Absent from an older hub. */
  account?: "own" | "hub";
  tasks: HeldTask[];
}
export interface HeldTask {
  task: string;
  role: string;
  card?: string;
  page?: string;
  since: string;
}
/** `GET /api/workers`: the computers joined to this migration, in the hub's memory. Not in a host (no tool reads it). */
export const loadJoinedWorkers = () =>
  inHost() ? Promise.resolve(null) : get<{ workers: JoinedWorkerView[]; queued: number; own?: HeldTask[]; canRemove: boolean; hubOnly?: { steps: string[]; setup: boolean } | null }>("/api/workers");
/** The screen's button: take a joined computer out after its current task, or now (its task goes back to the queue). */
export async function removeJoinedWorker(worker: string, when: "after" | "now", admin: string): Promise<{ error?: string }> {
  try {
    const r = await hubFetch(`${base()}/api/workers/remove`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(admin && admin !== "session" ? { "x-parity-admin": admin } : {}) },
      body: JSON.stringify({ worker, when }),
    });
    const j = await r.json().catch(() => ({}));
    return r.ok ? {} : { error: j?.error ?? `HTTP ${r.status}` };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

/** `GET /api/loop/run` (packages/parity/src/hub/run-start.ts): the migration's run loop, from its record. */
export type RunRead = RunView & { inHub: boolean };
export const loadRun = () => get<RunRead>("/api/loop/run");
/** Start or pause the run loop in the hub's process: an admin's session, or without sign-in the admin token. */
export async function runAction(action: "start" | "pause", admin: string): Promise<{ error?: string; fix?: "accounts" }> {
  try {
    const r = await hubFetch(`${base()}/api/loop/run/${action}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(admin && admin !== "session" ? { "x-parity-admin": admin } : {}) },
      body: "{}",
    });
    const j = await r.json().catch(() => ({}));
    return r.ok ? {} : { error: j?.error ?? `HTTP ${r.status}`, ...(j?.fix === "accounts" ? { fix: "accounts" as const } : {}) };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

/** What a DRAFT list would keep and drop (hub token only, writes nothing). */
export const previewRoutes = (allow: string[], deny: string[]) => scopeCall<{ preview?: RoutesPreview }>("/api/routes/preview", { allow, deny });
/** Owner-only save: the admin token rides in a header a cross-site page cannot send. */
export const saveRoutes = (admin: string, allow: string[], deny: string[]) => scopeCall<{ preview?: RoutesPreview }>("/api/routes", { allow, deny }, admin);

export interface CapabilityRow {
  id: string;
  description: string;
  enabled: boolean;
  source: "file" | "default";
  reason?: string;
  /** A default's reason as a code (`scope/capabilities.ts`); absent for a decision someone wrote. */
  reasonCode?: string;
}
export type CapabilitiesView =
  | { state: "invalid"; file: string; reason: string }
  /** `canEdit`: absent inside a host, false on a remote migration; neither can send the change. */
  | { state: "none" | "valid"; canEdit?: boolean; inForce: boolean; siteProfile: string | null; updatedBy?: string; updatedAt?: string; capabilities: CapabilityRow[] };
export interface CapabilityAffected {
  kind: "check" | "flow" | "agent" | "readiness";
  name: string;
  capability: string;
  reason: string;
  part?: string;
}
export interface CapabilitiesPreview {
  stops: CapabilityAffected[];
  starts: CapabilityAffected[];
}
export const loadCapabilities = () => get<CapabilitiesView>("/api/capabilities");
/** What saving `enabled` (only what changes) would stop and bring back. Writes nothing. */
export const previewCapabilities = (enabled: Record<string, boolean>, reason: string) =>
  scopeCall<CapabilitiesPreview>("/api/capabilities/preview", { enabled, reason });
export const saveCapabilities = (admin: string, enabled: Record<string, boolean>, reason: string) =>
  scopeCall<CapabilitiesPreview>("/api/capabilities", { enabled, reason }, admin);

/** The Claude accounts (hub-accounts.ts). Never a token: `usage` is an ESTIMATE from reported usage. */
export interface AccountWindow {
  days: number[];
  from: string;
  to: string;
  tz: string;
}
export interface AccountUsage {
  estimated: true;
  used5h: number;
  usedWeek: number;
  allowance: { fiveHour: number; week: number } | null;
  pct5h: number | null;
  pctWeek: number | null;
  etaMs: number | null;
  basis: "no-allowance" | "limited" | "over-allowance" | "no-recent-use" | "recent-rate";
}
/** What the last "Verificar" saw (Anthropic's own numbers). A null window is "sem dados". `pct` is 0..1. */
export interface AccountLiveWindow {
  pct: number;
  resetAt: string | null;
  status: string | null;
}
export interface AccountLive {
  at: string;
  /** Under 15 minutes old: the screen prefers it to the estimate. */
  fresh: boolean;
  /** The token was refused (401). */
  invalid: boolean;
  status: string | null;
  claim: string | null;
  h5: AccountLiveWindow | null;
  d7: AccountLiveWindow | null;
}
export interface AccountView {
  label: string;
  type: string;
  parked: boolean;
  state: "active" | "idle" | "parked" | "limited";
  limitedUntil: string | null;
  window: AccountWindow | null;
  windowOpen: boolean;
  roles: string[];
  models: string[];
  /** Share (1-100) of the estimated 5h / weekly allowance the account may spend. */
  cap5h: number;
  capWeek: number;
  /** How the credential got here; null for one written by hand. Never the credential itself. */
  source: "login" | "token" | "apiKey" | "import" | null;
  addedAt: string | null;
  expiresAt: string | null;
  lastUsedAt: string | null;
  lastMachine: string | null;
  usage: AccountUsage;
  live: AccountLive | null;
  /** What 1% of its week was worth, week by week, oldest first (parity's llm/week-value.ts); absent on an older hub. */
  weeks?: AccountWeek[];
  /** What its owner said it costs a month, in R$. */
  brlMonth?: number | null;
  /** An organization's: why the hub passes over it now (`whyNot` in accounts.mjs); null = it may serve. */
  blocked?: string | null;
}
export interface MachineView {
  id: string;
  name: string;
  createdAt: string;
  lastSeen?: string;
  revokedAt?: string;
  labels?: string[];
  roles?: string[];
}
export interface AccountsView {
  configured: boolean;
  canWrite?: boolean;
  plans: string[];
  tiers: string[];
  marginPct?: number;
  /** This organization may also add a Claude subscription: it is the hub operator's own. */
  subscription?: boolean;
  accounts: AccountView[];
  machines: MachineView[];
  local?: { registered: boolean; available: boolean };
  /** Present only in the answer that creates a machine, once. */
  credential?: string;
  error?: string;
}
/** The hub's own pool (its operator's), or the active organization's credentials: same shapes, separate routes. */
export type OrgTool = "github" | "vtex-cms" | "nuvemshop";
export type AccountsBase = "/api/hub-accounts" | "/api/org-accounts" | `/api/org-accounts/${OrgTool}`;
export const loadAccounts = (base: AccountsBase = "/api/hub-accounts") => get<AccountsView>(base);

/** A write needs the admin token. The error text comes from the server and never carries a submitted value. */
export async function accountsCall<T = AccountsView>(admin: string, method: "POST" | "PUT" | "DELETE", path: string, body?: unknown, base: AccountsBase = "/api/hub-accounts"): Promise<T | { error: string }> {
  try {
    const r = await hubFetch(`${base}${path}`, { method, headers: { "content-type": "application/json", "x-parity-admin": admin }, body: body === undefined ? undefined : JSON.stringify(body) });
    const j = (await r.json().catch(() => ({}))) as T & { error?: string };
    return r.ok ? j : { error: j.error ?? `HTTP ${r.status}` };
  } catch (e) {
    return { error: (e as Error).message };
  }
}
