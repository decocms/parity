// A `gh pr merge|create|close` that succeeded moves the queue card that carries that PR, at
// once, so the board never waits for an orchestrator to remember. Pure parsing here; the hook
// (queue-from-gh.mjs) does the I/O. The CLI's `parity queue sync` is the safety net for anything
// this misses, and applies the same rules with GitHub as the witness.
//
// The decision is read from the command's OUTPUT, not its text: a failed or `--auto` merge
// prints no "Merged pull request", so a chained `a && gh pr merge 5` that did not merge moves nothing.

export function ghOps(command, output) {
  const cmd = String(command ?? "");
  const out = String(output ?? "");
  const ops = [];
  if (/\bgh\s+pr\s+merge\b/.test(cmd))
    for (const m of out.matchAll(/Merged pull request\s+[^\s#]*#(\d+)/gi)) ops.push({ op: "merge", n: Number(m[1]) });
  if (/\bgh\s+pr\s+close\b/.test(cmd))
    for (const m of out.matchAll(/Closed pull request\s+[^\s#]*#(\d+)/gi)) ops.push({ op: "close", n: Number(m[1]) });
  if (/\bgh\s+pr\s+create\b/.test(cmd)) {
    const m = out.match(/\/pull\/(\d+)\b/);
    if (m) ops.push({ op: "create", n: Number(m[1]) });
  }
  return ops.filter((o, i) => ops.findIndex((x) => x.op === o.op && x.n === o.n) === i);
}

const nums = (v) => [...new Set((String(v ?? "").match(/\d+/g) ?? []).map(Number))];
const idOf = (o) => String(o.id ?? o.title ?? o.card ?? "");

/**
 * Patch `queue` (mutates) for one op. `merged` is every PR known merged (events + this one): a
 * card carried by several PRs is done only when all of them are. Returns the change or null.
 */
export function applyOp(queue, { op, n }, { merged = new Set(), card } = {}) {
  for (const o of Array.isArray(queue) ? queue : []) {
    if (!o || typeof o !== "object") continue;
    const own = nums(o.pr);
    const from = String(o.status ?? "todo");
    const move = (to, extra) => {
      Object.assign(o, { status: to }, extra);
      return { card: idOf(o), pr: String(o.pr ?? n), from, to };
    };
    if (op === "create") {
      if (!card || idOf(o) !== card || from === "deferred") continue;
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
    return move("todo", { prState: "closed", note: "PR closed without merge" });
  }
  return null;
}
