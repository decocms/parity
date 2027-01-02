/**
 * One decision per app of the store (#1067): `reuse` (the new site calls the same service), `port` (rebuild
 * it) or `leave-out` (with a reason). The apps come from the inventory (`inventory.ts`, the block tree and
 * the hosts the pages load from); the decisions live where the other owner decisions do, a `decision` event
 * plus a `state.decisions` entry (`surface: "app"`), as `waiveCoverage` writes them. No file of its own: the
 * inventory is rewritten by each crawl, and the plan may not exist yet when the owner answers.
 *
 * What holds:
 *   - A decision nobody recorded is a SUGGESTION, computed on read and marked so, never written: native =
 *     the target's own section or `port`, a third party with a script or a public endpoint = `reuse`, the
 *     store's own = `port`. The hub never suggests `leave-out`: leaving something out is the owner's.
 *   - An app nothing can classify (a third party with no host seen) is undecided, and the undecided ones of
 *     the whole store go into ONE question (`parkAppQuestion`), never one per app. Under
 *     `autonomy.decisions: "delegated"` the hub decides them instead (`port`, the reversible default),
 *     recorded with `delegated: true`.
 *   - `leave-out` takes out of the score only the sections the app ships itself (`excludes`). An app nested
 *     inside a row other apps share takes nothing out: leaving the row out would drop what the others draw.
 *   - The block tree not read is said (`state: "not-read"`), never shown as a store with no apps.
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { emitEvent } from "../events.ts";
import { readEvents } from "../halts.ts";
import { withWriteLock } from "../hub/dir-lock.ts";
import { parkQuestion, readQuestions } from "../questions.ts";
import type { ExpectedDivergence } from "../types/schema.ts";
import { type Inventory, type InventoryApp, loadInventory } from "./inventory.ts";
import { writeStateAtomic } from "./state-file.ts";
import { mapVtexBlocksToFastStore } from "./vtex/faststore-map.ts";

export const APP_DECISIONS = ["reuse", "port", "leave-out"] as const;
export type AppDecision = (typeof APP_DECISIONS)[number];

/** `vendor.app@2.x` for an app a block names, the registrable domain for one known only by its host. */
export const appId = (a: Pick<InventoryApp, "vendor" | "name" | "major">): string =>
  a.major === undefined ? a.name : `${a.vendor}.${a.name}@${a.major}.x`;

export interface AppRow {
  id: string;
  vendor: string;
  name: string;
  kind: InventoryApp["origin"];
  sections: string[];
  pages: string[];
  evidence: string[];
  decision: AppDecision | null;
  /** Who: the owner, the hub under a delegation, a suggestion nobody confirmed, or nobody (undecided). */
  by: "owner" | "delegated" | "suggested" | null;
  /** The owner's reason, or why the hub suggests it; for an undecided app, why nothing could be suggested. */
  why: string;
  /** For `reuse`: how the new site calls the same service, from what production loads. */
  how?: string;
  /** Sections a `leave-out` takes out of the score: only the ones the app ships itself. */
  excludes: string[];
}

export interface AppsView {
  /** `not-read`: the block tree was in no page read; `apps` then holds only the hosts the pages load from. */
  state: "read" | "not-read" | "no-inventory";
  why?: string;
  apps: AppRow[];
  /** Ids nothing could decide: the one question's list. */
  undecided: string[];
}

interface Recorded {
  decision: AppDecision;
  why: string;
  delegated: boolean;
  by?: string;
  how?: string;
}

// biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
type State = Record<string, any>;

function readState(dir: string): State | null {
  try {
    return JSON.parse(readFileSync(join(dir, "migration.json"), "utf8"));
  } catch {
    return null;
  }
}

const isDecision = (x: unknown): x is AppDecision => APP_DECISIONS.includes(x as AppDecision);

/** The service a reuse calls: the script it loads, else the address its code calls. */
function reuseHow(a: InventoryApp): string | undefined {
  const hosts = a.hosts ?? [];
  const h = hosts.find((x) => x.kind === "script") ?? hosts[0];
  if (!h) return undefined;
  return h.kind === "script"
    ? `load the same script production loads (${h.url}) with the public ids it carries there`
    : `call the same public endpoint production calls (${h.url})`;
}

/**
 * What the hub suggests for an app no one decided, or null when nothing can be suggested. Never
 * `leave-out`. `components`: the components of the sections it ships, to tell a native block the target
 * already has a section for.
 */
export function suggestApp(
  a: InventoryApp,
  o: { components?: string[]; target?: string | null } = {},
): { decision: AppDecision; why: string; how?: string } | null {
  if (a.origin === "own")
    return {
      decision: "port",
      why: "the store's own app: nobody else serves it, so it is rebuilt",
    };
  if (a.origin === "native") {
    const mapped = /faststore/i.test(o.target ?? "")
      ? mapVtexBlocksToFastStore(
          (o.components ?? []).map((blockName) => ({ blockName }) as never),
        ).find((m) => m.faststore)
      : undefined;
    return {
      decision: "port",
      why: mapped
        ? `a native VTEX app: the target's own ${mapped.faststore} section covers it`
        : "a native VTEX app: the target's own section covers it, or it is rebuilt",
    };
  }
  const how = reuseHow(a);
  return how
    ? { decision: "reuse", why: `a third party production loads from ${a.hosts?.[0]?.host}`, how }
    : null;
}

/**
 * The decisions recorded for apps, later wins: `state.decisions` first, then the `decision` events (the
 * durable copy: the orchestrator rewrites migration.json whole), then the answers to the apps question.
 */
export function recordedAppDecisions(dir: string): Map<string, Recorded> {
  const out = new Map<string, Recorded>();
  const state = readState(dir);
  const entries: State[] = [
    ...(Array.isArray(state?.decisions) ? state.decisions : []),
    ...readEvents(dir).filter((e) => e.type === "decision"),
  ];
  for (const d of entries) {
    if (d?.surface !== "app" || typeof d.app !== "string" || !isDecision(d.decision)) continue;
    out.set(d.app, {
      decision: d.decision,
      why: typeof d.why === "string" ? d.why : "",
      delegated: d.delegated === true,
      ...(typeof d.by === "string" ? { by: d.by } : {}),
      ...(typeof d.how === "string" ? { how: d.how } : {}),
    });
  }
  return out;
}

const QUESTION_PHASE = "inventory-apps";
const isAppQuestion = (id: string) => id.startsWith(`q-${QUESTION_PHASE}-`);

/**
 * An answer to the apps question: one decision for every app it listed (`port`), or one line per app
 * (`acme.chat@1.x=leave-out: the store drops the chat`). A line for an app it did not list is ignored.
 */
export function parseAppAnswer(
  answer: string,
  listed: string[],
): Map<string, { decision: AppDecision; why: string }> {
  const out = new Map<string, { decision: AppDecision; why: string }>();
  const bare = answer.trim().toLowerCase();
  if (isDecision(bare)) {
    for (const id of listed) out.set(id, { decision: bare, why: "" });
    return out;
  }
  for (const line of answer.split(/[\n;]+/)) {
    const m = line.match(/^\s*([^=\s]+)\s*=\s*(reuse|port|leave-out)\b\s*:?\s*(.*)$/i);
    if (m && listed.includes(m[1] as string))
      out.set(m[1] as string, {
        decision: (m[2] as string).toLowerCase() as AppDecision,
        why: (m[3] ?? "").trim(),
      });
  }
  return out;
}

/** The apps a question listed: its `blocks` names them, the one field written for this and kept whole. */
const listedIn = (blocks: string | undefined) =>
  (blocks ?? "")
    .replace(/^the decision of the apps: /, "")
    .split(", ")
    .filter(Boolean);

/** The answers to every apps question, in the order asked: a later question's answer wins. */
function answeredDecisions(dir: string): Map<string, Recorded> {
  const out = new Map<string, Recorded>();
  for (const q of readQuestions(dir)) {
    if (!isAppQuestion(q.id) || q.status !== "answered" || typeof q.answer !== "string") continue;
    for (const [id, d] of parseAppAnswer(q.answer, listedIn(q.blocks)))
      out.set(id, {
        decision: d.decision,
        why: d.why || `the owner's answer to ${q.id}`,
        delegated: false,
        by: `owner (${q.via ?? "cli"})`,
      });
  }
  return out;
}

/** Each app of the inventory with its decision: recorded, answered, suggested, or none. */
export function appsView(
  dir: string,
  inv: Inventory | null = loadInventory(dir),
  target: string | null = readState(dir)?.target?.platform ?? null,
): AppsView {
  return appsViewOf(
    inv,
    new Map([...answeredDecisions(dir), ...recordedAppDecisions(dir)]),
    target,
  );
}

/** The same, from decisions already read: with none, every app reads as suggested or undecided. */
export function appsViewOf(
  inv: Inventory | null,
  recorded: Map<string, Recorded> = new Map(),
  target: string | null = null,
): AppsView {
  if (!inv)
    return {
      state: "no-inventory",
      why: "no inventory: run `parity inventory --prod <url>`",
      apps: [],
      undecided: [],
    };
  const meta = new Map(inv.sections.map((s) => [s.id, s]));
  const apps = (inv.apps ?? []).map((a): AppRow => {
    const id = appId(a);
    // The sections it IS (the section's own app), not the rows it merely sits in.
    const own = a.sections.filter((s) => {
      const app = meta.get(s)?.app;
      return app && appId(app) === id;
    });
    const r = recorded.get(id);
    const s = r
      ? null
      : suggestApp(a, {
          components: own.map((x) => meta.get(x)?.component ?? x),
          target,
        });
    const decision = r?.decision ?? s?.decision ?? null;
    const how = r?.how ?? (decision === "reuse" ? (s?.how ?? reuseHow(a)) : undefined);
    return {
      id,
      vendor: a.vendor,
      name: a.name,
      kind: a.origin,
      sections: a.sections,
      pages: a.pages ?? [],
      evidence: a.evidence ?? [],
      decision,
      by: r ? (r.delegated ? "delegated" : "owner") : s ? "suggested" : null,
      why: r
        ? r.why ||
          (decision === "leave-out" ? "left out, no reason written" : "decided, no reason written")
        : (s?.why ??
          "a third party with no script or endpoint seen: nothing says how the new site would call it"),
      ...(how ? { how } : {}),
      excludes: decision === "leave-out" ? own : [],
    };
  });
  // An inventory written before `appsRead`: its apps can only have come from a block tree.
  const read = inv.appsRead ?? {
    state: inv.apps?.some((a) => a.major !== undefined) ? "read" : "not-read",
    why: "the inventory was written before apps were read: run it again",
  };
  return {
    state: read.state,
    ...(read.state === "not-read" ? { why: read.why } : {}),
    apps,
    undecided: apps.filter((a) => a.decision === null).map((a) => a.id),
  };
}

/**
 * Record one app's decision, like `waiveCoverage`: a `decision` event plus a `state.decisions` entry.
 * `leave-out` needs a reason. `delegated` = the hub or an agent is deciding, refused unless the run
 * contract delegated decisions; a delegated `leave-out` is refused whatever the contract says: the hub
 * suggests, a person leaves out.
 */
export function decideApp(
  dir: string,
  app: string,
  decision: string,
  opts: { why?: string; how?: string; delegated: boolean; by: string; now?: Date },
): { app: string; decision: AppDecision; why: string; delegated: boolean } {
  if (!isDecision(decision)) throw new Error(`decision must be one of ${APP_DECISIONS.join(", ")}`);
  const why = opts.why?.trim() ?? "";
  if (decision === "leave-out" && !why)
    throw new Error(
      "leave-out needs a reason: an app left out with none is a gap nobody can explain",
    );
  const inv = loadInventory(dir);
  if (!inv?.apps?.some((a) => appId(a) === app))
    throw new Error(`no app "${app}" in the inventory`);
  const state = readState(dir);
  if (opts.delegated && state?.autonomy?.decisions !== "delegated")
    throw new Error(
      'refused: an app is decided for the owner only when the run contract delegated decisions (autonomy.decisions: "delegated"); park it instead',
    );
  if (opts.delegated && decision === "leave-out")
    throw new Error("refused: leaving an app out is the owner's; the hub only suggests");
  const entry = {
    date: (opts.now ?? new Date()).toISOString().slice(0, 10),
    surface: "app",
    app,
    decision,
    why,
    ...(opts.how?.trim() ? { how: opts.how.trim() } : {}),
    delegated: opts.delegated,
    reversible: true,
    by: opts.by,
  };
  emitEvent(dir, "decision", entry);
  // Read again under the lock: the hub's own loop writes this file while the owner decides on the screen.
  if (state)
    withWriteLock(dir, () => {
      const now = readState(dir) ?? state;
      now.decisions = [...(Array.isArray(now.decisions) ? now.decisions : []), entry];
      writeStateAtomic(dir, now);
    });
  return { app, decision, why, delegated: opts.delegated };
}

/**
 * The undecided apps, settled the one way the contract allows: delegated, each is decided `port` (the
 * reversible default: rebuilding loses nothing a reuse would keep) and recorded; otherwise ONE question
 * lists them all, unless an apps question is already open. Returns what it did, for the step's end.
 */
export function settleUndecidedApps(
  dir: string,
  view: AppsView = appsView(dir),
): { asked?: string; decided?: string[]; open?: string } {
  if (!view.undecided.length) return {};
  const state = readState(dir);
  if (state?.autonomy?.decisions === "delegated") {
    for (const id of view.undecided)
      decideApp(dir, id, "port", {
        why: "delegated: no script or endpoint was seen to reuse, so it is rebuilt; reversible",
        delegated: true,
        by: "inventory",
      });
    return { decided: view.undecided };
  }
  const open = readQuestions(dir).find((q) => isAppQuestion(q.id) && q.status === "open");
  if (open) return { open: open.id };
  const q = parkQuestion(dir, {
    code: "app-decisions",
    kind: "judgement",
    phase: QUESTION_PHASE,
    question: `${view.undecided.length} app(s) of the store could not be classified: no script or public endpoint of theirs was seen, so nothing says whether the new site can call the same service. For each: "reuse" (the new site calls the same service), "port" (rebuild it) or "leave-out" (with a reason). Answer one word for all of them, or one line per app ("<app>=leave-out: <reason>"). Apps: ${view.undecided.join(", ")}.`,
    options: [...APP_DECISIONS],
    applied: "undecided: they stay in the plan as work and in the score",
    blocks: `the decision of the apps: ${view.undecided.join(", ")}`,
  });
  if (!q.ok) throw new Error(`the apps question could not be parked: ${q.error}`);
  return { asked: q.value.id };
}

/**
 * The left-out apps' sections as plan decision rules (`planDecisionRules`): the score accepts what names
 * them, and keeps it in the report with this note. Names under 3 characters match too much and are skipped,
 * as there.
 */
export function appLeaveOutRules(view: AppsView): ExpectedDivergence[] {
  return view.apps.flatMap((a) =>
    a.excludes
      .filter((s) => s.trim().length >= 3)
      .map((s) => ({ match: s, note: `app ${a.id} left out: ${a.why}` })),
  );
}

export interface NotCovered {
  section: string;
  app: string;
  why: string;
}

/** What a score leaves out because an app is left out; `sections`: only these (a template's, a page's). */
export function notCoveredBy(view: AppsView, sections?: string[]): NotCovered[] {
  return view.apps.flatMap((a) =>
    a.excludes
      .filter((s) => !sections || sections.includes(s))
      .map((section) => ({ section, app: a.id, why: a.why })),
  );
}

/** One line: `does not cover: footer#main (app acme.footer@1.x: <reason>)`. Empty when nothing is left out. */
export const notCoveredLine = (n: NotCovered[]): string =>
  n.length
    ? `does not cover: ${n.map((x) => `${x.section} (app ${x.app}: ${x.why})`).join(", ")}`
    : "";

/** The inventory section a plan component is, by any of its names. */
function sectionOf(inv: Inventory | null, names: string[]) {
  const keys = names.filter(Boolean).map((n) => n.toLowerCase());
  return inv?.sections.find((s) =>
    [s.id, s.component, s.block].some((x) => x && keys.includes(x.toLowerCase())),
  );
}

/** The app that ships this component itself, when the OWNER left it out: nothing of it is to be built. */
export function leftOutAppOf(
  view: AppsView,
  inv: Inventory | null,
  names: string[],
): AppRow | undefined {
  const app = sectionOf(inv, names)?.app;
  return app
    ? view.apps.find((a) => a.id === appId(app) && a.decision === "leave-out" && a.by === "owner")
    : undefined;
}

/**
 * The apps a plan component comes from, by the names the inventory progress matches a row by: the app that
 * ships its section (`nested: false`), then the non-native apps inside it (a widget in a layout row). Native
 * apps are left out: the target's own sections stand for them and the brief has nothing to add.
 */
export function appsOfComponent(
  view: AppsView,
  inv: Inventory | null,
  names: string[],
): Array<{ app: AppRow; nested: boolean }> {
  const section = sectionOf(inv, names);
  if (!section) return [];
  const ownId = section.app ? appId(section.app) : null;
  return view.apps
    .filter((a) => a.kind !== "native" && (a.id === ownId || a.sections.includes(section.id)))
    .map((app) => ({ app, nested: app.id !== ownId }))
    .sort((a, b) => Number(a.nested) - Number(b.nested));
}

/**
 * The apps whose CSS handles a row's captured markup carries: IO prefixes every class an app renders with
 * `<vendor>-<app>-<major>-x-` (`thirdco-reviews-2-x-container`). A row captured from a live VTEX IO store is named by
 * the DOM (`reviews`), never by its block (`reviews-carousel#home`), so no name joins it to the inventory; its
 * markup still says which app drew it. Native apps are left out, as in `appsOfComponent`.
 *
 * The row IS the app's only when its outermost handle is; in any other it is `nested`: a shelf with a third party's
 * stars in each card is not the reviews app, and "do not build it" said of the app must not drop the shelf.
 */
export function appsByHandles(
  view: AppsView,
  html: string,
): Array<{ app: AppRow; nested: boolean }> {
  const elements = [...html.matchAll(/class\s*=\s*["']([^"']*)["']/gi)]
    .map((m) => (m[1] ?? "").split(/\s+/).filter((c) => /-\d+-x-/.test(c)))
    .filter((handles) => handles.length > 0);
  return view.apps
    .flatMap((app) => {
      const id = /^([\w-]+)\.([\w-]+)@(\d+)\.x$/.exec(app.id);
      if (app.kind === "native" || !id) return [];
      const drew = (handles: string[]) =>
        handles.some((c) => c.startsWith(`${id[1]}-${id[2]}-${id[3]}-x-`));
      return elements.some(drew) ? [{ app, nested: !drew(elements[0] ?? []) }] : [];
    })
    .sort((a, b) => Number(a.nested) - Number(b.nested));
}

/** The porter's line for a component that comes from an app: which, its decision, and what that means. */
export function appBrief(a: AppRow, nested = false): string {
  const said = `${nested ? "it contains " : ""}${a.id} (${a.kind}), decision ${a.decision ?? "undecided"}${a.by === "suggested" ? " (suggested by the hub, not confirmed by the owner)" : ""}`;
  if (a.decision === "reuse")
    return `${said}: integrate the service, never copy its rendered markup. ${a.how ?? "Use the same script or endpoint production uses"}; read its public ids from production (${a.evidence.slice(0, 3).join("; ") || "the live page"}).`;
  if (a.decision === "leave-out")
    return `${said}: do not build ${nested ? "that part, and build the rest of the component" : "it"} (${a.why}). Say it is left out in your result.`;
  if (a.decision === "port") return `${said}: rebuild it in the target (${a.why}).`;
  return `${said}: nobody decided yet. Do not rebuild a third party's widget from its markup: leave a placeholder and say so.`;
}
