import { createHash, randomUUID } from "node:crypto";
import { createWriteStream, existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { once } from "node:events";
import { type IncomingMessage, type ServerResponse, createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { homedir } from "node:os";
import { basename, dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { openDesign } from "../design/provider.ts";
import { McpHttpClient, publishFig, remoteConfig } from "../design/remote.ts";
import { openFigBlob } from "../design/fig/zip.ts";
import { addTask, dirExists, readEvents, readJson } from "../hub/data.ts";
import { HUB_ASKED, askPrompt, messageReader } from "../hub/session-ask.ts";
import { emitEvent } from "../events.ts";
import { readTasks } from "../task/inbox.ts";
import { intakeGaps } from "../intake/gaps.ts";
import { type LaunchOptions, type LaunchResult, launchMigration, slugFor } from "../intake/launch.ts";
import { confirmContract, contractView } from "../hub/contract.ts";
import { parseIntake } from "../intake/schema.ts";
import { type SiteDirectory, fleetDirectoryFromEnv, searchSites, webDirectory } from "../intake/site-directory.ts";
import { runPageLoopIn } from "../commands/loop-page.ts";
import { readToolUsage } from "../commands/tools.ts";
import { runRunLoop } from "../hub/run-loop.ts";
import { hubOnlyNow } from "../hub/hub-only.ts";
import { type JoinBoard, joinBoard } from "../hub/joined-workers.ts";
import { runSteps } from "../hub/run-steps.ts";
import { loadPlanBoard } from "../hub/plan-board.ts";
import { runStartRefusal, runView } from "../hub/run-start.ts";
import { workerKind, workerRefusal } from "../hub/container-worker.ts";
import { type ApprovalSeal, createApprovalSeal } from "../hub/approval-seal.ts";
import { HUB_UI_MIME, HUB_UI_URI, OWNER_WRITE_TOOLS, hubTools } from "../hub/tools.ts";
import { findPage, loadPlan } from "../migrate/plan.ts";
import { defaultUiDir, hubAppHtml } from "../hub/app.ts";
import { HUB_HTML } from "../hub/ui.ts";
import { type AccessConfig, accessVerifier } from "./access-jwt.ts";
import { type JsonRpcResponse, type ToolDef, dispatch, fail, json, parseLine } from "../mcp/rpc.ts";
import { getPackageVersion } from "../util/version.ts";
import {
  type LocalSource,
  type Migration,
  type RemoteSource,
  isRemote,
  localMigration,
  remoteMigration,
} from "./hub-migration.ts";
import { capacityView, machineCapacity } from "../hub/milestones.ts";
import { agentsOnHub, setMachineRules } from "../hub/machines.ts";
import { askDrift, driftView, liveOnly, runDriftNow } from "../hub/drift-now.ts";
import { askGoldenAgain, goldenAgainView, runGoldenAgain } from "../hub/golden-again.ts";
import { recordingAgainShots } from "../hub/recorded.ts";
import { leaseHolder } from "../hub/run-router-input.ts";
import { askedScenarios, candidateCommit, inlineImages, measureArgs, measureNow, measureRefusal, measureView, pagesOf, readingRun, scenarioPages } from "../hub/measure-now.ts";
import { parityProcess } from "../hub/page-loop.ts";
import { runPathsFor } from "../storage/fs.ts";
import { type ChatMigration, generalChat } from "../hub/general-chat.ts";
import { withGitAccess } from "../hub/org-git.ts";
import { postWebhook, startNotifier, webhookBody } from "../hub/notify.ts";
import { type ChatFetch, type ChatWatched, chatClient, chatSay, chatConfig, clearChatCheck, explainChatStatus, firstDelivery, handleEvent, parseChatRoomLink, readChat, readChatState, recordChatCheck, recordInbound, startChatSink, testChat, verifyEvent, writeChatConfig } from "../hub/chat-bot.ts";
import { wakeSession } from "../task/wake.ts";
import { SUBSCRIPTION_REFUSED, createAccounts, createOrgAccounts } from "./hub-accounts.ts";
import { relayDoor, workerDoor } from "./hub-workers.ts";
import { createStoreSources } from "./store-source.ts";
import { type Logins, createLogins } from "./hub-login.ts";
import type { ToolKind } from "./org-tools.ts";
import { type Given, SETTING_KEYS, type SettingKey, createSettings } from "./hub-settings.ts";
import { readQuestions } from "../questions.ts";
import { intakeApi } from "./intake-routes.ts";
import { DENIED_TEXT, type Person, type SignInOptions, createSignIn, secureOrigin } from "./hub-sign-in.ts";
import { liveStopAll } from "../hub/component-live.ts";
import { compareAddress, createCompare } from "./hub-compare.ts";
import { LOCAL_ADMIN_PATH, canSignInLocally, createLocalAdmin } from "./hub-local-admin.ts";
import { HUB_COOKIE, cookieOf, isLoopback, readBody, safeEq, send, sendJson, sha } from "./hub-util.ts";
import type { ServerHandle } from "./proxy-server.ts";

/**
 * `parity hub`: the migration on a phone, and the same thing as an MCP server.
 *
 * One server, two commands. `parity hub` and `parity cockpit` both start this
 * server and serve the same `packages/cockpit` React app (built into
 * `dist/cockpit` next to `cli.js`). The only difference is the `writes` flag on
 * the local source, which only `parity cockpit` sets: it mounts the cockpit's
 * write routes (`cockpit.ts`: plan decisions, headless-claude tasks, settings,
 * PRs) and the legacy page, and is refused on anything but loopback. Without
 * it — the hub — those routes 404, `/api/context` says `writes: false`, and the
 * app renders no control that would call them. The vanilla page stays at
 * `/lite`. `/proxy` (the compare panes) fetches only the prod and candidate
 * hosts, for both commands.
 *
 * Auth. Loopback with no token is open (same trust as the cockpit). Any other
 * host REQUIRES a token and refuses to start without one. Browsers present it
 * once as `?token=`, which becomes an HttpOnly SameSite=Strict cookie holding a
 * hash of it; MCP clients send `Authorization: Bearer`. Comparisons hash both
 * sides first so they are constant-time and length-blind. No CORS headers are
 * ever sent: the page is same-origin, and a wildcard here would let any site
 * the owner visits read their migration from the LAN.
 *
 * On loopback, the admin's own browser signs in with a one-time address instead of typing the admin token
 * (`hub-local-admin.ts`). `isAdmin` is the one place that says who is the admin, whichever way.
 *
 * With `signIn`, none of that opens the hub: people sign in with Studio (`hub-sign-in.ts`) and
 * `personGate` decides, in one place, before any route. A migration belongs to one organization, and a
 * handler reaches migrations only through `viewOf(req)`: another org's is not in it, so it does not exist.
 *
 * Several migrations. The hub serves one or many: each is a `Migration` (local `.parity/`, or
 * another hub reached over its own authenticated API) and every route that belongs to one lives
 * under `/m/<id>/…`. A single migration is also served unscoped, at `/`, so a one-migration hub
 * is exactly what it was. A remote's token never leaves this process: the browser authenticates
 * to THIS hub, and this hub authenticates to the remote.
 */

const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
const COOKIE = HUB_COOKIE;
const ID = /^[a-z0-9][a-z0-9-]{0,40}$/;

export interface HubOptions {
  /** `<target>/.parity` — one migration, served unscoped. Ignored when `migrations` is given. */
  dir?: string;
  /** Several: local directories and/or remote hubs. */
  migrations?: Array<LocalSource | RemoteSource>;
  output?: string;
  host?: string;
  port?: number;
  token?: string;
  /** Behind Cloudflare Access: a valid `Cf-Access-Jwt-Assertion` is accepted instead of the token for web, API and `/mcp` requests (never launching: that keeps its own admin token). Needs `token` too (LAN and CLI clients keep the bearer). */
  access?: AccessConfig;
  /** People sign in with Studio (src/server/hub-sign-in.ts). On, the shared token and the admin token open nothing. */
  signIn?: SignInOptions;
  /** With `signIn`: the operator's own organization, the only one that may work on a Claude subscription (hub-accounts.ts). */
  subscriptionOrg?: string;
  /** With `signIn`: the origin the compared sites are served from (src/server/hub-compare.ts). Unset, the side by side is refused. */
  compareUrl?: string;
  /** Production URL for the side-by-side panes (default: migration.json `source.prodUrl`). */
  prodUrl?: string;
  /** Candidate URL for the side-by-side panes. */
  candUrl?: string;
  /** Secret for launching a migration (`POST /api/intake/launch`). Unset = launching is off; must differ from `token`. */
  adminToken?: string;
  /** Offer the one-time address that signs in the admin's browser on this machine (hub-local-admin.ts). Ignored off loopback, with `signIn` and with `access`. */
  localAdmin?: boolean;
  /** Where launched migrations are created (default ~/migrations). */
  launchRoot?: string;
  /** Where "Save draft" writes intake files (default ~/.config/parity/drafts). */
  draftsDir?: string;
  /** Upload cap for `POST /api/intake/design`, in bytes (default 2 GB, or PARITY_HUB_MAX_DESIGN_MB). */
  maxDesignBytes?: number;
  /** Test seam: publish an uploaded .fig to the hosted figma-file. Default: the PARITY_FIGMA_MCP_* config. */
  publishDesign?: (path: string, name: string) => Promise<{ fileId: string; images: number; skippedImages: string[] }>;
  /** A hub.json to append launched migrations to, so they survive a restart. */
  configPath?: string;
  /** Test seams: the launcher and the site directories. */
  launcher?: (o: LaunchOptions) => Promise<LaunchResult>;
  directories?: SiteDirectory[];
  /** Where the general chat keeps its session (default ~/.config/parity/chat). */
  chatDir?: string;
  /** Incoming-webhook URL told about each new open question and each stop (src/hub/notify.ts). */
  notifyUrl?: string;
  /** The hub's public address, for the link in a notification (e.g. https://hub.example.com). */
  publicUrl?: string;
  /**
   * The settings page's file (`~/.config/parity/hub-settings.json` from `parity hub`). Unset: nothing is
   * persisted and the page is read-only, so a hub started from code never touches the user's file.
   */
  settingsFile?: string;
  /** Which of the options above came from the environment, not a flag: the settings page says where each value comes from. */
  settingsGiven?: Partial<Record<SettingKey, "flag" | "env">>;
  /**
   * The Claude accounts' state dir (`~/.config/parity/claude-accounts` from `parity hub`): tokens, metadata,
   * machines, shared limits. Unset: the accounts screen is read-only and no machine can lease.
   */
  accountsDir?: string;
  /** What encrypts the organizations' credentials (credential-box.ts): the key itself, or the file it is kept in (made on first use). */
  credentialsKey?: string;
  credentialsKeyFile?: string;
  /** Test seam: the calls to Anthropic that check a credential. */
  accountsFetch?: typeof fetch;
  /** Test seams: the calls to an organization's list of stores (store-source.ts), and how its host resolves. */
  storeSourceFetch?: typeof fetch;
  storeSourceLookup?: (host: string) => Promise<Array<{ address: string }>>;
  /** Tests swap the `claude setup-token` runner. */
  logins?: Logins;
  /** Where "Usar nesta máquina" writes this host's machine credential (0600); `parity hub` sets `~/.config/parity/machine-token`. */
  localCredentialFile?: string;
  /** Where workers that join (`parity worker join`) and the loops of this process meet; the process's own by default. Tests give theirs. */
  joinBoard?: JoinBoard;
  /** The deco.chat bot (src/hub/chat-bot.ts): given by flag/env like the notify URL, or set on the settings page. */
  chatUrl?: string;
  chatRoom?: string;
  chatBotId?: string;
  chatBotToken?: string;
  chatSigningSecret?: string;
  /** The price per kind of worker (`timeline/cost.ts`), JSON: given by env like the chat keys, or set on the settings page. */
  machinePrices?: string;
  /** Test seam: the bot's HTTP calls out to deco.chat (default: a real fetch, redirects refused). */
  chatFetch?: ChatFetch;
  /** Where the bot remembers what it posted (default ~/.config/parity/chat-bot.json). */
  chatStateFile?: string;
  /** Test seam: the webhook POST (default: a real fetch). The notifier and "Testar" both go through it. */
  notifyPost?: (url: string, body: string) => Promise<boolean>;
  /** Where sent notifications are remembered (default ~/.config/parity/notified.json). */
  notifyFile?: string;
  /** Directory holding the built cockpit app (default: next to the bundle; "" = none, serve /lite at /). */
  uiDir?: string;
  /** Serve the config's `archived` migrations on the home list too (default: they are counted, not listed). */
  includeArchived?: boolean;
}

const STATIC_MIME: Record<string, string> = {
  ".html": "text/html",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
  ".woff": "font/woff",
  ".ico": "image/x-icon",
  ".map": "application/json",
};

export { isLoopback };

const slugOf = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 60);

/** A .fig is a zip (`PK\x03\x04`) or, bare, a fig-kiwi canvas. Anything else is refused before it is stored. */
const isFigMagic = (b: Buffer) =>
  (b[0] === 0x50 && b[1] === 0x4b && b[2] === 0x03 && b[3] === 0x04) || b.subarray(0, 8).toString("latin1") === "fig-kiwi";

const NOT_FIG = "not a Figma .fig file (expected a zip or fig-kiwi): use File > Save local copy in Figma";

const tokenCookie = (token: string) => `${COOKIE}=${sha(token).toString("hex")}; HttpOnly; SameSite=Strict; Path=/; Max-Age=31536000`;

const PAGE_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";
// The React app: bundled script/style files of its own, fonts, and the compare panes' iframes.
const APP_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; font-src 'self' data:; connect-src 'self'; frame-src 'self'; manifest-src 'self'; frame-ancestors 'none'; base-uri 'self'; form-action 'none'";

/** Home order: what needs a person first (stopped, waiting on the owner), what is fine last. */
function urgency(c: {
  reachable: boolean;
  runState: { status?: string } | null;
  counts: { openQuestions?: number } | null;
}): number {
  const s = c.runState?.status;
  if (s === "stopped") return 0;
  if ((c.counts?.openQuestions ?? 0) > 0) return 1;
  if (!c.reachable) return 2;
  if (s === "paused") return 3;
  if (s === "waiting") return 4;
  if (s === "running") return 5;
  return 6;
}

function toMigration(s: LocalSource | RemoteSource, version: string, seal?: ApprovalSeal, hubChat?: string): Migration {
  if (!ID.test(s.id)) throw new Error(`migration id "${s.id}" must be lowercase letters, digits and dashes`);
  if (isRemote(s)) {
    if (!/^https?:\/\//.test(s.url)) throw new Error(`remote "${s.id}" needs an http(s) url`);
    return remoteMigration(s);
  }
  if (!dirExists(s.dir)) throw new Error(`no such directory for "${s.id}": ${s.dir}`);
  return localMigration(s, version, seal, hubChat);
}

/** A `.part` untouched this long is a crashed upload, not a slow one. */
const STALE_PART_MS = 60 * 60_000;

export async function startHub(opts: HubOptions): Promise<ServerHandle & { token?: string; adminAddress?: string; renewAdminAddress?: () => string }> {
  const host = opts.host ?? "127.0.0.1";
  // Flag > env > settings file: what the process was given is read-only on the settings page.
  const given: Given = {};
  for (const k of SETTING_KEYS) {
    if (k === "machineModes") continue; // Only the Máquinas screen sets it.
    const v = opts[k]?.trim();
    if (v) given[k] = { value: v, source: opts.settingsGiven?.[k] ?? "flag" };
  }
  const settings = createSettings({ file: opts.settingsFile, given });
  // Mutable: rotated from the settings page, and every check below must see the new one at once.
  let token = settings.get("token");
  setMachineRules(settings.get("machineModes"));
  // The cockpit's writes start agents in the client's repo and open PRs, behind no token at all on
  // loopback. A token does not make them safe to expose either: it is shared with every agent-facing
  // surface. So writes and a non-loopback bind are refused together, before the token is even asked.
  if (!isLoopback(host) && opts.migrations?.some((s) => !isRemote(s) && s.writes)) {
    throw new Error(`refusing to bind ${host} with the cockpit's writes on — parity cockpit is loopback only; use parity hub to reach a run from elsewhere`);
  }
  if (!isLoopback(host) && !token && !opts.signIn) {
    throw new Error(
      `refusing to bind ${host} without a token — it serves the migration and takes tasks. Pass --token <t> or set PARITY_HUB_TOKEN (e.g. openssl rand -hex 16).`,
    );
  }
  if (opts.access && !token) throw new Error("--trust-access needs --token too: /mcp keeps the bearer token");
  // Access says a request passed Cloudflare, not who is in the org: two ways in would mean the weaker one counts.
  if (opts.access && opts.signIn) throw new Error("--trust-access and sign-in with Studio cannot be combined (Access can stay in front of the hub without the flag)");
  // Read once: the address Studio sends people back to must not move under a running hub.
  const publicUrl = opts.signIn ? settings.get("publicUrl") : undefined;
  if (opts.signIn && !publicUrl && !isLoopback(host)) throw new Error("sign-in with Studio outside loopback needs --public-url (https): it is where Studio sends people back to");
  const publicOrigin = publicUrl ? secureOrigin(publicUrl, "--public-url with sign-in") : null;
  const listening = () => `http://${host.includes(":") ? `[${host}]` : host}:${(server.address() as AddressInfo).port}`;
  const hubOrigin = () => publicOrigin ?? listening();
  if (opts.compareUrl !== undefined && !opts.signIn) throw new Error("--compare-url only makes sense with sign-in (--sign-in-org): without it the side by side already works");
  const paneAt = opts.compareUrl !== undefined ? compareAddress(opts.compareUrl.trim(), publicOrigin ?? `http://${host.includes(":") ? `[${host}]` : host}`) : null;
  // The hub answers both addresses on its one port, so without something in front the port is this one.
  if (paneAt && !publicOrigin && opts.port !== 0 && Number(new URL(paneAt.origin("x")).port || 80) !== (opts.port ?? 4400)) throw new Error(`--compare-url must name the hub's own port, ${opts.port ?? 4400}`);
  const signIn = opts.signIn ? createSignIn(opts.signIn, hubOrigin, paneAt ? { compare: true } : {}) : null;
  // With people, an approval is theirs: sealed under a key that exists only in this process (#905).
  const seal = signIn ? createApprovalSeal() : undefined;
  if (paneAt && !paneAt.wild && signIn && signIn.orgs.length > 1) {
    signIn.close();
    throw new Error("--compare-url with several organizations needs a host per migration, like https://*.compare.example.net: on one origin the sites of one organization could read what another's stored in the browser");
  }
  const localAdmin = opts.localAdmin && canSignInLocally(host) && !signIn && !opts.access ? createLocalAdmin(listening) : null;
  // `let`: for the local admin the panes' address has the hub's port, known once it listens.
  let compare = paneAt && signIn ? createCompare(paneAt, signIn, hubOrigin, opts.signIn?.now) : null;
  const appCsp = () => (compare ? APP_CSP.replace("frame-src 'self'", `frame-src 'self' ${compare.source}`) : APP_CSP);
  /** Who is behind each request, once the gate in `handle` has let it through. */
  const people = new WeakMap<IncomingMessage, Person>();
  const viaAccess = opts.access ? accessVerifier(opts.access) : null;
  const version = getPackageVersion();
  // One value for the whole hub (default panes, webhook, chat room) can only belong to one organization: with
  // sign-in it reaches that org's migrations, and with several orgs nobody's, until each has its own (#909, slice d).
  const hubWide = (s: LocalSource | RemoteSource) => !signIn || (signIn.orgs.length === 1 && s.orgId === signIn.orgs[0]);
  // The panes' defaults fill what a migration did not set for itself (hub.json or `--prod`); read at start.
  const withDefaults = (s: LocalSource | RemoteSource) =>
    isRemote(s)
      ? s
      : !hubWide(s)
        ? // Said as "none", not left out: absent, the report would read PARITY_MACHINE_PRICES from the hub's own env.
          { ...s, machinePrices: () => "" }
        : { ...s, prodUrl: s.prodUrl ?? settings.get("prodUrl"), candUrl: s.candUrl ?? settings.get("candUrl"), machinePrices: () => settings.get("machinePrices") };
  const sources: Array<LocalSource | RemoteSource> = (
    opts.migrations ??
    (opts.dir ? [{ id: "default", dir: opts.dir, output: opts.output }] : [])
  ).map(withDefaults);
  // An empty list is a hub about to get its first migration; saying nothing at all is a caller's mistake.
  if (!opts.migrations && !opts.dir) throw new Error("no migration to serve: pass a directory or --config");
  if (new Set(sources.map((s) => s.id)).size !== sources.length) throw new Error("migration ids must be unique");
  if (signIn) {
    const owner = new Map<string, string | undefined>();
    for (const s of sources) {
      if (isRemote(s)) continue;
      const dir = resolve(s.dir);
      if (owner.has(dir) && owner.get(dir) !== s.orgId) throw new Error(`"${s.id}": ${dir} is listed twice with different orgId: a migration belongs to one organization`);
      owner.set(dir, s.orgId);
    }
  }
  // An archived migration is kept out of the home list and never read, but stays addressable at
  // `/m/<id>` and one click away (`?archived=1`): archiving hides, it does not delete. One whose
  // directory is gone is dropped rather than refusing to start: that is what archiving is for.
  const isArchived = (s: LocalSource | RemoteSource) => s.archived === true && !opts.includeArchived;
  // The general chat's own files: it answers the questions a session can no longer take (session-ask.ts).
  const chatDir = opts.chatDir ?? join(homedir(), ".config", "parity", "chat");
  const hubChat = join(chatDir, "stream.jsonl");
  const list = sources.filter((s) => !isArchived(s)).map((s) => toMigration(s, version, seal, hubChat));
  const archivedList = sources.filter(isArchived).flatMap((s) => {
    try {
      return [toMigration(s, version, seal, hubChat)];
    } catch {
      return [];
    }
  });
  const byId = new Map([...list, ...archivedList].map((m) => [m.id, m]));
  // `list` and `byId` are mutable (a launched migration joins the hub without a restart) and hold every
  // organization's: they are for the hub's own jobs. Whatever answers a request uses its view.
  const isLocal = (s: LocalSource | RemoteSource): s is LocalSource => !isRemote(s);
  /** The migrations that exist for this request: all of them, or, with sign-in, the active organization's. */
  const viewOf = (req: IncomingMessage) => {
    const org = people.get(req)?.org.id;
    const own = <T extends { orgId?: string }>(all: T[]): T[] => (signIn ? all.filter((x) => x.orgId !== undefined && x.orgId === org) : all);
    const live = own(list);
    const archived = own(archivedList);
    return {
      list: live,
      archived,
      get: (id: string) => [...live, ...archived].find((m) => m.id === id) ?? null,
      /** The one served unscoped, at `/`. */
      only: live.length === 1 ? (live[0] as Migration) : null,
      local: own(sources).filter(isLocal),
    };
  };
  type View = ReturnType<typeof viewOf>;
  /** What the webhook and the chat room, one for the whole hub, may talk about. */
  const announced = sources.filter(isLocal).filter(hubWide);
  // The general chat's picture of this hub: the local migrations, a launched one included.
  const chatMigrations: Array<ChatMigration & { orgId?: string }> = sources.flatMap((s) =>
    "dir" in s ? [{ id: s.id, name: s.name ?? s.id, dir: resolve(s.dir), orgId: s.orgId }] : [],
  );
  const chat = generalChat(chatDir);
  const uiDir = opts.uiDir ?? defaultUiDir();

  const serveApp = (res: ServerResponse, path: string): boolean => {
    if (!uiDir) return false;
    const rel = path === "/" || path === "/index.html" ? "index.html" : normalize(path).replace(/^[/\\]+/, "");
    const file = resolve(uiDir, rel);
    if (!file.startsWith(resolve(uiDir) + sep)) return false;
    if (!existsSync(file) || !statSync(file).isFile()) return false;
    const type = STATIC_MIME[extname(file).toLowerCase()];
    if (!type) return false;
    res.writeHead(200, {
      "content-type": type.startsWith("text/") ? `${type}; charset=utf-8` : type,
      // Hashed bundles never change; the shell and everything else must not go stale.
      "cache-control": rel.startsWith("assets/") ? "private, max-age=31536000, immutable" : "no-store",
      "x-content-type-options": "nosniff",
      "x-frame-options": "DENY",
      ...(rel === "index.html" ? { "content-security-policy": appCsp() } : {}),
    });
    res.end(readFileSync(file));
    return true;
  };
  const hostOk = (req: IncomingMessage) => {
    // One address: the cookies and Studio's redirect belong to it.
    if (signIn) return req.headers.host === new URL(hubOrigin()).host;
    // Without a token the only defence against DNS rebinding is the Host header.
    if (token) return true;
    const h = (req.headers.host ?? "").replace(/:\d+$/, "").replace(/^\[|\]$/g, "");
    return isLoopback(h);
  };
  const originOk = (req: IncomingMessage) => {
    const o = req.headers.origin;
    if (!o) return true;
    try {
      return new URL(o).host === req.headers.host;
    } catch {
      return false;
    }
  };
  const authed = (req: IncomingMessage) => {
    if (!token) return true;
    const m = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "");
    if (m?.[1] && safeEq(m[1].trim(), token)) return true;
    const c = cookieOf(req, COOKIE);
    return c !== null && safeEq(c, sha(token).toString("hex"));
  };

  /** One card per migration, urgent first. Unreachable remotes are cards too, not holes. */
  async function cards(view: View, withArchived = false) {
    const out = await Promise.all(
      (withArchived ? [...view.list, ...view.archived] : view.list).map(async (m) => {
        const s = await m.summary();
        const st = (s?.state ?? null) as { phase?: string; round?: number; budget?: unknown } | null;
        // The hub's own run, as the overview reads it: the log's silence said "Parado" of a recording that runs for an
        // hour writing nothing, and "Rodando" of a run an answer had stopped. No pane check here: it is polled.
        const local = view.local.find((x) => x.id === m.id);
        const run = local ? runView(resolve(local.dir), { paneAlive: () => false }).state : undefined;
        return {
          ...(run && run !== "idle" ? { run } : {}),
          id: m.id,
          name: m.name,
          kind: m.kind,
          ...(archivedList.includes(m) ? { archived: true } : {}),
          reachable: s !== null,
          site: (s?.site as string | null) ?? null,
          state: st,
          runState: (s?.runState ?? null) as { status?: string; reason?: string; lastEventAt?: string } | null,
          scores: ((s?.scores as unknown[]) ?? []).slice(-6),
          // The card's big number (#816); absent from an older remote, which falls back to `scores`.
          scoreOfRecord: s?.scoreOfRecord,
          // Page by page, for the card of a migration whose pages were not all measured together yet.
          pageScores: (s?.where as { scores?: unknown[] } | undefined)?.scores,
          phases: s?.phases ?? [],
          counts: (s?.counts ?? null) as { openQuestions?: number; tasks?: Record<string, number> } | null,
          agents: Array.isArray(s?.agents) ? s.agents.length : 0,
        };
      }),
    );
    return out.sort((a, b) => urgency(a) - urgency(b) || a.name.localeCompare(b.name));
  }

  // ---- MCP: the per-migration tools, once, each taking `migration` --------------------------------
  // Schemas come from a throwaway local set (the shapes are the same for every migration);
  // the handlers route to the chosen migration, local or remote.
  const pick = (view: View, a: Record<string, unknown>): Migration => {
    const ids = () => [...view.list, ...view.archived].map((m) => m.id).join(", ");
    if (typeof a.migration === "string" && a.migration) {
      const m = view.get(a.migration);
      if (!m) throw new Error(`no migration "${a.migration}"; one of: ${ids()}`);
      return m;
    }
    if (view.only) return view.only;
    throw new Error(`several migrations: pass \`migration\`, one of: ${ids()}`);
  };
  const withMigration = (schema: Record<string, unknown>) => ({
    ...schema,
    properties: {
      ...((schema.properties as Record<string, unknown>) ?? {}),
      migration: { type: "string", description: "Migration id (see MIGRATIONS_LIST). Optional when the hub serves one." },
    },
  });
  const mcpTools = (view: View): ToolDef[] => [
    {
      name: "MIGRATIONS_LIST",
      description:
        "Every migration this hub serves, urgent first: site, phase, round, score, run state (running / waiting / paused / stopped), last event, open questions, owner tasks. Pass an id as `migration` to any other tool.",
      inputSchema: { type: "object", properties: {}, additionalProperties: false },
      handler: async () => json(await cards(view)),
    },
    ...hubTools({ planDir: "", output: "" }, "mcp").map(
      (t): ToolDef => ({
        ...t,
        inputSchema: withMigration(t.inputSchema),
        handler: async (a) => {
          // The App's first call has no migration: with several, answer with the list to choose from.
          if (t.name === "RUN_OVERVIEW" && !view.only && typeof a.migration !== "string") {
            return json({ migrations: await cards(view) });
          }
          try {
            const { migration: _m, ...rest } = a;
            return await pick(view, a).callTool(t.name, rest);
          } catch (e) {
            return fail((e as Error).message);
          }
        },
      }),
    ),
  ];
  const mcpOpts = (view: View) => ({
    tools: mcpTools(view),
    serverInfo: { name: "parity-hub", version },
    allowWrites: false,
    protocolVersions: SUPPORTED_PROTOCOLS,
    resources: [
      {
        uri: HUB_UI_URI,
        name: "Parity hub",
        description: "The run on one page: state, agents, events, questions, owner tasks.",
        mimeType: HUB_UI_MIME,
        text: () => hubAppHtml(uiDir),
        _meta: { ui: { prefersBorder: false } },
      },
    ],
  });

  // ---- the new-migration wizard ------------------------------------------------------------
  // Reading, validating, detecting and saving a draft are for anyone with the hub token. LAUNCHING
  // starts a Claude Code session on this machine with a repo clone: it needs a second secret
  // (`x-parity-admin`, a header a cross-site page cannot send) and is off when none is configured.
  let adminToken = settings.get("adminToken");
  if (adminToken && adminToken === token) {
    throw new Error("the admin token must differ from the hub token, or it guards nothing");
  }
  const draftsDir = opts.draftsDir ?? join(homedir(), ".config", "parity", "drafts");
  // Parts a crashed upload left behind. Only stale ones: the drafts dir is per user, not per hub,
  // and a part another hub is still writing has a fresh mtime.
  try {
    for (const f of readdirSync(draftsDir))
      if (f.endsWith(".part") && Date.now() - statSync(join(draftsDir, f)).mtimeMs > STALE_PART_MS)
        unlinkSync(join(draftsDir, f));
  } catch {
    /* no drafts dir yet */
  }
  const fleet = fleetDirectoryFromEnv();
  const directories: SiteDirectory[] = opts.directories ?? [...(fleet ? [fleet] : []), webDirectory()];
  const launcher = opts.launcher ?? ((o: LaunchOptions) => launchMigration(o));
  /** Stores being launched now, by slug: a second launch of one of them is refused until the first ends. */
  const launching = new Set<string>();
  /** Something can grant admin: a token, a person's role, or this browser's one-time sign-in. */
  const adminOn = (req: IncomingMessage) => Boolean(signIn || mayAdmin(req));
  /** Whether a screen offers the control. With tokens the hub cannot tell until one is typed; with people it can. */
  const mayAdmin = (req: IncomingMessage) => (signIn ? isAdmin(req) : Boolean(adminToken || localAdmin?.held(req)));
  const isAdmin = (req: IncomingMessage) =>
    signIn
      ? people.get(req)?.admin === true
      : (!!adminToken && safeEq(String(req.headers["x-parity-admin"] ?? ""), adminToken)) || localAdmin?.may(req) === true;

  const maxDesign = opts.maxDesignBytes ?? (Number(process.env.PARITY_HUB_MAX_DESIGN_MB) || 2048) * 1024 * 1024;
  const publisher =
    opts.publishDesign ??
    (async (path: string, name: string) => {
      const { url, token } = remoteConfig();
      if (!token) throw new Error("no remote figma-file configured: set PARITY_FIGMA_MCP_TOKEN (and PARITY_FIGMA_MCP_URL) on the hub host");
      return publishFig(new McpHttpClient(url, token), await openFigBlob(path), name);
    });

  /**
   * `POST /api/intake/design?name=<slug>[&publish=1]`: a Figma .fig, streamed to disk. The body is
   * never held in memory (files run to gigabytes): chunks go straight to this upload's own
   * `<drafts>/<slug>.fig.<uuid>.part`, which only becomes `<slug>-<sha256:12>.fig` once the magic,
   * the size cap and a real index (pages and frames) all pass. The name carries the content hash:
   * the path returned (and kept in the intake) is that upload's bytes until launch, whatever is
   * uploaded under the same name meanwhile. Same gate as launching (admin token): it writes
   * arbitrary-size files on the hub host.
   */
  async function uploadDesign(req: IncomingMessage, res: ServerResponse, url: URL) {
    const refuse = (status: number, error: string) => sendJson(res, status, { error }, { connection: "close" });
    if (!adminOn(req)) return refuse(403, "uploading is off: start the hub with --admin-token (or PARITY_HUB_ADMIN_TOKEN)");
    if (!isAdmin(req)) return refuse(403, "the admin token is required to upload (x-parity-admin)");
    if (!/^application\/octet-stream/i.test(req.headers["content-type"] ?? "")) {
      return refuse(415, "content-type must be application/octet-stream");
    }
    const slug = slugOf(url.searchParams.get("name") ?? "");
    if (!slug) return refuse(400, "?name=<slug> is required (letters, digits, dashes)");
    const declared = Number(req.headers["content-length"]);
    if (declared > maxDesign) return refuse(413, `file is larger than the ${Math.round(maxDesign / 1048576)} MB limit`);

    mkdirSync(draftsDir, { recursive: true });
    // One part per upload: two uploads under the same slug must not interleave into one stream.
    const part = join(draftsDir, `${slug}.fig.${randomUUID()}.part`);
    const sha = createHash("sha256");
    const out = createWriteStream(part);
    let size = 0;
    let head = Buffer.alloc(0);
    let checked = false;
    const bail = async (status: number, error: string) => {
      // Wait for the close: the file is opened asynchronously and a destroy before that would leave it behind.
      await new Promise<void>((closed) => {
        out.once("close", () => closed());
        out.destroy();
      });
      try {
        unlinkSync(part);
      } catch {
        /* never created */
      }
      return refuse(status, error);
    };
    try {
      // destroyOnReturn:false — breaking out must not kill the socket we still have to answer on.
      for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > maxDesign) return bail(413, `file is larger than the ${Math.round(maxDesign / 1048576)} MB limit`);
        if (!checked) {
          head = Buffer.concat([head, chunk.subarray(0, 8 - head.length)]);
          if (head.length >= 8) {
            if (!isFigMagic(head)) return bail(415, NOT_FIG);
            checked = true;
          }
        }
        sha.update(chunk);
        if (!out.write(chunk)) await once(out, "drain");
      }
      if (!checked && !isFigMagic(head)) return bail(415, NOT_FIG);
      await new Promise<void>((done, fail_) => out.end((e?: Error | null) => (e ? fail_(e) : done())));
    } catch (e) {
      return bail(400, `upload failed: ${(e as Error).message}`);
    }
    // Validate the part before it becomes a draft; only the part this upload wrote is ever deleted.
    let pages: Awaited<ReturnType<Awaited<ReturnType<typeof openDesign>>["pages"]>>;
    try {
      pages = await (await openDesign({ local: part })).pages();
      if (!pages.some((p) => p.frames.length)) throw new Error("the file has no pages with frames");
    } catch (e) {
      try {
        unlinkSync(part);
      } catch {
        /* already gone */
      }
      return sendJson(res, 422, { error: `cannot read this .fig: ${(e as Error).message}` });
    }
    // A content-addressed name: an upload never replaces another's file, so the path a client was
    // given stays its design until launch. The same bytes twice are the same file.
    const file = join(draftsDir, `${slug}-${sha.digest("hex").slice(0, 12)}.fig`);
    if (existsSync(file)) unlinkSync(part);
    else renameSync(part, file);
    let published: { fileId: string; images: number; skippedImages: string[] } | null = null;
    let publishError: string | undefined;
    if (url.searchParams.get("publish") === "1") {
      try {
        published = await publisher(file, `${slug}.fig`);
      } catch (e) {
        publishError = (e as Error).message;
      }
    }
    return sendJson(res, 200, { path: file, name: slug, size, pages, published, ...(publishError ? { publishError } : {}) });
  }

  async function intake(req: IncomingMessage, res: ServerResponse, path: string, url: URL) {
    const method = req.method ?? "GET";
    if (method === "POST" && path === "/api/intake/design") return uploadDesign(req, res, url);
    let body: unknown;
    if (method === "POST") {
      if (!/^application\/json/i.test(req.headers["content-type"] ?? "")) {
        return sendJson(res, 415, { error: "content-type must be application/json" });
      }
      try {
        body = JSON.parse((await readBody(req)) || "{}");
      } catch {
        return sendJson(res, 400, { error: "invalid JSON" });
      }
    }
    const route = `${method} ${path.slice("/api/intake/".length)}`;
    const obj = (body ?? {}) as Record<string, unknown>;

    if (route === "GET capabilities") {
      // What the launch would refuse now, asked the same way it asks: the form says it before the click. Without
      // sign-in the session runs on the machine's own login, which the hub cannot see: nothing is claimed then.
      const org = people.get(req)?.org.id;
      const blocked = signIn
        ? [orgAccounts.credentialFor(org), orgAccounts.sessionTools(org)].flatMap((c) => ("error" in c ? [c.error] : [])).join("; ")
        : "";
      return sendJson(res, 200, {
        launch: adminOn(req),
        ...(blocked ? { blocked: { error: blocked, fix: "accounts" } } : {}),
        fleet: fleet
          ? { enabled: true }
          : { enabled: false, note: "set PARITY_FLEET_URL and PARITY_FLEET_TOKEN on the hub host to search the deco fleet" },
        web: { enabled: true, note: "a guess from the brand name: www.<brand>.com.br and .com are probed" },
        design: { upload: adminOn(req), maxBytes: maxDesign, publish: Boolean(remoteConfig().token || opts.publishDesign) },
      });
    }
    if (route === "GET sites") {
      return sendJson(res, 200, { entries: await searchSites(directories, url.searchParams.get("q") ?? "") });
    }
    if (route === "POST gaps") {
      const { intake: parsed, errors } = parseIntake(obj.intake ?? obj);
      return parsed ? sendJson(res, 200, { gaps: intakeGaps(parsed) }) : sendJson(res, 400, { errors });
    }
    if (route === "POST draft") {
      const { intake: parsed, errors } = parseIntake(obj.intake);
      if (!parsed) return sendJson(res, 400, { errors });
      // A design-only intake has no prodUrl (and no brand is allowed): name it after the design file.
      const slug = slugOf(String(obj.name ?? parsed.site.brand ?? (parsed.site.prodUrl ? new URL(parsed.site.prodUrl).hostname : "design")));
      if (!slug) return sendJson(res, 400, { error: "cannot derive a name for the draft" });
      mkdirSync(draftsDir, { recursive: true });
      const file = join(draftsDir, `${slug}.intake.json`);
      writeFileSync(file, `${JSON.stringify(parsed, null, 2)}\n`);
      return sendJson(res, 200, { path: file });
    }
    if (route === "POST launch") {
      if (!adminOn(req)) {
        return sendJson(res, 403, { error: "launching is off: start the hub with --admin-token (or PARITY_HUB_ADMIN_TOKEN)" });
      }
      if (!isAdmin(req)) return sendJson(res, 403, { error: "the admin token is required to launch (x-parity-admin)" });
      const { intake: parsed, errors } = parseIntake(obj.intake);
      if (!parsed) return sendJson(res, 400, { errors });
      const name = typeof obj.name === "string" && obj.name ? obj.name : undefined;
      let key: string;
      try {
        key = slugFor(parsed, name);
      } catch (e) {
        return sendJson(res, 400, { error: (e as Error).message });
      }
      // A double click sends the same store twice while the first is still cloning: the second is refused here, not
      // left to race the first for the folder (the launcher's own "already exists" sees only a finished mkdir).
      if (launching.has(key)) return sendJson(res, 409, { error: `${key} is being launched already`, code: "launching" });
      // `start`: the one click of the form. It is the person's confirmation, so who confirmed is who this request is,
      // never a name in the body.
      const start = obj.start === true;
      const person = people.get(req);
      const by = person ? (person.email ?? person.id) : "hub admin token";
      // The owner is the session's organization. Whatever the body, a header or the repo says is not read.
      const orgId = person?.org.id;
      // Before anything is cloned: the agent it starts works on that organization's credential or not at all.
      const claude = signIn ? orgAccounts.credentialFor(orgId) : null;
      if (claude && "error" in claude) return sendJson(res, 409, { error: claude.error });
      // Its clones and its session's `git` and `gh` too: the organization's, never the machine's logins.
      const tools = signIn ? orgAccounts.sessionTools(orgId) : null;
      if (tools && "error" in tools) return sendJson(res, 409, { error: tools.error });
      launching.add(key);
      try {
        // Who conducts it. The hub, with or without sign-in (#907): its run loop starts from the cockpit once the
        // owner confirms the contract, and no terminal session is started. `conductor: "plugin"` keeps the old
        // launch, a tmux session typed `/parity:migrate`, for what only the plugin does (docs/hub.md, "Who conducts
        // a launch").
        const conductor = obj.conductor === "plugin" ? "plugin" : "hub";
        const r = await launcher({
          intake: parsed,
          conductor,
          ...(claude && tools ? { env: { ...claude.env, ...tools.env } } : {}),
          root: opts.launchRoot,
          name,
          confirmAs: start ? by : typeof obj.confirmAs === "string" && obj.confirmAs ? obj.confirmAs : undefined,
        });
        const slug = r.plan.slug.slice(0, 40);
        let id = slug;
        // The id may be taken by an organization this person cannot see: take another, or the new migration
        // would be answered with that one's id and join no list.
        if (signIn) for (let n = 2; byId.has(id) || sources.some((s) => s.id === id); n++) id = `${slug.slice(0, 37)}-${n}`;
        const dir = join(r.plan.targetDir, ".parity");
        mkdirSync(dir, { recursive: true });
        let src = sources.find((s): s is LocalSource => s.id === id && isLocal(s));
        if (!byId.has(id)) {
          // As one read from hub.json at start: the hub's settings (default panes, machine prices) reach it by the same rule.
          src = withDefaults({ id, name: parsed.site.brand ?? id, dir, prodUrl: parsed.site.prodUrl, ...(orgId ? { orgId } : {}) }) as LocalSource;
          const m = toMigration(src, version, seal, hubChat);
          // `sources` too: the run loop's route finds a migration of this machine there, and without it a launched
          // one could not be started before the hub restarted.
          sources.push(src);
          list.push(m);
          byId.set(id, m);
          chatMigrations.push({ id, name: src.name ?? id, dir, orgId });
          if (opts.configPath) {
            let entries: unknown[] = [];
            try {
              entries = JSON.parse(readFileSync(opts.configPath, "utf8"));
            } catch {
              /* no file yet */
            }
            mkdirSync(dirname(opts.configPath), { recursive: true });
            writeFileSync(opts.configPath, `${JSON.stringify([...entries, { id, name: src.name, dir, prodUrl: src.prodUrl, ...(orgId ? { orgId } : {}) }], null, 2)}\n`);
          }
        }
        const launched = { id, slug: r.plan.slug, conductor, ...(conductor === "plugin" ? { session: r.plan.session } : {}), targetDir: r.plan.targetDir, migrate: r.migrate };
        if (!start) return sendJson(res, 200, launched);
        // From here the migration exists: a step that fails is said with the migration's id, so the page can go
        // there and show what is missing. Never a 4xx, which reads as "nothing was created".
        const later = (step: "contract" | "run", error: string, fix?: "accounts") => sendJson(res, 200, { ...launched, started: false, step, error, ...(fix ? { fix } : {}) });
        // The plugin conducts (asked by name): the launcher started its session and the intake carries the
        // confirmation (`confirmAs`), which is how that path has always recorded it. Its discovery writes the state.
        if (conductor === "plugin") return r.migrate === "sent" ? sendJson(res, 200, { ...launched, started: true }) : later("run", `the session started, but /parity:migrate was not typed (${r.migrate}): type it in tmux session ${r.plan.session}`);
        // The hub conducts: the same two calls the overview makes, confirm then start, with their own checks.
        const confirmed = confirmContract(dir, { revision: contractView(dir).revision, by });
        if (!confirmed.ok) return later("contract", confirmed.error);
        if (!src) return later("run", "the migration is not on this machine's list");
        const run = await startRunLoop(src);
        return run.ok ? sendJson(res, 200, { ...launched, started: true }) : later("run", run.error, run.accounts ? "accounts" : undefined);
      } catch (e) {
        return sendJson(res, 409, { error: (e as Error).message });
      } finally {
        launching.delete(key);
      }
    }
    const r = await intakeApi(method, path, url.searchParams, body);
    return r ? sendJson(res, r.status, r.json) : sendJson(res, 404, { error: "not found" });
  }

  const handle = async (req: IncomingMessage, res: ServerResponse) => {
    const url = new URL(req.url ?? "/", "http://hub");
    const path = url.pathname;
    // Before anything else: at the compared sites' address there is no hub.
    if (compare?.names(req) && (signIn || localAdmin?.live())) {
      return compare.serve(req, res, (person, id) => {
        if (signIn) people.set(req, person);
        return viewOf(req).get(id);
      });
    }
    // The two machine doors carry their own credential and are reached at whatever address the machine has.
    const mr = /^\/api\/claude-accounts\/(lease|report)$/.exec(path);
    const chatDoor = /^(?:\/m\/[^/]+)?\/api\/chat\/bot$/.test(path);
    // A worker on another machine (#1071): its credential, or its lease's relay token, is checked behind these.
    const wr = /^\/m\/([^/]+)\/api\/worker\/(join|poll|renew|deliver|leave|golden)$/.exec(path);
    const rr = /^\/api\/worker\/relay\/([0-9a-f]{32})(\/.*)$/.exec(path);
    if (!hostOk(req) && !(signIn && (mr || chatDoor || wr || rr))) {
      // `localhost` for `127.0.0.1`, or the LAN address: a page goes to the one address, anything else is refused.
      if (signIn && req.method === "GET" && !path.startsWith("/api/")) return void res.writeHead(302, { location: `${hubOrigin()}${path}${url.search}`, "cache-control": "no-store" }).end();
      return sendJson(res, 403, { error: "bad Host header" });
    }
    if (!originOk(req)) return sendJson(res, 403, { error: "cross-origin request refused" });

    if (path === "/manifest.webmanifest") {
      return send(
        res,
        200,
        JSON.stringify({
          name: "parity hub",
          short_name: "parity",
          start_url: "/",
          display: "standalone",
          background_color: "#0d1117",
          theme_color: "#0d1117",
        }),
        "application/manifest+json",
      );
    }

    // A sandbox machine asks for an account with ITS credential, not the hub token: it is authenticated
    // here, before the token gate, and nowhere else.
    if (mr) return machineRoute(req, res, mr[1] as "lease" | "report");
    if (wr) return workerRoute(req, res, decodeURIComponent(wr[1] as string), wr[2] as string);
    if (rr) return relayRoute(req, res, rr[1] as string, rr[2] as string, url.search);

    // deco.chat delivers replies here, signed: the signature is the credential, so this sits before the token gate.
    if (chatDoor) return chatBotRoute(req, res);

    if (signIn) {
      if (path.startsWith("/auth/")) return signIn.route(req, res, url);
      if (await personGate(signIn, req, res, path)) return;
    }

    if (localAdmin) {
      // Whoever read the address on the hub's terminal read its token on the line above: this browser gets both.
      if (path === LOCAL_ADMIN_PATH) return localAdmin.enter(req, res, url, token ? [tokenCookie(token)] : []);
      if (localAdmin.live() && req.headers.host === new URL(listening()).host) {
        // As for a signed-in person (`personGate`): only the app's own page runs script where the session is, and the
        // compared sites, whose scripts an agent may have written, open on their own origin. For every browser, not
        // only the admin's: a tab another site opened comes without the Strict cookie, and gets it a request later.
        res.setHeader("content-security-policy", "sandbox; default-src 'none'");
        if (/^(?:\/m\/[^/]+)?\/(?:proxy$|p(?:\/|$))/.test(path)) return sendJson(res, 403, { error: `um navegador entrou como administrador neste endereço, então os sites comparados não abrem nele: use http://localhost:${new URL(listening()).port || 80}`, code: "proxy" });
      }
    }

    // `?token=` once: trade it for the cookie and drop it from the URL.
    const q = url.searchParams.get("token");
    if (
      !signIn &&
      token &&
      q !== null &&
      req.method === "GET" &&
      (path === "/" || path === "/index.html" || path === "/lite")
    ) {
      if (!safeEq(q, token)) return send(res, 401, "bad token", "text/plain");
      return void res
        .writeHead(302, {
          location: path === "/lite" ? "/lite" : "/",
          "set-cookie": tokenCookie(token),
          "cache-control": "no-store",
        })
        .end();
    }

    const jwt = req.headers["cf-access-jwt-assertion"];
    const accessOk = viaAccess ? await viaAccess(typeof jwt === "string" ? jwt : undefined) : false;
    if (!signIn && !accessOk && !authed(req)) {
      return send(
        res,
        401,
        path === "/mcp" || path.startsWith("/api/")
          ? JSON.stringify({ error: "unauthorized" })
          : "unauthorized — open the URL with ?token=<token> once",
        path === "/mcp" || path.startsWith("/api/") ? "application/json" : "text/plain",
        path === "/mcp" ? { "www-authenticate": 'Bearer realm="parity-hub"' } : {},
      );
    }

    const view = viewOf(req);
    // The app asks this first, to know whether it has a sign-in screen to show.
    if (path === "/auth/session" && req.method === "GET") return sendJson(res, 200, { signIn: false, ...(localAdmin?.held(req) ? { admin: true } : {}) });
    if (path === "/mcp") return mcp(req, res);

    // The list is the hub's own route, never scoped — but the app inside a migration asks through its
    // scope (`/m/<id>/api/migrations`). Answering only the bare path 404'd there, so a migration's
    // screens believed they were the only one and dropped every way back to the others.
    if (/^(?:\/m\/[^/]+)?\/api\/migrations$/.test(path) && req.method === "GET") return sendJson(res, 200, await cards(view, url.searchParams.get("archived") === "1"));
    // Every migration this request may see, added up (`parity tools` over several dirs): with sign-in, only the active organization's.
    if (path === "/api/tools/all" && req.method === "GET") return sendJson(res, 200, readToolUsage(view.local.map((s) => ({ dir: s.dir, id: s.id })), { samples: true }));
    // How many are kept off the list, so the home can say they did not vanish.
    if (/^(?:\/m\/[^/]+)?\/api\/migrations\/archived$/.test(path) && req.method === "GET") return sendJson(res, 200, { count: view.archived.length });
    // The settings page: hub-wide, and reachable from inside a migration's scope (its attention bar asks).
    const sp = /^(?:\/m\/[^/]+)?\/api\/hub-settings(\/test-notify|\/test-chat|\/chat-room)?$/.exec(path);
    if (sp) return settingsRoute(req, res, sp[1] === "/test-notify" ? "notify" : sp[1] === "/test-chat" ? "chat" : sp[1] === "/chat-room" ? "room" : null);
    const cp = /^(?:\/m\/[^/]+)?\/api\/hub-chat(?:\/([a-z0-9-]+))?$/.exec(path);
    if (cp) return chatConfigRoute(req, res, cp[1]);
    const ap = /^(?:\/m\/[^/]+)?\/api\/hub-accounts(?:\/(accounts|machines|login|import|probe)(?:\/([\w.-]+))?)?$/.exec(path);
    if (ap) return accountsRoute(req, res, ap[1], ap[2]);
    const op = /^\/api\/org-accounts(?:\/(github|vtex-cms|nuvemshop))?(?:\/(accounts|login|import|probe)(?:\/([\w.-]+))?)?$/.exec(path);
    if (op) return orgAccountsRoute(req, res, op[1] as ToolKind | undefined, op[2], op[3]);
    const ssp = /^\/api\/store-source(?:\/(test|rows))?$/.exec(path);
    if (ssp) return storeSourceRoute(req, res, ssp[1] as "test" | "rows" | undefined);
    // The wizard asks before any migration exists, and the machine is one for all of them.
    if (path === "/api/capacity" && req.method === "GET" && !view.only) return sendJson(res, 200, machinesView());
    if (path.startsWith("/api/intake/")) return intake(req, res, path, url);
    if (path === "/api/chat") return generalChatRoute(req, res);
    if (/^(?:\/m\/[^/]+)?\/api\/chat\/say$/.test(path)) return chatSayRoute(req, res, /^\/m\/([^/]+)\//.exec(path)?.[1]);

    // A proxied page that builds a root-relative URL at run time (`import("/_frsh/js/…")`, a `<use href>`
    // set by a client runtime) lands on the hub's root, where nothing can tell it from the hub's own
    // path. Its Referer names the page it came from, and that page lives under `/p/<scheme>/<host>/`:
    // send the request there. The hub's own UI never carries such a Referer, so its paths are unaffected.
    if (!/^\/(?:m|p)\/|^\/proxy$/.test(path)) {
      let ref = "";
      try {
        ref = new URL(req.headers.referer ?? "").pathname;
      } catch {
        /* no referer */
      }
      const via = /^(?:\/m\/[^/]+)?\/p\/https?\/[\w.:-]+(?=\/|$)/.exec(ref)?.[0];
      if (via && path !== "/") {
        return void res.writeHead(307, { location: `${via}${path}${url.search}`, "cache-control": "no-store" }).end();
      }
    }

    // Scope: `/m/<id>/rest`, or — when there is exactly one migration — the bare path.
    let mig = view.only;
    let rest = path;
    let scope = "";
    const m = /^\/m\/([^/]+)(\/.*)?$/.exec(path);
    if (m) {
      mig = view.get(m[1] as string);
      if (!mig) return sendJson(res, 404, { error: `no migration "${m[1]}"` });
      if (!m[2]) return void res.writeHead(302, { location: `${path}/`, "cache-control": "no-store" }).end();
      rest = m[2];
      scope = `/m/${m[1]}`;
    }

    const isRoot = rest === "/" || rest === "/index.html";
    if (rest === "/lite" || (isRoot && !uiDir)) {
      if (req.method !== "GET") return sendJson(res, 405, { error: "GET only" }, { allow: "GET" });
      return send(res, 200, litePage(people.get(req)?.org.id), "text/html", { "content-security-policy": PAGE_CSP });
    }
    // `/new` is a screen of the app, not a file.
    if ((req.method === "GET" || req.method === "HEAD") && serveApp(res, !scope ? shellPath(rest) : rest)) return;
    if (!mig) return sendJson(res, 404, { error: "not found" });
    // Where a pane is: its origin, or (`?url=`) a redirect that opens that site there.
    if (compare && rest === "/api/pane") {
      if (req.method !== "GET") return sendJson(res, 405, { error: "GET only" }, { allow: "GET" });
      const site = url.searchParams.get("url");
      if (site === null) return sendJson(res, 200, { origin: compare.origin(mig) });
      const to = compare.enter(req, mig, site, url.searchParams.get("viewport"), url.searchParams.get("scrollTo"));
      if (!to) return sendJson(res, 401, { error: DENIED_TEXT.ended, code: "ended" });
      return void res.writeHead(302, { location: to, "cache-control": "no-store", "referrer-policy": "no-referrer" }).end();
    }
    if (rest === "/api/workers" || rest === "/api/workers/remove") return workersRoute(req, res, mig, rest);
    if (rest === "/api/capacity" && req.method === "GET") {
      const src = view.local.find((s) => s.id === mig.id);
      if (src) return sendJson(res, 200, machinesView(src.dir));
    }
    if (rest === "/api/loop/page") return pageLoopRoute(req, res, mig);
    if (rest === "/api/loop/run") return runLoopRoute(req, res, mig, null, url);
    if (rest === "/api/loop/run/start") return runLoopRoute(req, res, mig, "start");
    if (rest === "/api/loop/run/pause") return runLoopRoute(req, res, mig, "pause");
    if (rest === "/api/measure-now" || rest.startsWith("/api/measure-now/")) return measureRoute(req, res, mig, rest);
    if (rest === "/api/drift-now") return driftRoute(req, res, mig);
    if (rest === "/api/golden-again") return goldenAgainRoute(req, res, mig);
    if (rest === "/api/sessions/ask") return askRoute(req, res, mig);
    const who = people.get(req);
    return mig.route(req, res, rest, url, scope, isAdmin(req), who && (who.email ?? who.id), undefined, mayAdmin(req));
  };

  /**
   * A page loop run in this process, so that its dispatches can check the seal of a person's yes (#905): the
   * one place an approval is taken while people sign in. Without sign-in there is no person to verify and the
   * loop runs as `parity loop page --run`, where it always has. A restart ends these loops and forgets every
   * yes: the page is claimed again by whoever starts it next, and each approval is asked again.
   */
  const loops = new Map<string, AbortController>();
  async function pageLoopRoute(req: IncomingMessage, res: ServerResponse, mig: Migration) {
    if (req.method !== "POST") return sendJson(res, 405, { error: "POST only" }, { allow: "POST" });
    if (!signIn || !seal) return sendJson(res, 403, { error: "without sign-in, a page loop runs as `parity loop page --run`: there is no person here for the hub to verify" });
    // personGate let only an admin's write through; said again where it is the whole point.
    if (!isAdmin(req)) return sendJson(res, 403, { error: "só administradores fazem isto: sua conta acompanha a migração" });
    const src = viewOf(req).local.find((s) => s.id === mig.id);
    if (!src) return sendJson(res, 409, { error: "a page loop runs only on a migration on this machine" });
    let asked: unknown;
    try {
      asked = (JSON.parse((await readBody(req)) || "{}") as { page?: unknown }).page;
    } catch {
      return sendJson(res, 400, { error: "invalid JSON" });
    }
    if (typeof asked !== "string" || !asked.trim()) return sendJson(res, 400, { error: "page is required: a path of the plan, like /" });
    const dir = resolve(src.dir);
    const plan = loadPlan(dir);
    // The row's own path from here on: `findPage` ignores slashes, so `/x` and `/x/` would be two loops of one page.
    const page = plan && findPage(plan, asked)?.path;
    if (!page) return sendJson(res, 404, { error: `the plan has no page ${asked}` });
    const key = JSON.stringify([dir, page]);
    if (loops.has(key)) return sendJson(res, 409, { error: `a loop of ${page} already runs in this hub` });
    const { credential, tools, git, missing } = orgAccounts.forLoop(src.orgId);
    const error = missing();
    if (error) return sendJson(res, 409, { error });
    // As `parity loop page --run` asks it: after the 202 the reason would reach only this process's stderr.
    const worker = await workerRefusal({ dir, credential });
    if (worker) return sendJson(res, 409, { error: worker });
    // Asked again: another request may have started it while Docker answered.
    if (loops.has(key)) return sendJson(res, 409, { error: `a loop of ${page} already runs in this hub` });
    const stop = new AbortController();
    loops.set(key, stop);
    runPageLoopIn(dir, page, { credential, tools, git, approvals: seal, signal: stop.signal })
      .then((out) => console.error(`hub: page loop ${src.id} ${page}: ${out.end}${out.why ? ` (${out.why})` : ""}: ${out.reason}`))
      .catch((e) => console.error(`hub: page loop ${src.id} ${page} failed: ${(e as Error).message}`))
      .finally(() => loops.delete(key));
    return sendJson(res, 202, { started: page });
  }

  /**
   * A migration's run loop (#965 e), in this process for the same reason as a page loop: its dispatches check the
   * seal of a person's yes. It replaces typing `/parity:migrate` into a terminal for a migration the hub conducts;
   * `run-start.ts` says how the two conductors are kept apart. Its record is the migration's files, so a restart
   * loses nothing: the loop is not started again by itself, and the screens say it is paused.
   */
  const runs = new Map<string, AbortController>();
  async function runLoopRoute(req: IncomingMessage, res: ServerResponse, mig: Migration, action: "start" | "pause" | null, url?: URL) {
    const src = viewOf(req).local.find((s) => s.id === mig.id);
    if (action === null) {
      if (req.method !== "GET") return sendJson(res, 405, { error: "GET only" }, { allow: "GET" });
      if (!src) return sendJson(res, 409, { error: "the run loop runs only on a migration on this machine" });
      // `?view=board`: the whole plan as the board's cards, in the run's order (`hub/plan-board.ts`). A read of the
      // record this loop reads, under this route so the MCP bundle, which lists every read, grows by nothing.
      if (url?.searchParams.get("view") === "board")
        try {
          return sendJson(res, 200, loadPlanBoard(resolve(src.dir)));
        } catch (e) {
          return sendJson(res, 500, { error: (e as Error).message });
        }
      return sendJson(res, 200, { ...runView(resolve(src.dir)), inHub: runs.has(resolve(src.dir)) });
    }
    if (req.method !== "POST") return sendJson(res, 405, { error: "POST only" }, { allow: "POST" });
    // Without sign-in the admin token decides, as it does for launching, and the loop runs as `parity loop run
    // --run` does in a terminal: on the machine's logins, with no seal, so a yes is the answer's line (#907).
    if (!adminOn(req)) return sendJson(res, 403, { error: "starting the run is off: start the hub with --admin-token (or PARITY_HUB_ADMIN_TOKEN)" });
    if (!isAdmin(req)) return sendJson(res, 403, { error: signIn ? "só administradores fazem isto: sua conta acompanha a migração" : "the admin token is required to start or pause the run (x-parity-admin)" });
    if (!src) return sendJson(res, 409, { error: "the run loop runs only on a migration on this machine" });
    const dir = resolve(src.dir);
    const who = people.get(req);
    if (action === "pause") {
      const stop = runs.get(dir);
      // One run elsewhere (`parity loop run --run`) is that process's to stop: the hub cannot reach it.
      const by = stop ? undefined : runView(dir).by;
      if (!stop) return sendJson(res, 409, { error: by ? `the run loop runs outside this hub (${by}): stop it there` : "the run loop does not run" });
      // As the page loop's stop: the running dispatch is ended, and its record says where to go on from.
      stop.abort(new Error(`paused in the hub${who ? ` by ${who.email ?? who.id}` : ""}`));
      return sendJson(res, 202, { pausing: mig.id });
    }
    const started = await startRunLoop(src);
    // `fix`: what is missing is an account the person connects in the settings, as the launch's answer says it.
    return started.ok ? sendJson(res, 202, { started: mig.id }) : sendJson(res, 409, { error: started.error, ...(started.accounts ? { fix: "accounts" } : {}) });
  }

  /**
   * "Medir agora" (#907, `src/hub/measure-now.ts`): one measurement per migration at a time, in this process so it can
   * be stopped. Gated as the run loop is (an admin: the role, or the admin token). A read for anyone the hub lets in.
   */
  const measuring = new Map<string, { id: string; stop: AbortController }>();
  async function measureRoute(req: IncomingMessage, res: ServerResponse, mig: Migration, rest: string) {
    const src = viewOf(req).local.find((s) => s.id === mig.id);
    if (!src) return sendJson(res, 409, { error: "a medição roda só numa migração desta máquina" });
    const dir = resolve(src.dir);
    const report = /^\/api\/measure-now\/report\/([\w-]+)\/(.+)$/.exec(rest);
    if (report) {
      if (req.method !== "GET") return sendJson(res, 405, { error: "GET only" }, { allow: "GET" });
      const run = readingRun(dir, report[1] as string);
      const file = run && resolve(run, normalize(report[2] as string));
      if (!run || !file?.startsWith(run + sep)) return sendJson(res, 404, { error: "no such file in that reading" });
      // `parity run` writes report.json only; the HTML is rendered from it the first time someone opens it.
      if (file === join(run, "report.html") && existsSync(join(run, "report.json"))) (await import("../commands/report.ts")).ensureReportHtml(runPathsFor(run));
      if (!existsSync(file) || !statSync(file).isFile()) return sendJson(res, 404, { error: "no such file in that reading" });
      const type: Record<string, string> = { ".html": "text/html; charset=utf-8", ".png": "image/png", ".jpg": "image/jpeg", ".webp": "image/webp", ".json": "application/json", ".css": "text/css" };
      // The report shows text the compared sites served: its scripts run, but in an opaque origin (no `allow-same-origin`),
      // so they reach neither this hub's session nor its windows, and no fetch, form or frame.
      const csp = "sandbox allow-scripts allow-popups allow-popups-to-escape-sandbox; default-src 'none'; img-src 'self' data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; form-action 'none'; frame-ancestors 'none'";
      return void res.writeHead(200, { "content-type": type[extname(file)] ?? "application/octet-stream", "cache-control": "no-store", "x-content-type-options": "nosniff", "content-security-policy": csp }).end(file.endsWith(".html") ? inlineImages(readFileSync(file, "utf8"), run) : readFileSync(file));
    }
    const live = measuring.get(dir);
    if (rest === "/api/measure-now" && req.method === "GET") return sendJson(res, 200, { asks: measureView(dir, live?.id), canAsk: mayAdmin(req) });
    if (req.method !== "POST") return sendJson(res, 405, { error: "GET or POST" }, { allow: "GET, POST" });
    if (!adminOn(req)) return sendJson(res, 403, { error: "medir agora está desligado: inicie o hub com --admin-token (ou PARITY_HUB_ADMIN_TOKEN)" });
    if (!isAdmin(req)) return sendJson(res, 403, { error: signIn ? "só administradores fazem isto: sua conta acompanha a migração" : "the admin token is required to measure (x-parity-admin)" });
    const who = people.get(req);
    if (rest === "/api/measure-now/stop") {
      if (!live) return sendJson(res, 409, { error: "nenhuma medição roda agora" });
      live.stop.abort(new Error(`stopped in the hub${who ? ` by ${who.email ?? who.id}` : ""}`));
      return sendJson(res, 202, { stopping: live.id });
    }
    if (rest !== "/api/measure-now") return sendJson(res, 404, { error: "not found" });
    let b: { kind?: unknown; scope?: unknown; page?: unknown; scenarios?: unknown };
    try {
      b = JSON.parse((await readBody(req)) || "{}");
    } catch {
      return sendJson(res, 400, { error: "invalid JSON" });
    }
    const kind = b.kind === "cache" || b.kind === "parity" || b.kind === "scenarios" ? b.kind : null;
    const scope = b.scope === "milestone" ? "milestone" : b.scope === "page" ? "page" : null;
    if (!kind || !scope) return sendJson(res, 400, { error: "kind (parity | cache | scenarios) e scope (page | milestone) são obrigatórios" });
    // Checked against the registry here, whatever the screen sent: an unknown or device-only id is refused.
    const scenarios = kind === "scenarios" ? askedScenarios(b.scenarios) : [];
    if (!Array.isArray(scenarios)) return sendJson(res, 400, { error: scenarios.refused });
    if (live) return sendJson(res, 409, { error: "uma medição desta migração já roda: espere ela acabar ou pare-a" });
    // It would read the recording while the new one takes its place.
    if (recordingAgain.has(dir)) return sendJson(res, 409, { error: "a loja atual está sendo gravada de novo: meça quando a gravação acabar" });
    const all = pagesOf(dir, scope, typeof b.page === "string" ? b.page : undefined);
    if (typeof all === "string") return sendJson(res, 409, { error: all });
    // The scenario pass visits five pages at most, across page kinds (`scenarioPages`): the rest are recorded as left out.
    const cut = kind === "scenarios" ? scenarioPages(dir, all) : { pages: all, left: [] };
    const pages = cut.pages;
    const args = measureArgs(dir, kind, pages, scenarios);
    if ("refused" in args) return sendJson(res, 409, { error: args.refused });
    const why = measureRefusal(dir, pages, Date.now(), machineCapacity(dir, readJson<{ budget?: { maxParallel?: number } }>(join(dir, "migration.json"))?.budget?.maxParallel));
    if (why) return sendJson(res, 409, { error: why });
    const id = `m-${Date.now().toString(36)}`;
    const stop = new AbortController();
    measuring.set(dir, { id, stop });
    // No credential: `--llm none` calls no model, and neither command touches git.
    // The commit of every kind, not only scenarios: a reading's heatmap says which commit it measured (docs/hub.md).
    const commit = candidateCommit(dir);
    const extra = { ...(kind === "scenarios" ? { scenarios, ...(cut.left.length ? { left: cut.left } : {}) } : {}), ...(commit ? { commit } : {}) };
    measureNow(dir, { id, kind, scope, pages, by: who ? (who.email ?? who.id) : "admin", ...extra }, args, parityProcess(dir), stop.signal)
      .then((r) => console.error(`hub: measurement ${src.id} ${id}: ${r.outcome}${r.reason ? `: ${r.reason}` : ""}`))
      .finally(() => measuring.delete(dir));
    return sendJson(res, 202, { started: id });
  }

  /**
   * "Trazer mudanças da origem" (#907, `src/hub/drift-now.ts`): the ask is recorded, and read at once when no run loop
   * goes; while one goes, its router reads it at the round's end. Gated as "Medir agora".
   */
  const drifting = new Map<string, string>();
  async function driftRoute(req: IncomingMessage, res: ServerResponse, mig: Migration) {
    const src = viewOf(req).local.find((s) => s.id === mig.id);
    if (!src) return sendJson(res, 409, { error: "a leitura da origem roda só numa migração desta máquina" });
    const dir = resolve(src.dir);
    const run = runs.has(dir) || !!leaseHolder(dir);
    const only = liveOnly(readJson(join(dir, "migration.json")));
    if (req.method === "GET") return sendJson(res, 200, { asks: driftView(dir, drifting.get(dir), run), canAsk: mayAdmin(req), liveOnly: only, run });
    if (req.method !== "POST") return sendJson(res, 405, { error: "GET or POST" }, { allow: "GET, POST" });
    if (!adminOn(req)) return sendJson(res, 403, { error: "trazer mudanças da origem está desligado: inicie o hub com --admin-token (ou PARITY_HUB_ADMIN_TOKEN)" });
    if (!isAdmin(req)) return sendJson(res, 403, { error: signIn ? "só administradores fazem isto: sua conta acompanha a migração" : "the admin token is required to read the source (x-parity-admin)" });
    if (only) return sendJson(res, 409, { error: "a origem é só o site no ar: não há commits para comparar" });
    if (drifting.has(dir)) return sendJson(res, 409, { error: "a leitura da origem já roda" });
    const who = people.get(req);
    // A second click while one waits gives back the same ask: one reading, never two cards for one change.
    const { id } = askDrift(dir, who ? (who.email ?? who.id) : "admin");
    if (run) return sendJson(res, 202, { asked: id, waiting: true });
    drifting.set(dir, id);
    // `drift-now.lock` keeps a run started meanwhile from reading the same ask; it waits for this one's end.
    runDriftNow({ dir, id }, { parity: parityProcess(dir) })
      .then((r) => console.error(`hub: source drift ${src.id} ${id}: ${r?.reading.status ?? "not read"}${r?.reading.reason ? `: ${r.reading.reason}` : ""}`))
      .catch((e) => console.error(`hub: source drift ${src.id} ${id} failed: ${(e as Error).message}`))
      .finally(() => drifting.delete(dir));
    return sendJson(res, 202, { started: id });
  }

  /**
   * "Gravar a loja atual de novo" (#1236, `src/hub/golden-again.ts`), as "Trazer mudanças da origem": the ask is
   * recorded, and taken at once when no run loop goes; while one goes, its router takes it at the round's end, where no
   * page's agent is at work. While the hub records, neither a measurement nor a run starts: both would read the
   * recording as the new one takes its place.
   */
  const recordingAgain = new Map<string, string>();
  async function goldenAgainRoute(req: IncomingMessage, res: ServerResponse, mig: Migration) {
    const src = viewOf(req).local.find((s) => s.id === mig.id);
    if (!src) return sendJson(res, 409, { error: "a gravação roda só numa migração desta máquina" });
    const dir = resolve(src.dir);
    const run = runs.has(dir) || !!leaseHolder(dir);
    const held = existsSync(join(dir, "golden", "context.json"));
    if (req.method === "GET") return sendJson(res, 200, { ...goldenAgainView(dir, recordingAgain.get(dir), run), shots: await recordingAgainShots(dir), canAsk: mayAdmin(req), held, run });
    if (req.method !== "POST") return sendJson(res, 405, { error: "GET or POST" }, { allow: "GET, POST" });
    if (!adminOn(req)) return sendJson(res, 403, { error: "gravar a loja de novo está desligado: inicie o hub com --admin-token (ou PARITY_HUB_ADMIN_TOKEN)" });
    if (!isAdmin(req)) return sendJson(res, 403, { error: signIn ? "só administradores fazem isto: sua conta acompanha a migração" : "the admin token is required to record production (x-parity-admin)" });
    // The first recording is the setup's: a second one is of something that exists.
    if (!held) return sendJson(res, 409, { error: "a loja atual ainda não foi gravada: a primeira gravação é feita no preparo da migração" });
    if (recordingAgain.has(dir)) return sendJson(res, 409, { error: "a loja atual já está sendo gravada de novo" });
    const who = people.get(req);
    // A second click while one waits gives back the same ask: one recording.
    const { id } = askGoldenAgain(dir, who ? (who.email ?? who.id) : "admin");
    if (run) return sendJson(res, 202, { asked: id, waiting: true });
    if (measuring.has(dir)) return sendJson(res, 202, { asked: id, waiting: true, why: "uma medição roda: clique de novo quando ela acabar" });
    recordingAgain.set(dir, id);
    // `golden-again.lock` keeps a run started meanwhile from taking the same ask; it waits for this one's end.
    runGoldenAgain({ dir, id }, { parity: parityProcess(dir) })
      .then((r) => console.error(`hub: production recorded again ${src.id} ${id}: ${r?.status ?? "not taken"}${r?.reason ? `: ${r.reason}` : ""}`))
      .catch((e) => console.error(`hub: production recorded again ${src.id} ${id} failed: ${(e as Error).message}`))
      .finally(() => recordingAgain.delete(dir));
    return sendJson(res, 202, { started: id });
  }

  /**
   * The run loop's start, after the caller's gate (an admin: the role, or the admin token): its route, and a launch that starts the run
   * (`start: true`). One body, so the one-click start skips no check the button on the overview makes.
   * `accounts`: what is missing is an account of the organization, which the person connects in the settings.
   */
  async function startRunLoop(src: LocalSource): Promise<{ ok: true } | { ok: false; error: string; accounts?: true }> {
    const dir = resolve(src.dir);
    if (runs.has(dir)) return { ok: false, error: "the run loop already runs in this hub" };
    // Its pages' agents would read the recording while the new one takes its place (`golden-again.ts`).
    if (recordingAgain.has(dir)) return { ok: false, error: "a loja atual está sendo gravada de novo: retome quando a gravação acabar" };
    const refused = runStartRefusal(dir);
    if (refused) return { ok: false, error: refused };
    const { credential, tools, git, missing } = signIn ? orgAccounts.forLoop(src.orgId) : { credential: undefined, tools: undefined, git: undefined, missing: () => undefined };
    const error = missing();
    if (error) return { ok: false, error, accounts: true };
    // Before its first step: the loop would run the machine's own steps and fail at porting or the first page.
    const worker = await workerRefusal({ dir, credential });
    if (worker) return { ok: false, error: worker };
    // Asked again: another request may have started it while Docker answered.
    if (runs.has(dir)) return { ok: false, error: "the run loop already runs in this hub" };
    const stop = new AbortController();
    runs.set(dir, stop);
    const on = { credential, tools, approvals: seal };
    runRunLoop(
      { dir, signal: stop.signal },
      {
        page: (page, signal) => runPageLoopIn(dir, page, { ...on, git, signal }),
        ...runSteps(dir, { ...on, git }),
      },
    )
      .then((out) => console.error(`hub: run loop ${src.id}: ${out.end}${out.why ? ` (${out.why})` : ""}: ${out.reason}`))
      .catch((e) => console.error(`hub: run loop ${src.id} failed: ${(e as Error).message}`))
      .finally(() => runs.delete(dir));
    return { ok: true };
  }

  /** The page without a bundle, told the organization it is loaded in: it has no session of its own to ask. */
  const litePage = (org?: string) =>
    org === undefined ? HUB_HTML : HUB_HTML.replace('<html lang="en"', (tag) => `${tag} data-org="${org.replace(/[&<"]/g, (x) => `&#${x.charCodeAt(0)};`)}"`);
  /** The app's own screens at the root are not files. */
  const shellPath = (p: string) => (p === "/new" || p === "/chat" || p === "/settings" ? "/" : p);

  /**
   * The one gate when people sign in: no route below runs without a person of the org, and none has a
   * second way in. True = answered here. What a session may do is decided here too, closed by default:
   * a member reads, and a write that nobody listed is the admin's.
   */
  async function personGate(auth: NonNullable<typeof signIn>, req: IncomingMessage, res: ServerResponse, path: string): Promise<boolean> {
    const refuse = (status: number, error: string, code: string) => {
      sendJson(res, status, { error, code });
      return true;
    };
    const rest = path.replace(/^\/m\/[^/]+(?=\/)/, "");
    const reads = req.method === "GET" || req.method === "HEAD";
    // Whatever this origin answers, only the app's own page (which sets its own policy) may run script on it.
    res.setHeader("content-security-policy", "sandbox; default-src 'none'");
    // A page of a sibling subdomain (the compared sites may be on one) is same-site: the Strict cookie comes with
    // its requests. It cannot read the answers, but could show our images or time our reads. Only opening a page passes.
    const from = req.headers["sec-fetch-site"];
    const ours = from === "same-origin" || from === "none";
    if (from !== undefined && !ours && !(reads && req.headers["sec-fetch-dest"] === "document")) return refuse(403, "cross-origin request refused", "origin");
    const c = await auth.check(req);
    if ("why" in c) {
      // The app's shell and bundle are the same for everyone and hold no data; the sign-in screen is in them.
      // It is also what makes a Strict cookie possible: coming back from Studio, the page loads without it.
      if (reads && /^\/m\/[^/]+$/.test(path)) {
        res.writeHead(302, { location: `${path}/`, "cache-control": "no-store" }).end();
        return true;
      }
      if (reads && serveApp(res, rest === path ? shellPath(rest) : rest)) return true;
      return refuse(c.why === "not-member" ? 403 : c.why === "unreachable" ? 503 : 401, DENIED_TEXT[c.why], c.why);
    }
    people.set(req, c.person);
    // Before anything that could answer differently: a migration of another organization, one that nobody owns
    // and one that never existed get these same bytes, on every route and method. (A migration named anywhere
    // but in this prefix is looked up in the same view by its handler.)
    const scoped = /^\/m\/([^/]+)(?:\/|$)/.exec(path)?.[1];
    if (scoped !== undefined && !viewOf(req).get(scoped)) return refuse(404, "not found", "not-found");
    if (!reads && !auth.sameOrigin(req)) return refuse(403, "cross-origin request refused", "origin");
    // The compared sites run their own scripts, and on this origin the session is: they could read and write the
    // hub as the person. They are served from an origin of their own, or not at all.
    if (/^\/(?:proxy$|p(?:\/|$))/.test(rest) || (!compare && rest === "/api/pane")) {
      return refuse(403, compare ? "os sites comparados abrem no endereço deles, não no do hub" : "o lado a lado e as prévias ficam desligados quando o hub usa login: os sites comparados rodariam com a sua sessão. Quem opera o hub liga com --compare-url (PARITY_HUB_COMPARE_URL), um endereço só para eles", "proxy");
    }
    // A grant is for the page that asked: a compared site could otherwise open another migration's pane as the
    // person and, on the same origin as it, read that pane.
    if (rest === "/api/pane" && !ours) return refuse(403, "cross-origin request refused", "origin");
    // Launching, the general chat and the Claude accounts act on the whole machine, where every organization's
    // files are: the operator's, who already has that reach, until each org has its own (#909, slice d).
    // The unscoped capacity reads the state of whatever directory the hub was started in.
    // A question Sessões hands the chat (`/api/sessions/ask`) runs that same conversation.
    const whole = /^\/api\/(?:intake\/|hub-accounts(?:\/|$)|chat$|sessions\/ask$)/.test(rest) || (path === "/api/capacity" && !viewOf(req).only);
    if (whole && !c.person.operator) return refuse(403, "só quem opera este hub faz isto: vale para a máquina inteira", "operator");
    // Its one conversation is about every migration at once, whoever reads it.
    if ((rest === "/api/chat" || rest === "/api/sessions/ask") && auth.orgs.length > 1) return refuse(403, "o assistente do hub fica desligado quando o hub atende mais de uma organização", "chat");
    const tool = /^\/api\/tool\/([A-Z_]+)$/.exec(rest)?.[1];
    const changesNothing = reads || (req.method === "POST" && (rest === "/api/routes/preview" || rest === "/api/capabilities/preview" || (tool !== undefined && !OWNER_WRITE_TOOLS.has(tool))));
    // The session is one for every tab, and an unscoped route is "the active organization's migration": a tab opened
    // before a switch would write into the next one. So the page says which organization it was loaded in. That only
    // ever refuses: the organization served is the session's. A write that does not say is refused too where there is
    // something to confuse. `/mcp` is not a page: its clients have no organization to say.
    const page = req.headers["x-parity-page-org"];
    if (page === undefined ? !changesNothing && rest !== "/mcp" && auth.orgs.length > 1 : page !== c.person.org.id) {
      return refuse(409, "esta página foi aberta em outra organização: recarregue para continuar", "org-changed");
    }
    if (!c.person.admin && !changesNothing) return refuse(403, "só administradores fazem isto: sua conta acompanha a migração", "role");
    auth.follow(c.session, c.person, res);
    return false;
  }

  const accounts = createAccounts({ dir: opts.accountsDir, localCredentialFile: opts.localCredentialFile });
  const orgAccounts = createOrgAccounts({ dir: opts.accountsDir, key: opts.credentialsKey, keyFile: opts.credentialsKeyFile, probeFetch: opts.accountsFetch, subscriptionOrg: opts.subscriptionOrg });
  const locked = signIn ? orgAccounts.problem() : null;
  // Without sign-in the hub is the one organization (""), and a private address is only allowed when it also listens on loopback.
  const storeSources = createStoreSources({ dir: opts.accountsDir, box: orgAccounts.box, local: !signIn && isLoopback(host), fetch: opts.storeSourceFetch, lookup: opts.storeSourceLookup });
  /** Whose list a request reads: its session's organization, the hub's own without sign-in, nobody's otherwise. */
  const sourceOrg = (req: IncomingMessage): string | undefined => (signIn ? people.get(req)?.org.id : "");
  if (locked) console.error(`hub: ${locked} (docs/hub.md, "Claude credentials per organization")`);
  /**
   * The local worker runs every organization's agents and the code they write as this hub's OS user, which can open
   * any file that user can: another organization's clone, `.parity/`, cache and the machine's logins. Hiding HOME and
   * keeping caches apart does not change that, so it is said where the operator looks, and not papered over. Not
   * refused, and the default worker is not changed: that is the owner's call (#909). `chatMigrations` holds every
   * migration on this machine, the launched ones too; a remote one's tasks do not run here.
   */
  const sharedMachine = () => {
    const orgs = new Set(chatMigrations.flatMap((m) => (m.orgId ? [m.orgId] : [])));
    if (!signIn || orgs.size < 2 || workerKind() !== "local") return null;
    return `${orgs.size} organizations have migrations on this machine, and their tasks run with the local worker: each one's agents and installs run as this OS user and can read and change the others' files. The container worker (PARITY_WORKER=container) runs each task in a container of its own (docs/hub.md, "One machine, several organizations")`;
  };
  const shared = sharedMachine();
  if (shared) console.error(`hub: ${shared}`);
  const logins = opts.logins ?? createLogins();
  /** The account fields a sign-in carries from its start to its end (the token comes from the CLI). */
  /** `org`: whose sign-in it is, so one started for an organization ends in it; none = the operator's own accounts. */
  const pendingLogin = new Map<string, { fields: unknown; org?: string }>();
  /** "Entrar com a conta", for the operator's accounts and for the operator's own organization alike: start, paste the code, give up. */
  async function loginRoute(
    req: IncomingMessage,
    res: ServerResponse,
    id: string | undefined,
    store: Pick<typeof accounts, "precheck" | "addLoggedIn">,
    view: () => object,
    org?: string,
  ) {
    let body: unknown = {};
    if (req.method !== "DELETE") {
      try {
        body = JSON.parse((await readBody(req)) || "{}");
      } catch {
        return sendJson(res, 400, { error: "the body must be JSON" });
      }
    }
    // Start: check the name first, so nobody signs in to Anthropic only to be told it is taken.
    if (!id) {
      const why = store.precheck((body as { label?: unknown } | null)?.label);
      if (why) return sendJson(res, 400, { error: why });
      const s = await logins.start();
      if ("error" in s) return sendJson(res, 502, { error: s.error });
      pendingLogin.clear();
      pendingLogin.set(s.id, { fields: body, org });
      return sendJson(res, 200, { login: s });
    }
    const pending = pendingLogin.get(id);
    if (pending && pending.org !== org) return sendJson(res, 404, { error: "not found" });
    if (req.method === "DELETE") {
      logins.cancel(id);
      pendingLogin.delete(id);
      return sendJson(res, 200, { ok: true });
    }
    const code = (body as { code?: unknown } | null)?.code;
    if (typeof code !== "string") return sendJson(res, 400, { error: "code: o código que a página da Anthropic mostrou" });
    const got = await logins.finish(id, code);
    pendingLogin.delete(id);
    if ("error" in got) return sendJson(res, 400, { error: got.error });
    const r = store.addLoggedIn(pending?.fields, got.token);
    return sendJson(res, r.status, r.status === 200 ? { ...view(), ...r.body } : r.body);
  }
  const accountsMachineCredential = (req: IncomingMessage) => {
    const m = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "");
    return m?.[1]?.trim();
  };

  /** `lease` and `report`: the only door a token leaves through, and only for a live machine credential. */
  async function machineRoute(req: IncomingMessage, res: ServerResponse, action: "lease" | "report") {
    if (req.method !== "POST") return sendJson(res, 405, { error: "POST only" }, { allow: "POST" });
    const machine = accounts.authenticate(accountsMachineCredential(req));
    if (!machine) return sendJson(res, 401, { error: "unauthorized: a valid machine credential is required" });
    let body: unknown;
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch {
      return sendJson(res, 400, { error: "invalid JSON" });
    }
    const r = action === "lease" ? accounts.lease(machine, body) : accounts.report(machine, body);
    return sendJson(res, r.status, r.body);
  }

  const board = opts.joinBoard ?? joinBoard;
  const workerRoute = workerDoor({
    authenticate: (c) => accounts.authenticate(c),
    board,
    migrations: () => chatMigrations,
    subscriptionOrg: opts.subscriptionOrg,
  });
  const relayRoute = relayDoor(board);

  /** The hub's own computer, and the joined ones beside it (`others`): of one migration, or of all. */
  const machinesView = (dir?: string) => ({
    ...capacityView(dir),
    // Of the same scope as its maximum, which for one migration already leaves out what the others run.
    running: agentsOnHub(dir),
    others: board.machines(dir),
  });

  /** The joined workers of one migration, for its screen, and the button that removes one (an admin's). */
  async function workersRoute(req: IncomingMessage, res: ServerResponse, mig: Migration, rest: string) {
    const src = viewOf(req).local.find((s) => s.id === mig.id);
    if (!src) return sendJson(res, 404, { error: "a joined worker works on a migration on this machine" });
    if (rest === "/api/workers") {
      if (req.method !== "GET") return sendJson(res, 405, { error: "GET only" }, { allow: "GET" });
      return sendJson(res, 200, { ...board.view(src.dir), hubOnly: hubOnlyNow(src.dir), canRemove: isAdmin(req) });
    }
    if (req.method !== "POST") return sendJson(res, 405, { error: "POST only" }, { allow: "POST" });
    if (!isAdmin(req)) return sendJson(res, 403, { error: "só administradores fazem isto: sua conta acompanha a migração" });
    let b: { worker?: unknown; when?: unknown };
    try {
      b = JSON.parse((await readBody(req)) || "{}");
    } catch {
      return sendJson(res, 400, { error: "invalid JSON" });
    }
    if (typeof b.worker !== "string" || (b.when !== "after" && b.when !== "now")) return sendJson(res, 400, { error: "worker e when (after | now) são obrigatórios" });
    if (!board.remove(src.dir, b.worker, b.when)) return sendJson(res, 404, { error: "esse worker não está nesta migração" });
    return sendJson(res, 200, { ok: true });
  }

  /** The accounts screen. Reading is for anyone the hub lets in and never carries a token; every write is the admin's. */
  async function accountsRoute(req: IncomingMessage, res: ServerResponse, kind: string | undefined, id: string | undefined) {
    const view = () => ({ ...accounts.view().body, canWrite: Boolean(mayAdmin(req) && accounts.dir) });
    if (req.method === "GET" && !kind) return sendJson(res, 200, view());
    const allowed =
      kind === "machines" ? (id === "local" ? ["POST"] : id ? ["DELETE", "PUT"] : ["POST"])
      : kind === "accounts" ? (id ? ["PUT", "DELETE"] : [])
      : kind === "login" ? (id ? ["POST", "DELETE"] : ["POST"])
      : kind === "probe" ? (id ? ["POST"] : [])
      : kind === "import" ? (id ? [] : ["POST"])
      : ["POST", "PUT"];
    if (!allowed.includes(req.method ?? "")) return sendJson(res, 405, { error: "method not allowed" });
    if (!adminOn(req)) return sendJson(res, 403, { error: "changing the accounts is off: give the hub an admin token (--admin-token, PARITY_HUB_ADMIN_TOKEN or adminToken in hub-settings.json)" });
    if (!isAdmin(req)) return sendJson(res, 403, { error: "the admin token is required to change the accounts (x-parity-admin)" });
    if (kind === "login") return loginRoute(req, res, id, accounts, view);
    let body: unknown = {};
    if (req.method !== "DELETE") {
      try {
        body = JSON.parse((await readBody(req)) || "{}");
      } catch {
        return sendJson(res, 400, { error: "the body must be JSON" });
      }
    }
    if (kind === "probe") {
      const r = await accounts.probe(id as string);
      return sendJson(res, r.status, r.status === 200 ? { ...view(), ...r.body } : r.body);
    }
    // With sign-in every migration has an organization, and a machine without one joins none of them (workerDoor). The
    // screen asks only for a name, so a registration that names no organization is for the one the person is in.
    const org = signIn ? people.get(req)?.org.id : undefined;
    const mine = (b: unknown) => (org && b && typeof b === "object" ? { org, ...b } : b);
    const r =
      kind === "import"
        ? accounts.importLocal(body)
        : kind === "machines"
        ? id === "local" ? accounts.useLocal() : id ? (req.method === "PUT" ? accounts.patchMachine(id, body) : accounts.revokeMachine(id)) : accounts.createMachine(mine(body))
        : kind === "accounts"
          ? req.method === "DELETE" ? accounts.removeAccount(id as string) : accounts.patchAccount(id as string, body)
          : req.method === "POST" ? accounts.addAccount(body) : accounts.patchPool(body);
    // The new machine's credential rides in this one answer and is never in `view()`.
    return sendJson(res, r.status, r.status === 200 ? { ...view(), ...r.body } : r.body);
  }

  /**
   * The active organization's own credentials: Claude's, or a `tool`'s. The organization is the session's and nothing in the
   * request is read as one; another's credential is not in this store, so its name answers like an unused one.
   */
  async function orgAccountsRoute(req: IncomingMessage, res: ServerResponse, tool: ToolKind | undefined, kind: string | undefined, id: string | undefined) {
    const org = people.get(req)?.org.id;
    if (!org) return sendJson(res, 404, { error: "not found" }); // no sign-in, no organizations
    const store = orgAccounts.of(org, tool);
    const view = () => ({ ...store.view().body, canWrite: Boolean(isAdmin(req) && store.dir), ...(!tool && org === opts.subscriptionOrg ? { subscription: true } : {}) });
    if (req.method === "GET" && !kind) return sendJson(res, 200, view());
    if (!isAdmin(req)) return sendJson(res, 403, { error: "só administradores fazem isto: sua conta acompanha a migração" });
    if (!tool && kind === "login" && org === opts.subscriptionOrg) {
      if (req.method !== "POST" && !(id && req.method === "DELETE")) return sendJson(res, 405, { error: "method not allowed" });
      return loginRoute(req, res, id, store, view, org);
    }
    const subscription = org === opts.subscriptionOrg;
    if (!tool && !subscription && (kind === "login" || kind === "import")) return sendJson(res, 403, { error: SUBSCRIPTION_REFUSED });
    const allowed = !kind ? (tool ? ["POST"] : ["POST", "PUT"]) : !tool && kind === "import" && !id ? ["POST"] : kind === "accounts" && id ? (tool ? ["DELETE"] : ["DELETE", "PUT"]) : kind === "probe" && id ? ["POST"] : [];
    if (!allowed.includes(req.method ?? "")) return sendJson(res, 405, { error: "method not allowed" });
    let r: ReturnType<typeof store.view>;
    if (req.method === "DELETE") r = store.removeAccount(id as string);
    else if (kind === "probe") r = await store.probe(id as string);
    else {
      let body: unknown;
      try {
        body = JSON.parse((await readBody(req)) || "{}");
      } catch {
        return sendJson(res, 400, { error: "the body must be JSON" });
      }
      r = kind === "import" ? store.importLocal(body) : kind === "accounts" ? store.patchAccount(id as string, body)
        // The margin only: the allowances are for the estimate, which never judges an organization's account.
        : req.method === "PUT" ? store.patchPool({ marginPct: (body as { marginPct?: unknown } | null)?.marginPct }) : store.addAccount(body);
    }
    return sendJson(res, r.status, r.status === 200 ? { ...view(), ...r.body } : r.body);
  }

  /**
   * The organization's list of stores (store-source.ts): only its admins see or change how it is reached; its members
   * only see the rows, in the form. The organization is the session's, so another's source is not even named here.
   */
  async function storeSourceRoute(req: IncomingMessage, res: ServerResponse, sub: "test" | "rows" | undefined) {
    const org = sourceOrg(req);
    const method = req.method ?? "GET";
    // The form's read, for anyone of the organization: the rows, or `{configured: false}`, the same with no source at all.
    // Not under /api/intake/, which is the operator's: the rows are the organization's, whoever opens the form.
    if (sub === "rows") {
      if (method !== "GET") return sendJson(res, 405, { error: "method not allowed" });
      return sendJson(res, 200, org === undefined ? { configured: false } : await storeSources.forForm(org));
    }
    if (org === undefined) return sendJson(res, 404, { error: "not found" });
    const test = sub === "test";
    if (test ? method !== "POST" : !["GET", "PUT", "DELETE"].includes(method)) return sendJson(res, 405, { error: "method not allowed" });
    if (!adminOn(req)) return sendJson(res, 403, { error: "changing settings is off: give the hub an admin token" });
    if (!isAdmin(req)) return sendJson(res, 403, { error: signIn ? "só administradores fazem isto: sua conta acompanha a migração" : "the admin token is required (x-parity-admin)" });
    const view = () => ({ ...storeSources.view(org), canWrite: true });
    if (test) {
      const r = await storeSources.test(org);
      return sendJson(res, r.status, r.body);
    }
    if (method === "GET") return sendJson(res, 200, view());
    if (method === "DELETE") {
      storeSources.remove(org);
      return sendJson(res, 200, view());
    }
    let body: unknown;
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch {
      return sendJson(res, 400, { error: "the body must be JSON" });
    }
    const r = storeSources.save(org, body);
    return r.error ? sendJson(res, r.status, { error: r.error }) : sendJson(res, 200, view());
  }

  /** What the settings page may see: where each key stands, never a secret's value. */
  /**
   * Where the bot stands: statuses and times, never a url or a token, and only for who operates the hub.
   * `lastCheck` / `lastInboundAt` are null until they happened: the page reads null as "não testado", never as connected.
   */
  const chatView = (operator: boolean) => {
    const st = operator ? readChatState(chatFile) : undefined;
    // `words` is the plain-language reading of the status, so the page never carries its own table of HTTP codes.
    const say = <T extends { status: number }>(x: T | undefined) => (x ? { ...x, words: explainChatStatus(x.status) } : null);
    return { configured: chatCfg() !== null, off: manyOrgs(), error: say(st?.error), lastCheck: say(st?.lastCheck), lastInboundAt: st?.lastInboundAt ?? null };
  };
  /** The webhook and the room are one for the whole hub, so with several organizations neither says anything. */
  const manyOrgs = () => Boolean(signIn && signIn.orgs.length > 1);
  const settingsView = (req: IncomingMessage) => {
    const operator = !signIn || people.get(req)?.operator === true;
    return {
      persisted: Boolean(settings.file),
      adminConfigured: adminOn(req),
      canWrite: Boolean((signIn ? operator : mayAdmin(req)) && settings.file),
      // Hub-wide values (a site's URL, a room) may be another organization's: only that one is set is told.
      keys: operator ? settings.view() : settings.view().map(({ value: _, ...k }) => k),
      chat: chatView(operator),
      // Nobody can open these: the id is all there is to say, so that the operator gives them an owner.
      ...(signIn && operator ? { unowned: sources.filter((s) => !s.orgId).map((s) => s.id) } : {}),
      ...(operator && sharedMachine() ? { sharedMachine: sharedMachine() } : {}),
    };
  };

  /**
   * `GET /api/hub-settings` is for anyone the hub already lets in (token or Access). Every write, and the
   * test message, takes the admin token (`x-parity-admin`) like launching does: it can open the hub
   * to the world, or point its alerts somewhere else. Cf-Access alone never carries it.
   */
  async function settingsRoute(req: IncomingMessage, res: ServerResponse, test: "notify" | "chat" | "room" | null) {
    // A test is a POST; the room link is a PUT of its own (it shares the generic write's checks below).
    const testNotify = test === "notify" || test === "chat";
    // `admin` answers only when the header was sent: it is how the unlock dialog tells a wrong token from a right one.
    if (!testNotify && test !== "room" && req.method === "GET") return sendJson(res, 200, req.headers["x-parity-admin"] === undefined ? settingsView(req) : { ...settingsView(req), admin: isAdmin(req) });
    if (req.method !== (testNotify ? "POST" : "PUT")) return sendJson(res, 405, { error: "method not allowed" });
    if (!adminOn(req)) {
      return sendJson(res, 403, { error: "changing settings is off: give the hub an admin token (--admin-token, PARITY_HUB_ADMIN_TOKEN or adminToken in hub-settings.json)" });
    }
    if (!isAdmin(req)) return sendJson(res, 403, { error: "the admin token is required to change settings (x-parity-admin)" });
    if (signIn && !people.get(req)?.operator) return sendJson(res, 403, { error: "só quem opera este hub muda as configurações dele" });
    // A test that lands would read as "the alerts work", and no migration's reach it.
    if (testNotify && manyOrgs()) return sendJson(res, 409, { error: "com mais de uma organização, o webhook e a sala do deco.chat não recebem nada: são um só para o hub inteiro" });
    if (test === "chat") {
      const cfg = chatCfg();
      if (!cfg) return sendJson(res, 409, { error: "o bot do chat não está completo: faltam endereço, sala, id, token ou segredo de assinatura" });
      const { epoch } = readChatState(chatFile);
      const r = await testChat(cfg, opts.chatFetch);
      recordChatCheck(chatFile, { ok: r.ok, status: r.ok ? 200 : r.status, at: Date.now() }, epoch);
      return r.ok ? sendJson(res, 200, { ok: true }) : sendJson(res, 502, { error: r.error, status: r.status });
    }
    if (testNotify) {
      const url = settings.get("notifyUrl");
      if (!url) return sendJson(res, 409, { error: "nenhum webhook definido" });
      // The same post the notifier uses. Whatever fails, the answer never carries the URL (it is a credential).
      const ok = await (opts.notifyPost ?? postWebhook)(url, webhookBody("parity · mensagem de teste: o alerta chegou até aqui.")).catch(() => false);
      return ok ? sendJson(res, 200, { ok: true }) : sendJson(res, 502, { error: "o webhook não aceitou a mensagem de teste" });
    }
    let body: { set?: Partial<Record<SettingKey, unknown>>; clear?: unknown; link?: unknown };
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return sendJson(res, 400, { error: "the body must be JSON: {set: {key: value}, clear: [key]}" });
    }
    // The room link is the owner's one paste; the two settings it holds are derived here, not in the browser.
    let room: string | undefined;
    if (test === "room") {
      const parsed = parseChatRoomLink(typeof body?.link === "string" ? body.link : "");
      if (!parsed.ok) return sendJson(res, 400, { error: parsed.error });
      body = { set: { chatUrl: parsed.url, chatRoom: parsed.room } };
      room = parsed.room;
    }
    // Same invariant as startup: a hub off loopback, or one trusting Access, never runs without a token
    // (Access alone would leave authed() open to everyone and /mcp without its bearer).
    const r = settings.apply(body ?? {}, { tokenRequired: (!isLoopback(host) && !signIn) || Boolean(opts.access), tokenRequiredBy: opts.access ? "access" : "network" });
    if (!r.ok) return sendJson(res, r.status, { error: r.error });
    if (r.changed.some((k) => k.startsWith("chat") || k === "publicUrl")) clearChatCheck(chatFile);
    // Live: the checks above and below read these, so the change holds from the next request on.
    token = settings.get("token");
    adminToken = settings.get("adminToken");
    setMachineRules(settings.get("machineModes"));
    // The browser that rotated the token keeps its session; every other one needs the new token.
    const cookie = r.changed.includes("token") && token ? { "set-cookie": tokenCookie(token) } : undefined;
    return sendJson(res, 200, { ...settingsView(req), changed: r.changed, ...(room ? { room } : {}) }, cookie);
  }

  const chatCfg = () => chatConfig((k) => settings.get(k));
  const chatFile = opts.chatStateFile ?? join(homedir(), ".config", "parity", "chat-bot.json");
  const hubLink = (id: string) => {
    const pub = settings.get("publicUrl");
    return pub ? `${pub.replace(/\/$/, "")}${list.length === 1 ? "/" : `/m/${id}/`}` : null;
  };

  /**
   * deco.chat's delivery. Order: configured → POST → signature + 5 minute window → JSON → delivery id
   * not seen. Everything after that runs once the 200 is out: deco.chat wants a 2xx in 3 s, and a
   * slow `ack` or post must never turn into a retry of an answer already written.
   */
  async function chatBotRoute(req: IncomingMessage, res: ServerResponse) {
    if (req.method !== "POST") return sendJson(res, 405, { error: "POST only" }, { allow: "POST" });
    const cfg = chatCfg();
    if (!cfg) return sendJson(res, 404, { error: "not found" });
    let body: string;
    try {
      body = await readBody(req);
    } catch {
      return sendJson(res, 413, { error: "body too large" });
    }
    const ts = String(req.headers["x-deco-timestamp"] ?? "");
    const sig = String(req.headers["x-deco-signature"] ?? "");
    if (!verifyEvent(cfg.secret, ts, body, sig)) return sendJson(res, 401, { error: "bad signature" });
    // Signed and in the window: deco.chat really reached us, which is all the settings page claims from this.
    recordInbound(chatFile, Date.now());
    let ev: { event_id?: string };
    try {
      ev = JSON.parse(body);
    } catch {
      return sendJson(res, 400, { error: "invalid JSON" });
    }
    // The delivery id header is NOT under the signature, the body's `event_id` is: dedupe on the signed
    // one, so nobody can replay a captured body under a fresh header, and a header that disagrees is a forgery.
    if (typeof ev.event_id !== "string" || !ev.event_id) return sendJson(res, 400, { error: "event_id missing" });
    const header = req.headers["x-deco-delivery-id"];
    if (header !== undefined && header !== ev.event_id) return sendJson(res, 401, { error: "delivery id does not match the signed event" });
    if (!firstDelivery(chatFile, ev.event_id)) return sendJson(res, 200, { ok: true, duplicate: true });
    sendJson(res, 200, { ok: true });
    void handleEvent(ev, { cfg, client: chatClient(cfg, opts.chatFetch), file: chatFile, dirOf: (id) => announced.find((x) => x.id === id)?.dir ?? null, link: hubLink, root: () => settings.get("publicUrl") ?? null, migrations: () => announced.map((x) => ({ id: x.id, name: byId.get(x.id)?.name ?? x.id, dir: x.dir })), wake: wakeSession, start: chatStart }).catch((e) => console.error(`chat-bot: ${(e as Error).name}`));
  }

  /** `retomar` said in the chat by someone its admin listed (`chat.mention`, `chat.allow`): the overview's button, without the click. */
  async function chatStart(dir: string): Promise<{ ok: true } | { ok: false; running?: true; error: string }> {
    const src = announced.find((x) => x.dir === dir);
    if (!src) return { ok: false, error: "esta migração não está neste hub." };
    return runs.has(resolve(dir)) ? { ok: false, running: true, error: "" } : startRunLoop(src);
  }

  /**
   * The agent answering in its migration's thread (`parity chat say`). It is behind the hub token like
   * every agent-facing route; the bot token never leaves this process. The migration is the scoped id,
   * or the `dir` the CLI sends (its `.parity`), or the only one.
   */
  async function chatSayRoute(req: IncomingMessage, res: ServerResponse, scoped: string | undefined) {
    if (req.method !== "POST") return sendJson(res, 405, { error: "POST only" }, { allow: "POST" });
    const cfg = chatCfg();
    if (!cfg) return sendJson(res, 404, { error: "the deco.chat bot is not configured on this hub" });
    let body: { text?: unknown; reply_to?: unknown; dir?: unknown };
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch {
      return sendJson(res, 400, { error: "invalid JSON" });
    }
    const local = viewOf(req).local.filter((s) => announced.includes(s));
    const dirArg = typeof body.dir === "string" && body.dir ? resolve(body.dir) : null;
    const mig = scoped ? local.find((s) => s.id === scoped) : dirArg ? local.find((s) => resolve(s.dir) === dirArg) : local.length === 1 ? local[0] : undefined;
    if (!mig) return sendJson(res, 404, { error: "no local migration for this request (send `dir`, or use /m/<id>/)" });
    if (typeof body.text !== "string") return sendJson(res, 400, { error: "text is required" });
    const replyTo = typeof body.reply_to === "number" && Number.isInteger(body.reply_to) && body.reply_to > 0 ? body.reply_to : undefined;
    const r = await chatSay(cfg, chatClient(cfg, opts.chatFetch), chatFile, { id: mig.id, dir: mig.dir, text: body.text, replyTo });
    return r.ok ? sendJson(res, 200, { ok: true }) : sendJson(res, r.status, { error: r.error });
  }

  /** Per-migration people to mention. Reading is the hub's; writing is the admin's, like every setting. */
  async function chatConfigRoute(req: IncomingMessage, res: ServerResponse, id: string | undefined) {
    const { local } = viewOf(req);
    if (req.method === "GET" && !id) {
      return sendJson(res, 200, { migrations: local.map((s) => ({ id: s.id, name: byId.get(s.id)?.name ?? s.id, mention: readChat(s.dir).mention ?? [], allow: readChat(s.dir).allow ?? [], thread: Boolean(readChat(s.dir).thread) })) });
    }
    if (req.method !== "PUT" || !id) return sendJson(res, 405, { error: "method not allowed" });
    if (!adminOn(req)) return sendJson(res, 403, { error: "changing settings is off: give the hub an admin token" });
    if (!isAdmin(req)) return sendJson(res, 403, { error: "the admin token is required to change settings (x-parity-admin)" });
    const dir = local.find((s) => s.id === id)?.dir;
    if (!dir) return sendJson(res, 404, { error: `no local migration "${id}"` });
    let body: { mention?: unknown; allow?: unknown };
    try {
      body = JSON.parse(await readBody(req));
    } catch {
      return sendJson(res, 400, { error: "the body must be JSON: {mention: [handle]}" });
    }
    if (!Array.isArray(body.mention) && !Array.isArray(body.allow)) return sendJson(res, 400, { error: "mention / allow: uma lista de handles" });
    const handles = (v: unknown) => (Array.isArray(v) ? v.map((h) => String(h).replace(/^@/, "").trim()).filter(Boolean) : undefined);
    const mention = handles(body.mention);
    const allow = handles(body.allow);
    const r = writeChatConfig(dir, { ...(mention ? { mention } : {}), ...(allow ? { allow } : {}) });
    return r.ok ? sendJson(res, 200, { id, ...(mention ? { mention } : {}), ...(allow ? { allow } : {}) }) : sendJson(res, 400, { error: r.error });
  }

  /** The general chat (src/hub/general-chat.ts). Reading is the hub token's; sending runs an agent
   *  with bypassed permissions on this machine, so it is the admin token's, like launching. */
  async function generalChatRoute(req: IncomingMessage, res: ServerResponse) {
    if (req.method === "GET") return sendJson(res, 200, { ...chat.view(), canSend: mayAdmin(req) });
    if (req.method !== "POST") return sendJson(res, 405, { error: "GET or POST" }, { allow: "GET, POST" });
    if (!adminOn(req)) return sendJson(res, 403, { error: "the chat is off: start the hub with --admin-token (or PARITY_HUB_ADMIN_TOKEN)" });
    if (!isAdmin(req)) return sendJson(res, 403, { error: "the admin token is required to chat (x-parity-admin)" });
    if (!/^application\/json/i.test(req.headers["content-type"] ?? "")) return sendJson(res, 415, { error: "content-type must be application/json" });
    let text = "";
    try {
      text = String(JSON.parse((await readBody(req)) || "{}").text ?? "");
    } catch {
      return sendJson(res, 400, { error: "invalid JSON" });
    }
    const as = chatAs(req);
    if ("error" in as) return sendJson(res, 409, { error: as.error });
    const r = chat.send(text, as.migrations, as.env);
    return r.ok ? sendJson(res, 200, { ok: true }) : sendJson(res, r.status, { error: r.error });
  }

  /** Whose Claude and GitHub the chat runs on, and which migrations it is told about: the person's organization's. */
  function chatAs(req: IncomingMessage): { env?: Record<string, string | undefined>; migrations: ChatMigration[] } | { error: string } {
    const org = people.get(req)?.org.id;
    const claude = signIn ? orgAccounts.credentialFor(org) : null;
    if (claude && "error" in claude) return { error: claude.error };
    // It runs `git` and `gh` with bypassed permissions: on the organization's GitHub, never the machine's logins.
    const tools = signIn ? orgAccounts.sessionTools(org) : null;
    if (tools && "error" in tools) return { error: tools.error };
    return {
      migrations: signIn ? chatMigrations.filter((m) => m.orgId === org) : chatMigrations,
      env: claude && tools ? { ...claude.env, ...tools.env } : undefined,
    };
  }

  /**
   * A question to a session nobody will read any more (an agent that ended; the migration itself, whose loop is the
   * hub's code): the hub's chat answers it, told which session and where its steps are (session-ask.ts). The answer
   * is shown under the question in that session's conversation. `retry` asks again a message already left unanswered.
   * The chat runs on this machine with bypassed permissions, so this is the admin's, like the chat itself.
   */
  async function askRoute(req: IncomingMessage, res: ServerResponse, mig: Migration) {
    if (req.method !== "POST") return sendJson(res, 405, { error: "POST only" }, { allow: "POST" });
    if (!adminOn(req)) return sendJson(res, 403, { error: "the hub chat is off: start the hub with --admin-token (or PARITY_HUB_ADMIN_TOKEN)", code: "chat-off" });
    if (!isAdmin(req)) return sendJson(res, 403, { error: "the admin token is required to ask the hub chat (x-parity-admin)", code: "admin" });
    if (!/^application\/json/i.test(req.headers["content-type"] ?? "")) return sendJson(res, 415, { error: "content-type must be application/json" });
    let body: { key?: unknown; text?: unknown; retry?: unknown };
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch {
      return sendJson(res, 400, { error: "invalid JSON" });
    }
    const src = viewOf(req).local.find((s) => s.id === mig.id);
    if (!src) return sendJson(res, 409, { error: "the hub chat answers only for a migration on this machine", code: "remote" });
    const dir = resolve(src.dir);
    // Asked again, the message says which session it was for.
    const retry = typeof body.retry === "string" ? readTasks(dir).tasks.find((t) => t.id === body.retry && t.kind === "message") : undefined;
    if (body.retry !== undefined && !retry) return sendJson(res, 404, { error: `no message "${String(body.retry)}"` });
    const key = retry?.to ?? (typeof body.key === "string" ? body.key : "");
    const events = readEvents(dir);
    if (key !== "orchestrator" && !events.some((e) => e.type === "agent-start" && e.id === key)) return sendJson(res, 404, { error: `no session "${key}"` });
    const text = (retry?.text ?? (typeof body.text === "string" ? body.text : "")).trim();
    if (!text) return sendJson(res, 400, { error: "text is required" });
    if (text.length > 8000) return sendJson(res, 400, { error: "text is longer than 8000 characters" });
    // A session that reads its messages gets them itself: the chat answering for it would be a second voice.
    if (!retry && messageReader(events, key, dir)) return sendJson(res, 409, { error: "this session is running and reads its messages: send it there", code: "has-reader" });
    const as = chatAs(req);
    if ("error" in as) return sendJson(res, 409, { error: as.error, code: "no-credential" });
    const name = src.name ?? src.id;
    const about = key === "orchestrator" ? name : `${String(events.find((e) => e.type === "agent-start" && e.id === key)?.agent ?? key)} · ${name}`;
    const r = chat.send(askPrompt(events, key, text, { name, dir }), as.migrations, as.env, `${text}\n\n— ${about}`);
    if (!r.ok) return sendJson(res, r.status, { error: r.error, ...(r.status === 409 ? { code: "busy" } : {}) });
    const w = retry ? { ok: true as const, id: retry.id } : addTask(dir, text, "web", { kind: "message", to: key });
    if (!w.ok) return sendJson(res, 400, { error: w.error });
    emitEvent(dir, HUB_ASKED, { message: w.id, to: key, turn: r.turn });
    return sendJson(res, 200, { ok: true, id: w.id });
  }

  async function mcp(req: IncomingMessage, res: ServerResponse) {
    // Stateless Streamable HTTP: JSON responses, no session id, no server-
    // initiated stream — the spec lets a server answer GET with 405 for that.
    if (req.method !== "POST") return sendJson(res, 405, { error: "POST only" }, { allow: "POST" });
    const pv = req.headers["mcp-protocol-version"];
    if (typeof pv === "string" && !SUPPORTED_PROTOCOLS.includes(pv)) {
      return sendJson(res, 400, { error: `unsupported MCP-Protocol-Version ${pv}` });
    }
    let body: string;
    try {
      body = await readBody(req);
    } catch (e) {
      return sendJson(res, 413, { error: (e as Error).message });
    }
    const parsed = parseLine(body);
    if (!parsed) return sendJson(res, 400, { error: "empty body" });
    if ("res" in parsed) return sendJson(res, 400, parsed.res);
    const out: JsonRpcResponse | null = await dispatch(parsed.req, mcpOpts(viewOf(req)));
    if (!out) return void res.writeHead(202, { "cache-control": "no-store" }).end();
    sendJson(res, 200, out);
  }

  const server = createServer((req, res) => {
    // A request reaches only its organization's migrations, so its `gh` (a card's PR, the board's badges) is that
    // organization's too (org-git.ts). Read when first needed: by then the gate has named the person.
    const git = signIn ? orgAccounts.gitOf(() => people.get(req)?.org.id) : undefined;
    withGitAccess(git, () => handle(req, res)).catch((err) => {
      try {
        sendJson(res, 500, { error: (err as Error).message });
      } catch {
        /* response already started */
      }
    });
  });
  await new Promise<void>((ready, reject) => {
    server.once("error", reject);
    server.listen(opts.port ?? 4400, host, () => ready());
  });
  const addr = server.address() as AddressInfo;
  if (localAdmin) compare = createCompare(compareAddress(`http://*.localhost:${addr.port}`, listening()), localAdmin.panes, listening);
  // The two polls belong to no request, so nobody set a scope for them (org-git.ts): each migration is read as its
  // own organization, and whatever else a poll reaches is refused instead of running on the machine's logins.
  const summaryOf = (s: LocalSource, m: Migration) =>
    withGitAccess(signIn ? orgAccounts.gitOf(() => s.orgId) : undefined, () => m.summary()).catch(() => null);
  const noOrg = signIn ? () => ({ error: "this poll belongs to no organization" }) : undefined;
  // ponytail: polls the migrations the hub started with; a launched one is watched after a restart.
  // Always running, idle until a webhook is set: the settings page sets (or removes) it while the hub runs.
  const stopNotify = withGitAccess(noOrg, () => startNotifier({
    url: () => settings.get("notifyUrl"),
    post: opts.notifyPost,
    file: opts.notifyFile ?? join(homedir(), ".config", "parity", "notified.json"),
    link: (id) => {
      const pub = settings.get("publicUrl");
      return pub ? `${pub.replace(/\/$/, "")}${list.length === 1 ? "/" : `/m/${id}/`}` : null;
    },
    poll: async () =>
      Promise.all(
        announced.map(async (s) => {
          const m = byId.get(s.id);
          const sum = m ? await summaryOf(s, m) : null;
          return {
            id: s.id,
            name: m?.name ?? s.id,
            questions: readQuestions(s.dir)
              .filter((q) => q.status === "open")
              .map((q) => ({ id: q.id, question: q.question, kind: q.kind, blocks: q.blocks })),
            runState: (sum?.runState ?? null) as { status?: string; reason?: string } | null,
          };
        }),
      ),
  }));
  const stopChat = withGitAccess(noOrg, () => startChatSink({
    cfg: chatCfg,
    fetch: opts.chatFetch,
    file: chatFile,
    link: hubLink,
    watched: async () =>
      Promise.all(
        announced.map(async (s): Promise<ChatWatched> => {
          const m = byId.get(s.id);
          const sum = m ? await summaryOf(s, m) : null;
          const rs = (sum?.runState ?? null) as { status?: string; reason?: string } | null;
          return { id: s.id, name: m?.name ?? s.id, dir: s.dir, runStatus: rs?.status, runReason: rs?.reason };
        }),
      ),
  }));
  return {
    port: addr.port,
    url: listening(),
    token,
    ...(localAdmin ? { adminAddress: localAdmin.address(), renewAdminAddress: () => localAdmin.renew() } : {}),
    close: () =>
      new Promise<void>((done) => {
        stopNotify();
        stopChat();
        for (const l of loops.values()) l.abort(new Error("the hub stopped"));
        for (const r of runs.values()) r.abort(new Error("the hub stopped"));
        signIn?.close();
        server.closeAllConnections();
        // The live previews a person opened are this process's; nobody else would stop them. Awaited: the
        // process exits right after, and a record left behind would point at a checkout nobody removes.
        server.close(() => void liveStopAll().finally(done));
      }),
  };
}
