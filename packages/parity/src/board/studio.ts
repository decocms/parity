/**
 * Push the per-page board to the deco Studio task board, so the client sees the migration
 * moving without reading a terminal.
 *
 * Talks to the Studio's self MCP endpoint (`/mcp/self`, which exposes the management tools)
 * over plain JSON-RPC with `fetch`. The MCP SDK would be a dependency for what is one POST.
 *
 * The org is NOT a parameter: `TASK_BOARD_ITEM_CREATE` takes no `organizationId` and resolves it
 * from the caller's auth context. Pointing at another org means using that org's token.
 */

import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Board, BoardCard, PageColumn } from "../migrate/plan.ts";

/**
 * The columns parity WRITES pages into. The board has more (see `TaskStatus`) — delivery lanes a
 * PR moves through after review — but a page card is never "merged": that is a PR's state, and
 * mapping lanes onto it would claim something parity cannot know.
 */
export type StudioStatus = "triage" | "todo" | "in_progress" | "in_review" | "done";

/**
 * Every column a card can be READ in. The live board grew delivery lanes after `StudioStatus` was
 * written (it once had five); reading with the old enum would drop four of them on the floor.
 * Kept as a string on read, so a lane added later still shows up instead of vanishing.
 */
export const TASK_STATUSES = [
  "triage",
  "todo",
  "in_progress",
  "in_review",
  "approved",
  "merged",
  "post_deploy_validation",
  "done",
  "archived",
] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];

/**
 * Lane -> column. The five fixed columns absorb the six lanes exactly: `skipped` gets no card
 * (a card for work nobody will do is noise on a board a client reads).
 */
export const LANE_TO_STUDIO: Record<PageColumn, StudioStatus | null> = {
  triage: "triage",
  backlog: "todo",
  building: "in_progress",
  review: "in_review",
  done: "done",
  skipped: null,
};

export interface StudioConfig {
  url: string;
  token: string;
  /**
   * Studio project (`vir_…`) the cards belong to — `PARITY_STUDIO_PROJECT`. A card created without
   * one lands on the org board but on no project board, so the project's Board tab stays empty.
   */
  project?: string;
}

/** What the Studio CLI writes after `decocms auth login`; only the fields parity reads. */
interface StudioSession {
  target?: string;
  accessToken?: string;
  expiresAt?: number; // epoch seconds
}

export interface StudioConfigDeps {
  readSession?: (file: string) => StudioSession | null;
  /** Refresh an expired session in place. The CLI already knows how; reimplementing OAuth refresh here would drift. */
  refresh?: (home: string) => void;
  now?: () => number;
  /** Where the URL-vs-ORG conflict is said out loud. Defaults to stderr. */
  warn?: (message: string) => void;
}

export const STUDIO_LOGIN_HINT =
  "run `bunx decocms auth login` once (or set PARITY_STUDIO_URL + PARITY_STUDIO_TOKEN)";

/**
 * Resolve Studio config. Returns null when nothing is configured — the caller falls back to the
 * terminal instead of failing, because a board is a reporting nicety and must never take a
 * migration down with it.
 *
 * Order: `PARITY_STUDIO_URL` + `PARITY_STUDIO_TOKEN` win (CI, another org's token); when
 * `PARITY_STUDIO_ORG` disagrees with the URL's org it is warned about, never silently dropped. Otherwise the
 * session the Studio CLI (`decocms`, bin `deco`) saved at `~/deco/session.<host>.json` — the same
 * MCP OAuth token Studio's `/mcp/self` accepts, so nobody has to mint and export a key by hand.
 * NOT `~/.deco_auth_session.json`: that is the legacy `deco-cli` and Studio rejects it.
 *
 * The org comes from the URL path. Without `PARITY_STUDIO_URL` or `PARITY_STUDIO_ORG` the root
 * endpoint is used, and Studio resolves the org only when the user belongs to exactly one.
 */
export function studioConfigFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  deps: StudioConfigDeps = {},
): StudioConfig | null {
  const url = env.PARITY_STUDIO_URL;
  const token = env.PARITY_STUDIO_TOKEN;
  const project = env.PARITY_STUDIO_PROJECT || undefined;
  warnOrgConflict(env, deps.warn ?? ((m) => console.error(m)));
  if (url && token) return { url: mcpEndpoint(url), token, project };

  const host = url ? new URL(mcpEndpoint(url)).host : "studio.decocms.com";
  const home = env.DECOCMS_HOME || join(env.HOME || homedir(), "deco");
  const file = join(home, `session.${host}.json`);
  const read = deps.readSession ?? readSessionFile;
  const now = (deps.now ?? (() => Date.now() / 1000))();

  let session = read(file);
  if (!session?.accessToken) return null;
  // 60s of slack: a token that expires mid-push fails the push, and the board is not worth a retry loop.
  if (session.expiresAt && session.expiresAt - 60 < now) {
    (deps.refresh ?? refreshSession)(home);
    session = read(file);
    if (!session?.accessToken || (session.expiresAt && session.expiresAt - 60 < now)) return null;
  }

  const origin = session.target?.replace(/\/+$/, "") || `https://${host}`;
  const endpoint = url
    ? mcpEndpoint(url)
    : env.PARITY_STUDIO_ORG
      ? `${origin}/api/${env.PARITY_STUDIO_ORG}/mcp/self`
      : `${origin}/mcp/self`;
  return { url: endpoint, token: session.accessToken, project };
}

const warned = new Set<string>();

/**
 * `PARITY_STUDIO_URL` wins over `PARITY_STUDIO_ORG`, and a URL left in a shell rc silently sent a
 * real run's board to another org. Both set and disagreeing is never intended: say which one is
 * used (the URL), once per process — this resolver runs from several commands.
 */
function warnOrgConflict(env: NodeJS.ProcessEnv, warn: (message: string) => void): void {
  const { PARITY_STUDIO_URL: url, PARITY_STUDIO_ORG: org } = env;
  if (!url || !org) return;
  const urlOrg = /\/api\/([^/]+)\//.exec(url)?.[1];
  if (urlOrg === org) return;
  const msg = `parity: PARITY_STUDIO_URL (${urlOrg ? `org "${urlOrg}"` : "no org in its path"}) and PARITY_STUDIO_ORG ("${org}") disagree; using PARITY_STUDIO_URL, so ORG is ignored. Unset one of them.`;
  if (warned.has(msg)) return;
  warned.add(msg);
  warn(msg);
}

function readSessionFile(file: string): StudioSession | null {
  try {
    return JSON.parse(readFileSync(file, "utf8")) as StudioSession;
  } catch {
    return null;
  }
}

function refreshSession(home: string): void {
  try {
    // `auth whoami` refreshes and rewrites the session file as a side effect.
    execFileSync("bunx", ["decocms", "auth", "whoami"], {
      env: { ...process.env, DECOCMS_HOME: home },
      stdio: "ignore",
      timeout: 30_000,
    });
  } catch {
    // Refresh failed: the caller sees the still-expired session and degrades to the terminal.
  }
}

/**
 * Accept either a host or a full MCP endpoint. Deployments are org-scoped
 * (`https://studio.decocms.com/api/<org>/mcp/self`), so appending `/mcp/self` to whatever the
 * user pasted would hit the wrong path — and there the ORG lives in the URL, not only in the
 * token. A bare host still gets the root endpoint appended.
 */
export function mcpEndpoint(url: string): string {
  const trimmed = url.replace(/\/+$/, "");
  return /\/mcp(\/|$)/.test(trimmed) ? trimmed : `${trimmed}/mcp/self`;
}

/**
 * One card per page. The board item carries `repo`, so the site does not belong in the title —
 * a clean path is what the client reads on the card.
 */
/** What a page is, in words the client uses. Unknown kinds fall back to the kind itself. */
const KIND_LABEL: Record<string, string> = {
  home: "Home",
  plp: "Listagem",
  pdp: "Produto",
  search: "Busca",
  institutional: "Institucional",
  blog: "Blog",
  account: "Minha conta",
  checkout: "Checkout",
};

/**
 * A card title a client can read on the board. It used to be the bare path, so the home card was
 * titled "/" and a sampled listing "category-auto": correct, and meaningless to the person the
 * board exists for. Sampled pages have a placeholder instead of a path; say so instead of showing it.
 */
export function cardTitle(card: Pick<BoardCard, "path" | "kind">): string {
  const label = KIND_LABEL[card.kind] ?? card.kind;
  if (!card.path.startsWith("/")) return `${label} (página de amostra)`;
  return card.path === "/" ? label : `${label} · ${card.path}`;
}

/** Comments we wrote. Prefixed so reading client input back never echoes our own confirmations. */
export const PARITY_COMMENT_PREFIX = "[parity]";

const LANE_TEXT: Record<string, string> = {
  triage: "Em triagem: a captura ainda não ligou componentes a esta página.",
  backlog: "Na fila: falta construir os componentes abaixo.",
  building: "Em construção.",
  review: "Em revisão: PR aberto, aguardando os gates.",
  done: "Concluída: componentes construídos e comparação aprovada.",
};

/**
 * Markdown, because Studio renders it and the old `kind: … lane: … blocked by: …` lines collapsed
 * into one run-on sentence on the card.
 */
export function cardDescription(card: BoardCard): string {
  const where = card.path.startsWith("/") ? `\`${card.path}\`` : "página de amostra da captura";
  const lines = [
    `Migrar **${KIND_LABEL[card.kind] ?? card.kind}** (${where}) para o site novo.`,
    "",
    `**Status:** ${LANE_TEXT[card.column] ?? card.column}`,
  ];
  if (card.blockers.length) {
    lines.push("", "### O que falta", ...card.blockers.map((b) => `- [ ] ${b}`));
  }
  lines.push(
    "",
    "### Pronto quando",
    "- todos os componentes da página estão construídos",
    "- `parity heatmap` da página não acusa diferença de pixel (mobile e desktop)",
  );
  return lines.join("\n");
}

interface StudioItem {
  id: string;
  title: string;
  status: StudioStatus;
  virtualMcpId?: string | null;
  repo?: string | null;
}

interface RpcPayload {
  error?: { message?: string };
  result?: {
    isError?: boolean;
    content?: { text?: string }[];
    structuredContent?: unknown;
  };
}

/** SSE frames the JSON-RPC payload in `data:` lines; a plain JSON response does not. */
export function parseRpcBody(body: string): RpcPayload {
  const trimmed = body.trim();
  if (!trimmed.startsWith("event:") && !trimmed.startsWith("data:")) {
    return JSON.parse(trimmed) as RpcPayload;
  }
  const data = trimmed
    .split("\n")
    .filter((l) => l.startsWith("data:"))
    .map((l) => l.slice(5).trim())
    .filter(Boolean);
  const last = data[data.length - 1];
  if (!last) throw new Error("empty SSE response");
  return JSON.parse(last) as RpcPayload;
}

/**
 * Put a local file in the org's Library (`org` volume) and return a URL that renders on the board.
 *
 * Cards used to carry the screenshot's local path (`/Users/…/screenshots/x.png`), which nobody
 * reading the board can open. `PUT_PRESIGNED_URL` with a `_fs/` key uploads through Studio, and
 * `/api/<org>/fs/org/read` serves the file to any logged-in member of the org — and to nobody
 * else, which is right for screenshots of a client's store. A presigned GET would expire and
 * leave a broken image on a card that lives for months.
 *
 * Null when the endpoint names no org (a bare `/mcp/self` session) or the upload fails: the card
 * then keeps the path, as before.
 */
export async function uploadToLibrary(
  cfg: StudioConfig,
  localPath: string,
  libraryPath: string,
  call: ToolCaller = callTool,
  put: typeof fetch = fetch,
): Promise<string | null> {
  const base = cfg.url.match(/^(https?:\/\/[^/]+\/api\/[^/]+)\/mcp(\/|$)/)?.[1];
  if (!base) return null;
  const contentType = /\.webm$/i.test(localPath)
    ? "video/webm"
    : /\.jpe?g$/i.test(localPath)
      ? "image/jpeg"
      : "image/png";
  try {
    const { url } = await call<{ url?: string }>(cfg, "PUT_PRESIGNED_URL", {
      key: `_fs/org/${libraryPath}`,
      contentType,
    });
    if (!url) return null;
    const res = await put(url, {
      method: "PUT",
      headers: { "content-type": contentType },
      body: readFileSync(localPath),
      // Bounded like `callTool`: a storage that stops answering mid-upload must not hold the sweep.
      signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    });
    if (!res.ok) return null;
    return `${base}/fs/org/read?path=${encodeURIComponent(libraryPath)}`;
  } catch {
    return null;
  }
}

export type ToolCaller = <T>(cfg: StudioConfig, name: string, args: unknown) => Promise<T>;

/** Ceiling on one MCP `tools/call`, response body included. */
const CALL_TIMEOUT_MS = 120_000;

/** Minimal MCP `tools/call` over StreamableHTTP. Throws with the server's message on failure. */
export const callTool: ToolCaller = async <T>(
  cfg: StudioConfig,
  name: string,
  args: unknown,
): Promise<T> => {
  const res = await fetch(cfg.url, {
    method: "POST",
    // Bounded, body included (an event-stream that never closes would hold `res.text()` forever):
    // `sweep --board` files after the report, and a call that never answers kept the command from
    // returning. Generous: one call can create a card with its evidence.
    signal: AbortSignal.timeout(CALL_TIMEOUT_MS),
    headers: {
      "content-type": "application/json",
      // StreamableHTTP may answer with either; accept both and parse accordingly.
      accept: "application/json, text/event-stream",
      authorization: `Bearer ${cfg.token}`,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
  if (!res.ok) {
    throw new Error(`${name}: HTTP ${res.status} ${await res.text().catch(() => "")}`);
  }

  const payload = parseRpcBody(await res.text());
  if (payload.error) throw new Error(`${name}: ${payload.error.message ?? "unknown error"}`);
  const result = payload.result;
  if (result?.isError) {
    const text = result.content?.map((c) => c.text).join(" ") ?? "tool reported an error";
    throw new Error(`${name}: ${text}`);
  }
  return (result?.structuredContent ?? {}) as T;
};

export interface SyncResult {
  created: number;
  updated: number;
  skipped: number;
  /** Card id per page path — the caller persists these so the link survives a re-capture. */
  ids: Record<string, string>;
}

export interface SyncOptions {
  /** `owner/name`, stored on the card so the board knows which repo the work lives in. */
  repo?: string;
  /** Client-legible fixes to mirror alongside the page cards. */
  fixes?: FixCard[];
}

/**
 * Upsert one card per page, plus a card per client-legible fix. Idempotency comes from the id
 * stored on the page (preferred) and a title match as the recovery path — the task board has no
 * upsert, so without this every run would duplicate the whole board.
 */
export async function syncBoardToStudio(
  board: Board,
  cfg: StudioConfig,
  opts: SyncOptions = {},
  call: ToolCaller = callTool,
): Promise<SyncResult> {
  const existing = await call<{ items?: StudioItem[] }>(cfg, "TASK_BOARD_ITEM_LIST", {});
  // The list is the whole org, and titles are page paths: every migrated site has a "/" card. An
  // unscoped match updated another site's card, or a project-less one, instead of creating ours in
  // the project — and the project's board stayed empty while the sync reported success. Scope to
  // the project when there is one, else to the repo.
  const inScope = (i: StudioItem) =>
    cfg.project ? i.virtualMcpId === cfg.project : opts.repo ? i.repo === opts.repo : true;
  const scoped = (existing.items ?? []).filter(inScope);
  const byTitle = new Map(scoped.map((i) => [i.title, i]));
  const byId = new Map(scoped.map((i) => [i.id, i]));

  const result: SyncResult = { created: 0, updated: 0, skipped: 0, ids: {} };

  const upsert = async (
    title: string,
    description: string,
    status: StudioStatus,
    knownId?: string,
    legacyTitle?: string,
    forwardOnly = false,
  ): Promise<string | undefined> => {
    // `legacyTitle`: cards mirrored before titles became readable were titled with the bare path.
    // Matching it too keeps a re-run from duplicating every page's card.
    const found =
      (knownId ? byId.get(knownId) : undefined) ??
      byTitle.get(title) ??
      (legacyTitle ? byTitle.get(legacyTitle) : undefined);
    if (found) {
      // A fix list is a snapshot of PR state, not of the work: re-sending it moved a card that
      // `studio take` had put in_progress back to todo. Fix cards only ever move forward.
      const rank = (st: string) => TASK_STATUSES.indexOf(st as TaskStatus);
      const behind = forwardOnly && rank(found.status) > rank(status);
      await call(cfg, "TASK_BOARD_ITEM_UPDATE", {
        id: found.id,
        title,
        status: behind ? found.status : status,
        description,
      });
      result.updated += 1;
      return found.id;
    }
    const created = await call<{ item?: StudioItem }>(cfg, "TASK_BOARD_ITEM_CREATE", {
      title,
      description,
      status,
      ...(opts.repo ? { repo: opts.repo } : {}),
      ...(cfg.project ? { virtualMcpId: cfg.project } : {}),
    });
    result.created += 1;
    return created.item?.id;
  };

  for (const cards of Object.values(board.columns)) {
    for (const card of cards) {
      const status = LANE_TO_STUDIO[card.column];
      if (!status) {
        result.skipped += 1;
        continue;
      }
      const id = await upsert(
        cardTitle(card),
        cardDescription(card),
        status,
        card.boardItemId,
        card.path,
      );
      if (id) result.ids[card.path] = id;
    }
  }

  for (const fix of opts.fixes ?? []) {
    await upsert(
      fix.title,
      fixDescription(fix),
      FIX_STATE_TO_STUDIO[fix.state],
      undefined,
      undefined,
      true,
    );
  }

  return result;
}

export interface StudioComment {
  id: string;
  taskBoardItemId: string;
  authorId: string;
  body: string;
  resolved: boolean;
  createdAt: string;
}

/**
 * A client note on a page's card. This is the input channel: the client says "this component
 * should match the Brazil site, not Ecuador" on the card, and it becomes a proposed plan change.
 */
export interface ClientNote {
  path: string;
  boardItemId: string;
  commentId: string;
  body: string;
  createdAt: string;
}

/**
 * Read client comments off the page cards. Our own comments are filtered out by prefix — without
 * that, every confirmation we post would come back as fresh input on the next cycle.
 */
export async function fetchClientNotes(
  pages: { path: string; boardItemId: string }[],
  cfg: StudioConfig,
  call: ToolCaller = callTool,
): Promise<ClientNote[]> {
  const notes: ClientNote[] = [];
  for (const page of pages) {
    const res = await call<{ comments?: StudioComment[] }>(cfg, "TASK_BOARD_COMMENT_LIST", {
      taskBoardItemId: page.boardItemId,
    });
    for (const c of res.comments ?? []) {
      if (c.body.trimStart().startsWith(PARITY_COMMENT_PREFIX)) continue;
      if (c.resolved) continue;
      notes.push({
        path: page.path,
        boardItemId: page.boardItemId,
        commentId: c.id,
        body: c.body,
        createdAt: c.createdAt,
      });
    }
  }
  return notes;
}

/**
 * Post a confirmation back on the card, so the client sees their note turned into a decision.
 * Prefixed so `fetchClientNotes` skips it next cycle.
 */
export async function postParityComment(
  boardItemId: string,
  body: string,
  cfg: StudioConfig,
  call: ToolCaller = callTool,
): Promise<void> {
  await call(cfg, "TASK_BOARD_COMMENT_CREATE", {
    taskBoardItemId: boardItemId,
    body: `${PARITY_COMMENT_PREFIX} ${body}`,
  });
}

/**
 * A fix the client would recognise — "we fixed X" — mirrored so they see it without reading
 * GitHub. Deliberately NOT every issue: lint and bundle findings mean nothing to them and would
 * bury the board.
 */
export interface FixCard {
  title: string;
  body?: string;
  prUrl?: string;
  state: "open" | "in_review" | "closed";
}

const FIX_STATE_TO_STUDIO: Record<FixCard["state"], StudioStatus> = {
  open: "todo",
  in_review: "in_review",
  closed: "done",
};

function fixDescription(fix: FixCard): string {
  const lines: string[] = [];
  if (fix.body) lines.push(fix.body);
  // The PR link goes in the description rather than through TASK_BOARD_ITEM_PR_LINK, which
  // matches PRs to tasks by its own rules and cannot be pointed at a specific card.
  if (fix.prUrl) lines.push(`PR: ${fix.prUrl}`);
  return lines.join("\n");
}

/*
 * Reading and working the board — the other half. Everything above pushes parity's pages onto the
 * board; this is for picking up what is ON it, whoever put it there.
 */

/** The fields of a board item the task commands use. The API sends more; they pass through. */
export interface StudioTask {
  id: string;
  /** The human-facing number (`#471`). A string on the wire. */
  keySeq?: string | number | null;
  title: string;
  description?: string | null;
  status: string;
  priority?: string | null;
  type?: string | null;
  repo?: string | null;
  assigneeId?: string | null;
  statusSince?: string | null;
  createdAt?: string;
  updatedAt?: string;
}

export interface TaskBoard {
  items: StudioTask[];
  /** `owner/name` repos imported into the org — the valid values of a task's `repo`. */
  repos: string[];
  columns: { key: string; title?: string; position?: number }[];
}

/**
 * The whole board. `TASK_BOARD_ITEM_LIST` takes no filters, so every filter is the caller's —
 * on a real org that is hundreds of cards, most of them done or archived.
 */
export async function listTasks(
  cfg: StudioConfig,
  call: ToolCaller = callTool,
): Promise<TaskBoard> {
  const res = await call<Partial<TaskBoard>>(cfg, "TASK_BOARD_ITEM_LIST", {});
  // No list is not an empty board: it is a response this code does not understand, and "nothing to
  // do" is exactly the answer an agent looking for work would stop on.
  if (!Array.isArray(res.items))
    throw new Error("TASK_BOARD_ITEM_LIST: response has no items list");
  return { items: res.items, repos: res.repos ?? [], columns: res.columns ?? [] };
}

/**
 * A card by its id (`board_…`) or its number (`471` / `#471`). Numbers are what people say and
 * what the board shows; ids are what the API takes.
 */
export function findTask(items: StudioTask[], ref: string): StudioTask | undefined {
  const seq = ref.replace(/^#/, "");
  return (
    items.find((t) => t.id === ref) ??
    (/^\d+$/.test(seq) ? items.find((t) => String(t.keySeq) === seq) : undefined)
  );
}

export async function taskComments(
  cfg: StudioConfig,
  taskId: string,
  call: ToolCaller = callTool,
): Promise<StudioComment[]> {
  const res = await call<{ comments?: StudioComment[] }>(cfg, "TASK_BOARD_COMMENT_LIST", {
    taskBoardItemId: taskId,
  });
  return res.comments ?? [];
}

export interface TaskPr {
  url: string;
  number: number;
  title?: string | null;
  state?: "open" | "closed" | null;
  draft?: boolean | null;
  merged?: boolean | null;
}

export async function taskPrs(
  cfg: StudioConfig,
  taskId: string,
  call: ToolCaller = callTool,
): Promise<TaskPr[]> {
  const res = await call<{ prs?: TaskPr[] }>(cfg, "TASK_BOARD_ITEM_PRS_GET", {
    taskBoardItemId: taskId,
  });
  return res.prs ?? [];
}

/**
 * Columns where landing a card starts the board's agent. Moving a card is not a neutral act on a
 * board with automations: dropping it in such a column kicks off a run — and spends — whether or
 * not that was the point. The API does not warn; the caller has to ask.
 */
export async function automatedColumns(
  cfg: StudioConfig,
  call: ToolCaller = callTool,
): Promise<string[]> {
  // TASK_BOARD_AUTOMATION_LIST is gone; automations are generic now and a board trigger is one
  // trigger kind among cron/webhook/event. Only an active `board_column_transition` starts a run.
  const res = await call<{
    automations?: { active?: boolean; board_triggers?: { type: string; column_key: string }[] }[];
  }>(cfg, "AUTOMATION_LIST", cfg.project ? { virtual_mcp_id: cfg.project } : {});
  return (res.automations ?? [])
    .filter((a) => a.active !== false)
    .flatMap((a) => a.board_triggers ?? [])
    .filter((t) => t.type === "board_column_transition")
    .map((t) => t.column_key);
}

export async function moveTask(
  cfg: StudioConfig,
  taskId: string,
  status: string,
  call: ToolCaller = callTool,
): Promise<void> {
  await call(cfg, "TASK_BOARD_ITEM_UPDATE", { id: taskId, status });
}
