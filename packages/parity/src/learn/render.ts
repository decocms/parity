import type { Cluster, LearnReport } from "./analyze.ts";
import type { Draft } from "./draft.ts";

const dur = (ms: number) => {
  const m = Math.round(ms / 60_000);
  return m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m` : `${m}m`;
};
const k = (n: number) =>
  n >= 1e6 ? `${(n / 1e6).toFixed(2)}M` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}k` : String(n);
const tok = (t: { total: number; measuredRuns: number }, of?: number) =>
  t.measuredRuns
    ? `${k(t.total)} (${t.measuredRuns}${of !== undefined ? `/${of}` : ""} runs measured)`
    : "not measured";
const pct = (a: number, b: number) => (b ? `${Math.round((a / b) * 100)}%` : "n/a");
const STATUS: Record<Cluster["status"], string> = {
  gap: "GAP — no knowledge file",
  "covered-not-loaded": "covered, NOT loaded",
  covered: "covered and loaded",
};

function defects(d: LearnReport["totals"]["defects"]): string {
  if (!d.total) return "Defects shipped by work that succeeded: none recorded.";
  const by = Object.entries(d.byFoundBy)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([k, n]) => `${k} ${n}`)
    .join(", ");
  const src = d.guessed
    ? `${d.fromEvents} from card-followup/review-verdict, ${d.guessed} guessed from an old log`
    : "all from card-followup/review-verdict";
  return `Defects shipped by work that succeeded: ${d.total} (found by ${by}; ${src})${d.unattributed ? `, ${d.unattributed} not pinned on a run` : ""}.`;
}

export function renderLearn(r: LearnReport, drafts: Draft[]): string {
  const t = r.totals;
  const L: string[] = [];
  L.push(
    `# parity learn — ${r.migrations.length} migration(s), ${t.runs} agent run(s)`,
    "",
    "## Where it went wrong",
    "",
    `- ${t.failed} run(s) did not succeed (${pct(t.failed, t.runs)}), ${dur(t.failedMs)} of agent time; ${t.reworked} had to be redone.`,
    `- Tokens: ${tok(t.tokens, t.runs)} in total, ${tok(t.wastedTokens)} spent on runs that did not succeed${t.tokens.total && t.wastedTokens.measuredRuns ? ` (${pct(t.wastedTokens.total, t.tokens.total)})` : ""}.`,
    `- Hand-written scripts: ${t.scripts.measuredRuns ? t.scripts.total : "not measured"}; command gaps reported: ${t.toolGaps}.`,
    `- Failure patterns: ${t.gaps} gap(s) with no knowledge file, ${t.coveredNotLoaded} covered but not loaded, ${t.covered} covered and loaded.`,
    `- ${defects(t.defects)}`,
    "",
  );
  if (r.migrations.length > 1) {
    L.push(
      "## Would shared memory have helped?",
      "",
      "| migration | started | runs | failed | failures seen in an earlier migration | tokens | on failures |",
      "|---|---|---:|---:|---:|---:|---:|",
    );
    for (const m of [...r.migrations].sort((a, b) => (a.from ?? "").localeCompare(b.from ?? ""))) {
      const o = m.outcomes;
      const failed = o.failed + o.denied + o.orphaned + o["api-error"];
      L.push(
        `| ${m.name} | ${m.from?.slice(0, 10) ?? "?"} | ${m.runs} | ${failed} | ${m.failuresSeenBefore}/${m.failuresWithSignal} (${pct(m.failuresSeenBefore, m.failuresWithSignal)}) | ${tok(m.tokens)} | ${tok(m.wastedTokens)} |`,
      );
    }
    L.push("");
  }
  L.push("## Patterns", "");
  const draftOf = new Map(drafts.map((d) => [d.cluster, d]));
  for (const c of r.clusters) {
    const d = draftOf.get(c.id);
    L.push(
      `### ${c.kind === "tool-gap" ? "Command gap" : STATUS[c.status]}: ${c.label}`,
      "",
      `- ${c.runs.length}× in ${c.migrations.length} migration(s): ${c.migrations.join(", ")} · agents: ${c.agents.join(", ")}`,
      `- cost: ${dur(c.durationMs)}, ${tok(c.tokens)}`,
    );
    if (c.coverage)
      L.push(
        `- knowledge: \`${c.coverage.path}\` (match ${c.coverage.score}) — "${c.coverage.when}"`,
      );
    if (d) L.push(`- proposal (${d.by}): ${d.kind === "tool-issue" ? "issue" : `\`${d.path}\``}`);
    L.push("");
  }
  if (r.notes.length) L.push("## Notes", "", ...r.notes.map((n) => `- ${n}`), "");
  return L.join("\n");
}
