import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import chalk from "chalk";

/**
 * `parity deco port-page <block> --into <target>` — the mechanical hygiene a porter used to improvise
 * in a throwaway script for every CMS page it moved from a v7 site to a v8 target.
 *
 * Deterministic, no LLM, and it never claims a pass it did not check. Per page it:
 *   1. unwraps the async-rendering wrappers `Lazy`, `SingleDeferred` and `Deferred` (the page's own
 *      sections take their place) and applies the legacy `__resolveType` renames, as the blocks
 *      migration script's content step does (see `WRAPPER`, `RENAMED_TYPES`);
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
  | "type-renamed"
  | "date-matcher"
  | "numeric-keys-joined"
  | "ids-null"
  | "ids-null-dropped"
  | "ids-null-kept"
  | "unknown-field-removed"
  | "key-restored"
  | "unresolved-path";

interface Change {
  /** Target-relative file, e.g. `.deco/blocks/Home.json`. */
  file: string;
  /** Path inside the block in the form `deco check` prints: `sections[2].title`. */
  path: string;
  kind: ChangeKind;
  detail?: string;
}

/**
 * MIRRORED from the blocks migration script (`deco-v7-to-v8-migration/scripts/asyncRendering.ts` and
 * `legacyNames.ts`), which is not an exported package API, so the port-one-page path cannot call it
 * (decocms/blocks#910 asks for the export; `docs/deco-migrate-boundary.md` says why parity does not
 * own transforms: delete this mirror when that lands). Semantics kept identical: `Lazy` and
 * `SingleDeferred` hold `section`, `Deferred` holds `sections`; inside a list a wrapper gives way to
 * ALL its sections, outside one only when it holds exactly one; wrapper options are dropped.
 */
const WRAPPER = /^website\/sections\/Rendering\/(Lazy|SingleDeferred|Deferred)\.tsx?$/;
const RENAMED_TYPES: Record<string, string> = {
  "website/flags/multivariate/image.ts": "website/flags/multivariate.ts",
  "website/flags/multivariate/message.ts": "website/flags/multivariate.ts",
  "website/flags/multivariate/page.ts": "website/flags/multivariate.ts",
  "$live/flags/multivariate.ts": "website/flags/multivariate.ts",
  "$live/matchers/MatchAlways.ts": "website/matchers/always.ts",
  // v8 has no `date` block and `deco check` rejects it: the window moves into a saved block `campaigns`.
  "website/matchers/date.ts": "date",
  "$live/matchers/MatchDate.ts": "date",
};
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
const isNullIds = (k: string, v: Json): v is Json[] =>
  k === "ids" && Array.isArray(v) && v.includes(null);

interface Ctx {
  file: string;
  dropNullIds: boolean;
  keepNullIds?: boolean;
  changes: Change[];
  /** Every `__resolveType` string met, in order: the candidates for saved-block references. */
  refs: Set<string>;
}

/** The plain-object sections a wrapper holds, or null when `node` is not a wrapper. */
function wrapped(node: Obj): { name: string; inner: Obj[] } | null {
  const rt = node.__resolveType;
  const m = typeof rt === "string" ? WRAPPER.exec(rt) : null;
  if (!m) return null;
  const raw = m[1] === "Deferred" ? node.sections : node.section;
  return {
    name: m[1] as string,
    inner: (Array.isArray(raw) ? raw : raw === undefined ? [] : [raw]).filter(isObj),
  };
}

/** A list element → the sections it stands for: a wrapper gives way to all of its sections, recursively. */
function expand(x: Json, path: string, ctx: Ctx): Json[] {
  const w = isObj(x) ? wrapped(x) : null;
  if (!w) return [x];
  ctx.changes.push({
    file: ctx.file,
    path,
    kind: "lazy-unwrapped",
    detail: `${w.name}, ${w.inner.length} section(s)`,
  });
  return w.inner.flatMap((s) => expand(s, path, ctx));
}

/** Applies the structural fixes to one block. Pure: the input is not modified. */
export function tidy(node: Json, path: string, ctx: Ctx): Json {
  if (Array.isArray(node))
    return node.flatMap((x, i) =>
      expand(x, `${path}[${i}]`, ctx).map((y) => tidy(y, `${path}[${i}]`, ctx)),
    );
  if (!isObj(node)) return node;

  const rt = node.__resolveType;
  const w = wrapped(node);
  if (w) {
    if (w.inner.length === 1) {
      ctx.changes.push({
        file: ctx.file,
        path: path || "(root)",
        kind: "lazy-unwrapped",
        detail: w.name,
      });
      return tidy(w.inner[0] as Obj, path, ctx);
    }
    ctx.changes.push({
      file: ctx.file,
      path: path || "(root)",
      kind: "lazy-without-section",
      detail: `${w.name} holds ${w.inner.length} sections and is not in a list: left as is`,
    });
  }

  const joined = joinedString(node);
  if (joined !== null) {
    ctx.changes.push({
      file: ctx.file,
      path: path || "(root)",
      kind: "numeric-keys-joined",
      detail: `${[...joined].length} characters`,
    });
    return joined;
  }

  const renamed =
    typeof rt === "string" && Object.hasOwn(RENAMED_TYPES, rt)
      ? (RENAMED_TYPES[rt] as string)
      : null;
  if (typeof rt === "string" && renamed) {
    const at = path || "(root)";
    ctx.changes.push({
      file: ctx.file,
      path: at,
      kind: "type-renamed",
      detail: `${rt} → ${renamed}`,
    });
    if (renamed === "date")
      ctx.changes.push({
        file: ctx.file,
        path: at,
        kind: "date-matcher",
        detail:
          "v8 has no `date` block: move the window into a saved block `campaigns` and reference it",
      });
  }
  if (typeof rt === "string") ctx.refs.add(rt);
  const out: Obj = {};
  for (const [k, v] of Object.entries(node)) {
    const at = path ? `${path}.${k}` : k;
    if (k === "__resolveType" && renamed) {
      out[k] = renamed;
      continue;
    }
    if (isNullIds(k, v)) {
      const via = typeof rt === "string" ? rt : "an untyped object";
      const kind = ctx.dropNullIds
        ? "ids-null-dropped"
        : ctx.keepNullIds
          ? "ids-null-kept"
          : "ids-null";
      ctx.changes.push({
        file: ctx.file,
        path: at,
        kind,
        detail: ctx.dropNullIds
          ? `null removed (${via})`
          : ctx.keepNullIds
            ? `kept on purpose (${via}), --keep-null-ids`
            : `left as is (${via}): [] would fall through to the loader's other modes; decide, or rerun with --drop-null-ids / --keep-null-ids`,
      });
      out[k] = ctx.dropNullIds
        ? tidy(
            v.filter((x) => x !== null),
            at,
            ctx,
          )
        : tidy(v, at, ctx);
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
  if (Array.isArray(fresh))
    return (
      Array.isArray(old) &&
      old.length === fresh.length &&
      fresh.every((x, i) => isPrunedVariant(x, old[i] as Json))
    );
  if (isObj(fresh))
    return (
      isObj(old) &&
      Object.keys(old).every((k) => k in fresh && isPrunedVariant(fresh[k] as Json, old[k] as Json))
    );
  return fresh === old;
}

/** Paths of object keys present in `now` and absent from `before`. */
function addedKeys(now: Json, before: Json | undefined, path: string): string[] {
  if (Array.isArray(now))
    return now.flatMap((x, i) =>
      addedKeys(x, Array.isArray(before) ? before[i] : undefined, `${path}[${i}]`),
    );
  if (!isObj(now)) return [];
  const old = isObj(before) ? before : {};
  return Object.entries(now).flatMap(([k, v]) =>
    k in old ? addedKeys(v, old[k], path ? `${path}.${k}` : k) : [path ? `${path}.${k}` : k],
  );
}

/** `sections[2].title`, `a["my key"].b` → ["sections", 2, "title"], ["a", "my key", "b"]. */
export function parsePath(p: string): (string | number)[] {
  return [
    ...p.matchAll(/\["((?:[^"\\]|\\.)*)"\]|\['((?:[^'\\]|\\.)*)'\]|\[(\d+)\]|([^.[\]]+)/g),
  ].map((m) =>
    m[1] !== undefined
      ? (JSON.parse(`"${m[1]}"`) as string)
      : m[2] !== undefined
        ? m[2].replace(/\\(.)/g, "$1")
        : m[3] !== undefined
          ? Number(m[3])
          : (m[4] as string),
  );
}

/** Removes the key at `path`; false when it is not there (already gone, or not an object key). */
export function unset(root: Json, path: string): boolean {
  const toks = parsePath(path);
  const last = toks.pop();
  let cur: Json | undefined = root;
  for (const t of toks)
    cur = Array.isArray(cur) ? cur[Number(t)] : isObj(cur) ? cur[String(t)] : undefined;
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
    // A hung or chatty check must not hang or crash the port: a cap on both, and null (not "no binary") on overrun.
    out = execFileSync(bin, ["check", "--json"], {
      cwd: target,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 300_000,
      maxBuffer: 256 * 1024 * 1024,
    });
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
  /** Record that `ids: [null]` stays on purpose: listed, but no longer holds the exit at 1. */
  keepNullIds?: boolean;
  json?: boolean;
}
interface CopiedBlock {
  file: string;
  status: "copied" | "unchanged" | "conflict" | "kept";
}
export interface PortPageReport {
  page: { file: string; status: "written" | "unchanged" | "conflict" | "kept" } | null;
  copied: CopiedBlock[];
  changes: Change[];
  check: {
    source: "deco-check" | "report-file" | "unavailable";
    remaining: number | null;
    /** Why there is no check: no binary at all, or one that ran and gave nothing readable. */
    reason?: "no-binary" | "failed";
  };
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
    report: {
      page: null,
      copied: [],
      changes: [],
      check: { source: "unavailable" as const, remaining: null },
      error,
    },
    code: 2,
  });
  const target = resolve(opts.into);
  const direct = resolve(block);
  const blocksDir = existsSync(direct)
    ? dirname(direct)
    : join(resolve(opts.source ?? "."), ".deco", "blocks");
  const index = indexBlocks(blocksDir);
  const wanted = basename(block).replace(/\.json$/, "");
  const pageFile = existsSync(direct)
    ? basename(direct)
    : (index.get(block) ??
      index.get(wanted) ??
      (existsSync(join(blocksDir, `${wanted}.json`)) ? `${wanted}.json` : undefined));
  if (!pageFile || !existsSync(join(blocksDir, pageFile)))
    return fail(`no block "${block}" in ${blocksDir}`);
  if (!existsSync(target)) return fail(`--into ${target} does not exist`);

  if (opts.dropNullIds && opts.keepNullIds)
    return fail("--drop-null-ids and --keep-null-ids contradict each other");

  // A report file is validated BEFORE anything is written: exit 2 means "nothing written".
  let given: CheckReport | null = null;
  if (opts.pruneFrom) {
    try {
      given = JSON.parse(readFileSync(resolve(opts.pruneFrom), "utf8")) as CheckReport;
    } catch {
      return fail(`--prune-from ${opts.pruneFrom}: not a readable \`deco check --json\` report`);
    }
    if (!Array.isArray(given?.problems))
      return fail(
        `--prune-from ${opts.pruneFrom}: no "problems" array, not a \`deco check --json\` report`,
      );
  }

  const outDir = join(target, ".deco", "blocks");
  const rel = (f: string) => `.deco/blocks/${f}`;
  const changes: Change[] = [];
  const ours = new Set<string>(); // target files this run owns, the only ones it may prune

  // A target file that is this page with some keys removed is the output of an earlier run (or of the
  // same page under an older schema): it is REWRITTEN from the source and pruned again from the check
  // as it stands now, never trusted. A key pruned once because the schema file was stale must come
  // back when the schema is fixed, and a key the source gained must arrive. "Unchanged" is decided
  // at the end, by comparing what is on disk with what was there before.
  interface Entry {
    file: string;
    isPage: boolean;
    status: "new" | "rewrite" | "conflict";
    text: string;
    prior?: string;
    priorText?: string;
  }
  const entries: Entry[] = [];

  const queue: { file: string; isPage: boolean }[] = [{ file: pageFile, isPage: true }];
  const seen = new Set<string>([pageFile]);
  while (queue.length) {
    const { file, isPage } = queue.shift() as { file: string; isPage: boolean };
    let src: Json;
    try {
      src = JSON.parse(readFileSync(join(blocksDir, file), "utf8")) as Json;
    } catch (e) {
      return fail(
        `source ${rel(file)}: not valid JSON (${(e as Error).message}); nothing was written`,
      );
    }
    const ctx: Ctx = {
      file: rel(file),
      dropNullIds: !!opts.dropNullIds,
      keepNullIds: !!opts.keepNullIds,
      changes,
      refs: new Set(),
    };
    const text = `${JSON.stringify(tidy(src, "", ctx), null, 2)}\n`;

    const dest = join(outDir, file);
    const entry: Entry = { file, isPage, status: "new", text };
    if (existsSync(dest)) {
      let there: Json | undefined;
      const raw = readFileSync(dest, "utf8");
      try {
        there = JSON.parse(raw) as Json;
      } catch {
        /* unreadable: a conflict */
      }
      if (there !== undefined && isPrunedVariant(JSON.parse(text) as Json, there)) {
        entry.status = "rewrite";
        entry.prior = JSON.stringify(there);
        entry.priorText = raw;
      } else entry.status = "conflict";
    }
    entries.push(entry);

    for (const ref of ctx.refs) {
      const f = index.get(ref);
      if (f && !seen.has(f)) {
        seen.add(f);
        queue.push({ file: f, isPage: false });
      }
    }
  }

  // Every source file parsed above: only now is anything written, so exit 2 never leaves a half port.
  for (const e of entries) {
    if (e.status === "conflict") continue;
    mkdirSync(outDir, { recursive: true });
    writeFileSync(join(outDir, e.file), e.text);
    ours.add(rel(e.file));
  }

  // Prune what `deco check` calls unknown, in our files only: a conflict file is the target's own.
  const run = deps.runCheck ?? runDecoCheck;
  let source: PortPageReport["check"]["source"] = "unavailable";
  let reason: PortPageReport["check"]["reason"];
  let report: CheckReport | null = given;
  if (given) source = "report-file";
  else {
    report = run(target);
    if (report) source = "deco-check";
    else reason = existsSync(join(target, "node_modules", ".bin", "deco")) ? "failed" : "no-binary";
  }
  const mine = (p: CheckProblem) => ours.has(norm(p.file));
  // Without a check nothing can re-prune: a rewrite would bring back every key an earlier run removed
  // and make the target's own `deco check` fail. Keep those files as they were; only new ones stay written.
  const kept = new Set<string>();
  if (!report)
    for (const e of entries)
      if (e.status === "rewrite" && e.priorText !== undefined) {
        writeFileSync(join(outDir, e.file), e.priorText);
        kept.add(rel(e.file));
      }
  if (report) {
    const byFile = new Map<string, CheckProblem[]>();
    for (const p of report.problems.filter(
      (p) => isError(p) && mine(p) && /^unknown field/i.test(p.message),
    ))
      byFile.set(norm(p.file), [...(byFile.get(norm(p.file)) ?? []), p]);
    for (const [file, ps] of byFile) {
      const abs = join(target, file);
      const json = JSON.parse(readFileSync(abs, "utf8")) as Json;
      for (const p of ps)
        changes.push(
          unset(json, p.path)
            ? { file, path: p.path, kind: "unknown-field-removed" }
            : {
                file,
                path: p.path,
                kind: "unresolved-path",
                detail: "could not locate this key in the file; not removed",
              },
        );
      writeFileSync(abs, `${JSON.stringify(json, null, 2)}\n`);
    }
  }

  // After pruning, ask again: a count printed beside a verdict has to come from a check that ran after the edit.
  let remaining: number | null = null;
  if (source === "deco-check") {
    const again = run(target);
    remaining = again ? again.problems.filter((p) => isError(p) && mine(p)).length : null;
  }

  const unchanged = new Set<string>();
  const rewritten = new Set<string>();
  let page: PortPageReport["page"] = null;
  const copied: CopiedBlock[] = [];
  for (const e of entries) {
    let status: "written" | "copied" | "unchanged" | "conflict" | "kept";
    if (e.status === "conflict") status = "conflict";
    else if (kept.has(rel(e.file))) {
      status = "kept";
      unchanged.add(rel(e.file));
    } else if (
      e.status === "rewrite" &&
      JSON.stringify(JSON.parse(readFileSync(join(outDir, e.file), "utf8"))) === e.prior
    ) {
      status = "unchanged";
      unchanged.add(rel(e.file));
    } else status = e.isPage ? "written" : "copied";
    if (e.isPage) page = { file: rel(e.file), status: status === "copied" ? "written" : status };
    else copied.push({ file: rel(e.file), status: status as CopiedBlock["status"] });
    if (e.status === "rewrite" && status === "written") {
      const now = JSON.parse(readFileSync(join(outDir, e.file), "utf8")) as Json;
      for (const path of addedKeys(now, JSON.parse(e.priorText as string) as Json, ""))
        changes.push({ file: rel(e.file), path, kind: "key-restored" });
    }
    if (e.status === "rewrite") rewritten.add(rel(e.file));
  }
  // A no-op rerun must not narrate work it did not do; what still awaits a decision stays listed.
  const AWAITS: ChangeKind[] = ["ids-null", "lazy-without-section", "date-matcher"];
  // `ids-null-kept` is a standing decision, so it stays visible on every run.
  // On a rewrite the tidy steps were done by an earlier run: only the new writes (and the restored keys) are news.
  const REDONE: ChangeKind[] = [
    "lazy-unwrapped",
    "numeric-keys-joined",
    "type-renamed",
    "ids-null-dropped",
  ];
  const shown = changes.filter(
    (c) =>
      AWAITS.includes(c.kind) ||
      c.kind === "ids-null-kept" ||
      (!unchanged.has(c.file) && !(rewritten.has(c.file) && REDONE.includes(c.kind))),
  );

  const conflicts = [page, ...copied].filter((b) => b?.status === "conflict").length;
  const decide = shown.some((c) => AWAITS.includes(c.kind));
  const clean = conflicts === 0 && remaining === 0 && !decide;
  return {
    report: {
      page,
      copied,
      changes: shown,
      check: { source, remaining, ...(reason ? { reason } : {}) },
    },
    code: clean ? 0 : 1,
  };
}

const KIND_LABEL: Record<ChangeKind, string> = {
  "lazy-unwrapped": "async-rendering wrapper removed",
  "lazy-without-section": "wrapper that cannot be unwrapped (left) — DECIDE",
  "type-renamed": "legacy `__resolveType` renamed",
  "date-matcher": "`date` matcher has no v8 block — DECIDE",
  "ids-null-kept": "`ids: [null]` kept on purpose",
  "key-restored": "keys written that the target lacked (restored, or new in the source)",
  "unresolved-path": "unknown fields that could not be located (not removed)",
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
  if (report.page)
    out.push(
      `page   ${report.page.file}: ${report.page.status === "kept" ? "kept (unchecked)" : report.page.status}`,
    );
  for (const c of report.copied)
    out.push(
      `block  ${c.file}: ${c.status === "kept" ? "kept (unchecked)" : c.status}${c.status === "conflict" ? " (the target's own file is kept; not pruned)" : ""}`,
    );
  const kinds = [...new Set(report.changes.map((c) => c.kind))];
  for (const k of kinds) {
    const cs = report.changes.filter((c) => c.kind === k);
    out.push(`${String(cs.length).padStart(4)} ${KIND_LABEL[k]}`);
    // What awaits a decision is listed in full, one line per occurrence (the page or block file, and
    // the path inside it): the porter decides each one, and "… 7 more" would hide which.
    const cap = ["ids-null", "lazy-without-section", "date-matcher", "unresolved-path"].includes(k)
      ? cs.length
      : 5;
    for (const c of cs.slice(0, cap))
      out.push(`       ${c.file} ${c.path}${c.detail ? ` — ${c.detail}` : ""}`);
    if (cs.length > cap) out.push(`       … ${cs.length - cap} more (--json)`);
  }
  if (!kinds.length) out.push("   0 changes needed");
  const ck = report.check;
  out.push(
    ck.source === "unavailable"
      ? ck.reason === "failed"
        ? "check  UNCHECKED: `deco check --json` is in the target but gave no readable report (crash, timeout or not JSON); run it by hand and pass --prune-from"
        : "check  UNCHECKED: no `deco` in the target's node_modules/.bin; run `deco check --json > r.json` and pass --prune-from r.json"
      : ck.source === "report-file"
        ? "check  UNCHECKED: pruned from the report file only; run `deco check` to confirm"
        : `check  deco check ran: ${ck.remaining ?? "?"} problem(s) left in these files`,
  );
  console.log(out.join("\n"));
  return code;
}
