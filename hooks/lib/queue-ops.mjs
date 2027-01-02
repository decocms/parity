import { spawn, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { accessSync, constants, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";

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

/**
 * Shell words per simple command: split on `& | ; \n` outside quotes, quotes removed but their content kept as
 * ONE token (so `-R "acme/other"` and a quoted PR URL are seen, and a quoted body stays a single non-number).
 * Heredoc bodies are dropped first: an apostrophe in one would otherwise open a quote that swallows every later command.
 */
export function shellSegments(command) {
  const src = String(command ?? "").replace(/<<-?[ \t]*(['"]?)(\w+)\1[^\n]*\n[\s\S]*?\n[ \t]*\2[ \t]*(?=\n|$)/g, "\n");
  const segs = [];
  let toks = [];
  let cur = "";
  let has = false;
  let q = "";
  const word = () => { if (has) toks.push(cur); cur = ""; has = false; };
  const end = () => { word(); if (toks.length) segs.push(toks); toks = []; };
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (q) {
      if (c === q) q = "";
      else if (q === '"' && c === "\\" && i + 1 < src.length) cur += src[++i];
      else cur += c;
    } else if (c === '"' || c === "'") { q = c; has = true; }
    else if (c === "\\" && i + 1 < src.length) { cur += src[++i]; has = true; }
    else if (/\s/.test(c) && c !== "\n") word();
    else if (c === "\n" || c === "&" || c === "|" || c === ";") end();
    else { cur += c; has = true; }
  }
  end();
  return segs;
}

/** merge/close flags whose NEXT token is a value, never the PR. */
const VALUE_FLAGS = new Set(["--body", "-b", "--body-file", "-F", "--subject", "-t", "--match-head-commit", "--author-email", "-A", "--comment", "-c"]);

/** Candidate ops from the command text: `{op, n, repo?}`. `create` has no number until gh prints its URL. */
export function ghOps(command, output = "") {
  const ops = [];
  const creates = [];
  for (const toks of shellSegments(command)) {
    const at = toks.findIndex((t, i) => t === "gh" && toks[i + 1] === "pr" && /^(merge|close|create)$/.test(toks[i + 2] ?? ""));
    if (at < 0) continue;
    const op = toks[at + 2];
    const rest = toks.slice(at + 3);
    let repo;
    let positional;
    for (let i = 0; i < rest.length; i++) {
      const t = rest[i];
      const eq = t.match(/^(?:--repo|-R)=(.+)$/);
      if (eq) repo = eq[1];
      else if (t === "--repo" || t === "-R") repo = rest[++i];
      else if (VALUE_FLAGS.has(t)) i++;
      else if (!positional && !t.startsWith("-") && (/^#?\d+$/.test(t) || PR_URL.test(t))) positional = t;
    }
    if (op === "create") { creates.push({ repo }); continue; }
    if (!positional) continue;
    const url = positional.match(PR_URL);
    ops.push({ op, n: Number(url?.[2] ?? positional.replace("#", "")), repo: url?.[1] ?? repo });
  }
  // gh prints one URL per create, in order. Pair them only when the counts agree: with more URLs than creates
  // (a view, an echo) or fewer (a failed create) a create cannot be told from its neighbour, and the
  // `parity queue sync` listing links it later. Never "the first URL anywhere".
  if (creates.length) {
    const urls = [];
    for (const m of String(output ?? "").matchAll(new RegExp(PR_URL.source, "gi")))
      if (!urls.some((u) => u[1].toLowerCase() === m[1].toLowerCase() && u[2] === m[2])) urls.push(m);
    if (urls.length === creates.length)
      creates.forEach((c, i) => {
        if (c.repo && c.repo.toLowerCase() !== urls[i][1].toLowerCase()) return;
        ops.push({ op: "create", n: Number(urls[i][2]), repo: urls[i][1] });
      });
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
 * Mutates; mirror of
 * `linkPrCards` in packages/parity/src/hub/queue.ts.
 */
export function linkCards(queue, { n, title, headRefName }, { repo } = {}) {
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
    if (own.includes(n) || (raw && !own.length)) return; // unreadable `pr` is never overwritten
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
  // Re-read INSIDE the write lock: the detached sync and this hook both read-modify-write this file.
  withWriteLock(dir, () => {
    // Keys other than `cards` belong to other writers (`board`, from `parity qa cards sync`): kept.
    let rest = {};
    try {
      const o = JSON.parse(readFileSync(join(dir, "queue-sync.json"), "utf8"));
      if (isRow(o)) rest = o;
    } catch {}
    const cards = readOverlay(dir);
    for (const [id, p] of Object.entries(patches)) {
      const was = { ...cards[id]?.was, ...p.was };
      cards[id] = { ...cards[id], ...p, ...(Object.keys(was).length ? { was } : {}) };
    }
    const file = join(dir, "queue-sync.json");
    writeFileSync(`${file}.${process.pid}.tmp`, `${JSON.stringify({ ...rest, cards }, null, 2)}\n`);
    renameSync(`${file}.${process.pid}.tmp`, file);
  });
}

// ---- lock files. Mirror of packages/parity/src/hub/dir-lock.ts + queue-sync-launch.ts (tests/hub/dir-lock.test.ts compares the constants) ----
/** A sync's longest run (one 10 s `gh pr list` + the 4.5 s per-PR bound, in parallel) plus a minute of slack. */
export const LOCK_STALE_MS = 10_000 + 4_500 + 60_000;
const WRITE_LOCK_STALE_MS = 10_000;
const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/** Process start time as `ps` prints it, in the C locale (why: startOf in src/hub/dir-lock.ts). "" when ps cannot say. */
export function startOf(pid) {
  try {
    const r = spawnSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", timeout: 2000, env: { ...process.env, LC_ALL: "C" } });
    return r.status === 0 ? r.stdout.trim() : "";
  } catch {
    return "";
  }
}
const C_LSTART = /^[A-Z][a-z]{2} [A-Z][a-z]{2} [ \d]\d \d\d:\d\d:\d\d \d{4}$/;
const nums = (s) => (s.match(/\d+/g) ?? []).map(Number);
/** Same as `sameStart` in src/hub/dir-lock.ts: a lock written in another locale is matched on its numbers. */
export function sameStart(now, pst) {
  if (now === pst) return true;
  if (!now || C_LSTART.test(pst)) return false;
  const left = nums(pst);
  const want = nums(now);
  return want.length > 0 && want.every((n) => { const i = left.indexOf(n); if (i < 0) return false; left.splice(i, 1); return true; });
}
/** Is `pid` a live process (EPERM = alive), and, given `pst`, the one that started then. Same as `alive` in src/hub/dir-lock.ts. */
export const alive = (pid, pst) => {
  try { process.kill(pid, 0); } catch (e) { if (e.code !== "EPERM") return false; }
  return !pst || sameStart(startOf(pid), pst);
};

/** A takeover holds `<lock>.break` for microseconds; one older than this is a breaker that died inside it. */
const BREAK_STALE_MS = 2000;

/**
 * Claim `lock` (O_EXCL create). A stale holder is taken over only by the one claimant holding `<lock>.break`
 * (O_EXCL too), which re-reads the lock under it and removes it only while it is still the stale one it judged.
 * Taking over without that mutex (rename the stale file away, link it back when the rename turned out to move a
 * winner's fresh lock) left the lock path empty during the give-back, and a third claimant's plain create landed
 * there: two holders (#809). With one breaker at a time nobody moves a lock it did not judge, so there is no
 * give-back and no window.
 */
export function claimLock(lock, staleMs, rec) {
  const body = JSON.stringify(rec);
  const create = () => { try { writeFileSync(lock, body, { flag: "wx" }); return "ok"; } catch (e) { return e.code === "EEXIST" ? "held" : "error"; } };
  const first = create();
  if (first !== "held") return first === "ok";
  let seen, mtime;
  try { seen = readFileSync(lock, "utf8"); mtime = statSync(lock).mtimeMs; } catch { return false; }
  const l = (() => { try { return JSON.parse(seen) ?? {}; } catch { return {}; } })();
  const age = Date.now() - (Number(l.start) || mtime);
  // No readable pid: a claimer between its create and its write, or garbage; garbage ages out in seconds.
  const pid = Number(l.pid);
  if (pid > 0 ? age < staleMs && alive(pid, l.pst) : age < 2000) return false;
  const brk = `${lock}.break`;
  try { writeFileSync(brk, "", { flag: "wx" }); } catch {
    // Another claimant is taking it over (it, or a plain create, wins). A dead breaker's file is cleared for the next try.
    // ponytail: two claimants clearing the same dead breaker at once can both break; needs a breaker killed mid-takeover.
    try { if (Date.now() - statSync(brk).mtimeMs > BREAK_STALE_MS) unlinkSync(brk); } catch {}
    return false;
  }
  try {
    let now = null;
    try { now = readFileSync(lock, "utf8"); } catch {} // released since: fall through to a plain create
    if (now !== null) {
      if (now !== seen) return false; // taken over (or rewritten by launchSync) since we judged it
      unlinkSync(lock);
    }
    return create() === "ok";
  } catch {
    return false;
  } finally {
    try { unlinkSync(brk); } catch {}
  }
}

/** Remove `lock` only while it is still the one `rec` wrote (matched by token). */
export function releaseLock(lock, rec) {
  try {
    if (JSON.parse(readFileSync(lock, "utf8")).token === rec.token) unlinkSync(lock);
  } catch {}
}

/** Run `f` holding the short write lock (`queue-sync.write.lock`) that serializes writers of queue-sync.json / pr-state.json. Proceeds unlocked after 3 s rather than lose the write. */
export function withWriteLock(dir, f) {
  const lock = join(dir, "queue-sync.write.lock");
  const rec = { pid: process.pid, start: Date.now(), pst: "", token: randomBytes(8).toString("hex") };
  const end = Date.now() + 3000;
  let held = claimLock(lock, WRITE_LOCK_STALE_MS, rec);
  while (!held && Date.now() < end) { sleep(20); held = claimLock(lock, WRITE_LOCK_STALE_MS, rec); }
  try { return f(); } finally { if (held) releaseLock(lock, rec); }
}

/** Mirror of `syncDue` in packages/parity/src/hub/pr-state.ts: the normal cadence, or the failure backoff (15 min after one failed sync, an hour after two). */
export function syncDue(dir, everyMs, now = Date.now()) {
  let c = {};
  try { c = JSON.parse(readFileSync(join(dir, "pr-state.json"), "utf8")) ?? {}; } catch { /* none yet */ }
  const synced = Number(c.syncedAt) || 0;
  const streak = Number(c.syncFail?.streak) || 0;
  if (streak <= 0) return now - synced >= everyMs;
  return now - Math.max(synced, Number(c.syncFail.at) || 0) >= Math.max(everyMs, [15, 60][Math.min(streak, 2) - 1] * 60_000);
}

export const onPath = (bin) =>
  (bin.includes("/") ? [bin] : String(process.env.PATH ?? "").split(delimiter).filter(Boolean).map((d) => join(d, bin))).some((f) => {
    try { accessSync(f, constants.X_OK); return statSync(f).isFile(); } catch { return false; }
  });

/**
 * Start `parity queue sync` DETACHED and return at once. The Stop hook's own budget (20 s) killed a
 * first sync mid-way — after it emitted its events, before it wrote — so the sync must outlive the
 * hook. `.parity/queue-sync.lock` (`{pid, start, pst, token}`) keeps two from running at once: live while its
 * pid is (pid AND start time, so a reused pid does not hold it) and it is under LOCK_STALE_MS old. The sync removes
 * it on exit (the token rides in PARITY_QUEUE_SYNC_TOKEN); the age bound only catches a killed one.
 * Returns false when another sync holds the lock or `parity` is not on PATH (checked first: spawn
 * reports a missing binary asynchronously, after this function has said true).
 */
export function launchSync(dir, bin = "parity") {
  if (!onPath(bin)) return false;
  const lock = join(dir, "queue-sync.lock");
  const rec = { pid: process.pid, start: Date.now(), pst: startOf(process.pid), token: randomBytes(8).toString("hex") };
  if (!claimLock(lock, LOCK_STALE_MS, rec)) return false;
  try {
    const child = spawn(bin, ["queue", "sync", "--dir", dir], { detached: true, stdio: "ignore", env: { ...process.env, PARITY_QUEUE_SYNC_TOKEN: rec.token } });
    child.on("error", () => releaseLock(lock, rec));
    child.unref();
    if (!child.pid) { releaseLock(lock, rec); return false; }
    // The lock now names the sync, not this hook (which exits within the second).
    const next = `${lock}.${process.pid}.tmp`;
    writeFileSync(next, JSON.stringify({ pid: child.pid, start: Date.now(), pst: startOf(child.pid), token: rec.token }));
    renameSync(next, lock);
    return true;
  } catch {
    releaseLock(lock, rec);
    return false;
  }
}
