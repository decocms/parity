import { spawn } from "node:child_process";
import { readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// A `gh pr merge|create|close` that succeeded moves the queue card that carries that PR, at
// once, so the board never waits for an orchestrator to remember. Pure parsing here; the hook
// (queue-from-gh.mjs) does the I/O. The CLI's `parity queue sync` is the safety net for anything
// this misses, and applies the same rules with GitHub as the witness.
//
// The decision is read from the COMMAND, then confirmed by GitHub (`gh pr view`), never from gh's
// output text: gh prints "Merged pull request #n" only when stdout is a TTY, and Claude Code's Bash
// tool is not one, so a hook keyed on that text never fired. The command says what was attempted,
// the view says whether it happened (`--auto`, a refused merge, a failing `a; gh pr merge 5`).

const CLOSED_NOTE = "PR closed without merge";
const PR_URL = /https?:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)/i;

/** Candidate ops from the command text: `{op, n, repo?}`. `create` has no number until gh prints its URL. */
export function ghOps(command, output = "") {
  const cmd = String(command ?? "");
  const ops = [];
  // Each `gh pr <verb> ...` runs to the next shell separator; quoted flag values (bodies, titles) are dropped first.
  for (const m of cmd.replace(/"[^"]*"|'[^']*'/g, " ").matchAll(/\bgh\s+pr\s+(merge|close|create)\b([^&|;\n]*)/g)) {
    const [, op, rest] = m;
    const repo = rest.match(/(?:--repo|-R)[\s=]+(\S+)/)?.[1];
    if (op === "create") {
      const u = String(output ?? "").match(PR_URL);
      if (u) ops.push({ op, n: Number(u[2]), repo: u[1] });
      continue;
    }
    // The PR is the first positional: a number, `#n`, or a PR URL. Flag values that are bare numbers
    // do not exist for merge/close, so the first numeric token is it.
    for (const t of rest.split(/\s+/)) {
      const bare = t.match(/^#?(\d+)$/);
      const url = t.match(PR_URL);
      if (bare || url) {
        ops.push({ op, n: Number(bare?.[1] ?? url?.[2]), repo: url?.[1] ?? repo });
        break;
      }
    }
  }
  return ops.filter((o, i) => ops.findIndex((x) => x.op === o.op && x.n === o.n) === i);
}

/** Does GitHub's view (`gh pr view --json state,mergedAt`) say the op happened? `null` view = unknown. */
export function confirms({ op }, view) {
  if (!view || typeof view !== "object") return null;
  const st = String(view.state ?? "").toUpperCase();
  if (op === "merge") return st === "MERGED" || !!view.mergedAt;
  if (op === "close") return st === "CLOSED" && !view.mergedAt;
  return st === "OPEN";
}

/** The legacy TTY text, accepted only when GitHub could not be asked (offline, no auth). */
export function ttyConfirms({ op, n }, output) {
  const word = op === "merge" ? "Merged" : op === "close" ? "Closed" : null;
  return !!word && new RegExp(`${word} pull request\\s+[^\\s#]*#${n}\\b`, "i").test(String(output ?? ""));
}

/**
 * `pr` is a bare number, `#n`, or a PR URL of THIS repo, comma/space separated; any other word makes
 * the field unreadable (`[]`). Mirror of `prNumbers` in packages/parity/src/hub/queue.ts.
 */
export function prNumbers(pr, repo) {
  const out = [];
  for (const t of String(pr ?? "").split(/[\s,;]+/).filter(Boolean)) {
    const bare = /^#?(\d+)$/.exec(t);
    const url = /^https?:\/\/github\.com\/([^/\s]+\/[^/\s]+)\/pull\/(\d+)(?:[/?#].*)?$/i.exec(t);
    if (!bare && !url) return [];
    if (url && url[1].toLowerCase() !== String(repo ?? "").toLowerCase()) continue;
    const n = Number(bare?.[1] ?? url?.[2]);
    if (n > 0 && !out.includes(n)) out.push(n);
  }
  return out;
}

/**
 * Cards named by a PR's title or branch (`fwup CHECK-ZERO-4: ...`, `fwup/f-thumb-s-map`), and the PR
 * appended to their `pr`. The PR is usually opened by `runner`, whose dispatch names no card, so the id
 * in the title is the only link there is. Tokens are maximal `[a-z0-9]+(-[a-z0-9]+)*` runs, so a
 * hyphenated id stays whole and `+`, `/`, `:` separate ids. A token equal to an id is an exact hit and
 * ends the search for that token; only with no exact card does the longest id that is a prefix at a
 * hyphen boundary match (title CHECK-ZERO-4, no such card, card CHECK-ZERO), and `via` says so.
 * An id needs a digit or hyphen: a bare word card ("A", "home") would match ordinary prose.
 * `only` (queue sync: the ids that had no PR when the pass began) leaves every other card alone, while an eligible card still collects all its PRs. Mutates; mirror of
 * `linkPrCards` in packages/parity/src/hub/queue.ts.
 */
export function linkCards(queue, { n, title, headRefName }, { repo, only } = {}) {
  const rows = (Array.isArray(queue) ? queue : []).filter(
    (o) => o && typeof o === "object" && /[\d-]/.test(String(o.id ?? "")) && String(o.id).trim(),
  );
  const ids = rows.map((o) => String(o.id).trim().toLowerCase());
  const hits = new Map();
  const text = `${title ?? ""}\n${headRefName ?? ""}`.toLowerCase();
  for (const tok of text.match(/[a-z0-9]+(?:-[a-z0-9]+)*/g) ?? []) {
    if (ids.includes(tok)) {
      hits.set(tok, "exact");
      continue;
    }
    const pre = ids.filter((i) => tok.startsWith(`${i}-`));
    const best = Math.max(0, ...pre.map((i) => i.length));
    for (const i of pre) if (i.length === best && !hits.has(i)) hits.set(i, `prefix:${tok}`);
  }
  const linked = [];
  rows.forEach((o, k) => {
    const via = hits.get(ids[k]);
    if (!via) return;
    const raw = String(o.pr ?? "").trim();
    const own = prNumbers(raw, repo);
    if (own.includes(n) || (raw && !own.length) || (only && !only.has(String(o.id)))) return; // unreadable `pr` is never overwritten
    o.pr = [...own, n].join(",");
    linked.push({ card: String(o.id), via });
  });
  return linked;
}

const idOf = (o) => String(o.id ?? o.title ?? o.card ?? "");

/**
 * Patch `queue` (mutates) for one op. `merged` is every PR known merged (events + this one): a
 * card carried by several PRs is done only when all of them are. Returns the change or null.
 */
export function applyOp(queue, { op, n }, { merged = new Set(), card, repo } = {}) {
  for (const o of Array.isArray(queue) ? queue : []) {
    if (!o || typeof o !== "object") continue;
    const own = prNumbers(o.pr, repo);
    const from = String(o.status ?? "todo");
    const move = (to, extra) => {
      Object.assign(o, { status: to }, extra);
      // Our own closed-without-merge note goes once the card moves on; anyone else's stays.
      if (o.note === CLOSED_NOTE && !extra.note) delete o.note;
      return { card: idOf(o), pr: String(o.pr ?? n), from, to };
    };
    if (op === "create") {
      if (!card || idOf(o) !== card || from === "deferred") continue;
      if (String(o.pr ?? "").trim() && !own.length) continue; // unreadable `pr`: do not overwrite it
      o.pr = [...new Set([...own, n])].join(",");
      return move("in_review", { prState: "open" });
    }
    if (!own.includes(n)) continue;
    if (op === "merge") {
      if (!own.every((p) => p === n || merged.has(p))) continue;
      if (from === "deferred" && o.reason) continue;
      if (from === "done") continue;
      return move("done", { prState: "merged", mergedAt: new Date().toISOString() });
    }
    // close: only a card whose every PR is this one goes back; a done card is not demoted on a hunch.
    if (own.length !== 1 || from === "done" || from === "deferred" || from === "todo") continue;
    return move("todo", { prState: "closed", note: CLOSED_NOTE });
  }
  return null;
}

// ---- the sync overlay: `.parity/queue-sync.json` (mirror of packages/parity/src/hub/queue-overlay.ts) ----
// The orchestrator rewrites all of migration.json once per cycle, so a queue patched there by the hook is
// lost; the hook writes only this file and every reader merges it over the queue.
const FIELDS = ["pr", "status", "prState", "mergedAt", "note"];
const isRow = (r) => !!r && typeof r === "object" && !Array.isArray(r);

export function readOverlay(dir) {
  try {
    const c = JSON.parse(readFileSync(join(dir, "queue-sync.json"), "utf8")).cards;
    return isRow(c) ? c : {};
  } catch {
    return {};
  }
}

/** `pr` lists: base's numbers first, then the overlay's it lacks, minus `unlink` (as `unionPr` in the package). */
function unionPr(base, extra, unlink = []) {
  const b = String(base ?? "").trim();
  const add = String(extra ?? "").split(/[\s,;]+/).filter((t) => t && !new RegExp(`(?<!\\d)${t.replace(/\D/g, "") || "x"}(?!\\d)`).test(b));
  const out = (b ? [b, ...add] : add).join(",");
  const drop = unlink.map((n) => String(n).replace(/\D/g, "")).filter(Boolean);
  if (!drop.length) return out;
  return out.split(/[\s,;]+/).filter((t) => t && !drop.includes(t.replace(/\D/g, ""))).join(",");
}

/** A copy of `queue` with the overlay applied (the same merge as `mergeQueue` in the package; tests/hub/queue-overlay.test.ts runs one table against both). */
export function mergeQueue(queue, overlay) {
  const base = Array.isArray(queue) ? queue : [];
  const have = new Set(base.filter(isRow).map((r) => idOf(r).toLowerCase()));
  // Observed rows (a dispatched card with no queue row): appended only while the base has none of that id.
  const extra = Object.entries(overlay).flatMap(([id, p]) => (p.observed && !have.has(id.toLowerCase()) ? [{ ...p.observed, id }] : []));
  return [...base, ...extra].map((r) => {
    const p = isRow(r) ? overlay[idOf(r)] : undefined;
    if (!isRow(r)) return r;
    const o = { ...r }; // a copy: callers mutate it, and `diffOverlay` needs the raw rows untouched for `was`
    if (!p) return o;
    for (const [k, v] of Object.entries(p)) {
      if (v === undefined || k === "was" || k === "prUnlink" || k === "observed") continue;
      const edited = p.was && k in p.was && JSON.stringify(r[k] ?? null) !== JSON.stringify(p.was[k] ?? null);
      if (k === "pr") {
        if (String(o.pr ?? "").trim() && !/\d/.test(String(o.pr))) continue; // free text is the orchestrator's own
        o.pr = unionPr(o.pr, edited ? "" : v, p.prUnlink);
      } else if (edited) continue;
      else if (v === null) delete o[k];
      else o[k] = v;
    }
    return o;
  });
}

/** Patches that turn `before` into `after` (same rows, mutated in between); `raw` = migration.json's rows, for `was`. */
export function diffOverlay(before, after, raw) {
  const out = {};
  const rawRows = new Map();
  for (const r of Array.isArray(raw) ? raw : []) if (isRow(r)) rawRows.set(idOf(r), r);
  after.forEach((a, i) => {
    const b = before[i];
    if (!isRow(a) || !isRow(b)) return;
    for (const k of FIELDS) {
      if (JSON.stringify(a[k]) === JSON.stringify(b[k])) continue;
      const id = idOf(a);
      if (!id) continue;
      out[id] = { ...out[id], [k]: a[k] === undefined ? null : a[k] };
      const rr = rawRows.get(id);
      if (rr) out[id].was = { ...out[id].was, [k]: rr[k] ?? null };
    }
  });
  return out;
}

export function patchOverlay(dir, patches) {
  if (!Object.keys(patches).length) return;
  const cards = readOverlay(dir);
  for (const [id, p] of Object.entries(patches)) {
    const was = { ...cards[id]?.was, ...p.was };
    cards[id] = { ...cards[id], ...p, ...(Object.keys(was).length ? { was } : {}) };
  }
  const file = join(dir, "queue-sync.json");
  writeFileSync(`${file}.${process.pid}.tmp`, `${JSON.stringify({ cards }, null, 2)}\n`);
  renameSync(`${file}.${process.pid}.tmp`, file);
}

const LOCK_STALE_MS = 5 * 60_000;
const alive = (pid) => { try { process.kill(pid, 0); return true; } catch (e) { return e.code === "EPERM"; } };

/**
 * Start `parity queue sync` DETACHED and return at once. The Stop hook's own budget (20 s) killed a
 * first sync mid-way — after it emitted its events, before it wrote — so the sync must outlive the
 * hook. `.parity/queue-sync.lock` (`{pid, start}`, claimed with O_EXCL) keeps two from running at
 * once; it is live while its pid is and it is under 5 minutes old, so a killed sync cannot wedge it.
 * Returns false when another sync holds the lock or `parity` cannot be started.
 */
export function launchSync(dir) {
  const lock = join(dir, "queue-sync.lock");
  const claim = () => writeFileSync(lock, JSON.stringify({ pid: process.pid, start: Date.now() }), { flag: "wx" });
  try {
    try { claim(); } catch (e) {
      if (e.code !== "EEXIST") return false;
      const l = (() => { try { return JSON.parse(readFileSync(lock, "utf8")); } catch { return {}; } })();
      if (Date.now() - Number(l.start) < LOCK_STALE_MS && alive(Number(l.pid))) return false;
      unlinkSync(lock);
      claim();
    }
    const child = spawn("parity", ["queue", "sync", "--dir", dir], { detached: true, stdio: "ignore" });
    child.on("error", () => { try { unlinkSync(lock); } catch {} });
    child.unref();
    if (child.pid) writeFileSync(lock, JSON.stringify({ pid: child.pid, start: Date.now() }));
    return true;
  } catch {
    return false;
  }
}
