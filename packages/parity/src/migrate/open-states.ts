/**
 * The openings of production, recorded once beside the recording of its pages (`golden/open-states.json`).
 *
 * The recording holds each page as it loads, so a drawer in it is the closed shell. This file holds what opens:
 * each opening once per viewport (a header's menu is the same on 42 pages; it is recorded on the first page that
 * has it, and the pages it was seen on are listed), with its HTML, box tree, picture, links in order and second
 * levels, and the facts of how it closes. Bounded: a few pages (the first of each kind), a cap of openings per page
 * and a time budget per viewport; what the bounds cut is said (`truncated`), never read as "nothing opens there".
 *
 * Additive to the recording: a recording without this file is "open states not recorded" (`readOpenStates` → null),
 * never "no openings", and a running migration records only this file into the recording it has (`parity
 * open-states record`, the hub's golden step) without recording its pages again.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import type { Page } from "playwright";
import type { BoxNode } from "../engine/box-tree.ts";
import { launchBrowser, newContext } from "../engine/browser.ts";
import { captureRules } from "../engine/capture-options.ts";
import { acceptCookieBanner } from "../engine/cookie-banner.ts";
import {
  type OpenFacts,
  type OpenLevel,
  type OpenLink,
  type OpenerAction,
  type OpenerKind,
  openOne,
  rankTriggers,
  scanRawTriggers,
} from "../engine/open-states.ts";
import { recordingRules } from "../storage/capture-store.ts";
import type { Viewport } from "../types/schema.ts";

export const OPEN_STATES_FILE = "open-states.json";
const OPEN_STATES_DIR = "open-states";

export interface RecordedOpenView {
  status: "open";
  /** The page it was opened on. */
  page: string;
  /** nth-of-type chain of the opened panel in that page's document. */
  panelPath: string;
  box: { x: number; y: number; width: number; height: number };
  /** Files, relative to the recording. */
  html: string;
  boxTree: string | null;
  shot?: string;
  text: string;
  /** In document order: the order a person reads them in is part of what is compared. */
  links: OpenLink[];
  images: string[];
  levels: OpenLevel[];
  facts: OpenFacts;
  /** The panel was in the page at load with no text, link or image: the shell the page capture reads. */
  emptyWhenClosed: boolean;
}

export type RecordedView =
  | RecordedOpenView
  | { status: "navigates" | "did-not-open"; page: string; why: string };

export interface RecordedOpening {
  /** `menu-abrir-menu`: kind + the trigger's name, stable across viewports and re-recordings. */
  id: string;
  kind: OpenerKind;
  action: OpenerAction;
  /** The trigger's accessible name, as a person reads it. */
  label: string;
  /** The trigger: a selector that was unique on production, and its nth-of-type chain. */
  selector: string;
  triggerPath: string;
  /** Pages it was seen on (visible), over the pages visited. */
  pages: string[];
  /** In the header/nav, or on more than one page: recorded once and owned by every page. */
  global: boolean;
  /** Absent viewport = the trigger is not visible there (a hamburger is a phone's). */
  views: Partial<Record<Viewport, RecordedView>>;
}

export interface OpenStatesRecord {
  version: 1;
  recordedAt: string;
  prodUrl: string;
  viewports: Viewport[];
  /** The pages visited to find openings, per viewport. */
  pages: Array<{ path: string; kind?: string }>;
  limits: { pages: number; perPage: number; budgetMs: number; levels: number };
  /** A bound cut something: openings past it were not recorded, which is not "none there". */
  truncated: boolean;
  states: RecordedOpening[];
  /** Named like an opening and not exercised: a buy, a submit, a login, a link that leaves. */
  refused: Array<{ label: string; why: string; viewport: Viewport; page: string }>;
}

/** The record, or null when the recording has none (open states not recorded: never "nothing opens"). */
export function readOpenStates(recordingDir: string): OpenStatesRecord | null {
  try {
    const r = JSON.parse(
      readFileSync(join(recordingDir, OPEN_STATES_FILE), "utf8"),
    ) as OpenStatesRecord;
    return r?.version === 1 && Array.isArray(r.states) ? r : null;
  } catch {
    return null;
  }
}

/** A file the record names, read back; null when it is not there. */
export function readRecordedFile(
  recordingDir: string,
  rel: string | null | undefined,
): string | null {
  if (!rel) return null;
  const at = resolve(recordingDir, rel);
  if (relative(resolve(recordingDir), at).startsWith("..")) return null;
  try {
    return readFileSync(at, "utf8");
  } catch {
    return null;
  }
}

export function readRecordedTree(recordingDir: string, v: RecordedOpenView): BoxNode[] | null {
  const raw = readRecordedFile(recordingDir, v.boxTree);
  if (!raw) return null;
  try {
    return JSON.parse(raw) as BoxNode[];
  } catch {
    return null;
  }
}

const slug = (s: string) =>
  s
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 40);

function hash(s: string): string {
  let h = 0;
  for (let i = 0; i < s.length; i++) h = ((h << 5) - h + s.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36).slice(0, 6);
}

/** The opening's id. Pure, exported for the test: the same trigger on the phone and the desktop is one opening. */
export function openingId(kind: OpenerKind, label: string, path: string): string {
  const s = slug(label);
  return `${kind}-${s || hash(path)}`;
}

/** The first plan page of each kind, home first: where a page-scoped opening (filters, a size guide) lives. */
export function pagesToVisit(
  plan: { pages: Array<{ path: string; kind?: string; status?: string }> } | null,
  held: readonly string[] | null,
  max: number,
): Array<{ path: string; kind?: string }> {
  const heldSet = held ? new Set(held) : null;
  const out: Array<{ path: string; kind?: string }> = [];
  const kinds = new Set<string>();
  for (const p of plan?.pages ?? []) {
    if (p.status === "skipped" || (heldSet && !heldSet.has(p.path))) continue;
    const k = p.kind ?? "other";
    if (kinds.has(k)) continue;
    kinds.add(k);
    out.push({ path: p.path, ...(p.kind ? { kind: p.kind } : {}) });
  }
  if (!out.length) for (const path of held ?? ["/"]) out.push({ path });
  out.sort((a, b) => (a.path === "/" ? -1 : b.path === "/" ? 1 : 0));
  return out.slice(0, max);
}

export interface RecordOptions {
  recordingDir: string;
  prodUrl: string;
  viewports: Viewport[];
  pages: Array<{ path: string; kind?: string }>;
  perPage?: number;
  budgetMs?: number;
  levels?: number;
  /** Progress lines, for a person watching. */
  log?: (line: string) => void;
}

const DEFAULTS = { perPage: 8, budgetMs: 240_000, levels: 6 };

/**
 * Open production's openings and write them into the recording. Replaces only its own file and folder: the
 * pages of the recording are never touched. Written whole, by a rename, so a kill leaves the previous record.
 */
export async function recordOpenStates(o: RecordOptions): Promise<OpenStatesRecord> {
  const perPage = o.perPage ?? DEFAULTS.perPage;
  const budgetMs = o.budgetMs ?? DEFAULTS.budgetMs;
  const levels = o.levels ?? DEFAULTS.levels;
  const stage = join(o.recordingDir, `${OPEN_STATES_DIR}.next`);
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  const record: OpenStatesRecord = {
    version: 1,
    recordedAt: new Date().toISOString(),
    prodUrl: o.prodUrl,
    viewports: o.viewports,
    pages: o.pages,
    limits: { pages: o.pages.length, perPage, budgetMs, levels },
    truncated: false,
    states: [],
    refused: [],
  };
  const byId = new Map<string, RecordedOpening>();
  // As the pages of the recording were captured.
  const { capture } = captureRules(undefined, recordingRules(o.recordingDir), [o.prodUrl]);
  const browser = await launchBrowser({ headless: true, capture });
  try {
    // Each viewport is its own context and writes only its own views: side by side, half the wait.
    const visitAll = async (vp: Viewport) => {
      const ctx = await newContext(browser, { viewport: vp });
      const page = await ctx.newPage();
      // A trigger that opens a new tab leaves the page: the tab is closed, and the opening is not one.
      ctx.on("page", (p) => {
        if (p !== page) void p.close().catch(() => undefined);
      });
      const until = Date.now() + budgetMs;
      try {
        for (const visit of o.pages) {
          if (Date.now() > until) {
            record.truncated = true;
            break;
          }
          const url = new URL(visit.path, o.prodUrl).href;
          // Scripts are cached after the first load; a store with trackers never goes idle, and would wait it out.
          const load = (idleMs = 3_000) => loadClean(page, url, idleMs);
          if (!(await load(8_000))) continue;
          const scan = rankTriggers(await scanRawTriggers(page), perPage);
          if (scan.truncated) record.truncated = true;
          for (const r of scan.refused) {
            if (!record.refused.some((x) => x.label === r.raw.label && x.viewport === vp))
              record.refused.push({
                label: r.raw.label,
                why: r.why,
                viewport: vp,
                page: visit.path,
              });
          }
          for (const op of scan.openers) {
            const id = openingId(op.kind, op.raw.label, op.raw.path);
            let s = byId.get(id);
            if (!s) {
              s = {
                id,
                kind: op.kind,
                action: op.action,
                label: op.raw.label,
                selector: op.raw.selector,
                triggerPath: op.raw.path,
                pages: [],
                global: op.raw.inHeader,
                views: {},
              };
              byId.set(id, s);
            }
            if (!s.pages.includes(visit.path)) s.pages.push(visit.path);
            if (s.views[vp]) continue;
            if (Date.now() > until) {
              record.truncated = true;
              break;
            }
            o.log?.(`${vp} ${visit.path}: ${op.kind} "${op.raw.label}"`);
            const got = await openOne(
              page,
              url,
              { selector: op.raw.selector, action: op.action },
              {
                shotDir: stage,
                shotName: `${id}.${vp}`,
                maxLevels: levels,
                reload: async () => void (await load()),
              },
            );
            if (got.status !== "open") {
              s.views[vp] = {
                status: got.status,
                page: visit.path,
                why: got.status === "navigates" ? `it leaves the page (to ${got.to})` : got.why,
              };
              continue;
            }
            // Opened by a tap on every viewport so far: that is how it opens.
            if (!Object.values(s.views).some((v) => v?.status === "open")) s.action = got.action;
            const html = `${OPEN_STATES_DIR}/${id}.${vp}.html`;
            writeFileSync(join(stage, `${id}.${vp}.html`), got.html, "utf8");
            let boxTree: string | null = null;
            if (got.boxTree) {
              boxTree = `${OPEN_STATES_DIR}/${id}.${vp}.box.json`;
              writeFileSync(
                join(stage, `${id}.${vp}.box.json`),
                JSON.stringify(got.boxTree),
                "utf8",
              );
            }
            const rel = (p?: string) =>
              p ? `${OPEN_STATES_DIR}/${relative(stage, p)}` : undefined;
            s.views[vp] = {
              status: "open",
              page: visit.path,
              panelPath: got.panelPath,
              box: got.box,
              html,
              boxTree,
              ...(got.shot ? { shot: rel(got.shot) } : {}),
              text: got.text,
              links: got.links,
              images: got.images,
              levels: got.levels.map((l) => ({ ...l, ...(l.shot ? { shot: rel(l.shot) } : {}) })),
              facts: got.facts,
              emptyWhenClosed: got.emptyWhenClosed,
            };
          }
        }
      } finally {
        await ctx.close().catch(() => undefined);
      }
    };
    await Promise.all(o.viewports.map(visitAll));
  } finally {
    await browser.close().catch(() => undefined);
  }
  for (const s of byId.values()) {
    if (s.pages.length > 1) s.global = true;
    // A trigger that only ever left the page is not an opening of it.
    if (Object.values(s.views).every((v) => v?.status === "navigates")) continue;
    record.states.push(s);
  }
  const final = join(o.recordingDir, OPEN_STATES_DIR);
  rmSync(`${final}.old`, { recursive: true, force: true });
  if (existsSync(final)) renameSync(final, `${final}.old`);
  renameSync(stage, final);
  const tmp = join(o.recordingDir, `${OPEN_STATES_FILE}.tmp`);
  writeFileSync(tmp, `${JSON.stringify(record, null, 2)}\n`, "utf8");
  renameSync(tmp, join(o.recordingDir, OPEN_STATES_FILE));
  rmSync(`${final}.old`, { recursive: true, force: true });
  return record;
}

/** Load a page clean: settled, its cookie banner out of the way (it covers triggers on a phone). */
async function loadClean(page: Page, url: string, idleMs: number): Promise<boolean> {
  const res = await page
    .goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 })
    .catch(() => null);
  if (!res || res.status() >= 400) return false;
  await page.waitForLoadState("networkidle", { timeout: idleMs }).catch(() => undefined);
  await page.waitForTimeout(600);
  await acceptCookieBanner(page).catch(() => false);
  return true;
}

/** Counts a person reads: openings found, opened per viewport, and what did not open. */
export function openStatesSummary(r: OpenStatesRecord | null): {
  recorded: boolean;
  openings: number;
  opened: number;
  notOpened: number;
  truncated: boolean;
} {
  if (!r) return { recorded: false, openings: 0, opened: 0, notOpened: 0, truncated: false };
  const views = r.states.flatMap((s) => Object.values(s.views));
  return {
    recorded: true,
    openings: r.states.length,
    opened: r.states.filter((s) => Object.values(s.views).some((v) => v?.status === "open")).length,
    notOpened: views.filter((v) => v?.status === "did-not-open").length,
    truncated: r.truncated,
  };
}
