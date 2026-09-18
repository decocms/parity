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
