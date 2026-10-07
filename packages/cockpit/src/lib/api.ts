/**
 * The cockpit's read client. Talks to the real `parity cockpit` server
 * (`/api/board`, `/api/page`, `/api/bench`, `/api/bench/result`) and maps its
 * output — derived from `migration-plan.json` and `bench-*.json` by parity's
 * own `plan.ts` — into the view types. When no server is reachable it falls
 * back to the bundled sample data, so the app runs standalone and never breaks.
 *
 * In dev, Vite proxies `/api` to the cockpit server (see vite.config.ts).
 */
import {
  type BenchDelta,
  type ComponentBench,
  type MotionFinding,
  type PageData,
  PAGES,
  pageByPath,
} from "../data/components.ts";

export type Source = "live" | "sample";
export type PageKind = PageData["kind"];

export interface PageSummary {
  path: string;
  kind: PageKind;
  settled: number;
  total: number;
}

/** One kanban card. */
export interface BoardCardView extends PageSummary {
  blockers: string[];
  ready: boolean;
}
/** The kanban: cards per lane, plus the two off-lane strips. */
export interface BoardData {
  lanes: Record<string, BoardCardView[]>;
  shell: string[];
  unassigned: string[];
}
/** Lane order for rendering (matches parity's PageColumn). */
export const LANES = ["triage", "backlog", "building", "review", "done", "skipped"] as const;

// ── Real API shapes (from `parity`'s cockpit-api.ts) ────────────────────────
interface BoardCard {
  path: string;
  kind: string;
  counts: Record<string, number>;
  blockers?: string[];
  ready?: boolean;
}
interface BoardResp {
  url: string;
  columns: Record<string, BoardCard[]>;
  shell?: string[];
  unassigned?: string[];
}
interface Task {
  name: string;
  disposition: string;
  status: string;
  scope: "global" | "page" | null;
  selector: string | null;
}
interface PageResp {
  path: string;
  kind: string;
  tasks: Task[] | null;
}
interface BenchListItem {
  file: string;
  component: string;
  viewport: string;
  clean: boolean;
}
interface BenchResult {
  viewport: string;
  geometry: { deltas: { key: string; prop: string; prod: string; cand: string; deltaPx: number | null }[] } | null;
  motion: { findings: { key: string; kind: string; detail: string }[] } | null;
}

// ── Notes + events (the cockpit daemon) ─────────────────────────────────────
export interface CockpitEvent {
  ts: string;
  type: string;
  page?: string;
  side?: string;
  selector?: string;
  text?: string;
  [k: string]: unknown;
}

/** Persist an annotation to `.parity/notes.jsonl` (and emit a `note` event).
 *  Returns false when no daemon is reachable, so the UI can say so. */
export async function postNote(note: {
  page: string;
  side: string;
  selector: string;
  text: string;
}): Promise<boolean> {
  try {
    const r = await fetch("/api/notes", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(note),
    });
    return r.ok;
  } catch {
    return false;
  }
}

/** Whether a URL can be embedded in an iframe from our origin (deco stores
 *  allow localhost). Falls back to true (try embed) when it can't be checked. */
export async function checkEmbeddable(url: string): Promise<boolean> {
  const r = await getJson<{ embed: boolean }>(`/api/embeddable?url=${encodeURIComponent(url)}`);
  return r ? r.embed : true;
}

/** One entry of the component library (the whole plan's components). */
export interface LibraryComponent {
  name: string;
  scope: "global" | "page";
  origin: string | null;
  status: string | null;
  disposition: "build" | "validate" | "upgrade" | "as-is" | "settled";
}

/** The whole component library with per-component disposition. Empty on sample. */
export async function loadComponents(): Promise<LibraryComponent[]> {
  const cs = await getJson<LibraryComponent[]>("/api/components");
  return cs ?? [];
}

/** The migration state (phase/stage/round/target) from migration.json, or null. */
export async function loadState(): Promise<{
  phase?: string;
  stage?: string;
  round?: number;
  target?: { name?: string };
} | null> {
  return getJson("/api/state");
}

/** Backfill of the event log. */
export async function loadEvents(): Promise<CockpitEvent[]> {
  const evs = await getJson<CockpitEvent[]>("/api/events");
  return evs ?? [];
}

/** Live event stream (SSE). Returns an unsubscribe fn; no-op if unsupported. */
export function subscribeEvents(onEvent: (e: CockpitEvent) => void): () => void {
  if (typeof EventSource === "undefined") return () => {};
  const es = new EventSource("/events");
  es.onmessage = (m) => {
    try {
      onEvent(JSON.parse(m.data) as CockpitEvent);
    } catch {
      /* keep-alive comment */
    }
  };
  return () => es.close();
}

/** Server context: the prod/candidate URLs, whether a plan exists yet, and
 *  whether the cockpit server is reachable at all (else we're on sample data).
 *  `reachable && !hasPlan` means a migration is set up but hasn't produced its
 *  plan yet — the UI shows a "starting" state instead of falling back to sample. */
/** Demo/override for the compare panes: point prod/cand at any real site
 *  (deco stores embed natively, so prod can be the live store and cand a
 *  candidate dev server) without a backend. Set from the UI's source editor or
 *  `?prod=<url>&cand=<url>`; persisted so it survives reloads and the 5s poll. */
const OVERRIDE_KEY = "parity.compare.override";
export interface UrlOverride {
  prod?: string;
  cand?: string;
}
export function getUrlOverride(): UrlOverride {
  const out: UrlOverride = {};
  try {
    const stored = JSON.parse(localStorage.getItem(OVERRIDE_KEY) ?? "{}") as UrlOverride;
    if (stored.prod) out.prod = stored.prod;
    if (stored.cand) out.cand = stored.cand;
  } catch {
    /* no/invalid storage */
  }
  try {
    const q = new URLSearchParams(location.search);
    if (q.get("prod")) out.prod = q.get("prod")!; // query wins over storage
    if (q.get("cand")) out.cand = q.get("cand")!;
  } catch {
    /* no location */
  }
  return out;
}
export function setUrlOverride(o: UrlOverride): void {
  try {
    localStorage.setItem(OVERRIDE_KEY, JSON.stringify(o));
  } catch {
    /* storage unavailable */
  }
}

export async function loadContext(): Promise<{
  prodUrl: string;
  candUrl: string;
  hasPlan: boolean;
  reachable: boolean;
}> {
  const ov = getUrlOverride();
  const ctx = await getJson<{ prodUrl: string | null; candUrl: string | null; hasPlan?: boolean }>(
    "/api/context",
  );
  if (ctx) {
    return {
      reachable: true,
      hasPlan: Boolean(ctx.hasPlan),
      prodUrl: ov.prod ?? ctx.prodUrl ?? "/sample/prod.html",
      candUrl: ov.cand ?? ctx.candUrl ?? ctx.prodUrl ?? "/sample/cand.html",
    };
  }
  return {
    reachable: false,
    hasPlan: false,
    prodUrl: ov.prod ?? "/sample/prod.html",
    candUrl: ov.cand ?? "/sample/cand.html",
  };
}

async function getJson<T>(url: string): Promise<T | null> {
  try {
    const r = await fetch(url);
    if (!r.ok) return null;
    return (await r.json()) as T;
  } catch {
    return null;
  }
}

const total = (counts: Record<string, number>) => Object.values(counts).reduce((s, n) => s + n, 0);
const asKind = (k: string): PageKind => (["home", "plp", "pdp", "search"].includes(k) ? (k as PageKind) : "plp");
const asViewport = (v: string): ComponentBench["viewport"] =>
  v === "mobile" || v === "tablet" ? v : "desktop";

const toCard = (c: BoardCard): BoardCardView => ({
  path: c.path,
  kind: asKind(c.kind),
  settled: c.counts.settled ?? 0,
  total: total(c.counts),
  blockers: c.blockers ?? [],
  ready: Boolean(c.ready),
});

/** The board: the flat page list (for the switcher) + the kanban lanes. */
export async function loadBoard(): Promise<{ source: Source; pages: PageSummary[]; board: BoardData }> {
  const board = await getJson<BoardResp>("/api/board");
  if (board?.columns) {
    const lanes: Record<string, BoardCardView[]> = {};
    for (const [lane, cards] of Object.entries(board.columns)) lanes[lane] = cards.map(toCard);
    const pages = Object.values(lanes).flat();
    if (pages.length) {
      return {
        source: "live",
        pages,
        board: { lanes, shell: board.shell ?? [], unassigned: board.unassigned ?? [] },
      };
    }
  }
  // Sample fallback: lane a page by how settled it is.
  const cards: BoardCardView[] = PAGES.map((p) => {
    const settled = p.components.filter((c) => c.deltas.length === 0).length;
    return { path: p.path, kind: p.kind, settled, total: p.components.length, blockers: [], ready: false };
  });
  const lanes: Record<string, BoardCardView[]> = { backlog: [], building: [], done: [] };
  for (const c of cards) lanes[c.settled === c.total ? "done" : c.settled > 0 ? "building" : "backlog"]!.push(c);
  return { source: "sample", pages: cards, board: { lanes, shell: [], unassigned: [] } };
}

/** One page's components, each with its box-tree/motion bench result. */
export async function loadPage(path: string): Promise<{ source: Source; page: PageData }> {
  const [page, bench] = await Promise.all([
    getJson<PageResp>(`/api/page?path=${encodeURIComponent(path)}`),
    getJson<BenchListItem[]>("/api/bench"),
  ]);
  if (page?.tasks) {
    const byComp = new Map((bench ?? []).map((b) => [b.component, b]));
    const components = await Promise.all(
      page.tasks.map(async (t): Promise<ComponentBench> => {
        const bi = byComp.get(t.name);
        let deltas: BenchDelta[] = [];
        let motion: MotionFinding[] = [];
        let viewport: ComponentBench["viewport"] = bi ? asViewport(bi.viewport) : "desktop";
        if (bi && !bi.clean) {
          const res = await getJson<BenchResult>(`/api/bench/result?file=${encodeURIComponent(bi.file)}`);
          if (res) {
            viewport = asViewport(res.viewport);
            deltas = (res.geometry?.deltas ?? []).map((d) => ({
              key: d.key,
              prop: d.prop,
              prod: d.prod,
              cand: d.cand,
              d: d.deltaPx,
            }));
            motion = (res.motion?.findings ?? []).map((m) => ({ key: m.key, kind: m.kind, detail: m.detail }));
          }
        }
        return {
          name: t.name,
          scope: t.scope ?? "page",
          provenance: t.scope === "global" ? "library" : "built",
          viewport,
          deltas,
          motion,
          settled: t.disposition === "settled" || t.status === "done",
          measured: byComp.has(t.name),
          selector: t.selector ?? undefined,
        };
      }),
    );
    return { source: "live", page: { path: page.path, kind: asKind(page.kind), components } };
  }
  return { source: "sample", page: pageByPath(path) };
}

// ── Tasks: a note handed to the orchestrator (served by `parity cockpit`) ──

export type TaskStatus = "capturing" | "running" | "stalled" | "done" | "failed";

export interface TaskSummary {
  id: string;
  createdAt: string;
  page: string;
  side: "prod" | "cand";
  text: string;
  status: TaskStatus;
  agents: number;
  result: { ok: boolean; text: string; costUsd?: number; durationMs?: number } | null;
  /** Set once someone opened a PR for the run's branch. */
  prUrl?: string | null;
}

export interface TaskAgent {
  id: string;
  type: string;
  description: string;
  model?: string;
  /** The agent's own final words, as it reported back. */
  summary?: string;
  /** What the orchestrator told it. */
  prompt?: string;
  startedAt?: string;
  endedAt?: string;
  status: "running" | "done" | "failed";
  result?: unknown;
}

export interface TaskStep {
  actor: string;
  /** The dispatch this step belongs to; absent = the orchestrator itself. */
  agent?: string;
  kind: "text" | "tool" | "result";
  text: string;
  isError?: boolean;
}

export interface TaskDetail {
  task: TaskSummary & {
    selector: string;
    counterpart: string | null;
    matchedBy: "text" | "position" | null;
    device: string;
    shots: { prod: string | null; cand: string | null };
    captureError?: string;
    sessionId: string;
    worktree?: string;
    base?: { ref: string; sha: string };
  };
  status: TaskStatus;
  /** 1 = the first run; each retry adds one. */
  attempt?: number;
  /** Why the automatic PR could not be opened, when it could not. */
  prError?: string | null;
  /** What its agents left running in the worktree — RAM on this machine. */
  processes?: Array<{ pid: number; rssMb: number; command: string }>;
  /** The orchestrator's model, from the stream's init line. */
  model?: string;
  /** Why a run is not "done", in words — shown, never inferred. */
  reason?: string;
  delivery: {
    branch: string;
    base?: string;
    repo: string;
    commits: string[];
    diffStat: string;
    files: string[];
    prUrl: string | null;
  } | null;
  exit: number | null;
  steps: TaskStep[];
  agents: TaskAgent[];
  result: TaskSummary["result"];
  stderr?: string;
  prompt: string | null;
  brief: string | null;
  sizes: string | null;
  context: { prod?: TaskSnapshot; cand?: TaskSnapshot } | null;
}

export interface TaskSnapshot {
  selector: string;
  url: string;
  viewport: { width: number; height: number; dpr: number; scale: number };
  scrollY: number;
  rect: { x: number; y: number; width: number; height: number };
  styles: Record<string, string>;
  children: Array<{ tag: string; width: number; height: number }>;
  childCount: number;
  text: string;
  html: string;
}

export async function createTask(note: Record<string, unknown>): Promise<{ id: string } | { error: string }> {
  try {
    const r = await fetch("/api/tasks", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(note),
    });
    const body = await r.json();
    return r.ok ? body : { error: body?.error ?? `HTTP ${r.status}` };
  } catch (err) {
    return { error: `cockpit unreachable (${(err as Error).message})` };
  }
}

/** Continue a run from where it stopped — same session, plus what changed. */
export async function retryTask(id: string, note?: string): Promise<{ ok: true } | { error: string }> {
  try {
    const r = await fetch(`/api/tasks/${encodeURIComponent(id)}/retry`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(note ? { note } : {}),
    });
    if (r.ok) return { ok: true };
    const body = await r.json().catch(() => ({}));
    return { error: body?.error ?? `HTTP ${r.status}` };
  } catch (err) {
    return { error: `cockpit unreachable (${(err as Error).message})` };
  }
}

/** Stop a run and everything running in its worktree. */
export async function stopTask(id: string): Promise<{ stopped: number } | { error: string }> {
  try {
    const r = await fetch(`/api/tasks/${encodeURIComponent(id)}/stop`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    const b = await r.json().catch(() => ({}));
    return r.ok ? b : { error: b?.error ?? `HTTP ${r.status}` };
  } catch (err) {
    return { error: `cockpit unreachable (${(err as Error).message})` };
  }
}

export const loadTasks = () => getJson<TaskSummary[]>("/api/tasks");
export const loadTask = (id: string) => getJson<TaskDetail>(`/api/tasks/${encodeURIComponent(id)}`);

// ── Overview: the migration, and the decisions a person makes on it ──

export type ComponentStatus =
  | "pending"
  | "partial"
  | "done"
  | "as-is"
  | "upgrade"
  | "skipped"
  | "vanished";
export type PageStatus = "pending" | "code" | "done" | "skipped";

export interface ReindexJob {
  id: string;
  startedAt: string | null;
  status: "running" | "done" | "failed";
  exit: number | null;
  log: string;
}

export interface MigrationOverview {
  source: { kind: string | null; prodUrl: string | null; repo: string | null; repoUrl: string | null };
  target: {
    name: string | null;
    repo: string | null;
    repoUrl: string | null;
    dir: string | null;
    /** What migration.json claims, when the checkout's remote disagrees. */
    declaredRepo?: string | null;
  };
  phase: string | null;
  stage: string | null;
  round: number | null;
  currentPage: string | null;
  budget: { fixRounds?: number; used?: number; stackPrs?: boolean } | null;
  parity: { lastScore: number | null; target?: number; reportPath?: string | null } | null;
  gates: string[];
  rules: number;
  stack: Array<{ issue?: number; pr?: number; branch?: string; base?: string; prUrl: string | null; issueUrl: string | null }>;
  capturedAt: string | null;
  reindex: ReindexJob | null;
  pages: Array<{ path: string; kind: string; status: PageStatus }>;
  components: Array<{
    name: string;
    scope: string;
    status: ComponentStatus;
    verified: "pass" | "fail" | "inconclusive" | null;
    provenance: string | null;
  }>;
}

export const loadOverview = () => getJson<MigrationOverview>("/api/overview");

async function postJson(url: string, body: unknown): Promise<{ ok: true } | { error: string }> {
  try {
    const r = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    if (r.ok) return { ok: true };
    const b = await r.json().catch(() => ({}));
    return { error: b?.error ?? `HTTP ${r.status}` };
  } catch (err) {
    return { error: `cockpit unreachable (${(err as Error).message})` };
  }
}

export const setComponentStatus = (
  name: string,
  status: ComponentStatus,
  decision: { note?: string; url?: string; design?: string } = {},
) => postJson("/api/plan/component", { name, status, ...decision });

export const pinComponentSelector = (name: string, selector: string) =>
  postJson("/api/plan/component/selector", { name, selector });

export interface ComponentDetail {
  name: string;
  scope: string | null;
  status: ComponentStatus;
  reference: { url: string; selector: string | null; note: string; design?: string | null } | null;
  verified: { verdict: "pass" | "fail" | "inconclusive"; against: string; at: string } | null;
  prodSelector: string | null;
  selectorFrom: "picked" | "plan" | "capture" | null;
  page: string;
  hasShot: boolean;
  captured: { width: string | null; height: string | null } | null;
}

export const loadComponentDetail = (name: string) =>
  getJson<ComponentDetail>(`/api/plan/component?name=${encodeURIComponent(name)}`);
export const setPageStatus = (path: string, status: PageStatus) => postJson("/api/plan/page", { path, status });
export const startReindex = () => postJson("/api/reindex", {});


// ── Delivery: the one outward step, and the settings it runs with ──

export interface PrPlan {
  repo: string | null;
  base: string;
  branch: string;
  account: string | null;
  /** True when these came from reading the repo, not from saved settings. */
  fromDetection?: boolean;
  cutFrom: string | null;
  rebase: boolean;
  commits: string[];
  status: string;
  existing: string | null;
}

export const loadPrPlan = (id: string) => getJson<PrPlan>(`/api/tasks/${encodeURIComponent(id)}/pr`);

export async function openPr(id: string, base?: string): Promise<{ url: string } | { error: string }> {
  try {
    const r = await fetch(`/api/tasks/${encodeURIComponent(id)}/pr`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ confirm: true, ...(base ? { base } : {}) }),
    });
    const b = await r.json().catch(() => ({}));
    return r.ok ? b : { error: b?.error ?? `HTTP ${r.status}` };
  } catch (err) {
    return { error: `cockpit unreachable (${(err as Error).message})` };
  }
}

export interface SettingsView {
  current: { githubUser?: string; prBase?: string; cutFrom?: string };
  detected: {
    repo: string | null;
    branches: string[];
    accounts: Array<{ user: string; canSee: boolean }>;
    suggested: { githubUser: string | null; prBase: string | null; cutFrom: string };
  };
}

export const loadSettings = () => getJson<SettingsView>("/api/settings");
export const saveSettings = (s: { githubUser?: string; prBase?: string; cutFrom?: string }) =>
  postJson("/api/settings", s);
