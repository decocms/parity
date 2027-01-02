import { scenarioMatrix, scenarioShot } from "../hub/scenarios.ts";
import { checklistEvidence, checklistView } from "../qa/checklist.ts";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { dirname, join, resolve } from "node:path";
import { NODE_ID, clampScale, designOf, renderCached } from "../design/open.ts";
import type { ApprovalSeal } from "../hub/approval-seal.ts";
import { approvalsView } from "../hub/approvals.ts";
import { confirmContract, contractView } from "../hub/contract.ts";
import { componentCard, warmCardPr, warmQueuePrs } from "../hub/card.ts";
import { defaultOutput, newSince, readEventsOrThrow, readJsonl, requestBudget, roundText } from "../hub/data.ts";
import { sessionsView } from "../hub/sessions.ts";
import { overviewWithWhere } from "../hub/where.ts";
import { unpublishedRead } from "../hub/unpublished.ts";
import { BadCursor, sessionCall, sessionChat } from "../hub/chat.ts";
import { collectAgentUsage } from "../llm/agent-usage.ts";
import { readPrices, summarizeUsage } from "../llm/usage.ts";
import { agentsReport } from "../timeline/agents.ts";
import { timeReport } from "../commands/time.ts";
import { costReport } from "../commands/cost.ts";
import { readToolUsage } from "../commands/tools.ts";
import { amountOf, ceilingView, setCeiling } from "../hub/run-ceiling.ts";
import { capacityView, milestonesReport } from "../hub/milestones.ts";
import { readiness } from "../hub/readiness.ts";
import { withGoLiveList } from "../qa/go-live-list.ts";
import { routesPreviewFor, routesScopeView } from "../commands/routes.ts";
import { decideApp } from "../migrate/app-decisions.ts";
import { loadCoverage } from "../migrate/coverage.ts";
import { inventoryView } from "../hub/inventory-step.ts";
import { capabilitiesView, previewCapabilities, writeCapabilities } from "../scope/capabilities.ts";
import { filterInScope, resolveRoutesScope, writeRoutesScope } from "../scope/routes.ts";
import { openingShot, openingsView } from "../hub/openings-view.ts";
import { parityProcess } from "../hub/page-loop.ts";
import { inventoryProgress, loadInventory } from "../migrate/inventory.ts";
import { loadPlan } from "../migrate/plan.ts";
import { judgePlan } from "../migrate/plan-judge.ts";
import { agentsAtWork } from "../migrate/plan-redo.ts";
import { liveProgress } from "../step-progress.ts";
import { readTasks } from "../task/inbox.ts";
import { wakeSession } from "../task/wake.ts";
import { SITE, liveSay, liveStart, liveStop, liveView } from "../hub/component-live.ts";
import { readPreviews } from "../hub/preview-run.ts";
import { findHeatmap } from "../hub/heatmap.ts";
import { candidateCommit } from "../hub/measure-now.ts";
import { shootNow } from "../hub/component-shot.ts";
import { SHOT_VIEWPORTS, type ShotViewport, shootPair } from "../hub/shot.ts";
import { HUB_UI_MIME, HUB_UI_URI, hubTools } from "../hub/tools.ts";
import { hubAppHtml } from "../hub/app.ts";
import { type ToolResult, dispatch, fail } from "../mcp/rpc.ts";
import { componentDetail, componentShot, migrationOverview } from "./cockpit-actions.ts";
import { recordedPage, recordedSectionShot, recordedShot, recordedView } from "../hub/recorded.ts";
import { type CockpitContext, cockpitApi } from "./cockpit-api.ts";
import { cockpitWriteRoute } from "./cockpit.ts";
import { COCKPIT_HTML } from "./cockpit-html.ts";
import { fileSignature, hostOf, isHubCookie, memoizeBySignature, readBody, send, sendJson } from "./hub-util.ts";
import { discoverPreviews, previewTracker, probePort } from "../hub/previews.ts";
import { assetPrefixFor, paneShim, proxyRequest } from "./proxy-server.ts";
import { streamEvents } from "./event-stream.ts";

/**
 * One migration the hub serves. `local` reads a `.parity/` on this machine; `remote` is another
 * hub (another PC, a sandbox) reached over its own authenticated API — never by reading its
 * files — with a token that stays on this server and is never sent to a browser.
 *
 * Both answer the same scoped routes (`/api/*`, `/events`, `/proxy`, `/hub-shots/*`), so the app
 * cannot tell which it is looking at, and every write is the remote hub's own decision.
 */
/**
 * Agent dispatches are written to the ledger by a collector the hook starts at each stop, which
 * skips a transcript still being written. The hub runs it too (throttled: it re-reads the logs) and
 * says how many dispatches are still outside the totals, so "latest dispatches" is never silently stale.
 */
// Keyed by directory: one process can serve several migrations, and one's throttle must not hide another's.
const lastCollect = new Map<string, { at: number; uncollected: number }>();
/** The migrations whose openings are being recorded now, started from the hub (one at a time per migration). */
const openingsRecording = new Set<string>();
export function collectForHub(dir: string): number {
  const last = lastCollect.get(dir);
  if ((last && Date.now() - last.at < 15_000) || !existsSync(join(dir, "events.jsonl"))) return last?.uncollected ?? 0;
  let uncollected = last?.uncollected ?? 0;
  try {
    const c = collectAgentUsage(dir);
    uncollected = c.unreadable + c.unsettled;
  } catch {
    /* unreadable transcripts: the numbers stay as recorded */
  }
  lastCollect.set(dir, { at: Date.now(), uncollected });
  return uncollected;
}

export interface LocalSource {
  id: string;
  name?: string;
  dir: string;
  output?: string;
  prodUrl?: string;
  candUrl?: string;
  /** Where `parity bench` writes (default `<output>/bench`). */
  benchDir?: string;
  /**
   * Served as `parity cockpit`: the cockpit's write routes (plan decisions, headless tasks,
   * settings, PRs) and the legacy page are mounted, and `/api/context` says so. `startHub`
   * refuses it on anything but loopback.
   */
  writes?: boolean;
  /** Kept in the config but off the home list (and never read): see `Archived` in docs/hub.md. */
  archived?: boolean;
  /**
   * The Studio organization that owns it (its stable id). Only from the hub's own config, written by the
   * operator or at launch: `.parity/` belongs to the agent and travels with the repo, so nothing there is
   * ever read as an owner. Absent = with sign-in on, nobody reaches it.
   */
  orgId?: string;
  /** The hub's machine prices, read at each request (the settings page edits them live); absent = `PARITY_MACHINE_PRICES`. */
  machinePrices?: () => string | undefined;
}
export interface RemoteSource {
  id: string;
  name?: string;
  url: string;
  token?: string;
  archived?: boolean;
  /** As above: what the operator declared here, never what the other hub says about itself. */
  orgId?: string;
}
const SUPPORTED_PROTOCOLS = ["2025-06-18", "2025-03-26", "2024-11-05"];
// The pre-React cockpit page: inline script and style, and the side-by-side iframes through `/proxy`.
// It calls unscoped `/api/*`, which is right only because `parity cockpit` serves one migration.
const LEGACY_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; frame-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'";

/** How long a migration's home-list overview may be reused when none of its files changed. */
const SUMMARY_TTL_MS = 15_000;

export const isRemote = (s: LocalSource | RemoteSource): s is RemoteSource => "url" in s;

/** The compared site has the pane's origin to itself (hub-compare.ts): served at its root, for this device. */
export interface AtRoot {
  mobile: boolean;
  scrollTo?: string;
}

export interface Migration {
  id: string;
  name: string;
  kind: "local" | "remote";
  /** See `LocalSource.orgId`. */
  orgId?: string;
  /** Scoped routes: `path` is already relative to the migration (no `/m/<id>`). */
  /** `admin`: the request may do what the admin does (see hub.ts). `by`: who is signed in, when the hub knows. Only local migrations act on them. */
  /** `cockpit`: the request came to the panes' own origin (hub-compare.ts), and this is the hub's, which frames it. */
  /** `mayAdmin`: a screen may offer an admin control (hub.ts's `mayAdmin`): without sign-in a read carries no admin token, so `admin` is always false on it. */
  route(req: IncomingMessage, res: ServerResponse, path: string, url: URL, scope: string, admin?: boolean, by?: string, cockpit?: string, mayAdmin?: boolean, atRoot?: AtRoot): Promise<void>;
  /** The overview the home cards are drawn from (`/api/hub`'s body); null = unreachable. */
  summary(): Promise<Record<string, unknown> | null>;
  /** The tool `name` with `args`, for the MCP endpoint; the result in the tools/call shape. */
  callTool(name: string, args: Record<string, unknown>): Promise<ToolResult>;
}

/** @param seal the hub's, when people sign in: it seals an approval answered by one of them. */
/** @param hubChat the hub chat's stream file, where the answers to questions it took for a session are (session-ask.ts) */
export function localMigration(opts: LocalSource, version: string, seal?: ApprovalSeal, hubChat?: string): Migration {
  const readState = (): { source?: { prodUrl?: string } } | null => {
    try {
      return JSON.parse(readFileSync(join(opts.dir, "migration.json"), "utf8"));
    } catch {
      return null;
    }
  };
  const output = opts.output ?? defaultOutput(opts.dir);
  const prodUrl = opts.prodUrl ?? readState()?.source?.prodUrl;
  const outputIsDefault = opts.output === undefined;
  const ctx = { planDir: opts.dir, output, outputIsDefault, prodUrl, candUrl: opts.candUrl, machinePrices: opts.machinePrices };
  const cockpitCtx: CockpitContext = {
    planDir: opts.dir,
    output,
    benchDir: opts.benchDir ?? join(output, "bench"),
    prodUrl,
    candUrl: opts.candUrl,
  };
  // The ONLY hosts /proxy will fetch. Assets on other hosts load straight from the
  // browser (the proxy injects `<base href>` and only reroutes the page's own origin).
  const proxyHosts = new Set([hostOf(prodUrl), hostOf(opts.candUrl)].filter((h): h is string => !!h));
  // Candidate previews move ports every round: found by looking, on every refresh. The allow-list is
  // exactly the origins found so far (each in both loopback spellings), never a port range.
  const tracker = previewTracker(
    () => discoverPreviews({ planDir: opts.dir, running: readPreviews(opts.dir), state: readState() as Record<string, unknown> | null, candUrl: opts.candUrl }),
    probePort,
  );
  // The hub's own previews (preview-run.ts) are on record with their port: the live one opens before any rescan.
  const allowProxy = (h: string) =>
    proxyHosts.has(h) ||
    readPreviews(opts.dir).some((p) => p.pid && hostOf(p.url) === h) ||
    tracker.origins().some((o) => o === h || o.replace(/^127\.0\.0\.1/, "localhost") === h);
  const rpcOpts = (via: "web" | "mcp", by?: string) => ({
    tools: hubTools(ctx, via, by, seal),
    serverInfo: { name: "parity-hub", version },
    allowWrites: false,
    protocolVersions: SUPPORTED_PROTOCOLS,
    resources: [
      {
        uri: HUB_UI_URI,
        name: "Parity hub",
        description: "The run on one page: state, agents, events, questions, owner tasks.",
        mimeType: HUB_UI_MIME,
        text: () => hubAppHtml(),
        // No csp: the view needs no network, the host's default (everything off) is right.
        _meta: { ui: { prefersBorder: false } },
      },
    ],
  });


  const route = async (
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    url: URL,
    scope: string,
    admin = false,
    by = "hub",
    cockpit?: string,
    mayAdmin = false,
    atRoot?: AtRoot,
  ): Promise<void> => {
    // Signed in, the same unscoped address is another organization's after a switch: the browser must not answer for it.
    const cached = (s: number) => (by === "hub" ? `private, max-age=${s}` : "no-store");
    if (opts.writes) {
      if (path === "/legacy" && (req.method === "GET" || req.method === "HEAD")) {
        return send(res, 200, COCKPIT_HTML, "text/html", { "content-security-policy": LEGACY_CSP });
      }
      if (await cockpitWriteRoute(req, res, path, cockpitCtx)) return;
    }
    if (path === "/api/time" && req.method === "GET") {
      const r = Number(url.searchParams.get("round"));
      return sendJson(res, 200, timeReport(opts.dir, { round: url.searchParams.has("round") && Number.isInteger(r) ? r : undefined }));
    }
    if (path === "/api/cost" && req.method === "GET") {
      collectForHub(opts.dir);
      const r = costReport(opts.dir, { by: url.searchParams.get("by") ?? undefined, machinePrices: opts.machinePrices?.() });
      return sendJson(res, "error" in r ? 400 : 200, r);
    }
    // Names and counts only (`parity tools`): what the agents of this migration ran, left, and did by hand.
    if (path === "/api/tools" && req.method === "GET") return sendJson(res, 200, toolsOnce());
    if (path === "/api/milestones" && req.method === "GET") return sendJson(res, 200, milestonesReport(opts.dir, { output, outputIsDefault }));
    if (path === "/api/capacity" && req.method === "GET") return sendJson(res, 200, capacityView(opts.dir));
    // A migration's go-live list, beside the reading and never in it: the screen shows it apart from the scores.
    if (path === "/api/readiness" && req.method === "GET") return sendJson(res, 200, withGoLiveList(opts.dir, readiness(opts.dir, { output, outputIsDefault })));
    if (path === "/api/scenarios" && req.method === "GET") return sendJson(res, 200, scenarioMatrix(opts.dir, output, url.searchParams.get("run") ?? undefined));
    if (path === "/api/qa/checklist" && req.method === "GET") return sendJson(res, 200, checklistView(opts.dir, { cand: opts.candUrl, output }));
    if (path === "/api/qa/checklist/evidence" && (req.method === "GET" || req.method === "HEAD")) {
      const e = checklistEvidence(opts.dir, url.searchParams.get("file") ?? "");
      if (!e) return sendJson(res, 404, { error: "no such evidence on any item" });
      const type: Record<string, string> = { png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", webp: "image/webp", heic: "image/heic", mp4: "video/mp4", mov: "video/quicktime" };
      return void res.writeHead(200, { "content-type": type[e.ext] ?? "application/octet-stream", "cache-control": cached(300), "x-content-type-options": "nosniff" }).end(e.bytes);
    }
    if (path === "/api/scenarios/shot" && (req.method === "GET" || req.method === "HEAD")) {
      const buf = scenarioShot(opts.dir, output, url.searchParams.get("run") ?? "", url.searchParams.get("file") ?? "");
      if (!buf) return sendJson(res, 404, { error: "no such scenario screenshot in that run" });
      return void res.writeHead(200, { "content-type": "image/png", "cache-control": cached(300), "x-content-type-options": "nosniff" }).end(buf);
    }
    // The newest visual-diff PNG for one page and viewport (#1244). `findHeatmap` resolves the file inside that
    // run's own screenshots dir; nothing from the query becomes a path. The headers say which measurement it is, so
    // the screen never shows it as the page now: `cand` (the pane's address) is only matched against the previews.
    if (path === "/api/heatmap" && (req.method === "GET" || req.method === "HEAD")) {
      const h = findHeatmap(opts.dir, output, url.searchParams.get("page"), url.searchParams.get("viewport"));
      if (!h.ok) return sendJson(res, h.status, { error: h.error });
      const now = candidateCommit(opts.dir, url.searchParams.get("cand") ?? undefined);
      // Encoded: a run id is a directory name and a commit comes from the event log, neither is a safe header value.
      const say = (v: string | number) => encodeURIComponent(String(v));
      return void res
        .writeHead(200, {
          "content-type": "image/png",
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          "x-parity-run": say(h.runId),
          "x-parity-run-at": say(h.at),
          ...(h.pctDiff === null ? {} : { "x-parity-pct-diff": say(h.pctDiff) }),
          ...(h.verdict ? { "x-parity-verdict": say(h.verdict) } : {}),
          ...(h.commit ? { "x-parity-commit": say(h.commit) } : {}),
          ...(now ? { "x-parity-commit-now": say(now) } : {}),
        })
        .end(req.method === "HEAD" ? undefined : readFileSync(h.file));
    }
    // The recording of the current store, while it runs and after (`hub/recorded.ts`): read only, looked up by name.
    if (path.startsWith("/api/recorded") && (req.method === "GET" || req.method === "HEAD")) {
      const q = (k: string) => url.searchParams.get(k) ?? "";
      if (path === "/api/recorded") return sendJson(res, 200, await recordedView(opts.dir));
      if (path === "/api/recorded/page") {
        const v = await recordedPage(opts.dir, q("path"));
        return v ? sendJson(res, 200, v) : sendJson(res, 404, { error: "no such page in the plan" });
      }
      const buf =
        path === "/api/recorded/shot" ? await recordedShot(opts.dir, q("path"), q("vp"), q("part"))
        : path === "/api/recorded/section" ? await recordedSectionShot(opts.dir, q("name"))
        : undefined;
      if (buf === undefined) return sendJson(res, 404, { error: "no such route" });
      if (!buf) return sendJson(res, 404, { error: "no such picture yet" });
      return void res.writeHead(200, { "content-type": "image/jpeg", "cache-control": cached(300), "x-content-type-options": "nosniff" }).end(buf);
    }
    // The one owner-only write besides tasks: it moves the limit that stops the run, so it takes the
    // admin token (the one that launches), not the hub token every agent-facing surface holds.
    if (path === "/api/budget" && req.method === "POST") {
      if (!admin) return sendJson(res, 403, { error: "the admin token is required to raise the budget (x-parity-admin)" });
      if (!/^application\/json/i.test(req.headers["content-type"] ?? "")) {
        return sendJson(res, 415, { error: "content-type must be application/json" });
      }
      let body: Record<string, unknown>;
      try {
        body = JSON.parse((await readBody(req)) || "{}");
      } catch {
        return sendJson(res, 400, { error: "invalid JSON" });
      }
      const r = requestBudget(opts.dir, body.fixRounds, body.reason, "hub");
      if (!r.ok) return sendJson(res, 400, { error: r.error });
      return sendJson(res, 200, { ok: true, id: r.id, fixRounds: r.fixRounds, wake: wakeSession(opts.dir) });
    }
    // The run's dollar ceiling (`run-ceiling.ts`) and what is spent against it. Changing it is the owner's, like the budget.
    if (path === "/api/ceiling" && req.method === "GET") {
      collectForHub(opts.dir);
      return sendJson(res, 200, { ...ceilingView(opts.dir), canSet: mayAdmin && !req.headers[VIA_HUB] });
    }
    if (path === "/api/ceiling" && req.method === "POST") {
      if (!admin) return sendJson(res, 403, { error: "the admin token is required to change the spending ceiling (x-parity-admin)" });
      if (!/^application\/json/i.test(req.headers["content-type"] ?? "")) {
        return sendJson(res, 415, { error: "content-type must be application/json" });
      }
      let body: { maxUsd?: unknown } | null;
      try {
        body = JSON.parse((await readBody(req)) || "{}");
      } catch {
        return sendJson(res, 400, { error: "invalid JSON" });
      }
      const amount = amountOf(body?.maxUsd);
      if (amount === null) return sendJson(res, 400, { error: "maxUsd must be a positive amount in dollars, like 80 or 80,50" });
      const r = setCeiling(opts.dir, amount, by === "hub" ? "hub admin token" : by);
      if (!r) return sendJson(res, 409, { error: "migration.json is missing or cannot be read: nothing was changed" });
      return sendJson(res, 200, { ...r.view, from: r.from, canSet: true });
    }
    // An app's decision (#1067) is the owner's, like the budget: the admin token, never the hub token.
    if (path === "/api/inventory/app" && req.method === "POST") {
      if (!admin) return sendJson(res, 403, { error: "the admin token is required to decide an app (x-parity-admin)" });
      if (!/^application\/json/i.test(req.headers["content-type"] ?? "")) {
        return sendJson(res, 415, { error: "content-type must be application/json" });
      }
      try {
        const body = JSON.parse((await readBody(req)) || "{}") as Record<string, unknown>;
        const why = typeof body.reason === "string" ? body.reason : undefined;
        const how = typeof body.how === "string" ? body.how : undefined;
        return sendJson(res, 200, decideApp(opts.dir, String(body.app ?? ""), String(body.decision ?? ""), { why, how, delegated: false, by: "hub" }));
      } catch (e) {
        return sendJson(res, 400, { error: (e as Error).message });
      }
    }
    // The run contract (#966 a): read with the hub token like every read; confirmed once, by the owner. With
    // sign-in `admin` is a person with the organization's owner or admin role, and `by` is who they are;
    // without it, the admin token. `canConfirm` is about the path, as for the route list: a hub that
    // proxies this one forwards no change.
    if (path === "/api/contract" && req.method === "GET") {
      return sendJson(res, 200, { ...contractView(opts.dir), canConfirm: mayAdmin && !req.headers[VIA_HUB] });
    }
    if (path === "/api/contract/confirm" && req.method === "POST") {
      if (!admin) return sendJson(res, 403, { error: "only the owner confirms the run contract (the admin token, x-parity-admin)" });
      if (!/^application\/json/i.test(req.headers["content-type"] ?? "")) {
        return sendJson(res, 415, { error: "content-type must be application/json" });
      }
      let body: { revision?: unknown };
      try {
        body = JSON.parse((await readBody(req)) || "{}");
      } catch {
        return sendJson(res, 400, { error: "invalid JSON" });
      }
      const r = confirmContract(opts.dir, { revision: body?.revision, by: by === "hub" ? "hub admin token" : by });
      if (!r.ok) return sendJson(res, r.status, { error: r.error });
      return sendJson(res, 200, { ok: true, ...r.view, canConfirm: false });
    }
    // The route allow-list (`.parity/routes.json`). Reading it, and previewing a DRAFT of it, take the
    // hub token like every read; saving it moves what every agent may visit, so it takes the admin
    // token (the one that launches), same as the budget. One writer (`writeRoutesScope`) logs
    // `routes-changed {by: "hub", from, to}`.
    // `canEdit` cannot ask for the token itself: the page sends it only with the save, so asking for it
    // here left the list read-only for good. It says whether this hub would take one, and never through
    // a hub that proxies this one, which forwards no change.
    if (path === "/api/routes" && req.method === "GET") {
      return sendJson(res, 200, { ...routesScopeView(opts.dir), canEdit: mayAdmin && !req.headers[VIA_HUB] });
    }
    if ((path === "/api/routes" && (req.method === "PUT" || req.method === "POST")) || (path === "/api/routes/preview" && req.method === "POST")) {
      const preview = path === "/api/routes/preview";
      if (!preview && !admin) return sendJson(res, 403, { error: "the admin token is required to edit the route list (x-parity-admin)" });
      if (!/^application\/json/i.test(req.headers["content-type"] ?? "")) {
        return sendJson(res, 415, { error: "content-type must be application/json" });
      }
      let body: { allow?: unknown; deny?: unknown };
      try {
        body = JSON.parse((await readBody(req)) || "{}");
      } catch {
        return sendJson(res, 400, { error: "invalid JSON" });
      }
      const strs = (v: unknown) => (Array.isArray(v) && v.every((x) => typeof x === "string") ? (v as string[]) : null);
      const allow = strs(body.allow);
      const deny = body.deny === undefined ? [] : strs(body.deny);
      if (!allow || !deny || allow.length === 0) return sendJson(res, 400, { error: "allow must be a non-empty list of patterns" });
      const bad = [...allow, ...deny].filter((x) => !/^\/[^\s?#]*$/.test(x));
      if (bad.length) return sendJson(res, 400, { error: `patterns must start with "/" and carry no query: ${bad.join(", ")}` });
      if (preview) return sendJson(res, 200, { preview: routesPreviewFor(opts.dir, { allow, deny }) });
      try {
        const scope = writeRoutesScope(opts.dir, { allow, deny }, by);
        return sendJson(res, 200, { ok: true, scope, preview: routesPreviewFor(opts.dir, scope) });
      } catch (e) {
        return sendJson(res, 400, { error: (e as Error).message });
      }
    }
    // The plan judged before anyone ports (`plan-judge.ts`), and its redo from what is on disk (`plan-redo.ts`). The
    // judgement and what a redo would change take the hub token; writing the redo takes the admin token, like
    // the route list, and `plan redo` itself refuses while an agent holds a page. A redo reads every recorded page
    // (half a minute on a real store): it runs as its own process, so the hub keeps answering meanwhile.
    // Asked as the plan itself (`?judgement`), a read the browser makes: a route of its own would have to be named in
    // the MCP bundle's list of browser-only reads, and that bundle has no byte left.
    if (path === "/api/plan" && url.searchParams.has("judgement") && req.method === "GET") {
      const plan = loadPlan(opts.dir);
      const routes = resolveRoutesScope(opts.dir);
      const paths =
        plan && routes.state === "valid" ? new Set(filterInScope(plan.pages, routes.scope, (p) => p.path).kept.map((p) => p.path)) : undefined;
      // The inventory's sections with no row, whatever made the plan: on a plan measured before it recorded coverage,
      // the one number that says how little of the store it holds.
      const inv = loadInventory(opts.dir);
      const progress = inv && plan ? inventoryProgress(inv, plan) : null;
      const all = new Set(inv?.templates.flatMap((t) => [...t.sections, ...t.viewportOnly]) ?? []);
      const unplanned = new Set(progress?.templates.flatMap((t) => t.unplanned) ?? []);
      return sendJson(res, 200, {
        ...judgePlan(plan ?? { pages: [] }, paths),
        ...(progress?.measured && all.size ? { declared: { sections: all.size, planned: all.size - unplanned.size } } : {}),
        hasPlan: !!plan,
        atWork: agentsAtWork(opts.dir, plan),
        canRedo: mayAdmin && !req.headers[VIA_HUB],
      });
    }
    // What opens on the store (a side menu, the minicart), recorded open and compared (`openings-view.ts`): asked as
    // the plan (`?openings`) for the same reason as the judgement. Recording them takes the admin token and adds only
    // the openings to the recording there is, in its own process: a few minutes on a real store.
    if (path === "/api/plan" && url.searchParams.has("openings") && req.method === "GET") {
      return sendJson(res, 200, { ...openingsView(opts.dir, openingsRecording.has(resolve(opts.dir))), canRecord: mayAdmin && !req.headers[VIA_HUB] });
    }
    if (path === "/api/plan/openings" && req.method === "POST") {
      if (!admin) return sendJson(res, 403, { error: "the admin token is required to record the openings (x-parity-admin)" });
      const dir = resolve(opts.dir);
      if (!existsSync(join(dir, "golden", "context.json"))) return sendJson(res, 409, { error: "production is not recorded yet: the openings are added to its recording" });
      if (!openingsRecording.has(dir)) {
        openingsRecording.add(dir);
        void parityProcess(dir)(["open-states", "record", "--recording", join(dir, "golden"), "--plan-dir", dir, "--json"], new AbortController().signal, { timeoutMs: 15 * 60_000 })
          .catch(() => undefined)
          .finally(() => openingsRecording.delete(dir));
      }
      return sendJson(res, 202, { started: true });
    }
    if ((path === "/api/plan/redo" || path === "/api/plan/redo/preview") && req.method === "POST") {
      const apply = path === "/api/plan/redo";
      if (apply && !admin) return sendJson(res, 403, { error: "the admin token is required to redo the plan (x-parity-admin)" });
      const dir = resolve(opts.dir);
      const ran = await parityProcess(dir)(["plan", "redo", "--json", "--dir", dir, ...(apply ? ["--apply"] : [])], new AbortController().signal, { timeoutMs: 10 * 60_000 });
      try {
        return sendJson(res, 200, JSON.parse(ran.out));
      } catch {
        return sendJson(res, 500, { error: `parity plan redo ${ran.exit === null ? "did not run to an end" : `exited ${ran.exit}`}: ${(ran.err || ran.out).trim().slice(-400)}` });
      }
    }
    // What the migration turns on and off (`.parity/capabilities.json`): same shape and same gate as
    // the route list. The body is a CHANGE (`{enabled: {<cap>: bool}, reason?}`), so a stale screen
    // never overwrites a decision it did not touch.
    // `canEdit` is about the path, not the token: a hub that proxies this one forwards no change.
    if (path === "/api/capabilities" && req.method === "GET") return sendJson(res, 200, { ...capabilitiesView(opts.dir), canEdit: !req.headers[VIA_HUB] });
    if ((path === "/api/capabilities" && req.method === "PUT") || (path === "/api/capabilities/preview" && req.method === "POST")) {
      const preview = path === "/api/capabilities/preview";
      if (!preview && !admin) return sendJson(res, 403, { error: "the admin token is required to change the capabilities (x-parity-admin)" });
      if (!/^application\/json/i.test(req.headers["content-type"] ?? "")) {
        return sendJson(res, 415, { error: "content-type must be application/json" });
      }
      let body: { enabled?: unknown; reason?: unknown } | null;
      try {
        body = JSON.parse((await readBody(req)) || "{}");
      } catch {
        return sendJson(res, 400, { error: "invalid JSON" });
      }
      const change = body?.enabled;
      if (!change || typeof change !== "object" || Array.isArray(change) || !Object.values(change).every((v) => typeof v === "boolean")) {
        return sendJson(res, 400, { error: "enabled must map capabilities to true or false" });
      }
      if (body?.reason !== undefined && typeof body.reason !== "string") return sendJson(res, 400, { error: "reason must be text" });
      const now = capabilitiesView(opts.dir);
      if (now.state === "invalid") {
        // The defaults come from migration.json and intake.json: those hold the migration's record.
        const fix = now.file === "capabilities.json" ? "Fix or remove the file first" : "Fix the file first and keep it: it holds the migration's record";
        return sendJson(res, 409, { error: `${now.file} is invalid: ${now.reason}. ${fix}` });
      }
      try {
        const p = previewCapabilities(opts.dir, change as Record<string, boolean>, body?.reason);
        if (preview) return sendJson(res, 200, p);
        writeCapabilities(opts.dir, change as Record<string, boolean>, { by, reason: body?.reason });
        return sendJson(res, 200, { ok: true, ...p });
      } catch (e) {
        return sendJson(res, 400, { error: (e as Error).message });
      }
    }
    if (req.method === "GET" && path.startsWith("/api/design/")) return design(res, path, url.searchParams, cached(60));
    if (req.method === "GET" || req.method === "HEAD") {
      // The one read that may wait on GitHub (bounded): the card's PR state.
      if (path === "/api/card") await warmCardPr(opts.dir, url.searchParams.get("name") ?? "");
      const r = readRoute(path, url.searchParams);
      if (r) return sendJson(res, r.status, r.body);
      if (path === "/api/plan/component/shot") {
        // An opening's picture (`&open=<id>&vp=&side=prod|cand`): the same route, the MCP bundle lists no other.
        const open = url.searchParams.get("open");
        const buf = open
          ? openingShot(opts.dir, open, url.searchParams.get("vp") ?? "", url.searchParams.get("side") ?? "prod")
          : componentShot(opts.dir, url.searchParams.get("name") ?? "");
        if (!buf) return sendJson(res, 404, { error: "no captured screenshot" });
        return void res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" }).end(buf);
      }
    }

    // A saved shot, by the name `/api/shot` returned, or a component's picture at the end of a task (`c-*.jpg`, a
    // `component-shot` event's file). Nothing else under hub-shots is reachable.
    const shotName = /^\/hub-shots\/(s-[\w-]+\.png|c-[\w-]+\.jpg)$/.exec(path)?.[1];
    if (shotName && (req.method === "GET" || req.method === "HEAD")) {
      const f = join(opts.dir, "hub-shots", shotName);
      if (!existsSync(f)) return sendJson(res, 404, { error: "no such shot" });
      const type = shotName.endsWith(".jpg") ? "image/jpeg" : "image/png";
      return void res
        .writeHead(200, { "content-type": type, "cache-control": "no-store", "x-content-type-options": "nosniff" })
        .end(readFileSync(f));
    }
    // "Fotografar agora": the picture a task leaves, of a component that landed before the hub took them. It starts
    // work (a preview build, a browser), so it is the owner's, like the other doors that do.
    if (path === "/api/component-shot" && req.method === "POST") {
      if (!admin) return sendJson(res, 403, { error: "the admin token is required to take a picture (x-parity-admin)" });
      if (!/^application\/json/i.test(req.headers["content-type"] ?? "")) {
        return sendJson(res, 415, { error: "content-type must be application/json" });
      }
      let body: Record<string, unknown>;
      try {
        body = JSON.parse((await readBody(req)) || "{}");
      } catch {
        return sendJson(res, 400, { error: "invalid JSON" });
      }
      if (typeof body.component !== "string" || !body.component) return sendJson(res, 400, { error: "component is required" });
      const r = shootNow(opts.dir, { repoDir: dirname(opts.dir), component: body.component, by: by === "hub" ? "hub admin token" : by });
      return "error" in r ? sendJson(res, r.status, { error: r.error }) : sendJson(res, 202, { id: r.id });
    }

    // "Ver e testar": the component alive on the new site (component-live.ts). Reading is for whoever sees the run, and
    // `looking` keeps it up; starting, stopping and saying what is wrong start or hand work, so they are the owner's.
    if (path === "/api/live" && req.method === "GET") {
      return sendJson(res, 200, liveView(opts.dir, url.searchParams.get("component") ?? undefined, { looking: url.searchParams.get("looking") === "1" }));
    }
    if (/^\/api\/live\/(start|stop|say)$/.test(path) && req.method === "POST") {
      if (!admin) return sendJson(res, 403, { error: "the admin token is required to open or stop a live preview (x-parity-admin)" });
      if (!/^application\/json/i.test(req.headers["content-type"] ?? "")) {
        return sendJson(res, 415, { error: "content-type must be application/json" });
      }
      let body: Record<string, unknown>;
      try {
        body = JSON.parse((await readBody(req)) || "{}");
      } catch {
        return sendJson(res, 400, { error: "invalid JSON" });
      }
      const who = by === "hub" ? "hub admin token" : by;
      if (path === "/api/live/stop") return sendJson(res, 200, { stopped: await liveStop(opts.dir) });
      // `site`: the migration's branch whole, to see a page. Said by name, so a lost `component` is still a 400.
      const site = path === "/api/live/start" && body.site === true;
      if (!site && (typeof body.component !== "string" || !body.component)) return sendJson(res, 400, { error: "component is required" });
      if (path === "/api/live/start") {
        const r = await liveStart(opts.dir, { component: site ? SITE : String(body.component), by: who, wait: body.wait === true }, { repoDir: dirname(opts.dir) });
        return "error" in r ? sendJson(res, r.status, { error: r.error, code: r.code }) : sendJson(res, 202, r.live);
      }
      if (body.verdict !== "ok" && body.verdict !== "problem") return sendJson(res, 400, { error: "verdict is ok or problem" });
      const r = liveSay(opts.dir, {
        ...{ component: String(body.component), verdict: body.verdict, by: who },
        ...(typeof body.text === "string" ? { text: body.text.slice(0, 4_000) } : {}),
        ...(typeof body.width === "number" ? { width: body.width } : {}),
        ...(typeof body.sha === "string" ? { sha: body.sha } : {}),
        ...(typeof body.page === "string" && body.page.startsWith("/") ? { page: body.page.slice(0, 300) } : {}),
      });
      return "error" in r ? sendJson(res, r.status, { error: r.error }) : sendJson(res, 200, r);
    }

    if (path === "/api/shot" && req.method === "POST") return shot(req, res);

    // Re-scanned on every call: the list is "what is listening now", plus what just stopped.
    if (path === "/api/previews" && req.method === "GET") {
      return sendJson(res, 200, { prodUrl: prodUrl ?? null, previews: await tracker.rescan() });
    }

    // The compare panes. Fetches the allow-listed origins and nothing else. The hub's own
    // credentials (bearer, its auth cookie) never go upstream; the site's own cookies do.
    const forward = (target: string, assetPrefix: string, forceMobile: boolean, scrollTo?: string) => {
      req.headers.authorization = undefined;
      const kept = (req.headers.cookie ?? "")
        .split(";")
        .map((c) => c.trim())
        .filter((c) => c && !isHubCookie(c));
      req.headers.cookie = kept.length ? kept.join("; ") : undefined;
      // A page opened in a tab ("Ver site", a pane opened apart) says which site it is; a pane inside the side by side
      // (an iframe, whose title nobody sees) is served as the site serves it.
      const tab = req.headers["sec-fetch-dest"] === "document";
      const tabTitle = tab ? (hostOf(target) === hostOf(prodUrl) ? "Site atual · " : "Site novo · ") : undefined;
      return proxyRequest(req, res, target, { forceMobile, allowHost: allowProxy, proxyBase: scope, assetPrefix, cockpit, tabTitle, ...(scrollTo ? { scrollTo: scrollTo.slice(0, 500) } : {}) });
    };
    if (path === "/proxy") {
      const target = url.searchParams.get("url");
      if (!target) return send(res, 400, "missing ?url=", "text/plain");
      let t: URL;
      try {
        t = new URL(target);
      } catch {
        return send(res, 400, "invalid url", "text/plain");
      }
      if (t.protocol !== "http:" && t.protocol !== "https:") return send(res, 400, "unsupported protocol", "text/plain");
      if (t.hostname === "localhost") t.hostname = "127.0.0.1";
      // Refuse before choosing a prefix: the prefix is built from the host.
      if (!allowProxy(t.host)) return send(res, 403, "host not allowed", "text/plain");
      // `scrollTo`: the live view's component, found and outlined on its page once it loads.
      return forward(target, assetPrefixFor(scope, t), url.searchParams.get("viewport") === "mobile", url.searchParams.get("scrollTo") ?? undefined);
    }
    // The same origin, addressed by path: `/p/<scheme>/<host>/<path>` — what the page's relative and
    // root-relative URLs resolve to once `<base>` points here.
    const pm = /^\/p\/(https?)\/([\w.:-]+)(\/.*)?$/.exec(path);
    if (pm) {
      const t = new URL(`${pm[1]}://${pm[2]}${pm[3] ?? "/"}${url.search}`);
      if (t.host !== pm[2] || !allowProxy(t.host)) return send(res, 403, "host not allowed", "text/plain");
      return atRoot ? forward(t.toString(), "", atRoot.mobile, atRoot.scrollTo) : forward(t.toString(), assetPrefixFor(scope, t), false);
    }

    if (path.startsWith("/api/tool/") && req.method === "POST") {
      if (path === "/api/tool/CARDS") await warmQueuePrs(opts.dir);
      // A non-simple content type forces a CORS preflight, which nothing here answers.
      if (!/^application\/json/i.test(req.headers["content-type"] ?? "")) {
        return sendJson(res, 415, { error: "content-type must be application/json" });
      }
      let args: unknown = {};
      try {
        args = JSON.parse((await readBody(req)) || "{}");
      } catch {
        return sendJson(res, 400, { error: "invalid JSON" });
      }
      const r = await dispatch(
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: {
            name: decodeURIComponent(path.slice(10)),
            arguments: args as Record<string, unknown>,
          },
        },
        rpcOpts("web", by === "hub" ? undefined : by),
      );
      if (r?.error) return sendJson(res, 404, { error: r.error.message });
      return sendJson(res, 200, r?.result);
    }

    if (path.startsWith("/api/rounds/") && req.method === "GET") {
      const t = roundText(opts.dir, decodeURIComponent(path.slice(12)));
      return t === null
        ? sendJson(res, 404, { error: "no such round file" })
        : send(res, 200, t, "text/markdown");
    }

    // `/events` is the path the cockpit app subscribes to; `/api/stream` the lite page.
    if ((path === "/api/stream" || path === "/events") && req.method === "GET") {
      return stream(req, res);
    }

    sendJson(res, 404, { error: "not found" });
  };

  /**
   * The design panel: `/api/design/pages` and `/api/design/frame?node=&scale=` (a cached PNG).
   * `node` is checked against a strict pattern before it touches a file name; `scale` is clamped.
   */
  async function design(res: ServerResponse, path: string, params: URLSearchParams, cache: string) {
    try {
      const d = await designOf(opts.dir);
      if (!d) return sendJson(res, 404, { error: "this migration has no design file" });
      if (path === "/api/design/pages") return sendJson(res, 200, { kind: d.kind, pages: await d.pages() });
      if (path === "/api/design/frame") {
        const node = params.get("node") ?? "";
        if (!NODE_ID.test(node)) return sendJson(res, 400, { error: "bad node id" });
        // A display render: 4096 px on the longest side is more than any pane shows.
        // ponytail: the hub decodes the whole .fig in its own process (hundreds of MB per file, cached
        // per file in designOf); several large designs on one hub are bounded only by its heap.
        const r = await renderCached(opts.dir, d, node, { scale: clampScale(params.get("scale")), maxSide: 4096 });
        return void res
          .writeHead(200, { "content-type": "image/png", "cache-control": cache, "x-content-type-options": "nosniff", "x-parity-scale": String(r.scale) })
          .end(Buffer.from(r.png));
      }
      return sendJson(res, 404, { error: "not found" });
    } catch (e) {
      const msg = (e as Error).message;
      return sendJson(res, /not found/.test(msg) ? 404 : 502, { error: msg });
    }
  }

  /** The cockpit app's read routes. Null = not a hub route (it 404s, writes included). */
  function readRoute(path: string, params: URLSearchParams) {
    switch (path) {
      case "/api/context":
        // Not cockpitApi's: that one tells the client the server's filesystem paths, which only the
        // loopback cockpit (whose user owns them) gets. `writes` is the app's one switch for every
        // control that changes something beyond the inbox: told by the server, never inferred, so the
        // read-only hub cannot render a button whose route would 404.
        return {
          status: 200,
          body: {
            prodUrl: prodUrl ?? null,
            candUrl: opts.candUrl ?? null,
            hasPlan: existsSync(join(opts.dir, "migration-plan.json")),
            writes: opts.writes === true,
            ...(opts.writes ? { planDir: opts.dir, legacy: "/legacy" } : {}),
          },
        };
      case "/api/overview": {
        const o = migrationOverview(opts.dir);
        return o
          ? { status: 200, body: o }
          : { status: 404, body: { error: "no migration.json or plan in this dir" } };
      }
      case "/api/card": {
        const c = componentCard(opts.dir, output, params.get("name") ?? "");
        return c
          ? { status: 200, body: c }
          : { status: 404, body: { error: `no component "${params.get("name")}"` } };
      }
      case "/api/hub":
        return { status: 200, body: overviewWithWhere(opts.dir, output) };
      case "/api/events":
        return { status: 200, body: newSince(opts.dir).items };
      case "/api/sessions":
        return { status: 200, body: sessionsView(readEventsOrThrow(opts.dir), Date.now(), unpublishedRead(opts.dir)) };
      case "/api/sessions/chat": {
        const events = readEventsOrThrow(opts.dir);
        const key = params.get("key") ?? "";
        const call = params.get("call");
        if (!call) {
          try {
            return { status: 200, body: sessionChat(events, key, readTasks(opts.dir).tasks, params.get("before") || undefined, opts.dir, hubChat) };
          } catch (e) {
            if (e instanceof BadCursor) return { status: 400, body: { error: e.message } };
            throw e;
          }
        }
        const c = sessionCall(events, key, call, opts.dir);
        return c ? { status: 200, body: c } : { status: 404, body: { error: `no call "${call}" in this session's transcript` } };
      }
      case "/api/approvals":
        return { status: 200, body: approvalsView(opts.dir, { sealed: !!seal }) };
      // The rows the overview leaves out (it is polled): the coverage list asks for them on its own.
      case "/api/coverage":
        return { status: 200, body: loadCoverage(opts.dir, output) };
      // The store's inventory and how much of it is migrated (#1066); `inventory: null` = never run, never "empty".
      case "/api/inventory":
        return { status: 200, body: inventoryView(opts.dir, output) };
      // What each running setup step does now: a few small files, so the first screen may poll it.
      case "/api/step-progress":
        return { status: 200, body: liveProgress(opts.dir) };
      case "/api/usage":
        return {
          status: 200,
          body: {
            ...summarizeUsage(readJsonl(join(opts.dir, "llm-usage.jsonl")), readPrices() ?? undefined),
            uncollected: collectForHub(opts.dir),
          },
        };
      case "/api/agents":
        return { status: 200, body: agentsOnce() };
      case "/api/embeddable":
        // Always the proxy: the panes must come through the allow-listed route.
        return { status: 200, body: { embed: false } };
      case "/api/plan/component": {
        const c = componentDetail(opts.dir, params.get("name") ?? "");
        return c
          ? { status: 200, body: c }
          : { status: 404, body: { error: `no component "${params.get("name")}"` } };
      }
      case "/api/state":
      case "/api/plan":
      case "/api/board":
      case "/api/page":
      case "/api/components":
      case "/api/runs":
      case "/api/run":
      case "/api/bench":
      case "/api/bench/result":
        return cockpitApi(path, params, cockpitCtx);
      default:
        return null;
    }
  }

  /**
   * The one write that is not an append to a file the loop reads: a screenshot of the spot, so an
   * owner task can point at it. It drives a headless browser, so it takes only URLs on the proxy's
   * allow-list, a bounded selector and a known viewport, and writes only `hub-shots/s-*.png`.
   */
  async function shot(req: IncomingMessage, res: ServerResponse) {
    if (!/^application\/json/i.test(req.headers["content-type"] ?? "")) {
      return sendJson(res, 415, { error: "content-type must be application/json" });
    }
    let body: Record<string, Record<string, unknown> | string | undefined>;
    try {
      body = JSON.parse((await readBody(req)) || "{}");
    } catch {
      return sendJson(res, 400, { error: "invalid JSON" });
    }
    const side = (k: "prod" | "cand") => {
      const v = body[k];
      if (!v || typeof v !== "object" || typeof v.url !== "string") return null;
      if (!allowProxy(hostOf(v.url) ?? "")) return null;
      const sel = typeof v.selector === "string" ? v.selector.slice(0, 500) : undefined;
      return { url: v.url, selector: sel || undefined };
    };
    const prod = side("prod");
    const cand = side("cand");
    const viewport = SHOT_VIEWPORTS.find((v) => v === body.viewport) as ShotViewport | undefined;
    if (!prod || !cand || !viewport) {
      return sendJson(res, 400, { error: "need prod and cand urls on the configured hosts and a viewport" });
    }
    try {
      const id = `s-${Date.now().toString(36)}${randomBytes(3).toString("hex")}`;
      const screenshot = await shootPair(opts.dir, id, { prod, cand }, viewport);
      return sendJson(res, 200, { screenshot });
    } catch (e) {
      return sendJson(res, 502, { error: `could not take the screenshot: ${(e as Error).message}` });
    }
  }

  // The home list's read; the migration's own screen (`/api/hub`) is never served from it.
  const overviewOnce = memoizeBySignature(
    () => fileSignature(opts.dir, ["events.jsonl", "migration.json", "queue-sync.json", "inbox.jsonl", "migration-plan.json", "site-index.json"]),
    () => overviewWithWhere(opts.dir, output),
    SUMMARY_TTL_MS,
  );

  // The Agentes table reads events.jsonl and the ledger whole: keyed by their mtime/size, it is
  // recomputed when either changes (at most every few seconds), not on every poll of the screen.
  const agentsOnce = memoizeBySignature(
    () => fileSignature(opts.dir, ["events.jsonl", "llm-usage.jsonl"]),
    () => agentsReport(opts.dir, { prices: readPrices() ?? undefined }),
    SUMMARY_TTL_MS,
  );

  // Reads every dispatch's steps ledger: recomputed when events.jsonl moves (a dispatch starts or stops), not per poll.
  const toolsOnce = memoizeBySignature(
    () => fileSignature(opts.dir, ["events.jsonl"]),
    () => readToolUsage([{ dir: opts.dir, id: opts.id }], { samples: true }),
    SUMMARY_TTL_MS,
  );

  function stream(req: IncomingMessage, res: ServerResponse) {
    streamEvents(req, res, join(opts.dir, "events.jsonl"));
  }


  return {
    id: opts.id,
    name: opts.name ?? opts.id,
    orgId: opts.orgId,
    kind: "local",
    route,
    summary: async () => ({ ...overviewOnce(), site: hostOf(prodUrl) }),
    callTool: async (name, args) => {
      if (name === "CARDS") await warmQueuePrs(opts.dir);
      const r = await dispatch(
        { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
        rpcOpts("mcp"),
      );
      if (r?.error) throw new Error(r.error.message);
      return r?.result as ToolResult;
    },
  };
}

/** What a remote hub may be asked, by this hub, on a browser's behalf. Anything else is a 404 here. */
const REMOTE_GET = /^\/(?:api\/[\w./%-]+|events|proxy|p\/https?\/[\w.:-]+(?:\/.*)?|hub-shots\/(?:s-[\w-]+\.png|c-[\w-]+\.jpg))$/;

/** Tells a remote hub that the reader is behind this one, where only `write` below gets through. */
const VIA_HUB = "x-parity-via-hub";

const TIMEOUT_MS = 6000;

export function remoteMigration(src: RemoteSource): Migration {
  const base = src.url.replace(/\/+$/, "");
  const auth: Record<string, string> = src.token ? { authorization: `Bearer ${src.token}` } : {};
  const get = async (path: string) => {
    try {
      const r = await fetch(`${base}${path}`, { headers: auth, signal: AbortSignal.timeout(TIMEOUT_MS) });
      return r.ok ? ((await r.json()) as Record<string, unknown>) : null;
    } catch {
      return null;
    }
  };

  const route = async (
    req: IncomingMessage,
    res: ServerResponse,
    path: string,
    url: URL,
    scope: string,
    _admin?: boolean,
    _by?: string,
    cockpit?: string,
  ): Promise<void> => {
    const method = req.method ?? "GET";
    const read = (method === "GET" || method === "HEAD") && REMOTE_GET.test(path);
    const write = method === "POST" && (path.startsWith("/api/tool/") || path === "/api/shot");
    if (!read && !write) return sendJson(res, 404, { error: "not found" });
    let body: string | undefined;
    if (write) {
      if (!/^application\/json/i.test(req.headers["content-type"] ?? "")) {
        return sendJson(res, 415, { error: "content-type must be application/json" });
      }
      try {
        body = await readBody(req);
      } catch (e) {
        return sendJson(res, 413, { error: (e as Error).message });
      }
    }
    // Only these headers go upstream: never the browser's cookie or Origin, and the remote's
    // token is added here, on this side.
    const headers: Record<string, string> = { ...auth };
    if (path === "/api/capabilities" || path === "/api/routes" || path === "/api/contract" || path === "/api/ceiling") headers[VIA_HUB] = "1";
    if (write) headers["content-type"] = "application/json";
    const ctl = new AbortController();
    res.on("close", () => ctl.abort());
    const live = path === "/events";
    let up: Response;
    try {
      up = await fetch(`${base}${path}${url.search}`, {
        method,
        headers,
        body,
        signal: live ? ctl.signal : AbortSignal.any([ctl.signal, AbortSignal.timeout(60_000)]),
      });
    } catch (e) {
      return sendJson(res, 502, { error: `${src.name ?? src.id} is unreachable: ${(e as Error).message}` });
    }
    const type = up.headers.get("content-type") ?? "application/octet-stream";
    res.writeHead(up.status, {
      "content-type": type,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
      ...(live ? { connection: "keep-alive", "x-accel-buffering": "no" } : {}),
    });
    if (!up.body) return void res.end();
    if (live) {
      try {
        for await (const chunk of up.body as unknown as AsyncIterable<Uint8Array>) res.write(chunk);
      } catch {
        /* client or upstream went away */
      }
      return void res.end();
    }
    let buf = Buffer.from(await up.arrayBuffer());
    // The proxied page's shim calls `/proxy` on whatever origin served it: this one. Point it at the
    // scoped route, or the page's own calls would 404 here.
    if ((path === "/proxy" || path.startsWith("/p/")) && scope && /html|css|javascript/.test(type)) {
      buf = Buffer.from(
        buf
          .toString("utf8")
          .replaceAll('"/proxy?url="', `"${scope}/proxy?url="`)
          .replace(/(?<![\w/])\/p\/(https?)\//g, `${scope}/p/$1/`),
        "utf8",
      );
      if (cockpit && type.includes("html")) buf = Buffer.from(buf.toString("utf8").replace("<head>", () => `<head>${paneShim(cockpit)}`), "utf8");
    }
    res.end(buf);
  };

  return {
    id: src.id,
    name: src.name ?? src.id,
    orgId: src.orgId,
    kind: "remote",
    route,
    summary: async () => {
      const [hub, ctx] = await Promise.all([get("/api/hub"), get("/api/context")]);
      if (!hub) return null;
      return { ...hub, site: hostOf(typeof ctx?.prodUrl === "string" ? ctx.prodUrl : null) };
    },
    callTool: async (name, args) => {
      try {
        const r = await fetch(`${base}/api/tool/${encodeURIComponent(name)}`, {
          method: "POST",
          headers: { ...auth, "content-type": "application/json" },
          body: JSON.stringify(args),
          signal: AbortSignal.timeout(TIMEOUT_MS * 2),
        });
        if (!r.ok) return fail(`${src.name ?? src.id}: HTTP ${r.status}`);
        return (await r.json()) as ToolResult;
      } catch (e) {
        return fail(`${src.name ?? src.id} is unreachable: ${(e as Error).message}`);
      }
    },
  };
}
