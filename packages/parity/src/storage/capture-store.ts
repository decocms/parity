import { createHash } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { gunzipSync } from "node:zlib";
import { z } from "zod";
import type { CheckContext } from "../checks/index.ts";
import type { CaptureResult } from "../commands/heatmap.ts";
import type { RecordedCaptureRules } from "../engine/capture-options.ts";
import type { ProdVaries } from "../migrate/prod-varies.ts";
import {
  ConsentEntrySchema,
  ExpectedDivergence,
  FlowCapture,
  PageCapture,
  ParityIgnore,
  ParityRc,
  Severity,
  type StepCapture,
  Viewport,
} from "../types/schema.ts";
import {
  type HtmlField,
  PACKED_FIELDS,
  type PackedField,
  lazyField,
  packFields,
  isPacked,
  packedField,
  withoutPacked,
} from "./packed-html.ts";

/**
 * A recorded, replayable copy of exactly what `runAllChecks` was handed: the
 * four capture arrays WITH html, the resolved rc, the visual pass's probes, and
 * every file they point at. `report.json` cannot stand in for it — it strips
 * html, omits the visual-pass captures and the prod `-repeat.png` noise floor.
 *
 * Layout under `dir`:
 *   context.json   RecordedContext, without the documents (they were inline until version 2)
 *   files/*.gz     each page's rendered and server HTML and its box tree, read when a check asks for it
 *   fetch.json     what the live-fetching checks saw (see `recordFetch`), written after the checks
 *   fetch/*.gz     the body of each of those answers, when it is large
 *   files/NNNN-*   every referenced screenshot / probe image, paths in context.json relative to dir
 *
 * It holds full page HTML and screenshots of the captured sites. Never commit one.
 */
const FORMAT_VERSION = 1;
/**
 * 2: a page's documents and box tree, and a large answer in the fetch log, are gzip files beside the JSON (`packed`),
 * not values in it. Inline, a large store's 42 pages were more text than one string may hold. An older parity refuses
 * 2 by its number, which it must: it would read pages with no HTML and judge them. This one reads both.
 */
const PACKED_VERSION = 2;
const FormatVersion = z.union([z.literal(FORMAT_VERSION), z.literal(PACKED_VERSION)]);

// --- schemas for types that only existed as interfaces ----------------------------------------
// Each is paired with a two-way assignability assertion below, so adding a field to the
// interface (or to the schema) without the other fails `tsc` instead of silently dropping data
// on the save → load trip.

const Rect = z.object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() });

const HorizontalOverflowSchema = z.object({
  px: z.number(),
  clientWidth: z.number(),
  widest: z.object({ selector: z.string(), overflowPx: z.number(), rect: Rect }).nullable(),
});

const HeatmapSideSchema = z.object({
  selector: z.string().nullable(),
  matches: z.number().nullable(),
  rect: Rect.nullable(),
  screenshot: z.string().nullable(),
  imageHosts: z.array(z.string()),
  devicePixelRatio: z.number(),
  fontsStatus: z.string(),
  horizontalOverflow: HorizontalOverflowSchema.nullable().optional(),
  error: z.string().optional(),
});

const BoxNodeSchema = z.object({
  key: z.string(),
  tag: z.string(),
  depth: z.number(),
  label: z.string().nullable(),
  rect: Rect,
  styles: z.record(z.string(), z.string()),
  text: z.string().nullable(),
});

const BoxTreeSchema = z.union([
  z.object({ found: z.literal(true), nodes: z.array(BoxNodeSchema), truncated: z.boolean() }),
  z.object({ found: z.literal(false), error: z.string() }),
]);

const CaptureResultSchema = z.object({
  side: HeatmapSideSchema,
  repeatScreenshot: z.string().nullable(),
  repeatError: z.string().optional(),
  boxTree: BoxTreeSchema.optional(),
});

type Assert<_T extends true> = never;
type Same<A, B> = [A] extends [B] ? ([B] extends [A] ? true : false) : false;
type _CaptureResultInSync = Assert<Same<z.infer<typeof CaptureResultSchema>, CaptureResult>>;

const MissingFile = z.object({
  /** Where the file would live under the recording dir — nothing is there. */
  path: z.string(),
  /** The path the run knew it by. */
  original: z.string(),
});

/** `migrate/prod-varies.ts`'s file as a recording keeps it; what the gate reads is checked, the rest kept as is. */
const ProdVariesSchema = z
  .object({
    version: z.literal(1),
    pages: z.array(
      z
        .object({
          key: z.string(),
          state: z.enum(["steady", "varies", "unsteady", "unchecked"]),
          regions: z.array(
            z
              .object({ x: z.number(), y: z.number(), width: z.number(), height: z.number() })
              .passthrough(),
          ),
        })
        .passthrough(),
    ),
    findings: z
      .array(
        z.object({
          check: z.string(),
          id: z.string(),
          page: z.string(),
          severity: Severity,
          summary: z.string(),
          details: z.string().optional(),
          kind: z.enum(["both", "differs"]),
        }),
      )
      .optional(),
  })
  .passthrough();

const RecordedContext = z.object({
  formatVersion: FormatVersion,
  /** Where each packed value is: `prodPages.3.html`, `visualProbes.7.boxTree` → a file under the recording. */
  packed: z.record(z.string(), z.string()).optional(),
  recordedAt: z.string(),
  parityVersion: z.string().optional(),
  prodUrl: z.string(),
  candUrl: z.string(),
  prodPages: z.array(PageCapture),
  candPages: z.array(PageCapture),
  prodFlows: z.array(FlowCapture),
  candFlows: z.array(FlowCapture),
  rc: ParityRc,
  ignore: ParityIgnore,
  viewports: z.array(Viewport),
  candIsProduction: z.boolean().optional(),
  /** The contract kept the source's rendering: without it a replay reports what the run failed. */
  keepRendering: z.boolean().optional(),
  /** `--different-product`: without it a replay compares the values the run did not. */
  differentProduct: z.union([z.boolean(), z.array(z.string())]).optional(),
  /** The plan decisions the checks read: without them a replay counts the sections the run left out. */
  decisions: z.array(ExpectedDivergence).optional(),
  /** Without them a replay counts the sitemap addresses the run left waiting. */
  waitingPaths: z.record(z.string(), z.string()).optional(),
  /** Capabilities that were off: without them a replay would judge what the run left out. */
  capabilitiesOff: z
    .record(z.string(), z.object({ reason: z.string(), source: z.enum(["file", "default"]) }))
    .optional(),
  /**
   * The checks this run executed (`--only`/`--skip`). ABSENT means all of them ran. fetch.json
   * only holds the fetches of these, so a replay of a wider set would hit UnrecordedFetchError and
   * read as a regression; replay needs this to know what it may run.
   */
  checkNames: z.array(z.string()).optional(),
  /**
   * The platform detected on prod's home. Not derivable from `rc`, and `selectorsFor` reads the
   * learned-selectors library by it, so a `--golden` run (which never loads prod) needs it for the
   * cand flows. ABSENT on older recordings: the consumer re-detects from the recorded home html.
   */
  platform: z.string().optional(),
  /**
   * Ordered `[key, probe]` entries. ABSENT is not `[]`: the visual check reads an undefined map as
   * "pass not asked" (skipped) and an empty one as "asked, got nothing" (inconclusive).
   */
  visualProbes: z.array(z.tuple([z.string(), CaptureResultSchema])).optional(),
  /**
   * A `run --golden`'s reading of production's own variation (#908), as it set findings aside with it: null when the
   * golden was never measured (every page `unchecked`, nothing set aside). ABSENT: the run read no golden. Without it
   * a replay counts the findings the run set aside. Its regions are in the px of the golden's frames, which are the
   * prod frames this recording copied.
   */
  prodVaries: ProdVariesSchema.nullable().optional(),
  /**
   * The capture rules in force when it was recorded (#1242, `RecordedCaptureRules`). ABSENT: all off, as on
   * every recording made before them. A `--golden` comparison takes them (`captureRules`).
   */
  captureOptions: z
    .object({
      blockWrites: z.boolean().optional(),
      keepConsent: z.boolean().optional(),
      blockTags: z.boolean().optional(),
      consent: ConsentEntrySchema.optional(),
    })
    .optional(),
  /** Referenced files that did not exist at save time. Replay must say so, not render a pass. */
  missingFiles: z.array(MissingFile),
  /** HAR / trace / video paths dropped on purpose (not copied); counts so their absence is explicit. */
  omittedArtifacts: z.object({ har: z.number(), trace: z.number(), video: z.number() }),
});
type RecordedContext = z.infer<typeof RecordedContext>;

export interface RecordMeta {
  prodUrl: string;
  candUrl: string;
  parityVersion?: string;
  /** Checks the run executed; omit when all of them did. */
  checkNames?: string[];
  /** Platform detected on prod's home; see RecordedContext. */
  platform?: string;
  /** See RecordedContext: undefined = no golden; null = a golden never measured. */
  prodVaries?: ProdVaries | null;
  /** See RecordedContext. */
  captureOptions?: RecordedCaptureRules;
}

export const CONTEXT_FILE = "context.json";
const FETCH_FILE = "fetch.json";

/** The capture rules of the recording in `dir`, for a command that reads nothing else of it. */
export function recordingRules(dir: string): RecordedCaptureRules | undefined {
  try {
    return JSON.parse(readFileSync(join(dir, CONTEXT_FILE), "utf8")).captureOptions;
  } catch {
    return undefined;
  }
}

/** Throws unless `dir` is absent or empty: a recording is never merged into or overwritten. */
export function assertRecordDirFree(dir: string): void {
  if (!existsSync(dir)) return;
  const entries = readdirSync(dir);
  if (entries.length === 0) return;
  throw new Error(
    entries.includes(CONTEXT_FILE)
      ? `${dir} already holds a recording (${CONTEXT_FILE}); choose a new directory or empty this one`
      : `${dir} is not empty; --record needs an empty (or new) directory`,
  );
}

// --- save ---------------------------------------------------------------------------------------

/** A hard link, or false where the disk has none (a FAT drive, some network mounts): the caller copies. */
const linked = (from: string, to: string) => {
  try {
    linkSync(from, to);
    return true;
  } catch {
    return false;
  }
};

export function saveCheckContext(dir: string, ctx: CheckContext, meta: RecordMeta): void {
  assertRecordDirFree(dir);
  mkdirSync(join(dir, "files"), { recursive: true });

  const copied = new Map<string, string>();
  const images = new Map<string, string>();
  const missing: z.infer<typeof MissingFile>[] = [];
  const omitted = { har: 0, trace: 0, video: 0 };
  let n = 0;
  // One destination per source path: a page screenshot is also its visualProbes key, and every
  // reference to it has to land on the same relative string.
  const rel = (p: string, expectedAbsent = false): string => {
    if (p === "") return ""; // flow-error steps carry "" — it means "no screenshot", keep it
    const hit = copied.get(p);
    if (hit !== undefined) return hit;
    // Counter prefix: two different dirs can hold the same basename.
    const dest = `files/${String(++n).padStart(4, "0")}-${basename(p)}`;
    if (existsSync(p)) {
      // Byte-equal images (a page unchanged between two passes, a flow's step on a listed page) are one file on disk,
      // under every name: each source keeps its own path, so no `visualProbes` key merges with another's.
      const sha = createHash("sha256").update(readFileSync(p)).digest("hex");
      const same = images.get(sha);
      if (!same || !linked(join(dir, same), join(dir, dest))) copyFileSync(p, join(dir, dest));
      if (!same) images.set(sha, dest);
    } else if (!expectedAbsent) missing.push({ path: dest, original: p });
    copied.set(p, dest);
    return dest;
  };
  const relOpt = (p: string | null | undefined) => (p == null ? p : rel(p));

  const packedFiles: Record<string, string> = {};
  // By content: the repeat of a page, and a flow's page that is also in the page list, are written once.
  const written = new Map<string, string>();
  /** Writes what `c` holds packed. Returns what it does not: an empty document means "not read", and stays so. */
  const putPacked = (c: object, at: string) => {
    const empty: Record<string, unknown> = {};
    for (const f of PACKED_FIELDS) {
      const gz = packedField(c, f);
      if (!gz) {
        if (f in c) empty[f] = (c as Record<string, unknown>)[f];
        continue;
      }
      const sha = createHash("sha256").update(gz).digest("hex");
      let dest = written.get(sha);
      if (!dest) {
        dest = `files/${String(++n).padStart(4, "0")}-${f}.gz`;
        writeFileSync(join(dir, dest), gz);
        written.set(sha, dest);
      }
      packedFiles[`${at}.${f}`] = dest;
    }
    return empty;
  };
  const page = (c: PageCapture, at: string): PageCapture => {
    const empty = putPacked(c, at);
    const { harPath, tracePath, ...rest } = withoutPacked(c);
    if (harPath) omitted.har++;
    if (tracePath) omitted.trace++;
    // The extra-vitals pass captures with `skipScreenshot`, so its path names a file that was never
    // written: that is not a lost artifact, and listing it would make every recording read as
    // having missing files.
    return { ...rest, ...empty, screenshotPath: rel(c.screenshotPath, c.pass === "extra") };
  };
  // `detail` (z.record(unknown)) is copied as-is. Checked every writer under src/engine/flows/
  // (simple, cart-interactions, purchase-journey, spa-navigation, checkout, sweep-probe) and
  // src/commands/sweep.ts: values are counts, modes, URLs, titles, selectors, console text and
  // verdict strings, none a filesystem path. A new writer that stores a path there must be
  // rewritten here, or the recording keeps a dangling absolute path.
  const step = (s: StepCapture): StepCapture => {
    const { tracePath, screenshotBeforePath, ...rest } = s;
    if (tracePath) omitted.trace++;
    return {
      ...rest,
      screenshotPath: rel(s.screenshotPath),
      ...(screenshotBeforePath !== undefined
        ? { screenshotBeforePath: rel(screenshotBeforePath) }
        : {}),
    };
  };
  const flow = (f: FlowCapture, at: string): FlowCapture => {
    const { videoPaths, ...rest } = f;
    omitted.video += videoPaths?.length ?? 0;
    return {
      ...rest,
      pages: f.pages.map((p, i) => page(p, `${at}.pages.${i}`)),
      ...(f.steps ? { steps: f.steps.map(step) } : {}),
    };
  };

  // `pin` is the only rc field that can hold a secret: the file form of --prod-cookie
  // name=value / --prod-header "Name: value", and those values are often bypass tokens. No check
  // reads it (only run.ts, to build the pin), so it is dropped whole rather than redacted.
  const { pin: _pin, ...rc } = ctx.rc;

  const recorded: RecordedContext = {
    formatVersion: PACKED_VERSION,
    packed: packedFiles,
    recordedAt: new Date().toISOString(),
    ...(meta.parityVersion ? { parityVersion: meta.parityVersion } : {}),
    prodUrl: meta.prodUrl,
    candUrl: meta.candUrl,
    ...(meta.checkNames ? { checkNames: meta.checkNames } : {}),
    ...(meta.platform ? { platform: meta.platform } : {}),
    // An interface has no index signature for passthrough; `RecordedContext.parse` below checks it all the same.
    ...(meta.prodVaries !== undefined
      ? { prodVaries: meta.prodVaries as RecordedContext["prodVaries"] }
      : {}),
    ...(meta.captureOptions ? { captureOptions: meta.captureOptions } : {}),
    prodPages: ctx.prodPages.map((p, i) => page(p, `prodPages.${i}`)),
    candPages: ctx.candPages.map((p, i) => page(p, `candPages.${i}`)),
    prodFlows: ctx.prodFlows.map((f, i) => flow(f, `prodFlows.${i}`)),
    candFlows: ctx.candFlows.map((f, i) => flow(f, `candFlows.${i}`)),
    rc,
    ignore: ctx.ignore,
    viewports: ctx.viewports,
    ...(ctx.candIsProduction !== undefined ? { candIsProduction: ctx.candIsProduction } : {}),
    ...(ctx.keepRendering ? { keepRendering: true } : {}),
    ...(ctx.differentProduct !== undefined ? { differentProduct: ctx.differentProduct } : {}),
    ...(ctx.decisions?.length ? { decisions: ctx.decisions } : {}),
    ...(ctx.waitingPaths ? { waitingPaths: ctx.waitingPaths } : {}),
    ...(ctx.capabilitiesOff ? { capabilitiesOff: ctx.capabilitiesOff } : {}),
    ...(ctx.visualProbes
      ? {
          visualProbes: [...ctx.visualProbes].map(([k, v], i): [string, CaptureResult] => {
            putPacked(v, `visualProbes.${i}`);
            return [
              rel(k),
              {
                ...withoutPacked(v),
                side: { ...v.side, screenshot: relOpt(v.side.screenshot) ?? null },
                repeatScreenshot: relOpt(v.repeatScreenshot) ?? null,
              },
            ];
          }),
        }
      : {}),
    missingFiles: missing,
    omittedArtifacts: omitted,
  };
  // Validate what we are about to write: a schema that cannot read its own output is found here,
  // not by whoever replays it a week later.
  RecordedContext.parse(recorded);
  writeFileSync(join(dir, CONTEXT_FILE), JSON.stringify(recorded), "utf8");
}

/** The document a raw `context.json` page holds, whichever version wrote it. For a reader of one page (`card-pack.ts`). */
export function recordedHtml(
  dir: string,
  ctx: { packed?: Record<string, string> },
  at: string,
  page: Partial<Record<HtmlField, unknown>>,
  field: HtmlField,
): string | undefined {
  const file = ctx.packed?.[`${at}.${field}`];
  if (file) return gunzipSync(readFileSync(join(dir, file))).toString("utf8");
  const inline = page[field];
  return typeof inline === "string" && inline ? inline : undefined;
}

// --- load ---------------------------------------------------------------------------------------

export interface LoadedRecording {
  ctx: Omit<CheckContext, "outDir">;
  meta: RecordMeta & { recordedAt: string };
  fetchLog: FetchLog;
  missingFiles: z.infer<typeof MissingFile>[];
  omittedArtifacts: RecordedContext["omittedArtifacts"];
}

export function loadCheckContext(dir: string): LoadedRecording {
  const file = join(dir, CONTEXT_FILE);
  if (!existsSync(file)) throw new Error(`${dir} holds no recording (${CONTEXT_FILE} not found)`);
  const raw = JSON.parse(readFileSync(file, "utf8")) as { formatVersion?: unknown };
  // Checked before the schema so a future format reports its version, not a zod diff.
  if (raw.formatVersion !== FORMAT_VERSION && raw.formatVersion !== PACKED_VERSION) {
    throw new Error(
      `${file}: unsupported recording formatVersion ${JSON.stringify(raw.formatVersion)} (this parity reads ${FORMAT_VERSION} and ${PACKED_VERSION})`,
    );
  }
  const r = RecordedContext.parse(raw);

  const root = resolve(dir);
  const abs = (p: string) => (p === "" || isAbsolute(p) ? p : join(root, p));
  const absOpt = <T extends string | null | undefined>(p: T): T => (p ? (abs(p) as T) : p);
  const unpacked = <T extends object>(out: T, at: string): T => {
    for (const f of PACKED_FIELDS) {
      const file = r.packed?.[`${at}.${f}`];
      if (file) lazyField(out, f, () => readFileSync(join(root, file)));
    }
    return out;
  };
  const page = (c: PageCapture, at: string): PageCapture =>
    unpacked({ ...c, screenshotPath: abs(c.screenshotPath) }, at);
  // Said here, not when a check opens the page: one that is gone would stop the run in the middle of its checks.
  for (const file of new Set(Object.values(r.packed ?? {})))
    if (!existsSync(join(root, file)))
      throw new Error(`${dir} is an incomplete recording: ${file} is missing`);
  const step = (s: StepCapture): StepCapture => ({
    ...s,
    screenshotPath: abs(s.screenshotPath),
    ...(s.screenshotBeforePath !== undefined
      ? { screenshotBeforePath: abs(s.screenshotBeforePath) }
      : {}),
  });
  const flow = (f: FlowCapture, at: string): FlowCapture => ({
    ...f,
    pages: f.pages.map((p, i) => page(p, `${at}.pages.${i}`)),
    ...(f.steps ? { steps: f.steps.map(step) } : {}),
  });

  const fetchFile = join(dir, FETCH_FILE);
  if (!existsSync(fetchFile)) {
    throw new Error(
      `${dir} is an incomplete recording: ${FETCH_FILE} is missing (the run stopped during checks?)`,
    );
  }
  const fetchLog = loadFetchLog(root, fetchFile);

  return {
    ctx: {
      prodPages: r.prodPages.map((p, i) => page(p, `prodPages.${i}`)),
      candPages: r.candPages.map((p, i) => page(p, `candPages.${i}`)),
      prodFlows: r.prodFlows.map((f, i) => flow(f, `prodFlows.${i}`)),
      candFlows: r.candFlows.map((f, i) => flow(f, `candFlows.${i}`)),
      rc: r.rc,
      ignore: r.ignore,
      viewports: r.viewports,
      ...(r.candIsProduction !== undefined ? { candIsProduction: r.candIsProduction } : {}),
      ...(r.keepRendering ? { keepRendering: true } : {}),
      ...(r.differentProduct !== undefined ? { differentProduct: r.differentProduct } : {}),
      ...(r.decisions?.length ? { decisions: r.decisions } : {}),
      ...(r.waitingPaths ? { waitingPaths: r.waitingPaths } : {}),
      ...(r.capabilitiesOff ? { capabilitiesOff: r.capabilitiesOff } : {}),
      ...(r.captureOptions?.blockTags ? { tagsBlocked: true } : {}),
      visualProbes: r.visualProbes
        ? new Map(
            r.visualProbes.map(([k, v], i): [string, CaptureResult] => [
              abs(k),
              unpacked(
                {
                  ...v,
                  side: { ...v.side, screenshot: absOpt(v.side.screenshot) },
                  repeatScreenshot: absOpt(v.repeatScreenshot),
                },
                `visualProbes.${i}`,
              ),
            ]),
          )
        : undefined,
    },
    meta: {
      prodUrl: r.prodUrl,
      candUrl: r.candUrl,
      recordedAt: r.recordedAt,
      ...(r.checkNames ? { checkNames: r.checkNames } : {}),
      ...(r.platform ? { platform: r.platform } : {}),
      ...(r.parityVersion ? { parityVersion: r.parityVersion } : {}),
      ...(r.prodVaries !== undefined ? { prodVaries: r.prodVaries as ProdVaries | null } : {}),
      ...(r.captureOptions ? { captureOptions: r.captureOptions } : {}),
    },
    fetchLog,
    missingFiles: r.missingFiles,
    omittedArtifacts: r.omittedArtifacts,
  };
}

// --- fetch recording ----------------------------------------------------------------------------

const FetchEntry = z.object({
  method: z.string(),
  url: z.string(),
  /** A request that threw. A check that saw a failure must see the same one on replay. */
  error: z
    .object({ name: z.string(), message: z.string(), cause: z.string().optional() })
    .optional(),
  status: z.number().optional(),
  statusText: z.string().optional(),
  /** Response URL after redirects, and whether any happened — checks read `res.url`/`res.redirected`. */
  finalUrl: z.string().optional(),
  redirected: z.boolean().optional(),
  headers: z.array(z.tuple([z.string(), z.string()])).optional(),
  body: z
    .union([z.object({ text: z.string() }), z.object({ base64: z.string() })])
    .nullable()
    .optional(),
  /** The body stream died mid-read; replay errors the same way instead of serving a truncated 200. */
  bodyError: z.string().optional(),
});
type FetchEntry = z.infer<typeof FetchEntry>;

export type FetchLog = { formatVersion: 1 | 2; entries: FetchEntry[] };

/** An answer's body larger than this is held packed, and is a file of its own in the recording. */
const LARGE_BODY = 64 * 1024;
/** As written: a large body is `{file, as}`, its gzip under the recording. */
const StoredFetchLog = z.object({
  formatVersion: FormatVersion,
  entries: z.array(
    FetchEntry.extend({
      body: z
        .union([
          z.object({ file: z.string(), as: z.enum(["text", "base64"]) }),
          z.object({ text: z.string() }),
          z.object({ base64: z.string() }),
        ])
        .nullable()
        .optional(),
    }),
  ),
});

/**
 * Not recorded, ever: request headers (Cookie / Authorization / the side-pin headers carry
 * credentials, and matching is by method + URL so nothing needs them) and `set-cookie` on
 * responses. Consequence: two requests differing only by headers share one log key.
 */
const NULL_BODY = new Set([101, 204, 205, 304]);

function reqParts(input: RequestInfo | URL, init?: RequestInit): { method: string; url: string } {
  const isReq = typeof Request !== "undefined" && input instanceof Request;
  const raw = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  let url = raw;
  try {
    url = new URL(raw).href; // same normalisation on both sides of the trip
  } catch {
    /* relative URL — keep as written */
  }
  return { method: (init?.method ?? (isReq ? input.method : "GET")).toUpperCase(), url };
}

/** Runs `fn` with `globalThis.fetch` wrapped; the log holds every call made meanwhile, in call order. */
export async function recordFetch<T>(fn: () => Promise<T>): Promise<{ result: T; log: FetchLog }> {
  const orig = globalThis.fetch;
  const entries: FetchEntry[] = [];
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { method, url } = reqParts(input, init);
    // Slot reserved before the await so concurrent calls keep call order, not completion order.
    const entry: FetchEntry = { method, url };
    entries.push(entry);
    let res: Response;
    try {
      res = await orig(input, init);
    } catch (err) {
      const e = err as Error & { cause?: { code?: string; message?: string } };
      entry.error = {
        name: e?.name ?? "Error",
        message: e?.message ?? String(err),
        ...(e?.cause ? { cause: e.cause.code ?? e.cause.message } : {}),
      };
      throw err;
    }
    entry.status = res.status;
    entry.statusText = res.statusText;
    entry.finalUrl = res.url;
    entry.redirected = res.redirected;
    entry.headers = [...res.headers].filter(([k]) => k.toLowerCase() !== "set-cookie");
    try {
      const buf = Buffer.from(await res.clone().arrayBuffer());
      if (buf.length === 0) entry.body = null;
      else {
        try {
          // ignoreBOM keeps a leading BOM so text round-trips byte-for-byte.
          entry.body = {
            text: new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf),
          };
        } catch {
          entry.body = { base64: buf.toString("base64") };
        }
        // The checks ask for a page many times, and the log keeps every answer to the end.
        if (buf.length > LARGE_BODY) packFields(entry.body);
      }
    } catch (err) {
      entry.bodyError = (err as Error).message;
    }
    return res;
  }) as typeof fetch;
  try {
    const result = await fn();
    return { result, log: { formatVersion: PACKED_VERSION, entries } };
  } finally {
    globalThis.fetch = orig;
  }
}

export function saveFetchLog(dir: string, log: FetchLog): void {
  const written = new Map<string, string>();
  const entries = log.entries.map((e) => {
    const as: PackedField | undefined = e.body ? ("text" in e.body ? "text" : "base64") : undefined;
    const gz = as && isPacked(e.body as object, as) ? packedField(e.body as object, as) : undefined;
    if (!as || !gz) return e;
    const sha = createHash("sha256").update(gz).digest("hex");
    let file = written.get(sha);
    if (!file) {
      mkdirSync(join(dir, "fetch"), { recursive: true });
      file = `fetch/${String(written.size + 1).padStart(4, "0")}.gz`;
      writeFileSync(join(dir, file), gz);
      written.set(sha, file);
    }
    return { ...e, body: { file, as } };
  });
  writeFileSync(
    join(dir, FETCH_FILE),
    JSON.stringify({ formatVersion: PACKED_VERSION, entries }),
    "utf8",
  );
}

function loadFetchLog(dir: string, file: string): FetchLog {
  const log = StoredFetchLog.parse(JSON.parse(readFileSync(file, "utf8")));
  const entries = log.entries.map((e): FetchEntry => {
    const b = e.body;
    if (!b || !("file" in b)) return e as FetchEntry;
    const at = join(dir, b.file);
    // As the documents: said when the recording is opened, not in the middle of the checks.
    if (!existsSync(at)) throw new Error(`${dir} is an incomplete recording: ${b.file} is missing`);
    const body = {} as { text: string } | { base64: string };
    lazyField(body, b.as, () => readFileSync(at));
    return { ...e, body };
  });
  return { formatVersion: log.formatVersion, entries };
}

/** Thrown by a replayed fetch for a request the recording never saw. Never an empty 200. */
export class UnrecordedFetchError extends Error {
  override name = "UnrecordedFetchError";
  constructor(method: string, url: string) {
    super(`replay: ${method} ${url} was not made during the recorded run`);
  }
}

/** A `fetch` that serves from `log`. Same key twice → served in recorded order, then the last repeats. */
export function createReplayFetch(log: FetchLog): typeof fetch {
  const queues = new Map<string, FetchEntry[]>();
  for (const e of log.entries) {
    const k = `${e.method} ${e.url}`;
    const q = queues.get(k);
    if (q) q.push(e);
    else queues.set(k, [e]);
  }
  const cursor = new Map<string, number>();
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const { method, url } = reqParts(input, init);
    const k = `${method} ${url}`;
    const q = queues.get(k);
    if (!q) throw new UnrecordedFetchError(method, url);
    const i = cursor.get(k) ?? 0;
    cursor.set(k, Math.min(i + 1, q.length - 1));
    const e = q[i] as FetchEntry;
    if (e.error) {
      const err =
        e.error.name === "TypeError" ? new TypeError(e.error.message) : new Error(e.error.message);
      err.name = e.error.name;
      if (e.error.cause) (err as Error & { cause?: unknown }).cause = { code: e.error.cause };
      throw err;
    }
    const status = e.status ?? 200;
    let body: BodyInit | null = null;
    if (e.bodyError) {
      const msg = e.bodyError;
      body = new ReadableStream({ start: (c) => c.error(new Error(msg)) });
    } else if (e.body && !NULL_BODY.has(status)) {
      body = "text" in e.body ? e.body.text : Buffer.from(e.body.base64, "base64");
    }
    const res = new Response(body, { status, statusText: e.statusText, headers: e.headers });
    // `url`/`redirected` are prototype getters, unsettable through the constructor.
    Object.defineProperty(res, "url", { value: e.finalUrl ?? url });
    Object.defineProperty(res, "redirected", { value: e.redirected ?? false });
    return res;
  }) as typeof fetch;
}

/** Installs the replay fetch on `globalThis`; call the returned function to put the original back. */
export function replayFetch(log: FetchLog): () => void {
  const orig = globalThis.fetch;
  globalThis.fetch = createReplayFetch(log);
  return () => {
    globalThis.fetch = orig;
  };
}
