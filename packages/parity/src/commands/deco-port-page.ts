import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import chalk from "chalk";

/**
 * `parity deco port-page <block> --into <target>` — the mechanical hygiene a porter used to improvise
 * in a throwaway script for every CMS page it moved from a v7 site to a v8 target.
 *
 * Deterministic, no LLM, and it never claims a pass it did not check. Per page it:
 *   1. removes the `Rendering/Lazy.tsx` wrapper (the page's own section takes its place);
 *   2. rejoins a string that a bad merge spread into numeric keys (`{"0":"a","1":"b"}` → `"ab"`);
 *   3. REPORTS `ids: [null]` (see `isNullIds` for why it is not rewritten unless asked);
 *   4. copies the saved blocks the page references, under the same name, and follows their own refs;
 *   5. removes the keys `deco check` calls `unknown field`, in the files it wrote and only there.
 *
 * Exit: 0 written and `deco check` ran clean on these files; 1 written, but something needs a
 * decision (a conflict with what the target already has, a remaining problem, an `ids: [null]` left
 * in, or no check available, which is "unchecked", never "clean"); 2 nothing was written.
 */

export type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type Obj = { [k: string]: Json };

type ChangeKind =
  | "lazy-unwrapped"
  | "lazy-without-section"
  | "numeric-keys-joined"
  | "ids-null"
  | "ids-null-dropped"
  | "unknown-field-removed";

interface Change {
  /** Target-relative file, e.g. `.deco/blocks/Home.json`. */
  file: string;
  /** Path inside the block in the form `deco check` prints: `sections[2].title`. */
  path: string;
  kind: ChangeKind;
  detail?: string;
}

const LAZY = /(^|\/)Rendering\/Lazy\.tsx$/;
const isObj = (v: Json | undefined): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/**
 * A string spread into an object by a merge: keys are exactly "0".."n-1" and every value is one
 * character. n >= 2, because `{"0": "x"}` is as likely to be real content as a one-letter string.
 */
function joinedString(o: Obj): string | null {
  const keys = Object.keys(o);
  if (keys.length < 2) return null;
  const parts: string[] = [];
  for (let i = 0; i < keys.length; i++) {
    const v = o[String(i)];
    if (typeof v !== "string" || [...v].length !== 1) return null;
    parts.push(v);
  }
  return parts.join("");
}

/**
 * `ids: [null]` is an unfilled editor slot. It is NOT rewritten to `ids: []` by default: in the VTEX
 * `productList` loaders the by-ids mode runs only for a NON-EMPTY array (`isSKUIDProps` checks
 * `ids.length > 0`), so `[null]` ran a junk `sku:` query while `[]` falls through to the loader's
 * other modes (`collection`, a search term). A shelf that was empty on the source would start
 * listing products. `dropNullIds` applies it knowingly.
 */
const isNullIds = (k: string, v: Json): v is Json[] => k === "ids" && Array.isArray(v) && v.includes(null);

interface Ctx {
  file: string;
  dropNullIds: boolean;
  changes: Change[];
  /** Every `__resolveType` string met, in order: the candidates for saved-block references. */
  refs: Set<string>;
}

/** Applies the structural fixes to one block. Pure: the input is not modified. */
export function tidy(node: Json, path: string, ctx: Ctx): Json {
  if (Array.isArray(node)) return node.map((x, i) => tidy(x, `${path}[${i}]`, ctx));
  if (!isObj(node)) return node;

  const rt = node.__resolveType;
  if (typeof rt === "string" && LAZY.test(rt)) {
    if (isObj(node.section)) {
      ctx.changes.push({ file: ctx.file, path: path || "(root)", kind: "lazy-unwrapped" });
      return tidy(node.section, path, ctx);
    }
    ctx.changes.push({ file: ctx.file, path: path || "(root)", kind: "lazy-without-section", detail: "no `section` to unwrap; left as is" });
  }

  const joined = joinedString(node);
  if (joined !== null) {
    ctx.changes.push({ file: ctx.file, path: path || "(root)", kind: "numeric-keys-joined", detail: `${[...joined].length} characters` });
    return joined;
  }

  if (typeof rt === "string") ctx.refs.add(rt);
  const out: Obj = {};
  for (const [k, v] of Object.entries(node)) {
    const at = path ? `${path}.${k}` : k;
    if (isNullIds(k, v)) {
      const via = typeof rt === "string" ? rt : "an untyped object";
      ctx.changes.push({
        file: ctx.file,
        path: at,
        kind: ctx.dropNullIds ? "ids-null-dropped" : "ids-null",
        detail: ctx.dropNullIds
          ? `null removed (${via})`
          : `left as is (${via}): [] would fall through to the loader's other modes; decide, or rerun with --drop-null-ids`,
      });
      out[k] = ctx.dropNullIds ? tidy(v.filter((x) => x !== null), at, ctx) : tidy(v, at, ctx);
      continue;
    }
    out[k] = tidy(v, at, ctx);
  }
  return out;
}

/**
 * Is `old` what `fresh` becomes after some object keys were removed? A rerun compares a freshly
 * tidied source against a target file that `deco check` pruning already edited; without this every
 * second run of the same command would report a conflict with its own output.
 */
export function isPrunedVariant(fresh: Json, old: Json): boolean {
  if (Array.isArray(fresh)) return Array.isArray(old) && old.length === fresh.length && fresh.every((x, i) => isPrunedVariant(x, old[i] as Json));
  if (isObj(fresh)) return isObj(old) && Object.keys(old).every((k) => k in fresh && isPrunedVariant(fresh[k] as Json, old[k] as Json));
  return fresh === old;
}

/** `sections[2].title` → ["sections", 2, "title"]. */
export function parsePath(p: string): (string | number)[] {
  return [...p.matchAll(/([^.[\]]+)|\[(\d+)\]/g)].map((m) => (m[2] !== undefined ? Number(m[2]) : (m[1] as string)));
}

/** Removes the key at `path`; false when it is not there (already gone, or not an object key). */
export function unset(root: Json, path: string): boolean {
  const toks = parsePath(path);
  const last = toks.pop();
  let cur: Json | undefined = root;
  for (const t of toks) cur = Array.isArray(cur) ? cur[t as number] : isObj(cur) ? cur[t as string] : undefined;
  if (typeof last !== "string" || !isObj(cur) || !(last in cur)) return false;
  delete cur[last];
  return true;
}

// ---- deco check --------------------------------------------------------------------------------

export interface CheckProblem {
  file: string;
  path: string;
  message: string;
  severity?: string;
}
export interface CheckReport {
  problems: CheckProblem[];
}

/** `deco check --json` in the target, or null when the target has no `deco` binary. */
export function runDecoCheck(target: string): CheckReport | null {
  const bin = join(target, "node_modules", ".bin", "deco");
  if (!existsSync(bin)) return null;
  let out: string;
  try {
    out = execFileSync(bin, ["check", "--json"], { cwd: target, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] });
  } catch (e) {
    // Exit 1 is "there are problems", and the report is still on stdout.
    out = String((e as { stdout?: string }).stdout ?? "");
  }
  try {
    const r = JSON.parse(out) as CheckReport;
    return Array.isArray(r?.problems) ? r : null;
  } catch {
    return null;
  }
}

const norm = (f: string) => f.replace(/^\.\//, "");
const isError = (p: CheckProblem) => p.severity !== "warning";

// ---- the command -------------------------------------------------------------------------------

export interface PortPageOptions {
  into: string;
  source?: string;
  pruneFrom?: string;
  dropNullIds?: boolean;
  json?: boolean;
}
interface CopiedBlock {
  file: string;
  status: "copied" | "unchanged" | "conflict";
}
export interface PortPageReport {
  page: { file: string; status: "written" | "unchanged" | "conflict" } | null;
  copied: CopiedBlock[];
  changes: Change[];
  check: { source: "deco-check" | "report-file" | "unavailable"; remaining: number | null };
  error?: string;
}

/** Saved blocks of a v7 site: decoded name → file name. Files are `<encodeURIComponent(name)>.json`. */
function indexBlocks(dir: string): Map<string, string> {
  const m = new Map<string, string>();
  for (const f of existsSync(dir) ? readdirSync(dir) : []) {
    if (!f.endsWith(".json")) continue;
    let name = f.slice(0, -5);
    try {
      name = decodeURIComponent(name);
    } catch {
      /* keep the raw name */
    }
    m.set(name, f);
  }
  return m;
}

export function portPage(
  block: string,
  opts: PortPageOptions,
  deps: { runCheck?: (target: string) => CheckReport | null } = {},
): { report: PortPageReport; code: number } {
  const fail = (error: string) => ({
    report: { page: null, copied: [], changes: [], check: { source: "unavailable" as const, remaining: null }, error },
    code: 2,
  });
  const target = resolve(opts.into);
  const direct = resolve(block);
  const blocksDir = existsSync(direct) ? dirname(direct) : join(resolve(opts.source ?? "."), ".deco", "blocks");
  const index = indexBlocks(blocksDir);
  const wanted = basename(block).replace(/\.json$/, "");
  const pageFile = existsSync(direct)
    ? basename(direct)
    : (index.get(block) ?? index.get(wanted) ?? (existsSync(join(blocksDir, `${wanted}.json`)) ? `${wanted}.json` : undefined));
  if (!pageFile || !existsSync(join(blocksDir, pageFile))) return fail(`no block "${block}" in ${blocksDir}`);
  if (!existsSync(target)) return fail(`--into ${target} does not exist`);

  const outDir = join(target, ".deco", "blocks");
  const rel = (f: string) => `.deco/blocks/${f}`;
  const changes: Change[] = [];
  const copied: CopiedBlock[] = [];
  const ours = new Set<string>(); // target files this run owns, the only ones it may prune
  let page: PortPageReport["page"] = null;

  const queue: { file: string; isPage: boolean }[] = [{ file: pageFile, isPage: true }];
  const seen = new Set<string>([pageFile]);
  while (queue.length) {
    const { file, isPage } = queue.shift() as { file: string; isPage: boolean };
    let src: Json;
    try {
      src = JSON.parse(readFileSync(join(blocksDir, file), "utf8")) as Json;
    } catch (e) {
      return fail(`${rel(file)}: not valid JSON (${(e as Error).message})`);
    }
    const ctx: Ctx = { file: rel(file), dropNullIds: !!opts.dropNullIds, changes, refs: new Set() };
    const text = `${JSON.stringify(tidy(src, "", ctx), null, 2)}\n`;

    const dest = join(outDir, file);
    let status: "written" | "copied" | "unchanged" | "conflict";
    if (existsSync(dest)) {
      let there: Json | undefined;
      try {
        there = JSON.parse(readFileSync(dest, "utf8")) as Json;
      } catch {
        /* unreadable: a conflict */
      }
      status = there !== undefined && isPrunedVariant(JSON.parse(text) as Json, there) ? "unchanged" : "conflict";
    }
    else {
      mkdirSync(outDir, { recursive: true });
      writeFileSync(dest, text);
      status = isPage ? "written" : "copied";
    }
    if (status !== "conflict") ours.add(rel(file));
    if (isPage) page = { file: rel(file), status: status === "copied" ? "written" : status };
    else copied.push({ file: rel(file), status: status as CopiedBlock["status"] });

    for (const ref of ctx.refs) {
      const f = index.get(ref);
      if (f && !seen.has(f)) {
        seen.add(f);
        queue.push({ file: f, isPage: false });
      }
    }
  }

  // Prune what `deco check` calls unknown, in our files only: a conflict file is the target's own.
  let source: PortPageReport["check"]["source"] = "unavailable";
  let report: CheckReport | null = null;
  if (opts.pruneFrom) {
    try {
      report = JSON.parse(readFileSync(resolve(opts.pruneFrom), "utf8")) as CheckReport;
      source = "report-file";
    } catch {
      return fail(`--prune-from ${opts.pruneFrom}: not a readable \`deco check --json\` report`);
    }
  } else {
    report = (deps.runCheck ?? runDecoCheck)(target);
    if (report) source = "deco-check";
  }
  const mine = (p: CheckProblem) => ours.has(norm(p.file));
  if (report) {
    const byFile = new Map<string, CheckProblem[]>();
    for (const p of report.problems.filter((p) => isError(p) && mine(p) && /^unknown field/i.test(p.message)))
      byFile.set(norm(p.file), [...(byFile.get(norm(p.file)) ?? []), p]);
    for (const [file, ps] of byFile) {
      const abs = join(target, file);
      const json = JSON.parse(readFileSync(abs, "utf8")) as Json;
      for (const p of ps)
        if (unset(json, p.path)) changes.push({ file, path: p.path, kind: "unknown-field-removed" });
      writeFileSync(abs, `${JSON.stringify(json, null, 2)}\n`);
    }
  }

  // After pruning, ask again: a count printed beside a verdict has to come from a check that ran after the edit.
  let remaining: number | null = null;
  if (source === "deco-check") {
    const again = (deps.runCheck ?? runDecoCheck)(target);
    remaining = again ? again.problems.filter((p) => isError(p) && mine(p)).length : null;
  }

  const conflicts = [page, ...copied].filter((b) => b?.status === "conflict").length;
  const decide = changes.some((c) => c.kind === "ids-null" || c.kind === "lazy-without-section");
  const clean = conflicts === 0 && remaining === 0 && !decide;
  return {
    report: { page, copied, changes, check: { source, remaining } },
    code: clean ? 0 : 1,
  };
}

const KIND_LABEL: Record<ChangeKind, string> = {
  "lazy-unwrapped": "Lazy wrapper removed",
  "lazy-without-section": "Lazy wrapper with no section (left)",
  "numeric-keys-joined": "numeric-key strings rejoined",
  "ids-null": "`ids: [null]` left as is — DECIDE",
  "ids-null-dropped": "`ids: [null]` emptied",
  "unknown-field-removed": "unknown fields removed (deco check)",
};

export function portPageCommand(block: string, opts: PortPageOptions): number {
  const { report, code } = portPage(block, opts);
  if (opts.json) {
    console.log(JSON.stringify(report));
    return code;
  }
  if (report.error) {
    console.error(chalk.red(`port-page: ${report.error}`));
    return code;
  }
  const out: string[] = [];
  if (report.page) out.push(`page   ${report.page.file}: ${report.page.status}`);
  for (const c of report.copied) out.push(`block  ${c.file}: ${c.status}${c.status === "conflict" ? " (the target's own file is kept; not pruned)" : ""}`);
  const kinds = [...new Set(report.changes.map((c) => c.kind))];
  for (const k of kinds) {
    const cs = report.changes.filter((c) => c.kind === k);
    out.push(`${String(cs.length).padStart(4)} ${KIND_LABEL[k]}`);
    // What awaits a decision is listed in full, one line per occurrence (the page or block file, and
    // the path inside it): the porter decides each one, and "… 7 more" would hide which.
    const cap = k === "ids-null" || k === "lazy-without-section" ? cs.length : 5;
    for (const c of cs.slice(0, cap)) out.push(`       ${c.file} ${c.path}${c.detail ? ` — ${c.detail}` : ""}`);
    if (cs.length > cap) out.push(`       … ${cs.length - cap} more (--json)`);
  }
  if (!kinds.length) out.push("   0 changes needed");
  const ck = report.check;
  out.push(
    ck.source === "unavailable"
      ? "check  UNCHECKED: no `deco` in the target's node_modules/.bin; run `deco check --json > r.json` and pass --prune-from r.json"
      : ck.source === "report-file"
        ? "check  UNCHECKED: pruned from the report file only; run `deco check` to confirm"
        : `check  deco check ran: ${ck.remaining ?? "?"} problem(s) left in these files`,
  );
  console.log(out.join("\n"));
  return code;
}
