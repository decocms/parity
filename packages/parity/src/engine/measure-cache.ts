import { createHash, randomBytes } from "node:crypto";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { PreviewRecord } from "../hub/preview-run.ts";
import { getPackageVersion } from "../util/version.ts";

/**
 * Measurements an agent asks for again, answered from what did not change.
 *
 * A porter spends half its time on `parity` commands, and most of them re-measure a side that cannot have moved:
 * production inside one recording, or the candidate at one commit the hub serves. This keeps what was derived from
 * such a side, keyed by everything that can change the answer, under the migration's `.parity/measure-cache/` so it
 * goes with the migration (and is dropped with it).
 *
 * The rules that make a reused answer safe to act on, each enforced here or at the one call site that can:
 *  - the key names the source's identity (the recording's bytes, the preview's commit, or a live URL with a short
 *    life), the page, viewport, selector, every option that changes the answer, and this build of parity. A new
 *    recording, commit or build never reads an old entry;
 *  - a failed, incomplete or inconclusive measurement is never stored: the callers put only what judged cleanly;
 *  - the candidate's side is keyed only by a commit the hub serves (one server, one commit), never by a bare URL, and
 *    only an author's own run reads it back (`mayReadCandidate`): a judge (QA, the page's gate, `parity run`)
 *    always measures the new site itself;
 *  - every reused answer says so, and from when (`Reused`);
 *  - an entry is written whole or not at all (a directory renamed into place), a newer measurement replaces an older
 *    one, two agents writing one key at once leave one whole entry, and the directory is bounded in size (oldest
 *    entries go first).
 */

export const CACHE_DIR = "measure-cache";
/** Past this, the oldest entries are dropped until the cache is under 3/4 of it. */
export const MAX_CACHE_BYTES = 512 * 1024 * 1024;
/**
 * Production read live changes under us (prices, banners, stock), so a live read is reused only briefly. A GUESS,
 * sized to one agent's measure → edit → measure loop; the age is printed with every reused answer.
 */
export const LIVE_TTL_MS = 15 * 60_000;
/**
 * The candidate at one commit still renders live commerce data. Its entries are kept a little longer than a live
 * read of production, because the code under them cannot change; the age is printed too.
 */
export const CANDIDATE_TTL_MS = 2 * 60 * 60_000;

/** The roles that author a change: only their own runs may read the candidate's side back. */
const AUTHORS = new Set([
  "porter",
  "fixer",
  "fallbacker",
  "perf-optimizer",
  "reconciler",
  "builder",
]);

/**
 * May this process read the candidate's side from the cache? Only an author dispatched by the hub (`PARITY_AGENT`,
 * set on every dispatch): the hub's own page gate runs `heatmap` with no agent set, and QA, the reviewer and
 * security judge what they see, so they never get a remembered candidate.
 */
export function mayReadCandidate(env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.PARITY_MEASURE_CACHE === "off") return false;
  return AUTHORS.has(env.PARITY_AGENT ?? "");
}

/**
 * This build: the package version and the running bundle's size and time. A version alone does not change between
 * two local builds, and a measurement engine that changed under one version must not answer from the old one.
 */
let build: string | undefined;
export function parityBuild(): string {
  if (build) return build;
  let stamp = "";
  try {
    const st = statSync(fileURLToPath(import.meta.url));
    stamp = `+${st.size}.${Math.floor(st.mtimeMs)}`;
  } catch {
    /* no file (an eval): the version alone */
  }
  build = `${getPackageVersion()}${stamp}`;
  return build;
}

/**
 * The migration's `.parity` a measurement belongs to: the first of `from` (a recording's folder, the working
 * directory) that is one, or is inside one, or holds one. Agents work in `.parity/worktrees/<x>`, and the recording
 * is `.parity/golden`, so walking up finds it. Null = no migration: nothing is cached, nothing is reused.
 */
export function migrationDir(from: Array<string | undefined>): string | null {
  for (const start of from) {
    if (!start) continue;
    let dir = resolve(start);
    for (;;) {
      if (basename(dir) === ".parity" && existsSync(join(dir, "migration.json"))) return dir;
      if (existsSync(join(dir, ".parity", "migration.json"))) return join(dir, ".parity");
      const up = dirname(dir);
      if (up === dir) break;
      dir = up;
    }
  }
  return null;
}

/** A recording's identity: the bytes of its context (they name every packed file and the time it was recorded). */
export function recordingId(goldenDir: string): string | null {
  try {
    return sha(readFileSync(join(goldenDir, "context.json")));
  } catch {
    return null;
  }
}

/**
 * The commit the hub's preview at `url` serves, or null when no preview of this migration answers there. The hub
 * serves exactly one commit per preview and rebuilds on the same port, so the registry's commit is the answer's
 * identity only while the same server (pid and directory) is up: checked when the entry is read and again after a
 * measurement, before it is stored (`samePreview`). `previews` and `ours` are `readPreviews` and `isOurs` of
 * hub/preview-run.ts, passed in: importing that module here pulls the hub into every measuring command and, through
 * it, an import cycle that leaves the checks' registry undefined at start.
 */
export function previewAt(
  previews: readonly PreviewRecord[],
  url: string,
  ours: (p: PreviewRecord) => boolean,
): { sha: string; pid: number } | null {
  let origin: string;
  try {
    origin = new URL(url).origin;
  } catch {
    return null;
  }
  for (const p of previews) {
    let at: string;
    try {
      at = new URL(p.url).origin;
    } catch {
      continue;
    }
    if (at === origin && p.sha && p.pid && ours(p)) return { sha: p.sha, pid: p.pid };
  }
  return null;
}

export const samePreview = (
  a: { sha: string; pid: number } | null,
  b: { sha: string; pid: number } | null,
): boolean => !!a && !!b && a.sha === b.sha && a.pid === b.pid;

/** Production's live origin for this migration (`source.prodUrl`), or null. */
export function migrationProdOrigin(parityDir: string): string | null {
  try {
    const s = JSON.parse(readFileSync(join(parityDir, "migration.json"), "utf8"));
    return typeof s?.source?.prodUrl === "string" ? new URL(s.source.prodUrl).origin : null;
  } catch {
    return null;
  }
}

/** What a reused answer prints and carries in its JSON. */
export interface Reused {
  /** When the measurement it answers from was taken (ISO). */
  at: string;
  /** "3 min ago" */
  age: string;
  /** What it was keyed by, in words: "the recording", "commit 1a2b3c4", "a live read". */
  source: string;
}

export const ageText = (at: string, now = Date.now()): string => {
  const s = Math.max(0, Math.round((now - Date.parse(at)) / 1000));
  if (s < 90) return `${s} s ago`;
  const m = Math.round(s / 60);
  if (m < 90) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 36 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
};

/** One line for stderr: "cand reused from 2027-01-01T10:00:00Z (3 min ago, commit 1a2b3c4): --fresh measures again". */
export const reusedLine = (what: string, r: Reused): string =>
  `${what} reused from ${r.at} (${r.age}, ${r.source}): --fresh measures again`;

interface Entry<T> {
  key: unknown;
  at: string;
  value: T;
  files: string[];
}

const sha = (b: string | Buffer) => createHash("sha256").update(b).digest("hex");
/** Stable across key order: two callers that build the same key in another order share the entry. */
const canonical = (v: unknown): string =>
  JSON.stringify(v, (_k, x) =>
    x && typeof x === "object" && !Array.isArray(x)
      ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : x,
  );

interface GetOptions<T> {
  maxAgeMs?: number;
  /** Name → destination; a function when the names are in the stored value. */
  files?: Record<string, string> | ((value: T) => Record<string, string>);
}

export interface MeasureCache {
  root: string;
  /**
   * The entry for `key`, its files copied to `files` (name → destination); null on a miss, an entry older than
   * `maxAgeMs`, or one whose files went missing (dropped by another process's bound): then measure.
   */
  get<T>(key: object, opts?: GetOptions<T>): { value: T; reused: Reused } | null;
  /** Store a CLEAN measurement. `files`: name → source path, copied in. Never throws: a cache that cannot write is a miss next time. */
  put<T>(key: object, value: T, files?: Record<string, string>): boolean;
}

export function openMeasureCache(
  parityDir: string,
  opts: { maxBytes?: number; now?: () => number; source?: string } = {},
): MeasureCache {
  const root = join(parityDir, CACHE_DIR);
  const now = opts.now ?? Date.now;
  const maxBytes = opts.maxBytes ?? MAX_CACHE_BYTES;
  const full = (key: object) => ({ ...key, parity: parityBuild() });
  const dirOf = (key: object) => join(root, sha(canonical(full(key))));
  return {
    root,
    get<T>(key: object, o: GetOptions<T> = {}) {
      const dir = dirOf(key);
      let e: Entry<T>;
      try {
        e = JSON.parse(readFileSync(join(dir, "entry.json"), "utf8"));
      } catch {
        return null;
      }
      // A hash is not the key: the entry must say it is this one.
      if (canonical(e.key) !== canonical(full(key))) return null;
      if (o.maxAgeMs !== undefined && now() - Date.parse(e.at) > o.maxAgeMs) return null;
      try {
        const files = typeof o.files === "function" ? o.files(e.value) : (o.files ?? {});
        for (const [name, dest] of Object.entries(files)) {
          if (!e.files.includes(name)) return null;
          mkdirSync(dirname(dest), { recursive: true });
          copyFileSync(join(dir, name), dest);
        }
      } catch {
        return null;
      }
      const k = key as { source?: unknown };
      return {
        value: e.value,
        reused: {
          at: e.at,
          age: ageText(e.at, now()),
          source:
            typeof k.source === "string" ? k.source : (opts.source ?? "an earlier measurement"),
        },
      };
    },
    put<T>(key: object, value: T, files: Record<string, string> = {}) {
      const dir = dirOf(key);
      const tmp = join(root, `.tmp-${process.pid}-${randomBytes(4).toString("hex")}`);
      try {
        mkdirSync(tmp, { recursive: true });
        for (const [name, src] of Object.entries(files))
          copyFileSync(src, join(tmp, basename(name)));
        const entry: Entry<T> = {
          key: full(key),
          at: new Date(now()).toISOString(),
          value,
          files: Object.keys(files).map((n) => basename(n)),
        };
        writeFileSync(join(tmp, "entry.json"), JSON.stringify(entry));
        // Whole or nothing: a directory renamed into place. An entry already there (expired, or a `--fresh` measuring
        // again) is renamed away first, so the newer measurement replaces it and a reader finds one or the other,
        // whole. Two writers at once: the one that loses the last rename drops its copy; both measured the same thing.
        try {
          renameSync(tmp, dir);
        } catch {
          const old = `${dir}.drop-${randomBytes(3).toString("hex")}`;
          try {
            renameSync(dir, old);
            renameSync(tmp, dir);
          } catch {
            rmSync(tmp, { recursive: true, force: true });
            return existsSync(join(dir, "entry.json"));
          } finally {
            rmSync(old, { recursive: true, force: true });
          }
        }
        bound(root, maxBytes);
        return true;
      } catch {
        try {
          rmSync(tmp, { recursive: true, force: true });
        } catch {
          // `force` forgives a missing path only: on Linux one under a file (ENOTDIR) throws from here too.
        }
        return false;
      }
    },
  };
}

/** Drop the oldest entries until the cache is under 3/4 of `maxBytes`. A leftover `.tmp-` of a dead writer goes too. */
function bound(root: string, maxBytes: number): void {
  let names: string[];
  try {
    names = readdirSync(root);
  } catch {
    return;
  }
  const entries: Array<{ dir: string; bytes: number; at: number }> = [];
  let total = 0;
  for (const n of names) {
    const dir = join(root, n);
    try {
      if (n.includes(".drop-")) {
        rmSync(dir, { recursive: true, force: true });
        continue;
      }
      if (n.startsWith(".tmp-")) {
        // Older than an hour: no writer takes that long to copy a few files.
        if (Date.now() - statSync(dir).mtimeMs > 60 * 60_000)
          rmSync(dir, { recursive: true, force: true });
        continue;
      }
      let bytes = 0;
      for (const f of readdirSync(dir)) bytes += statSync(join(dir, f)).size;
      entries.push({ dir, bytes, at: statSync(join(dir, "entry.json")).mtimeMs });
      total += bytes;
    } catch {
      /* being written or dropped by someone else */
    }
  }
  if (total <= maxBytes) return;
  entries.sort((a, b) => a.at - b.at);
  for (const e of entries) {
    if (total <= maxBytes * 0.75) break;
    // Renamed away first, so a reader never finds half an entry under its key.
    const gone = `${e.dir}.drop-${randomBytes(3).toString("hex")}`;
    try {
      renameSync(e.dir, gone);
      rmSync(gone, { recursive: true, force: true });
      total -= e.bytes;
    } catch {
      /* someone else dropped it */
    }
  }
}
