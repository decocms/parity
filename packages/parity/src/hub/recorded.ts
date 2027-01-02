/**
 * What the recording of the current store holds so far, for a person to look at while it runs (about an hour on a
 * store of 42 pages) and after: each page's picture, in the order they arrived, and the sections the plan found on it.
 *
 * Read from file names alone. While it runs, `parity run --record` writes each page's production picture into its
 * own output (`visual-<path>-<viewport>-prod.png`, `run.ts`'s visual pass) long before its `context.json` exists;
 * once installed, the recording keeps those names behind a counter (`NNNN-visual-…`, `saveCheckContext`). So no
 * capture JSON is parsed to list pages, and a listing is a `readdir` and a `stat` per picture, off the event loop.
 *
 * Pictures are served small (`png-scale.ts`): a thumbnail is the top of the page, the page itself comes in bands
 * the browser asks for as they scroll into view. Each is made once and kept beside the captures, under a folder of
 * the recording it came from; the folders of older recordings are dropped. One is made at a time: a screen of 42
 * thumbnails asks for them all at once, and the hub runs the recording's browsers meanwhile.
 *
 * Nothing a request says is used as a path: a page, a viewport or a section is looked up in what the listing or the
 * plan holds, and only the file found there is read.
 */
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, rm, stat, writeFile } from "node:fs/promises";
import { join, relative, resolve, sep } from "node:path";
import { pngHead, scaledJpegs, scaledSize } from "../engine/png-scale.ts";
import { normPath } from "../migrate/coverage.ts";
import { type MigrationPlan, key, loadPlan } from "../migrate/plan.ts";
import { readProdVaries } from "../migrate/prod-varies.ts";
import { CONTEXT_FILE } from "../storage/capture-store.ts";
import type { MigratedComponent } from "../types/migrate.ts";
import { readJson } from "./data.ts";
import { recordablePages } from "./golden-step.ts";
import type { Json } from "./page-loop-record.ts";
import { captureOut } from "./plan-step.ts";

const VIEWPORTS = ["desktop", "mobile"] as const;
type Vp = (typeof VIEWPORTS)[number];
/** `run.ts`'s visual pass, production's side; an installed recording puts `NNNN-` before it. */
const SHOT = /^(?:\d{4}-)?visual-(.+)-(desktop|mobile)-prod\.png$/;
/** The file name `run.ts` gives a path's picture. */
const safeOf = (path: string) => path.replace(/[/?&=]+/g, "_") || "_root";

/** Sizes, in pixels of the smaller picture. A band is what one request carries of a page. */
export const SIZES = {
  thumb: { desktop: { width: 320, rows: 200 }, mobile: { width: 160, rows: 340 } },
  page: { desktop: { width: 720, rows: 14_400 }, mobile: { width: 390, rows: 14_400 } },
  /** One band: a section taller than that is shown by its top. */
  section: { width: 720, rows: 1_200 },
  band: 1_200,
  quality: 72,
} as const;

export interface RecordedPage {
  path: string;
  kind?: string;
  viewports: Vp[];
  /** When its first picture was written: the order they arrived in. */
  at: string;
}
export interface RecordedView {
  /** `recording`: being recorded now (or a try that stopped left its pictures); `installed`: the recording in use. */
  state: "recording" | "installed" | "none";
  recordedAt: string | null;
  /** The pages the recording is asked for: the plan's, in scope. 0 = no plan yet. */
  total: number;
  pages: RecordedPage[];
  /** Pages of the plan not recorded yet, in the plan's order. */
  waiting: Array<{ path: string; kind?: string }>;
  /** What the store has against itself. Absent = not measured, or no recording in use: nothing is set aside then. */
  noise?: StoreNoise;
}
/** The recording's two loads of production, compared (`prod-varies.json`): what does not cost the new site points. */
export interface StoreNoise {
  /** Page × device views compared, and how many were equal. */
  compared: number;
  steady: number;
  /** Views where production's own picture changes: a few regions set aside, or too much of it (`unsteady`). */
  moves: Array<{ page: string; viewport: string; regions: number; unsteady: boolean }>;
  /** Views that could not be compared: every difference on them counts. */
  unchecked: Array<{ page: string; viewport: string }>;
  /** What the other checks find on production itself, once each. Absent = measured before they were. */
  findings?: Array<{ what: string; pages: string[] }>;
}

function noiseOf(dir: string): StoreNoise | undefined {
  const v = readProdVaries(join(dir, "golden"));
  if (!v) return undefined;
  const view = (p: { page: string; viewport: string }) => ({ page: p.page, viewport: p.viewport });
  const unchecked = v.pages.filter((p) => p.state === "unchecked");
  const by = new Map<string, { what: string; pages: string[] }>();
  for (const f of v.findings ?? []) {
    const k = `${f.check} ${f.id}`;
    // A console error's summary lists its pages; the error itself is the first line of its details.
    const what = f.check === "console-errors-baseline" ? f.details?.split("\n")[0] : undefined;
    const held = by.get(k) ?? { what: (what || f.summary).slice(0, 240), pages: [] };
    if (!held.pages.includes(f.page)) held.pages.push(f.page);
    by.set(k, held);
  }
  return {
    compared: v.pages.length - unchecked.length,
    steady: v.pages.filter((p) => p.state === "steady").length,
    moves: v.pages
      .filter((p) => p.state === "varies" || p.state === "unsteady")
      .map((p) => ({ ...view(p), regions: p.regions.length, unsteady: p.state === "unsteady" })),
    unchecked: unchecked.map(view),
    ...(v.findings ? { findings: [...by.values()] } : {}),
  };
}

type Source = { state: "recording" | "installed"; folder: string | null };

/** The pictures of a recording still in its scratch folder. One run per recording; by its id, a time, should a try have left another. */
async function scratchShots(scratch: string): Promise<string | null> {
  const runs = join(scratch, "output", "runs");
  const last = (await readdir(runs).catch(() => [] as string[])).sort().at(-1);
  return last ? join(runs, last, "screenshots") : null;
}

/** Where the pictures are now. The recording in progress wins: `golden-step.ts` starts one only with none held. */
async function sourceOf(dir: string): Promise<Source | null> {
  const scratch = join(captureOut(dir), "golden.recording");
  if (existsSync(scratch)) return { state: "recording", folder: await scratchShots(scratch) };
  if (existsSync(join(dir, "golden", CONTEXT_FILE)))
    return { state: "installed", folder: join(dir, "golden", "files") };
  return null;
}

type Shot = { path: string; vp: Vp; file: string; mtimeMs: number; size: number };

async function shotsOf(src: Source | null, plan: MigrationPlan | null): Promise<Shot[]> {
  if (!src?.folder) return [];
  const bySafe = new Map<string, string>();
  for (const p of plan?.pages ?? [])
    if (!bySafe.has(safeOf(p.path))) bySafe.set(safeOf(p.path), p.path);
  const names = await readdir(src.folder).catch(() => [] as string[]);
  const found = names.flatMap((n) => {
    const m = SHOT.exec(n);
    const path = m && bySafe.get(m[1] as string);
    return m && path ? [{ n, path, vp: m[2] as Vp }] : [];
  });
  const folder = src.folder;
  const read = await Promise.all(
    found.map(async (f) => {
      const s = await stat(join(folder, f.n)).catch(() => null);
      // An empty file is one the browser has not written yet.
      return s?.size
        ? [{ path: f.path, vp: f.vp, file: join(folder, f.n), mtimeMs: s.mtimeMs, size: s.size }]
        : [];
    }),
  );
  return read.flat();
}

export async function recordedView(dir: string): Promise<RecordedView> {
  const plan = loadPlan(dir);
  const src = await sourceOf(dir);
  const shots = await shotsOf(src, plan);
  const kind = new Map((plan?.pages ?? []).map((p) => [p.path, p.kind]));
  const asked = plan ? recordablePages(dir, plan) : [];
  const by = new Map<string, { vps: Set<Vp>; at: number }>();
  for (const s of shots) {
    const p = by.get(s.path) ?? { vps: new Set<Vp>(), at: s.mtimeMs };
    p.vps.add(s.vp);
    p.at = Math.min(p.at, s.mtimeMs);
    by.set(s.path, p);
  }
  const pages = [...by]
    .sort((a, b) => a[1].at - b[1].at || a[0].localeCompare(b[0]))
    .map(([path, p]) => ({
      path,
      ...(kind.get(path) ? { kind: kind.get(path) } : {}),
      viewports: VIEWPORTS.filter((v) => p.vps.has(v)),
      at: new Date(p.at).toISOString(),
    }));
  const held = new Set(pages.map((p) => normPath(p.path)));
  const state = readJson<Json>(join(dir, "migration.json"));
  const noise = src?.state === "installed" ? noiseOf(dir) : undefined;
  return {
    ...(noise ? { noise } : {}),
    state: src?.state ?? "none",
    recordedAt: src?.state === "installed" ? (state?.golden?.recordedAt ?? null) : null,
    total: asked.length,
    pages,
    waiting: asked
      .filter((p) => !held.has(normPath(p)))
      .map((path) => ({ path, ...(kind.get(path) ? { kind: kind.get(path) } : {}) })),
  };
}

/**
 * The pictures a recording made beside the one in use already has, of one per page and device: one device goes over
 * every page before the other starts, so a count of pages would say all of them halfway. Null: none is being made.
 */
export async function recordingAgainShots(
  dir: string,
): Promise<{ done: number; total: number } | null> {
  const scratch = join(captureOut(dir), "golden.again");
  const plan = loadPlan(dir);
  if (!plan || !existsSync(scratch)) return null;
  const shots = await shotsOf({ state: "recording", folder: await scratchShots(scratch) }, plan);
  const asked = new Set(recordablePages(dir, plan).map(normPath));
  return {
    done: shots.filter((s) => asked.has(normPath(s.path))).length,
    total: asked.size * VIEWPORTS.length,
  };
}

// --- one page: its pictures and its sections ------------------------------------------------------------------------

type Capture = {
  at: string;
  entry: Pick<MigratedComponent, "selector" | "role" | "screenshotPath" | "synthetic">;
};
/** The captures' section entries, by their files' times: a manifest holds each section's HTML, so it is read once. */
let captures: { stamp: string; list: Capture[] } | null = null;

async function capturesOf(dir: string): Promise<Capture[]> {
  const runs = captureOut(dir);
  const at = (await readdir(runs).catch(() => [] as string[])).map((d) => join(runs, d));
  const files = (
    await Promise.all(
      at.map(async (d) => {
        const s = await stat(join(d, "manifest.json")).catch(() => null);
        return s?.isFile() ? [{ d, stamp: `${d}:${s.mtimeMs}:${s.size}` }] : [];
      }),
    )
  ).flat();
  const stamp = files.map((f) => f.stamp).join("|");
  if (captures?.stamp === stamp) return captures.list;
  const list: Capture[] = [];
  for (const f of files) {
    try {
      const b = JSON.parse(await readFile(join(f.d, "manifest.json"), "utf8")) as {
        components?: MigratedComponent[];
      };
      for (const c of b.components ?? [])
        if (!c.synthetic && c.screenshotPath)
          list.push({
            at: f.d,
            entry: { selector: c.selector, role: c.role, screenshotPath: c.screenshotPath },
          });
    } catch {
      // A manifest being written is read on the next open.
    }
  }
  captures = { stamp, list };
  return list;
}

/** A section's picture in the capture: by its selector, else by its name, as the porter's brief finds it. Inside it. */
function captureFile(caps: Capture[], row: MigrationPlan["components"][number]): string | null {
  const names = [row.name, (row as { liveName?: string }).liveName ?? row.name].map(key);
  const hit =
    caps.find((c) => row.selector && c.entry.selector === row.selector) ??
    caps.find((c) => names.includes(key(c.entry.role ?? "")));
  if (!hit?.entry.screenshotPath) return null;
  const file = resolve(hit.at, hit.entry.screenshotPath);
  return file.startsWith(resolve(hit.at) + sep) ? file : null;
}

export interface RecordedSection {
  name: string;
  role: string;
  scope: "global" | "page" | null;
  /** How many of the plan's pages hold it; a global one is on all of them. */
  pages: number;
  shot: boolean;
}
export interface RecordedPageView {
  path: string;
  kind?: string;
  /** Per viewport recorded: how many bands the page is served in, and its height in them. */
  viewports: Partial<Record<Vp, { bands: number; width: number; height: number }>>;
  /** A header (and menu) first, a footer last, the page's own between them in the order the capture listed them. */
  sections: RecordedSection[];
  /** Pages in the plan. */
  planned: number;
  /** The plan read this page's sections (a plan written before it did reads "unknown", not "none"). */
  known: boolean;
}

/** Where a section of every page sits: a header and its menu above the page's own, a footer below, the rest before it. */
const ROLE_ORDER = (c: { role: string }) =>
  /^(header|nav|menu)/.test(c.role) ? 0 : /^footer/.test(c.role) ? 2 : 1;

export async function recordedPage(dir: string, path: string): Promise<RecordedPageView | null> {
  const plan = loadPlan(dir);
  const page = plan?.pages.find((p) => normPath(p.path) === normPath(path));
  if (!plan || !page) return null;
  const shots = (await shotsOf(await sourceOf(dir), plan)).filter((s) => s.path === page.path);
  const viewports: RecordedPageView["viewports"] = {};
  for (const s of shots) {
    const head = await pngHead(s.file);
    if (!head?.bpp) continue;
    const size = scaledSize(head, SIZES.page[s.vp].width, SIZES.page[s.vp].rows);
    viewports[s.vp] = {
      bands: Math.ceil(size.height / SIZES.band),
      width: size.width,
      height: size.height,
    };
  }
  const caps = await capturesOf(dir);
  const rows = new Map(plan.components.map((c) => [c.name, c]));
  const own = (page.components ?? []).flatMap((n) => {
    const c = rows.get(n);
    return c && c.scope !== "global" ? [c] : [];
  });
  const globals = plan.components.filter(
    (c) => c.scope === "global" && (c as { status?: string }).status !== "skipped",
  );
  const sections = [
    ...globals.filter((c) => ROLE_ORDER(c) === 0),
    ...own,
    ...globals.filter((c) => ROLE_ORDER(c) > 0).sort((a, b) => ROLE_ORDER(a) - ROLE_ORDER(b)),
  ];
  return {
    path: page.path,
    ...(page.kind ? { kind: page.kind } : {}),
    viewports,
    sections: sections.map((c) => ({
      name: c.name,
      role: c.role,
      scope: c.scope,
      pages:
        c.scope === "global"
          ? plan.pages.length
          : plan.pages.filter((p) => p.components?.includes(c.name)).length,
      shot: captureFile(caps, c) !== null,
    })),
    planned: plan.pages.length,
    known: Array.isArray(page.components),
  };
}

// --- the pictures ----------------------------------------------------------------------------------------------------

/** One at a time, and one make per picture however many ask for it together. */
let queue: Promise<unknown> = Promise.resolve();
const making = new Map<string, Promise<Buffer[] | null>>();

async function made(
  dir: string,
  kind: "page" | "section",
  source: string,
  file: string,
  o: { width: number; rows: number },
): Promise<Buffer[] | null> {
  const s = await stat(file).catch(() => null);
  if (!s?.size) return null;
  const root = join(captureOut(dir), "recorded-view");
  const folder = join(
    root,
    `${kind}-${createHash("sha1").update(source).digest("hex").slice(0, 12)}`,
  );
  const name = createHash("sha1")
    .update(`${relative(source, file)}:${s.mtimeMs}:${s.size}:${o.width}:${o.rows}`)
    .digest("hex");
  const at = join(folder, name);
  const kept = await readFile(`${at}.json`, "utf8").then(
    (t) => JSON.parse(t) as number,
    () => null,
  );
  if (typeof kept === "number")
    return Promise.all(Array.from({ length: kept }, (_, i) => readFile(`${at}-${i}.jpg`))).catch(
      () => null,
    );
  const inFlight = making.get(at);
  if (inFlight) return inFlight;
  const work = queue.then(async () => {
    const bands = await scaledJpegs(file, {
      width: o.width,
      maxRows: o.rows,
      band: SIZES.band,
      quality: SIZES.quality,
    });
    // Only the pictures of the recording (or capture) in use are kept: a newer one drops the older one's.
    for (const other of await readdir(root).catch(() => [] as string[]))
      if (other.startsWith(`${kind}-`) && join(root, other) !== folder)
        await rm(join(root, other), { recursive: true, force: true });
    await mkdir(folder, { recursive: true });
    await Promise.all(bands.map((b, i) => writeFile(`${at}-${i}.jpg`, b)));
    await writeFile(`${at}.json`, String(bands.length));
    return bands;
  });
  // A picture that cannot be made (still being written, cut short) is not kept, and does not stop the next one.
  queue = work.catch(() => undefined);
  const job = work.catch(() => null).finally(() => making.delete(at));
  making.set(at, job);
  return job;
}

/** A page's picture: `part` "thumb", or the index of a band of the page. Null = none to give. */
export async function recordedShot(
  dir: string,
  path: string,
  vp: string,
  part: string,
): Promise<Buffer | null> {
  if (!VIEWPORTS.includes(vp as Vp)) return null;
  const plan = loadPlan(dir);
  const src = await sourceOf(dir);
  const shot = (await shotsOf(src, plan)).find(
    (s) => normPath(s.path) === normPath(path) && s.vp === vp,
  );
  if (!shot || !src?.folder) return null;
  const size = part === "thumb" ? SIZES.thumb[shot.vp] : SIZES.page[shot.vp];
  const i = part === "thumb" ? 0 : Number(part);
  if (!Number.isInteger(i) || i < 0) return null;
  return (
    (await made(dir, "page", src.folder, shot.file, { width: size.width, rows: size.rows }))?.[i] ??
    null
  );
}

/** A section's picture from the capture, by its name in the plan. */
export async function recordedSectionShot(dir: string, name: string): Promise<Buffer | null> {
  const row = loadPlan(dir)?.components.find((c) => c.name === name);
  const file = row && captureFile(await capturesOf(dir), row);
  if (!file) return null;
  const bands = await made(dir, "section", captureOut(dir), file, SIZES.section);
  return bands?.[0] ?? null;
}
