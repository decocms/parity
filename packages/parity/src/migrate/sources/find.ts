import { existsSync, readdirSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { detectSource } from "./index.ts";

/**
 * Find the source repo on disk, so `live-only` stops being a silent success.
 *
 * `parity migrate` without `--source` falls back to `live-only` — a capture
 * from screenshots and a computed-style subset — and says nothing about it. On
 * a real run that produced a plan reading "Live site only (no source code)"
 * while the original repo sat one directory away with 137 sections, 121
 * islands, 23 loaders and 1217 CMS content blocks. Nobody noticed for hours,
 * because a cheerful fallback looks exactly like a correct decision.
 *
 * This module does not choose. It looks, and it reports what it found, so the
 * caller (or a human) makes the call with the evidence in front of them.
 */

/** Host labels that are never the brand. */
const GENERIC_LABELS = new Set(["www", "m", "www2", "loja", "shop", "store", "secure", "web"]);

/**
 * Suffixes that mark a repo as the TARGET of a migration rather than its
 * source. Matching one is disqualifying, not merely unhelpful: pointing
 * `--source` at the candidate makes the plan reconcile the target against
 * itself, which reads as "everything already done".
 */
const TARGET_SUFFIXES = ["-tanstack", "-faststore", "-next", "-cand", "-candidate", "-migration"];

/** Directories that are never a storefront repo. */
const IGNORED_DIRS = new Set(["node_modules", ".git", "dist", "build", ".next", "_archive"]);

export interface SourceCandidate {
  dir: string;
  /** What `detectSource` made of it: `deco-fresh` | `vtex-io` | `live-only`. */
  kind: string;
  label: string;
  /** Higher is more likely to be the source. */
  score: number;
  /** Human-readable reason, for the message the user has to decide from. */
  why: string;
}

export interface FindSourceResult {
  /** Absolute roots that were listed, so a "not found" can prove it looked. */
  roots: string[];
  /** Best first. */
  candidates: SourceCandidate[];
}

/**
 * Brand slug from a production URL: `https://www.osklen.com.br/` → `osklen`,
 * `https://loja.acme.com.br` → `acme`. Returns null when the host carries no
 * usable label (an IP, `localhost`).
 */
export function slugFromUrl(url: string): string | null {
  let host: string;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (!host || /^[\d.]+$/.test(host) || host === "localhost") return null;
  const label = host.split(".").find((l) => l && !GENERIC_LABELS.has(l));
  return label ?? null;
}

/** Collapse to comparable form: `deco-sites/OsklenBR` → `osklenbr`. */
function norm(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

function isDir(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function scoreCandidate(dir: string, slug: string): SourceCandidate | null {
  const name = basename(dir);
  const n = norm(name);
  const s = norm(slug);
  if (!n.startsWith(s)) return null;

  const source = detectSource(dir);
  const reasons: string[] = [];
  let score = 0;

  if (n === s) {
    score += 3;
    reasons.push("exact name match");
  } else {
    score += 1;
    reasons.push(`name starts with "${slug}"`);
  }

  if (source.kind !== "live-only") {
    score += 5;
    reasons.push(`detected as ${source.kind}`);
  } else {
    reasons.push("no recognizable source markers");
  }

  const targetSuffix = TARGET_SUFFIXES.find((suffix) => name.toLowerCase().endsWith(suffix));
  if (targetSuffix) {
    // Heavily negative rather than filtered out: a repo named `<slug>-faststore`
    // IS relevant information — it is probably the candidate — and saying so is
    // more useful than silently omitting it.
    score -= 10;
    reasons.push(`looks like a migration TARGET ("${targetSuffix}")`);
  }

  return { dir, kind: source.kind, label: source.label, score, why: reasons.join("; ") };
}

/**
 * List plausible source repos for `url` under each of `roots`.
 *
 * Deliberately shallow (one level per root) and filesystem-only: no network, no
 * `gh` call, no clone. Discovery is allowed to be cheap and wrong — the caller
 * shows the list and asks. Widening the search belongs in the orchestrator's
 * `scout`, which can also try `gh search repos`.
 */
export function findSourceCandidates(opts: {
  url: string;
  roots: string[];
  /** Never propose the candidate repo as its own source. */
  exclude?: string[];
  max?: number;
}): FindSourceResult {
  const slug = slugFromUrl(opts.url);
  const roots = opts.roots.map((r) => resolve(r)).filter((r) => existsSync(r) && isDir(r));
  if (!slug) return { roots, candidates: [] };

  const excluded = new Set((opts.exclude ?? []).map((p) => resolve(p)));
  const seen = new Set<string>();
  const candidates: SourceCandidate[] = [];

  for (const root of roots) {
    let entries: string[];
    try {
      entries = readdirSync(root);
    } catch {
      continue;
    }
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry) || entry.startsWith(".")) continue;
      const dir = join(root, entry);
      if (seen.has(dir) || excluded.has(dir) || !isDir(dir)) continue;
      seen.add(dir);
      const c = scoreCandidate(dir, slug);
      if (c) candidates.push(c);
    }
  }

  candidates.sort((a, b) => b.score - a.score || a.dir.localeCompare(b.dir));
  return { roots, candidates: candidates.slice(0, opts.max ?? 5) };
}

/**
 * The roots worth listing by default: alongside the cwd, alongside the target
 * repo, and one level above each. Storefront repos are conventionally siblings
 * (`~/Projects/deco-sites/<site>`), which is why a shallow sweep finds them.
 */
export function defaultSearchRoots(opts: { cwd?: string; targetDir?: string | null } = {}): string[] {
  const cwd = opts.cwd ?? process.cwd();
  const roots = [join(cwd, ".."), join(cwd, "..", "..")];
  if (opts.targetDir) roots.push(join(opts.targetDir, ".."), join(opts.targetDir, "..", ".."));
  return [...new Set(roots.map((r) => resolve(r)))];
}

/**
 * The message a caller prints when it fell back to `live-only`. Naming the
 * roots is the point: a plan that claims "no source code" has to be able to
 * show that it looked, or the claim is just an absence of effort.
 */
export function formatSourceHunt(result: FindSourceResult): string {
  const searched = result.roots.length
    ? result.roots.map((r) => `  - ${r}`).join("\n")
    : "  (no readable roots)";
  if (result.candidates.length === 0) {
    return [
      "No --source given, and no candidate repo found. Searched:",
      searched,
      "Continuing with live-only: every component will be reconstructed from the",
      "capture. If the original repo exists, pass --source <dir> and re-run —",
      "porting from code is not a small improvement over porting from pixels.",
    ].join("\n");
  }
  const lines = [
    "No --source given, but a candidate source repo was found. Searched:",
    searched,
    "",
    "Candidates, best first:",
  ];
  for (const c of result.candidates) {
    lines.push(`  - ${c.dir}`);
    lines.push(`      ${c.kind} — ${c.why}`);
  }
  lines.push("");
  lines.push("Re-run with --source <dir> to build the plan from code instead of the capture.");
  return lines.join("\n");
}
