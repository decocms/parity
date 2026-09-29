/**
 * Write content to VTEX's Content Platform — the CMS behind FastStore v4 — so a migration stops
 * ending with someone retyping the merchant's pages into the Admin.
 *
 * The API is not documented publicly; the routes here were read off the Admin's own bundle and
 * confirmed against a live account. Three things cost real time to find out, so they are
 * invariants of this module rather than caller responsibilities:
 *
 * 1. Auth is `Authorization: Bearer <token>`. The `VtexIdclientAutCookie` cookie does NOT work,
 *    even though the same token value is what the browser sends as that cookie.
 * 2. A wrong path answers `400 Missing account name in URL parameters` or `401`, which reads like
 *    an auth problem and is not. Route shape is the usual suspect, not the credential.
 * 3. Saving is a git-style commit, not a PUT: `POST .../branches/<id>/commits` carrying the whole
 *    `data` plus the `baseHash` it was read at. Same call creates and updates.
 */

import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

const MANAGE = "api/content-platform/manage";
const SCHEMAS = "api/content-platform/schemas";
/** The delivery/data plane — what the storefront reads. See `getDeliveryEntry`. */
const DATA = "api/content-platform/data";
/** A ceiling, not an expectation: it exists so a server that ignores `page` cannot loop us forever. */
const MAX_ENTRY_PAGES = 100;

export interface Config {
  /** VTEX account, e.g. `electroluxecfaststore`. */
  account: string;
  /** Store id inside the account, e.g. `electrolux`. Not the same thing as the account. */
  store: string;
  token: string;
}

export interface ManageRequest {
  path: string;
  method?: "GET" | "POST" | "PUT" | "DELETE";
  body?: unknown;
}

/**
 * Injected so tests can record calls instead of mocking `fetch`, matching `ToolCaller` in
 * `board/studio.ts` in parity.
 */
export type ManageCaller = <T>(cfg: Config, req: ManageRequest) => Promise<T>;

/**
 * The token the `vtex` toolbelt writes on `vtex login`. Reading it beats asking for a second
 * credential: whoever runs a migration is already logged into the account.
 */
export function tokenFromVtexSession(home: string = homedir()): string | null {
  try {
    const raw = readFileSync(join(home, ".config", "configstore", "vtex.json"), "utf8");
    const token = (JSON.parse(raw) as { token?: string }).token;
    return token && token.length > 0 ? token : null;
  } catch {
    return null;
  }
}

/**
 * The token from the environment. `PARITY_CMS_*` is what this CLI read while it lived inside parity;
 * migrations in flight still export those, so they keep working as a fallback.
 */
export function envToken(env: NodeJS.ProcessEnv = process.env): string | undefined {
  return env.VTEX_CMS_TOKEN ?? env.PARITY_CMS_TOKEN;
}

export interface Target {
  account?: string;
  store?: string;
}

/** Where `vtex-cms login` remembers the account and store, so every later call needs no env. */
export function savedTargetFile(home: string = homedir()): string {
  return join(home, ".config", "vtex-cms", "config.json");
}

function readSavedTarget(home: string): Target {
  try {
    const raw = JSON.parse(readFileSync(savedTargetFile(home), "utf8")) as Record<string, unknown>;
    return {
      account: typeof raw.account === "string" ? raw.account : undefined,
      store: typeof raw.store === "string" ? raw.store : undefined,
    };
  } catch {
    return {};
  }
}

export function saveTarget(
  target: { account: string; store: string },
  home: string = homedir(),
): string {
  const file = savedTargetFile(home);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(target, null, 2)}\n`);
  return file;
}

/**
 * Env first (`VTEX_CMS_*`, then the old `PARITY_CMS_*`), then what `login` saved.
 *
 * The saved store is only borrowed when it belongs to the account in use. A store id is scoped to
 * its account, and a wrong one answers `200 []` rather than an error (#324) — so pairing an env
 * account with a store saved for a different one would read as "this account has no content".
 */
export function resolveTarget(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): Target {
  const account = env.VTEX_CMS_ACCOUNT ?? env.PARITY_CMS_ACCOUNT;
  const store = env.VTEX_CMS_STORE ?? env.PARITY_CMS_STORE;
  const saved = readSavedTarget(home);
  if (!account) return { account: saved.account, store: store ?? saved.store };
  return { account, store: store ?? (saved.account === account ? saved.store : undefined) };
}

/**
 * Returns null when anything is missing, like `studioConfigFromEnv` in parity — the caller prints
 * what to do instead of getting a stack trace.
 */
export function loadConfig(
  env: NodeJS.ProcessEnv = process.env,
  home: string = homedir(),
): Config | null {
  const { account, store } = resolveTarget(env, home);
  const token = envToken(env) ?? tokenFromVtexSession(home);
  if (!account || !store || !token) return null;
  return { account, store, token };
}

function baseUrl(cfg: Config): string {
  return `https://${cfg.account}.myvtex.com`;
}

export const callManage: ManageCaller = async <T>(cfg: Config, req: ManageRequest): Promise<T> => {
  const method = req.method ?? "GET";
  const res = await fetch(`${baseUrl(cfg)}/${req.path}`, {
    method,
    headers: {
      authorization: `Bearer ${cfg.token}`,
      accept: "application/json",
      ...(req.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(req.body === undefined ? {} : { body: JSON.stringify(req.body) }),
  });
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    throw new Error(`${method} ${req.path}: HTTP ${res.status} ${text.slice(0, 300)}`);
  }
  return (text ? JSON.parse(text) : {}) as T;
};

export interface Branch {
  id: string;
  name: string;
  description?: string | null;
  /** Set once the branch was merged, or when a merge is scheduled for it. */
  mergedAt?: string | null;
  /** A dev branch pins a schema version, for trying a schema before publishing it. */
  isDev?: boolean;
  schemaVersion?: string | null;
  updatedAt?: string;
}

export interface EntrySummary {
  id: string;
  name: string;
  contentTypeId: string;
  storeId: string;
  updatedAt?: string;
  search_keywords?: string[];
  branches?: { branchId: string; branchName: string }[];
}

export interface EntryVersion {
  entryId: string;
  contentType: string;
  branchId: string;
  commitId: string;
  baseHash: string;
  entryName: string | null;
  identifierKeys: unknown;
  searchKeywords: string[] | null;
  data: Record<string, unknown>;
}

export async function listBranches(
  cfg: Config,
  call: ManageCaller = callManage,
): Promise<Branch[]> {
  return call<Branch[]>(cfg, { path: `${MANAGE}/${cfg.account}/${cfg.store}/branches` });
}

/**
 * Every entry, across as many pages as the account has.
 *
 * This used to read page 1 only, and nothing said so. Past 100 entries that is not a slow listing,
 * it is a wrong one: `create` finds the copy it just made by diffing two listings, so a copy that
 * lands on page 2 reads as "0 new entries" and is left behind on `main`; `doctor` checks the store
 * id against the first hundred alone. Page until a short page comes back, and refuse — rather than
 * truncate — if that never happens.
 */
export interface EntryFilters {
  contentType?: string;
  /** Substring of the entry name, as the Admin's search box sends it. */
  name?: string;
  /** `YYYY-MM-DD` — entries updated since then (the Admin's date filter). */
  since?: string;
  /** Only entries that have a version on this branch. */
  branch?: string;
}

export async function listEntries(
  cfg: Config,
  opts: EntryFilters & { pageSize?: number } = {},
  call: ManageCaller = callManage,
): Promise<EntrySummary[]> {
  const pageSize = opts.pageSize ?? 100;
  const all: EntrySummary[] = [];
  for (let page = 1; page <= MAX_ENTRY_PAGES; page += 1) {
    const params = new URLSearchParams({
      contentTypes: opts.contentType ?? "",
      page: String(page),
      pageSize: String(pageSize),
    });
    // Same query keys the Admin's entry list sends. Unset filters are left out, as it does.
    if (opts.name) params.set("name", opts.name);
    if (opts.since) params.set("lastUpdated", opts.since);
    if (opts.branch) params.set("branch", opts.branch);
    const res = await call<{ entries?: EntrySummary[] }>(cfg, {
      path: `${MANAGE}/${cfg.account}/entries?${params}`,
    });
    const entries = res.entries ?? [];
    all.push(...entries);
    if (entries.length < pageSize) return all;
  }
  throw new Error(
    `listEntries: still full after ${MAX_ENTRY_PAGES} pages of ${pageSize} — refusing to return a truncated list.`,
  );
}

/**
 * A branch only carries entries somebody changed on it; everything else it inherits from `main`.
 * Asking for an untouched entry answers `404 ENTRY_VERSIONS_NOT_FOUND`, which reads like the entry
 * does not exist. It does — so fall back to `main` and report where the content came from, because
 * that is the normal state for the first edit of any entry on a fresh branch.
 */
export async function getLastVersion(
  cfg: Config,
  args: { contentType: string; entryId: string; branchId: string },
  call: ManageCaller = callManage,
): Promise<EntryVersion & { inheritedFromMain?: boolean }> {
  const { contentType, entryId, branchId } = args;
  const at = (branch: string) =>
    call<EntryVersion>(cfg, {
      path: `${MANAGE}/${cfg.account}/${cfg.store}/${contentType}/entries/${entryId}/last-version?branchId=${branch}`,
    });
  try {
    return await at(branchId);
  } catch (err) {
    const missing = err instanceof Error && /ENTRY_VERSIONS_NOT_FOUND/.test(err.message);
    if (!missing || branchId === "main") throw err;
    const base = await at("main");
    return { ...base, branchId, inheritedFromMain: true };
  }
}

export interface CommitInput {
  branchId: string;
  contentTypeId: string;
  entryId: string;
  entryName: string | null;
  /** `null` only for an entry that has no versions yet — see `duplicateEntry`. */
  baseHash: string | null;
  data: Record<string, unknown>;
  message: string;
  author: string;
  identifierKeys?: unknown;
  searchKeywords?: string[] | null;
}

export interface CommitResult {
  id: string;
  hash: string;
  branchId: string;
  entryId: string;
}

/**
 * Updates an entry that already exists. It does NOT create one.
 *
 * That distinction was wrong here until it was tested: committing with an entryId nobody has used
 * answers `404 ENTRY_NOT_FOUND`, even with a payload the endpoint otherwise accepts (verified
 * against a live account with `identifierKeys: null`, `search_keywords: []` and locale-switched
 * `data`). The entry has to exist first, and `duplicateEntry` is how it comes to exist.
 *
 * `commitType` is deliberately absent. The Admin only sends it when restoring a version
 * (`"restored"`); sending `"update"` on a normal save fails with a 500 from the INSERT into the
 * `commits` table, which looks like an outage and is a bad request.
 */
export async function commitEntry(
  cfg: Config,
  input: CommitInput,
  call: ManageCaller = callManage,
): Promise<CommitResult> {
  // `null` is the one legitimate absence: an entry that has no version yet. Missing or empty is a
  // caller that lost the hash, and committing without it would clobber whatever is there.
  if (input.baseHash === undefined || input.baseHash === "") {
    throw new Error(
      "commitEntry: baseHash is required — it is the lock against clobbering a concurrent edit",
    );
  }
  return call<CommitResult>(cfg, {
    path: `${MANAGE}/${cfg.account}/${cfg.store}/branches/${input.branchId}/commits`,
    method: "POST",
    body: {
      author: input.author,
      contentTypeId: input.contentTypeId,
      message: input.message,
      data: input.data,
      entryId: input.entryId,
      entryName: input.entryName,
      baseHash: input.baseHash,
      identifierKeys: input.identifierKeys ?? null,
      search_keywords: input.searchKeywords ?? null,
    },
  });
}

/**
 * Calls the platform's own `undo` endpoint. This is NOT a safe rollback: on an entry with a single
 * version — which is every entry `vtex-cms create` makes — dropping "the changes" and destroying
 * the entry are the same operation, and the platform does the latter. Use `vtex-cms restore`
 * (re-commit a backup file with a fresh baseHash) for an actual, non-destructive revert.
 */
export async function undoEntry(
  cfg: Config,
  args: { branchId: string; entryId: string },
  call: ManageCaller = callManage,
): Promise<void> {
  await call(cfg, {
    path: `${MANAGE}/${cfg.account}/${cfg.store}/branches/${args.branchId}/entries/${args.entryId}/undo`,
    method: "DELETE",
  });
}

/**
 * The Content Platform has no create-entry endpoint. Duplicating one is the only way an entry
 * comes into existence — the Admin's own "create" screen is a Next.js form that crashes on this
 * account (React #185), so this is not a workaround for a broken UI, it is the whole API.
 *
 * The copy lands on `main` named `"<source> - Copy"`, carrying the source's versions. It answers
 * `200` with an empty body, so the caller has to diff the entry list to learn the new id.
 */
export async function duplicateEntry(
  cfg: Config,
  args: { entryId: string },
  call: ManageCaller = callManage,
): Promise<void> {
  await call(cfg, {
    path: `${MANAGE}/${cfg.account}/${cfg.store}/entries/${args.entryId}/duplicate`,
    method: "POST",
  });
}

/** Destroys an entry and every version of it, on every branch. The rollback for a failed create. */
export async function deleteEntry(
  cfg: Config,
  args: { entryId: string },
  call: ManageCaller = callManage,
): Promise<void> {
  await call(cfg, {
    path: `${MANAGE}/${cfg.account}/${cfg.store}/entries/${args.entryId}`,
    method: "DELETE",
  });
}

/** The entry's display name in the Admin listing — not the slug, which lives in the version data. */
export async function renameEntry(
  cfg: Config,
  args: { entryId: string; name: string },
  call: ManageCaller = callManage,
): Promise<void> {
  await call(cfg, {
    path: `${MANAGE}/${cfg.account}/${cfg.store}/entries/${args.entryId}/rename`,
    method: "PUT",
    body: { name: args.name },
  });
}

export interface ContentType {
  $singleton?: boolean;
  identifierKeys?: string[];
  title?: string;
  properties?: Record<string, unknown>;
}

/** Lives outside `manage/` — the schema registry is a different service. */
export async function getContentTypes(
  cfg: Config,
  call: ManageCaller = callManage,
): Promise<Record<string, ContentType>> {
  return call<Record<string, ContentType>>(cfg, {
    path: `${SCHEMAS}/${cfg.account}.${cfg.store}/content-types`,
  });
}

/**
 * The registry entry itself, one level up from `content-types`. `$id` on this response carries the
 * currently published version — see `listSchemaVersions` below for the full history, read from the
 * registry's own host rather than this account-scoped one.
 */
export async function getSchemaMeta(
  cfg: Config,
  call: ManageCaller = callManage,
): Promise<{ $id?: string; [key: string]: unknown }> {
  return call<{ $id?: string }>(cfg, { path: `${SCHEMAS}/${cfg.account}.${cfg.store}` });
}

/**
 * The schema registry lives on a different host entirely — not `{account}.myvtex.com`, the one
 * every other call in this module hits. Confirmed by reading `@vtex/cli-plugin-content`'s own
 * `upload-schema` command and its `registry.ts` module (the actual implementation behind
 * `vtex content upload-schema`), not by probing: this is the literal client that command uses, only
 * ported here so `vtex-cms schema push` can be non-interactive.
 */
const REGISTRY_BASE = "https://api.vtexcommercestable.com.br/api/content-platform/schemas";

export interface SchemaVersionRow {
  version?: string;
  major?: number;
  minor?: number;
  patch?: number;
}

/** Same DI shape as `ManageCaller`, for the registry's own host. */
export type RegistryCaller = <T>(
  cfg: Config,
  path: string,
  init?: { method?: "GET" | "PUT"; body?: unknown },
) => Promise<T>;

export const callRegistry: RegistryCaller = async <T>(
  cfg: Config,
  path: string,
  init: { method?: "GET" | "PUT"; body?: unknown } = {},
): Promise<T> => {
  const method = init.method ?? "GET";
  const res = await fetch(`${REGISTRY_BASE}/${path}`, {
    method,
    headers: {
      authorization: `Bearer ${cfg.token}`,
      accept: "application/json",
      ...(init.body === undefined ? {} : { "content-type": "application/json" }),
    },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    throw new Error(`${method} ${path}: HTTP ${res.status} ${text.slice(0, 300)}`);
  }
  return (text ? JSON.parse(text) : {}) as T;
};

/**
 * Every published version for `{account}.{store}`, oldest call first. The registry answers 404 for
 * a schema with no versions yet — that is "none published", not an error, matching
 * `fetchSchemaVersionsForSchema` in the CLI's own `registry.ts`.
 */
export async function listSchemaVersions(
  cfg: Config,
  call: RegistryCaller = callRegistry,
): Promise<SchemaVersionRow[]> {
  try {
    const rows = await call<SchemaVersionRow[]>(cfg, `${cfg.account}.${cfg.store}/versions`);
    return Array.isArray(rows) ? rows : [];
  } catch (err) {
    if (err instanceof Error && /HTTP 404/.test(err.message)) return [];
    throw err;
  }
}

/**
 * Publishes a schema at an explicit version. `schema.$id` must already be
 * `{account}.{store}@{version}` — the registry rejects anything else, per `sendToRegistry` in the
 * CLI's own `registry.ts`. Same call whether the version is new or (if this ever races another
 * publish) already taken, in which case the registry itself answers the conflict.
 */
export async function publishSchema(
  cfg: Config,
  schema: Record<string, unknown>,
  call: RegistryCaller = callRegistry,
): Promise<void> {
  const id = typeof schema.$id === "string" ? schema.$id : "";
  if (!id.includes("@")) {
    throw new Error(
      "publishSchema: schema.$id must include an explicit version (account.store@1.0.0).",
    );
  }
  await call(cfg, id, { method: "PUT", body: schema });
}

/**
 * The DELIVERY (data-plane) read — a third host, and the only one the storefront itself uses.
 *
 * Everything above talks to the control plane (`manage/`, the authoring shape). This is what
 * `@faststore/core` actually renders from, via `@vtex/client-cp`'s `getEntryBySlug`, and the two
 * disagree in a way that has already cost a live page: the control plane happily returns content
 * the data plane drops (#349).
 *
 * Two confirmed properties, from that client's source and from a live request:
 * - **Unauthenticated.** `@vtex/client-cp` sends no auth header here; it serves the public
 *   storefront. No `Authorization` is set below for the same reason.
 * - `sections` comes back a FLAT ARRAY of `{$componentKey, ...props}` when the entry is healthy.
 *   A non-array is exactly the #349 failure: the storefront's parser does
 *   `Array.isArray(rawSections) ? … : []`, so the page renders empty with no error anywhere.
 *
 * Only published content is visible here, so a commit on a working branch legitimately will not
 * appear — callers must not treat that as a failure.
 */
export type DeliveryCaller = <T>(cfg: Config, path: string) => Promise<T>;

export interface DeliveryEntry {
  slug?: string;
  sections?: unknown;
  [key: string]: unknown;
}

export const callDelivery: DeliveryCaller = async <T>(cfg: Config, path: string): Promise<T> => {
  const res = await fetch(`https://${cfg.account}.vtexcommercestable.com.br/${path}`, {
    headers: { accept: "application/json" },
  });
  const text = await res.text().catch(() => "");
  if (!res.ok) {
    throw new Error(`GET ${path}: HTTP ${res.status} ${text.slice(0, 300)}`);
  }
  return (text ? JSON.parse(text) : {}) as T;
};

export async function getDeliveryEntry(
  cfg: Config,
  args: { contentType: string; slug: string },
  call: DeliveryCaller = callDelivery,
): Promise<DeliveryEntry> {
  // The client strips the leading slash before building this path; `/cuida` is addressed as
  // `.../entries/slug/cuida`.
  const slug = args.slug.replace(/^\//, "");
  return call<DeliveryEntry>(
    cfg,
    `${DATA}/${cfg.account}/${cfg.store}/${args.contentType}/entries/slug/${slug}`,
  );
}

/*
 * Branch lifecycle. None of this is in the public docs either; the calls below are verbatim what
 * the Admin's Content Platform UI (content-platform-ui, a Next.js app) sends from its API module —
 * same paths, same bodies. `isDev`/`schemaVersion` are the Admin's "dev branch" toggle, which pins
 * the branch to a schema version; a plain content branch sends `isDev: false` and no version.
 */

export async function createBranch(
  cfg: Config,
  args: { name: string; description?: string; author: string },
  call: ManageCaller = callManage,
): Promise<Branch | null> {
  const res = await call<Partial<Branch> | null>(cfg, {
    path: `${MANAGE}/${cfg.account}/${cfg.store}/branches`,
    method: "POST",
    body: {
      name: args.name,
      description: args.description ?? "",
      author: args.author,
      isDev: false,
    },
  });
  // The Admin never reads the response — it refetches the list. Trust an id if one came back and
  // let the caller find it by name otherwise, the same way `create` finds its duplicate.
  return res && typeof res.id === "string" ? (res as Branch) : null;
}

/** Drops the branch and every unmerged change on it. The Admin sends the author in the body. */
export async function deleteBranch(
  cfg: Config,
  args: { branchId: string; author: string },
  call: ManageCaller = callManage,
): Promise<void> {
  await call(cfg, {
    path: `${MANAGE}/${cfg.account}/${cfg.store}/branches/${args.branchId}`,
    method: "DELETE",
    body: { author: args.author },
  });
}

/** What the Admin runs before offering "publish". The response shape is not pinned here. */
export async function validateBranch(
  cfg: Config,
  args: { branchId: string },
  call: ManageCaller = callManage,
): Promise<unknown> {
  return call(cfg, {
    path: `${MANAGE}/${cfg.account}/${cfg.store}/branches/${args.branchId}/validate`,
  });
}

export interface EntryVersionRow {
  branchId: string;
  branchName: string;
  isDeleteFromMainOnMerge?: boolean;
}

/**
 * Where an entry has versions — one row per branch that touched it, `main` included. The Admin
 * reads this before every "undo changes" / "delete from main" decision, because the platform does
 * not make those decisions itself: it accepts the call and leaves whatever state results.
 */
export async function listEntryVersions(
  cfg: Config,
  args: { contentType: string; entryId: string },
  call: ManageCaller = callManage,
): Promise<EntryVersionRow[]> {
  const res = await call<unknown>(cfg, {
    path: `${MANAGE}/${cfg.account}/${cfg.store}/${args.contentType}/entries/${args.entryId}/versions`,
  });
  if (!Array.isArray(res)) {
    throw new Error(
      `versions of ${args.entryId}: expected a list, got ${res === null ? "null" : typeof res}`,
    );
  }
  return res as EntryVersionRow[];
}

/**
 * Deletion as a branch change: the entry stays live on `main` until the branch is merged, and the
 * mark is undone like any other branch change. This is the delete a migration wants — reviewable
 * and reversible — as opposed to `deleteEntry`, which is immediate and everywhere.
 */
export async function markDeleteOnMerge(
  cfg: Config,
  args: { branchId: string; entryId: string; author: string },
  call: ManageCaller = callManage,
): Promise<void> {
  await call(cfg, {
    path: `${MANAGE}/${cfg.account}/${cfg.store}/branches/${args.branchId}/entries/${args.entryId}/delete-on-merge`,
    method: "POST",
    // Verbatim the Admin's message, so the entry's history reads the same whoever marked it.
    body: { author: args.author, message: "Marked for delete from main on merge" },
  });
}

/**
 * The Admin page for an entry, or for the branch list. Routes are the Admin UI's own
 * (`/content-platform/branches/[branchId]/form/[storeId]/[content-type]/entries/[id]`), and `main`
 * is addressed by the literal id `main`, as the UI does.
 */
export function adminUrl(
  cfg: Pick<Config, "account" | "store">,
  target?: { branchId: string; contentType: string; entryId: string },
): string {
  const base = `https://${cfg.account}.myvtex.com/admin/content-platform/branches`;
  if (!target) return base;
  return `${base}/${target.branchId}/form/${cfg.store}/${target.contentType}/entries/${target.entryId}`;
}

/*
 * Read-only views the Admin's Content Platform UI builds its screens from. Shapes are the ones its
 * components read; anything it does not read is passed through untouched rather than guessed at.
 */

export interface Store {
  id: string;
  name?: string;
  [key: string]: unknown;
}

/** The account's stores. What `login` should have asked from the start instead of inferring. */
export async function listStores(
  cfg: Pick<Config, "account" | "token">,
  call: ManageCaller = callManage,
): Promise<Store[]> {
  const res = await call<unknown>(cfg as Config, {
    path: `${MANAGE}/${cfg.account}/stores?page=1&pageSize=50`,
  });
  if (!Array.isArray(res)) {
    throw new Error(`stores: expected a list, got ${res === null ? "null" : typeof res}`);
  }
  return res as Store[];
}

/** How an entry stands on a branch, in the Admin's own four words. */
export type BranchEntryTag = "main" | "new" | "changed" | "deleteFromMainOnMerge";

export interface BranchEntry {
  id: string;
  name: string;
  tag: BranchEntryTag;
  storeId: string;
  contentTypeId: string;
  [key: string]: unknown;
}

export interface BranchEntries {
  entries: BranchEntry[];
  totalChanges?: number;
  totalNew?: number;
  totalEntries?: number;
}

/**
 * Every entry as seen from a branch, each tagged with how it differs from `main`. The totals are
 * the server's; the list is paged the same way `listEntries` is, and for the same reason.
 */
export async function listBranchEntries(
  cfg: Config,
  args: { branchId: string; contentType?: string; pageSize?: number },
  call: ManageCaller = callManage,
): Promise<BranchEntries> {
  const pageSize = args.pageSize ?? 100;
  const out: BranchEntries = { entries: [] };
  for (let page = 1; page <= MAX_ENTRY_PAGES; page += 1) {
    const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
    if (args.contentType) params.set("contentTypes", args.contentType);
    const res = await call<Partial<BranchEntries>>(cfg, {
      path: `${MANAGE}/${cfg.account}/${cfg.store}/branches/${args.branchId}/entries?${params}`,
    });
    // A missing list is not "nothing changed" — that is the answer a reviewer is hoping for, so it
    // must never be what a malformed response produces.
    if (!Array.isArray(res.entries))
      throw new Error("branch entries: response has no entries list");
    const entries = res.entries;
    out.entries.push(...entries);
    out.totalChanges = res.totalChanges;
    out.totalNew = res.totalNew;
    out.totalEntries = res.totalEntries;
    if (entries.length < pageSize) return out;
  }
  throw new Error(
    `branch entries: still full after ${MAX_ENTRY_PAGES} pages of ${pageSize} — refusing to return a truncated list.`,
  );
}

/** An entry's commit history. The shape is not pinned — the Admin page that reads it was not available to read. */
export async function getEntryHistory(
  cfg: Config,
  args: { contentType: string; entryId: string },
  call: ManageCaller = callManage,
): Promise<unknown> {
  return call(cfg, {
    path: `${MANAGE}/${cfg.account}/${cfg.store}/${args.contentType}/entries/${args.entryId}/history`,
  });
}

/**
 * One past version of an entry. The Admin renders it with the same component it renders
 * `last-version` with, so it is the same shape — which is what lets `pull --version-id` write a file
 * `restore` can re-commit.
 */
export async function getEntryVersion(
  cfg: Config,
  args: { contentType: string; entryId: string; versionId: string },
  call: ManageCaller = callManage,
): Promise<EntryVersion> {
  return call<EntryVersion>(cfg, {
    path: `${MANAGE}/${cfg.account}/${cfg.store}/${args.contentType}/entries/${args.entryId}/versions/${args.versionId}`,
  });
}

export interface LocalesConfig {
  default?: string;
  localesList?: { id: string; name?: string; fallback?: string | null; active?: boolean }[];
  [key: string]: unknown;
}

/** The store's locales and which one is the default — the keys every per-locale leaf is switched on. */
export async function getLocalesConfig(
  cfg: Config,
  call: ManageCaller = callManage,
): Promise<LocalesConfig> {
  return call<LocalesConfig>(cfg, { path: `${MANAGE}/${cfg.account}/${cfg.store}/locales/config` });
}

/**
 * Which schema the store resolves to — `{schema, binding}` — at a version, or at whatever is
 * current when none is given. Same call the Admin makes to decide what an entry is validated against.
 */
export async function getSchemaResolution(
  cfg: Config,
  args: { version?: string } = {},
  call: ManageCaller = callManage,
): Promise<{ schema?: { $id?: string }; binding?: unknown }> {
  const id = args.version
    ? `${cfg.account}.${cfg.store}@${args.version}`
    : `${cfg.account}.${cfg.store}`;
  return call(cfg, { path: `${SCHEMAS}/${id}/resolution` });
}
