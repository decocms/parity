/**
 * The picture of a component at the end of the agent task that wrote it: the new site at the task's commit, mobile
 * and desktop, and production's side from the recording. Taken by the hub, never left to the agent's good will: a
 * porter or a fixer that ended with a commit gets one whether or not it looked at its own work.
 *
 * Every attempt keeps its pictures (the history is the point), each one an additive `component-shot` event tied to
 * the dispatch id, with its file under `hub-shots/` or a `why` code the UI words in Portuguese. Failing to photograph
 * never fails the task and never holds its lane for long: the whole of it is bounded by `SHOT_BUDGET_MS`.
 *
 * Production is read from the recording only. With none yet, the card shows the capture's picture and says so; live
 * production is never loaded here, because it would be judged by another ruler than every gate after it.
 */
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statfsSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import jpeg from "jpeg-js";
import type { Browser, Page } from "playwright";
import { PNG } from "pngjs";
import { findByLabel } from "../commands/locate.ts";
import { readBoxTree } from "../engine/box-tree.ts";
import { launchBrowser, newContext } from "../engine/browser.ts";
import { goldenPage, pathAndQuery, usableProbe } from "../engine/golden-read.ts";
import { goldenSection } from "../engine/golden-section.ts";
import { loadGolden } from "../engine/golden.ts";
import { emitEvent } from "../events.ts";
import { resolveAliases } from "../migrate/aliases.ts";
import { compareOpenStates, saveComparison } from "../migrate/open-states-compare.ts";
import { loadPlan } from "../migrate/plan.ts";
import { componentShot } from "../server/cockpit-actions.ts";
import { readEvents, readJson } from "./data.ts";
import { openingShot } from "./openings-view.ts";
import { goldenDir } from "./page-loop-steps.ts";
import { portingGit } from "./porting-git.ts";
import { batchOf } from "./porting-input.ts";
import {
  type EnsureOptions,
  type PreviewAnswer,
  ensurePreview,
  keyOfBranch,
  keyOfTask,
  stopPreview,
} from "./preview-run.ts";

/** Under the ~3 minutes a lane may wait for it, preview build included: a preview the agent left at its HEAD is instant. */
export const SHOT_BUDGET_MS = 170_000;
/** Below this on the disk `.parity` is on, nothing is written: a full disk stops every other agent on the machine. */
const MIN_FREE_BYTES = 512 * 2 ** 20;
/** A footer or a whole page can be thousands of pixels tall: the picture stops here (CSS px). */
const MAX_CSS_HEIGHT = 2_400;
const QUALITY = 70;
export const SHOT_VIEWPORTS = ["mobile", "desktop"] as const;
type Vp = (typeof SHOT_VIEWPORTS)[number];

/**
 * Why a side has no picture, as a code: the UI says it in Portuguese (`cockpit/src/lib/card-words.ts`). `not-found` is
 * a picture too, of the whole page, and never presented as the component.
 */
export type ShotWhy =
  | "no-commit"
  | "no-branch"
  | "no-disk"
  | "no-room"
  | "no-preview"
  | "build-failed"
  | "timeout"
  | "page-failed"
  | "not-found"
  | "no-recording"
  | "not-in-recording"
  | "no-selector"
  | "did-not-open"
  | "error";

export interface ComponentShotTask {
  /** The dispatch the pictures belong to. */
  id: string;
  agent: string;
  component: string;
  attempt?: number;
  branch: string;
  /** The task's commit; null = it ended without one. */
  sha: string | null;
  /** What the agent named in its PARITY_RESULT (`component: {selector, page}`). */
  said?: { selector?: string; page?: string };
  /** Production's selector of it, from the plan. */
  prodSelector?: string | null;
  /** The pages the plan has it on: the first is where it is looked for when the agent named none. */
  pages: string[];
  /** The preview it is taken on; a task's own by default. The migration branch's stays up afterwards. */
  preview?: { key: string; kind: "task" | "branch" };
}

export interface ShotEvent {
  id: string;
  agent: string;
  component: string;
  attempt?: number;
  sha?: string;
  page?: string;
  viewport: Vp;
  side: "prod" | "cand";
  /** `component`: its own box. `page`: the whole page, because the component was not found there. */
  target?: "component" | "page";
  /** It only shows after a click (a side menu, the minicart): the picture is of it open. */
  open?: true;
  /** Production's side: the recording, or the capture's picture (served by the plan's door, not copied). */
  from?: "recording" | "capture";
  file?: string;
  why?: ShotWhy;
  /** The technical reason, for "Detalhes técnicos". */
  detail?: string;
}

/** One side of one viewport, as the browser part answers it. */
export type SideShot =
  | { jpeg: Buffer; target: "component" | "page"; detail?: string }
  | { why: ShotWhy; detail?: string };

export interface ShootInput {
  url: string;
  /** Tried in order on the new site: the agent's root, then production's selector. */
  selectors: string[];
  /** The component's name, for `parity locate`'s finder when no selector matches. */
  label: string;
  planDir: string;
  viewport: Vp;
}

export interface ShotDeps {
  repoDir: string;
  signal?: AbortSignal;
  /** Injected by tests. */
  ensure?: (dir: string, o: EnsureOptions) => Promise<PreviewAnswer>;
  shoot?: (browser: Browser | null, o: ShootInput) => Promise<SideShot>;
  shootOpen?: typeof shootOpening;
  browser?: () => Promise<Browser>;
  freeBytes?: (dir: string) => number;
  budgetMs?: number;
}

/**
 * The `component` a PARITY_RESULT names, when it is one; anything else is as if it named none. `//host/x` is another
 * site's address, not a path of this one.
 */
export function saidComponent(said: unknown): ComponentShotTask["said"] {
  const c = (said as { component?: unknown } | null)?.component;
  if (!c || typeof c !== "object") return undefined;
  const { selector, page } = c as Record<string, unknown>;
  const out = {
    ...(typeof selector === "string" && selector.trim()
      ? { selector: selector.trim().slice(0, 300) }
      : {}),
    ...(typeof page === "string" && /^\/(?![/\\])/.test(page) ? { page: page.slice(0, 300) } : {}),
  };
  return Object.keys(out).length ? out : undefined;
}

const freeOf = (dir: string) => {
  const s = statfsSync(dir);
  return Number(s.bavail) * Number(s.bsize);
};

const fileOf = (t: ComponentShotTask, side: string, vp: string) =>
  `c-${t.id.replace(/[^\w-]/g, "")}-${t.attempt ?? 1}-${side}-${vp}.jpg`;

/**
 * Photographs `t` and writes one event per side and viewport. Never throws: a picture that could not be taken is an
 * event with its reason.
 */
export async function recordComponentShots(
  dir: string,
  t: ComponentShotTask,
  deps: ShotDeps,
): Promise<ShotEvent[]> {
  const page = t.said?.page ?? t.pages[0] ?? "/";
  const base = {
    id: t.id,
    agent: t.agent,
    component: t.component,
    ...(t.attempt ? { attempt: t.attempt } : {}),
    ...(t.sha ? { sha: t.sha } : {}),
    page,
  };
  const out: ShotEvent[] = [];
  const put = (e: Omit<ShotEvent, keyof typeof base>) => {
    const ev = { ...base, ...e } as ShotEvent;
    out.push(ev);
    emitEvent(dir, "component-shot", ev as unknown as Record<string, unknown>);
  };
  const all = (side: "prod" | "cand", why: ShotWhy, detail?: string) => {
    for (const viewport of SHOT_VIEWPORTS)
      put({ viewport, side, why, ...(detail ? { detail } : {}) });
  };
  if (!t.sha) {
    all("cand", "no-commit");
    return out;
  }
  const sha = t.sha;
  const budget = AbortSignal.timeout(deps.budgetMs ?? SHOT_BUDGET_MS);
  const signal = deps.signal ? AbortSignal.any([deps.signal, budget]) : budget;
  let browser: Browser | null = null;
  try {
    if ((deps.freeBytes ?? freeOf)(dir) < MIN_FREE_BYTES) {
      all("cand", "no-disk");
      return out;
    }
    // The task's own preview at its commit: the running one when the agent served it there, else built now.
    const got = await (deps.ensure ?? ensurePreview)(dir, {
      ...(t.preview ?? { key: keyOfTask(t.branch), kind: "task" as const }),
      ...{ branch: t.branch, sha },
      ...{ repoDir: deps.repoDir, signal },
    }).catch((e: Error): PreviewAnswer => ({ refused: e.message }));
    if (!("url" in got)) {
      const detail = ("failed" in got ? got.failed : got.refused).slice(0, 600);
      all(
        "cand",
        budget.aborted
          ? "timeout"
          : "failed" in got
            ? "build-failed"
            : /no room/.test(got.refused)
              ? "no-room"
              : "no-preview",
        detail,
      );
      return out;
    }
    const shoot = deps.shoot ?? shootSide;
    browser = deps.shoot && !deps.browser ? null : await (deps.browser ?? launchBrowser)();
    const files = join(dir, "hub-shots");
    mkdirSync(files, { recursive: true });
    // Production has no bench route: a component photographed there is cut from a page the plan has it on.
    const prodPages = [...new Set([page, ...t.pages])];
    const golden = goldenDir(dir);
    const rec = golden ? loadGolden(golden) : null;
    const fromCapture = !golden && componentShot(dir, t.component) !== null;
    const selectors = [t.said?.selector, t.prodSelector].filter((s): s is string => !!s);
    // A row that is the thing that opens: at load it is an empty shell, or nowhere, so it is photographed open.
    const opening = golden
      ? loadPlan(dir)
          ?.components.find((c) => c.name === t.component)
          ?.opens?.find((o) => o.as !== "part")?.id
      : undefined;
    for (const viewport of SHOT_VIEWPORTS) {
      signal.throwIfAborted();
      const url = new URL(page, got.url).href;
      const recorded = opening && openingShot(dir, opening, viewport, "prod");
      const cand = await race(
        recorded && golden
          ? (deps.shootOpen ?? shootOpening)({
              ...{ dir, golden, cand: got.url, id: opening, viewport },
            })
          : shoot(browser, { url, selectors, label: t.component, planDir: dir, viewport }),
        signal,
      );
      const open = recorded ? { open: true as const } : {};
      if ("jpeg" in cand) {
        const file = fileOf(t, "cand", viewport);
        writeFileSync(join(files, file), cand.jpeg);
        put({
          viewport,
          side: "cand",
          ...open,
          target: cand.target,
          file: `hub-shots/${file}`,
          ...(cand.target === "page" ? { why: "not-found" as const } : {}),
          ...(cand.detail ? { detail: cand.detail } : {}),
        });
      } else
        put({
          viewport,
          side: "cand",
          ...open,
          why: cand.why,
          ...(cand.detail ? { detail: cand.detail } : {}),
        });
      // Production's side: from the recording, else the capture's picture, never live.
      if (recorded) {
        const file = fileOf(t, "prod", viewport);
        writeFileSync(join(files, file), pngToJpeg(recorded, viewport === "mobile" ? 3 : 1));
        put({
          ...{ viewport, side: "prod", ...open, from: "recording", target: "component" },
          file: `hub-shots/${file}`,
        });
      } else if (!rec)
        put({
          viewport,
          side: "prod",
          ...(fromCapture ? { from: "capture" as const } : { why: "no-recording" as const }),
        });
      else if ("error" in rec)
        put({ viewport, side: "prod", why: "no-recording", detail: rec.error.slice(0, 300) });
      else {
        const p = prodFromPages(rec.rec, prodPages, viewport, t.prodSelector);
        if ("jpeg" in p) {
          const file = fileOf(t, "prod", viewport);
          writeFileSync(join(files, file), p.jpeg);
          put({
            viewport,
            side: "prod",
            from: "recording",
            target: "component",
            file: `hub-shots/${file}`,
          });
        } else
          put({ viewport, side: "prod", why: p.why, ...(p.detail ? { detail: p.detail } : {}) });
      }
    }
  } catch (e) {
    // What is already written stays; the viewports not reached say why.
    const why: ShotWhy = budget.aborted ? "timeout" : "error";
    for (const viewport of SHOT_VIEWPORTS)
      if (!out.some((x) => x.viewport === viewport && x.side === "cand"))
        put({ viewport, side: "cand", why, detail: (e as Error).message?.slice(0, 300) });
  } finally {
    await browser?.close().catch(() => undefined);
  }
  return out;
}

function race<T>(p: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((ok, fail) => {
    const stop = () => fail(new Error("the picture took longer than its budget"));
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    p.then(ok, fail).finally(() => signal.removeEventListener("abort", stop));
  });
}

/** `prodFromRecording` on the first of `pages` that shows it; the last page's reason when none does. */
export function prodFromPages(
  rec: Parameters<typeof goldenPage>[0],
  pages: string[],
  viewport: Vp,
  selector?: string | null,
): ReturnType<typeof prodFromRecording> {
  let got: ReturnType<typeof prodFromRecording> = { why: "not-in-recording" };
  for (const at of pages) {
    got = prodFromRecording(rec, pathAndQuery(new URL(at, "http://x").href), viewport, selector);
    if ("jpeg" in got) break;
  }
  return got;
}

/** Production's component, cut from the recorded frame by its box (`goldenSection`), as a bounded JPEG. */
export function prodFromRecording(
  rec: Parameters<typeof goldenPage>[0],
  page: string,
  viewport: Vp,
  selector?: string | null,
): { jpeg: Buffer } | { why: ShotWhy; detail?: string } {
  if (!selector) return { why: "no-selector" };
  const g = goldenPage(rec, page, viewport);
  const probe = usableProbe(g);
  if (!g || !probe)
    return { why: "not-in-recording", detail: `no complete frame of ${page} at ${viewport}` };
  const tmp = mkdtempSync(join(tmpdir(), "parity-shot-"));
  try {
    const paths = { prod: join(tmp, "p.png"), prodRepeat: join(tmp, "r.png") };
    const cut = goldenSection(g, probe, selector, paths);
    if ("why" in cut) return { why: "not-in-recording", detail: cut.why };
    return { jpeg: pngToJpeg(readFileSync(paths.prod), probe.side.devicePixelRatio || 1) };
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** A PNG crop as a JPEG, its height bounded like the new site's pictures. */
export function pngToJpeg(buf: Buffer, dpr = 1): Buffer {
  const png = PNG.sync.read(buf);
  const h = Math.min(png.height, Math.round(MAX_CSS_HEIGHT * dpr));
  const data = png.data.subarray(0, png.width * h * 4);
  return jpeg.encode({ data, width: png.width, height: h }, QUALITY).data;
}

/**
 * The new site's side: the first selector that matches one visible element, else the element `parity locate` finds by
 * the component's name, else the whole page, said as such (`target: "page"`).
 */
export async function shootSide(browser: Browser | null, o: ShootInput): Promise<SideShot> {
  if (!browser) return { why: "error", detail: "no browser" };
  const ctx = await newContext(browser, { viewport: o.viewport });
  try {
    const page = await ctx.newPage();
    const res = await page
      .goto(o.url, { waitUntil: "load", timeout: 30_000 })
      .catch((e: Error) => e);
    if (res instanceof Error) return { why: "page-failed", detail: res.message.split("\n")[0] };
    if (res && res.status() >= 400) return { why: "page-failed", detail: `HTTP ${res.status()}` };
    await page.waitForLoadState("networkidle", { timeout: 5_000 }).catch(() => undefined);
    for (const sel of o.selectors) {
      const box = await boxOf(page, sel);
      if (box)
        return { jpeg: await clip(page, box), target: "component", detail: `matched \`${sel}\`` };
    }
    // `parity locate`'s finder: exactly one element carrying the name, never the first of several.
    const tree = await readBoxTree(page, "body", { maxNodes: 6_000, maxDepth: 30 }).catch(
      () => null,
    );
    if (tree?.found) {
      const hits = findByLabel(tree.nodes, o.label, resolveAliases(o.planDir).aliases);
      const only = hits.length === 1 ? hits[0] : undefined;
      if (only && only.rect.width > 0 && only.rect.height > 0) {
        // The tree's boxes are relative to <body>; the clip is in the document's coordinates.
        const at = await page.evaluate(() => {
          const r = document.body.getBoundingClientRect();
          return { x: r.left + window.scrollX, y: r.top + window.scrollY };
        });
        const { x, y, width, height } = only.rect;
        return {
          jpeg: await clip(page, { x: x + at.x, y: y + at.y, width, height }),
          target: "component",
          detail: `found by its name (${only.key})`,
        };
      }
    }
    const tried = o.selectors.length
      ? o.selectors.map((s) => `\`${s}\``).join(", ")
      : "no selector";
    return {
      jpeg: await clip(page, null),
      target: "page",
      detail: `${tried} matched nothing, and no single element carries the name "${o.label}"`,
    };
  } finally {
    await ctx.close().catch(() => undefined);
  }
}

/**
 * The new site's side of something that opens: the same trigger as production's, and the picture of what it showed.
 * The comparison it comes from is kept too, so the openings' screen says how this commit compares.
 */
async function shootOpening(o: {
  dir: string;
  golden: string;
  cand: string;
  id: string;
  viewport: Vp;
}): Promise<SideShot> {
  const report = await compareOpenStates({
    ...{ recordingDir: o.golden, cand: o.cand, ids: [o.id], viewports: [o.viewport] },
    shotDir: join(o.dir, "open-states", "cand"),
  });
  saveComparison(o.dir, report);
  const r = report.results[0];
  if (!r?.candShot)
    return { why: "did-not-open", detail: (r?.reason ?? report.nothing ?? "").slice(0, 300) };
  return {
    jpeg: pngToJpeg(readFileSync(r.candShot), o.viewport === "mobile" ? 3 : 1),
    target: "component",
    detail: `opened with "${r.candTrigger ?? ""}": ${r.verdict}`,
  };
}

type Box = { x: number; y: number; width: number; height: number };

/** The element's box in the document, when the selector matches it and it is drawn. */
async function boxOf(page: Page, selector: string): Promise<Box | null> {
  try {
    const loc = page.locator(selector).first();
    if (!(await loc.count())) return null;
    await loc.scrollIntoViewIfNeeded({ timeout: 3_000 }).catch(() => undefined);
    return await loc.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0
        ? {
            x: r.left + window.scrollX,
            y: r.top + window.scrollY,
            width: r.width,
            height: r.height,
          }
        : null;
    });
  } catch {
    return null;
  }
}

/** The box as a JPEG, or the page from its top; at most `MAX_CSS_HEIGHT` tall either way. */
async function clip(page: Page, box: Box | null): Promise<Buffer> {
  const full = await page.evaluate(() => ({
    w: document.documentElement.scrollWidth,
    h: document.documentElement.scrollHeight,
  }));
  const r = box ?? { x: 0, y: 0, width: page.viewportSize()?.width ?? full.w, height: full.h };
  const x = Math.max(0, r.x);
  const y = Math.max(0, r.y);
  return page.screenshot({
    type: "jpeg",
    quality: QUALITY,
    // One pixel per CSS pixel: a phone's 2.6× frame is several times the bytes and shows a person nothing more.
    scale: "css",
    fullPage: true,
    clip: {
      x,
      y,
      width: Math.max(1, Math.min(r.width, full.w - x)),
      height: Math.max(1, Math.min(r.height, MAX_CSS_HEIGHT, full.h - y)),
    },
  });
}

// ---- "Fotografar agora" -----------------------------------------------------------------------------

/** One hand-asked picture per component at a time, in this process. */
const asked = new Set<string>();

/**
 * The same picture, asked by a person for a component that landed before the hub took them: on the branch it is on
 * now (the open batch's when it landed there, else the migration's), at that branch's current commit. Answers at once;
 * the picture is taken in the background and its events say how it went.
 */
export function shootNow(
  dir: string,
  o: { repoDir: string; component: string; by: string },
  deps: Omit<ShotDeps, "repoDir"> = {},
): { id: string; done: Promise<unknown> } | { error: string; status: number } {
  const row = loadPlan(dir)?.components.find((c) => c.name === o.component);
  if (!row) return { error: `the plan has no component ${o.component}`, status: 404 };
  if (asked.has(o.component))
    return { error: "a picture of it is already being taken", status: 409 };
  const state = readJson<{ target?: { branch?: unknown } }>(join(dir, "migration.json"));
  const batch = batchOf(readEvents(dir));
  const branch = batch?.landed.includes(o.component)
    ? batch.branch
    : typeof state?.target?.branch === "string"
      ? state.target.branch
      : null;
  const pages =
    loadPlan(dir)
      ?.pages.filter((p) => p.components?.includes(o.component))
      .map((p) => p.path) ?? [];
  const id = `h-${randomUUID()}`;
  emitEvent(dir, "component-shot-start", {
    id,
    component: o.component,
    by: o.by,
    ...(branch ? { branch } : {}),
  });
  asked.add(o.component);
  const done = (async () => {
    const sha = branch
      ? await portingGit(o.repoDir)
          .remote(branch)
          .catch(() => null)
      : null;
    const t: ComponentShotTask = {
      ...{ id, agent: "hub", component: o.component, branch: branch ?? "", sha },
      ...{ prodSelector: row.selector, pages },
      ...(branch && batch?.branch === branch
        ? {}
        : branch
          ? { preview: { key: keyOfBranch(branch), kind: "branch" as const } }
          : {}),
    };
    if (!sha) {
      for (const viewport of SHOT_VIEWPORTS)
        emitEvent(dir, "component-shot", {
          ...{ id, agent: "hub", component: o.component, viewport, side: "cand", why: "no-branch" },
          detail: branch
            ? `${branch} cannot be read on the remote`
            : "no migration branch is recorded",
        });
      return;
    }
    await recordComponentShots(dir, t, { repoDir: o.repoDir, ...deps });
    // The batch's task-like preview goes with its picture; the migration branch's stays for the pages.
    if (!t.preview) await stopPreview(dir, keyOfTask(t.branch)).catch(() => false);
  })()
    .catch(() => undefined)
    .finally(() => asked.delete(o.component));
  return { id, done };
}
