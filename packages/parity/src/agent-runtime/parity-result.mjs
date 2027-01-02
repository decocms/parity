// Reads an agent's closing `PARITY_RESULT: {…}` line. Shared by the plugin's lifecycle hook and the hub's
// dispatch(), so an agent's verdict means the same whoever started it.

import { brief } from "./redact.mjs";

const str = (v) => (typeof v === "string" && v ? v : undefined);

/** The agents whose job is to judge. */
export const GATES = new Set(["reviewer", "card-reviewer", "security", "qa"]);

// The last PARITY_RESULT line is the agents' own contract (agents/*.md).
export function result(text) {
  const lines = String(text ?? "").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/PARITY_RESULT:\s*(\{.*\})\s*$/);
    if (!m) continue;
    try {
      const r = JSON.parse(m[1]);
      const ok = typeof r.ok === "boolean" ? r.ok : typeof r.approved === "boolean" ? r.approved : undefined;
      return {
        ok,
        signal: str(r.signal) ? brief(r.signal, 160) : undefined,
        // The gap an agent declared when it wrote its own script (agents/fixer.md): `parity timeline` lists it.
        probeGap: str(r.probeGap) ? brief(r.probeGap, 200) : undefined,
        toolsSkipped: skipped(r.toolsSkipped),
      };
    } catch {
      return {};
    }
  }
  return {};
}

// Why an agent left a tool it was offered (#1081): optional, and never asked again. Only the names and the
// reason's word are kept as given; a `why` outside the list is "not said", never guessed into one.
export const SKIP_WHY = new Set([
  "not-needed",
  "did-not-know-how",
  "too-slow",
  "failed",
  "output-unusable",
  "wrong-tool",
]);
const NAME = /^[\w:. -]{1,60}$/;
function skipped(v) {
  if (!Array.isArray(v)) return undefined;
  const out = v.slice(0, 20).flatMap((x) => {
    const tool = str(x?.tool)
      ?.trim()
      .replace(/^parity\s+/, "");
    if (!tool || !NAME.test(tool)) return [];
    const why = SKIP_WHY.has(x.why) ? x.why : undefined;
    const instead = str(x.instead)?.trim();
    return [
      {
        tool,
        ...(why ? { why } : {}),
        ...(instead && NAME.test(instead) ? { instead } : {}),
        ...(str(x.text) ? { text: brief(x.text, 160) } : {}),
      },
    ];
  });
  return out.length ? out : undefined;
}

// A blocker as text, and the key that names its finding apart from the words: its `id`, else its file and
// rule. The line or range is dropped from the file: a fix above it moves it, and it is still the same finding.
// A plain string has no key, so it can only be read as the finding it was before (`keys` in `verdictOf`).
function blocker(x) {
  if (typeof x === "string") return x ? { text: x } : undefined;
  if (!x || typeof x !== "object") return undefined;
  const id = str(x.id)?.trim();
  const file = str(x.file)
    ?.trim()
    .replace(/(:\d+(-\d+)?(:\d+)?|#L\d+(-L?\d+)?)$/, "")
    .replace(/\\/g, "/")
    .replace(/^(\.\/)+/, "");
  const rule = str(x.rule)?.trim().toLowerCase();
  const text = [str(x.rule), str(x.file), str(x.what)].filter(Boolean).join(" — ") || id;
  if (!text) return undefined;
  return { text, key: id ? `id:${id}` : file && rule ? `${file}|${rule}` : undefined };
}

// A gate that could not judge refused nothing: it says so, or names no blocker and no finding. Also for a
// `review-verdict` on the log from before `verdict: "inconclusive"` existed, which was written as `changes`. With no
// `reasons` at all (a person's own event) the word stands. A fixer sent for it had nothing to fix, and was paid.
// A gate that could not measure one thing and still named a defect (`keys`: its file and rule) did judge: read as
// no verdict, the same gate ran again only to name the same defect.
const UNSURE = /^inconclusive\b/i;
export const judgedNothing = (e) =>
  e.verdict === "inconclusive" ||
  (e.verdict !== "approve" &&
    ((UNSURE.test(e.detail ?? "") && !e.keys?.length) || (Array.isArray(e.reasons) && !e.reasons.length)));

// A gate's own decision, from its PARITY_RESULT: `approved` (reviewer, security, qa) with the
// blockers, else the findings, as reasons. No `approved` = no verdict: a gate that died on an API
// error or answered in counts only (card-reviewer) judged nothing, and nothing is written for it.
// `keys` only when EVERY reason has one: a refusal that is partly free text may repeat the last one,
// and the router reads it as a repeat (`router.ts`, MAX_JUDGE_REFUSALS).
export function verdictOf(text) {
  const lines = String(text ?? "").split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/PARITY_RESULT:\s*(\{.*\})\s*$/);
    if (!m) continue;
    try {
      const r = JSON.parse(m[1]);
      if (typeof r.approved !== "boolean") return undefined;
      const list = (v) => (Array.isArray(v) ? v.map(blocker).filter(Boolean) : []);
      const all = list(r.blockers).length ? list(r.blockers) : list(r.findings);
      const keyed = all.length > 0 && all.every((b) => b.key);
      const keys = keyed ? [...new Set(all.map((b) => brief(b.key, 200)))] : undefined;
      // The fixer works from these words (`cameBack`, page-loop-steps.ts): at 200 characters they ended
      // before saying what to change.
      const reasons = all.slice(0, 8).map((b) => brief(b.text, 800));
      const detail = str(r.verdict) ? brief(r.verdict, 40) : undefined;
      return {
        // Approved and inconclusive at once is no approval: what was not judged never passes.
        verdict:
          r.approved && !UNSURE.test(detail ?? "")
            ? "approve"
            : judgedNothing({ reasons, detail, keys })
              ? "inconclusive"
              : "changes",
        reasons,
        detail,
        ...(keys ? { keys } : {}),
      };
    } catch {
      return undefined;
    }
  }
  return undefined;
}
