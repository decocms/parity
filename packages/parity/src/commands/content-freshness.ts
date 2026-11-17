import { execFileSync } from "node:child_process";
import { isDeepStrictEqual } from "node:util";
import chalk from "chalk";

/**
 * `parity check content-freshness` (issue #484): is the candidate SERVING the
 * CMS content that is on the target repo's main?
 *
 * The question used to be answered by reflex: a runner saw stale content and
 * ran `sync:kv --set-live`, i.e. deployed by hand. This measures instead. Both
 * sides are things the framework already exposes:
 *   - main: `.deco/blocks/<encoded key>.json` at a git ref, one file per block;
 *   - served: `GET <cand>/.decofile`, the admin route of `@decocms/blocks`
 *     (tanstack + nextjs), which returns the isolate's live decofile as JSON
 *     and its revision hash as the ETag.
 */

export type FreshnessStatus = "fresh" | "stale" | "inconclusive";

export interface FreshnessResult {
  status: FreshnessStatus;
  /** Why the check could not judge. Only set when `inconclusive`. */
  reason?: string;
  cand: string;
  ref: string;
  /** ETag of `/.decofile` — the served decofile's revision hash, when the runtime has one. */
  servedRevision: string | null;
  mainCount: number;
  servedCount: number;
  /** On main, not served. */
  missing: string[];
  /** On both, with different content. */
  differing: string[];
  /** Served, not on main. Informational: the build adds synthetic blocks (CSV redirects). */
  servedOnly: string[];
}

export interface DecofileDiff {
  missing: string[];
  differing: string[];
  servedOnly: string[];
}

/** One file under `.deco/blocks`: the key the build serves it under, and its JSON. */
export interface MainBlock {
  name: string;
  value: unknown;
}

/**
 * `main` groups files by their FULLY decoded name, the identity the build
 * dedupes on: two writers (manual sync vs the sync bot) can leave one block
 * under two filename encodings (`%20` and `%2520`), and the build serves one
 * of them by a heuristic this does not replicate. So a block counts as served
 * when any of its files' keys is served — or the fully decoded name, which is
 * what older builds keyed by — and as current when that content matches ANY
 * of its files.
 */
export function compareDecofiles(
  main: Map<string, MainBlock[]>,
  served: Record<string, unknown>,
): DecofileDiff {
  const missing: string[] = [];
  const differing: string[] = [];
  const claimed = new Set<string>();
  for (const [id, files] of main) {
    const servedKey = [...files.map((f) => f.name), id].find((k) => Object.hasOwn(served, k));
    if (servedKey === undefined) {
      missing.push(id);
      continue;
    }
    claimed.add(servedKey);
    if (!files.some((f) => isDeepStrictEqual(f.value, served[servedKey]))) differing.push(id);
  }
  const servedOnly = Object.keys(served).filter((k) => !claimed.has(k));
  return { missing: missing.sort(), differing: differing.sort(), servedOnly: servedOnly.sort() };
}

function decodeOnce(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

function decodeFully(s: string): string {
  let cur = s;
  for (let next = decodeOnce(cur); next !== cur; next = decodeOnce(cur)) cur = next;
  return cur;
}

/**
 * Read `.deco/blocks/*.json` from a git ref without touching the checkout —
 * `git checkout` in the orchestrator's workspace is exactly what #484 forbids.
 * One `cat-file --batch` instead of a process per block (sites carry hundreds).
 */
export function readMainBlocks(repo: string, ref: string): Map<string, MainBlock[]> {
  const git = (args: string[], input?: string) =>
    execFileSync("git", ["-C", repo, ...args], {
      input,
      maxBuffer: 512 * 1024 * 1024,
      stdio: ["pipe", "pipe", "pipe"],
    });
  const files = git(["ls-tree", "-z", "--name-only", `${ref}:.deco/blocks`])
    .toString("utf8")
    .split("\0")
    .filter((f) => f.endsWith(".json"));
  const blocks = new Map<string, MainBlock[]>();
  if (files.length === 0) return blocks;

  const out = git(["cat-file", "--batch"], files.map((f) => `${ref}:.deco/blocks/${f}\n`).join(""));
  let pos = 0;
  for (const file of files) {
    const nl = out.indexOf(0x0a, pos);
    const header = out.subarray(pos, nl).toString("utf8"); // "<sha> blob <size>"
    const size = Number(header.split(" ")[2]);
    const body = out.subarray(nl + 1, nl + 1 + size).toString("utf8");
    pos = nl + 1 + size + 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      continue; // the build skips unparseable files too
    }
    const stem = file.replace(/\.json$/, "");
    const id = decodeFully(stem);
    // ONE decode is the key the current build serves the file under.
    blocks.set(id, [...(blocks.get(id) ?? []), { name: decodeOnce(stem), value: parsed }]);
  }
  return blocks;
}

export interface ContentFreshnessOptions {
  cand: string;
  repo: string;
  ref: string;
  timeoutMs?: number;
}

export async function contentFreshness(opts: ContentFreshnessOptions): Promise<FreshnessResult> {
  const base: FreshnessResult = {
    status: "inconclusive",
    cand: opts.cand,
    ref: opts.ref,
    servedRevision: null,
    mainCount: 0,
    servedCount: 0,
    missing: [],
    differing: [],
    servedOnly: [],
  };
  const inconclusive = (reason: string): FreshnessResult => ({ ...base, reason });

  let main: Map<string, MainBlock[]>;
  try {
    main = readMainBlocks(opts.repo, opts.ref);
  } catch (err) {
    const stderr = (err as { stderr?: Buffer }).stderr?.toString().trim();
    return inconclusive(
      `could not read ${opts.ref} in ${opts.repo}: ${stderr || (err as Error).message}`,
    );
  }
  base.mainCount = main.size;
  // Nothing on main means nothing to be fresh against — never a pass.
  if (main.size === 0) return inconclusive(`no .deco/blocks/*.json on ${opts.ref}`);

  const url = new URL("/.decofile", opts.cand).toString();
  let res: Response;
  try {
    res = await fetch(url, {
      headers: { accept: "application/json" },
      signal: AbortSignal.timeout(opts.timeoutMs ?? 20_000),
    });
  } catch (err) {
    return inconclusive(`GET ${url} failed: ${(err as Error).message}`);
  }
  if (!res.ok) {
    return inconclusive(
      `GET ${url} returned ${res.status} — the candidate does not expose its decofile (admin routes not wired, or behind auth)`,
    );
  }
  // A catch-all route answers 200 with the HTML shell when the admin route is
  // missing; that body says nothing about content.
  let served: unknown;
  try {
    served = await res.json();
  } catch {
    return inconclusive(
      `GET ${url} did not return JSON (${res.headers.get("content-type") ?? "no content-type"})`,
    );
  }
  if (!served || typeof served !== "object" || Array.isArray(served)) {
    return inconclusive(`GET ${url} returned JSON that is not a decofile object`);
  }

  const etag = res.headers.get("etag");
  const diff = compareDecofiles(main, served as Record<string, unknown>);
  return {
    ...base,
    ...diff,
    servedRevision: etag ? etag.replace(/^W\//, "").replace(/"/g, "") : null,
    servedCount: Object.keys(served).length,
    status: diff.missing.length + diff.differing.length > 0 ? "stale" : "fresh",
  };
}

const LIST_LIMIT = 20;

function printList(label: string, keys: string[]): void {
  if (keys.length === 0) return;
  console.log(`\n  ${label} (${keys.length}):`);
  for (const k of keys.slice(0, LIST_LIMIT)) console.log(`    - ${k}`);
  if (keys.length > LIST_LIMIT)
    console.log(chalk.dim(`    … ${keys.length - LIST_LIMIT} more (--json for all)`));
}

/** Exit codes: 0 fresh, 1 stale, 2 inconclusive. */
export async function contentFreshnessCommand(
  opts: ContentFreshnessOptions & { json?: boolean },
): Promise<number> {
  const r = await contentFreshness(opts);
  if (opts.json) {
    console.log(JSON.stringify(r));
  } else {
    const color =
      r.status === "fresh" ? chalk.green : r.status === "stale" ? chalk.red : chalk.yellow;
    console.log(chalk.bold("\n  content-freshness"));
    console.log(chalk.dim(`  ${opts.repo} @ ${r.ref}  ↔  ${r.cand}/.decofile`));
    console.log(
      `\n  status: ${color(r.status)} · main ${r.mainCount} blocks · served ${r.servedCount} · revision ${r.servedRevision ?? "(not exposed)"}`,
    );
    if (r.reason) console.log(chalk.yellow(`  ${r.reason}`));
    printList("on main, not served", r.missing);
    printList("served with different content", r.differing);
    printList(
      chalk.dim("served, not on main (build-generated blocks land here too)"),
      r.servedOnly,
    );
  }
  return r.status === "fresh" ? 0 : r.status === "stale" ? 1 : 2;
}
