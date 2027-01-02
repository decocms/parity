import { existsSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { agentKitRoot } from "../agent-kit.ts";
import { registry } from "../timeline/registry.ts";
import {
  PILOT_FLOOR,
  type ToolUsageReport,
  type ToolUsageResult,
  toolUsage,
} from "../timeline/tool-usage.ts";

/**
 * `parity tools [dirs...] [--json]` — which tools the hub's agents used, which they were told to use and left
 * and why, which commands nobody calls, and the candidates to join, fix or drop (timeline/tool-usage.ts). Several
 * `.parity/` dirs add up. Names and counts only: no command text, URL, path or output is printed.
 * Exit 0 report printed, 2 nothing to report.
 */
export interface ToolsOptions {
  json?: boolean;
}

const pct = (x: number) => `${Math.round(x * 100)}%`;
const k = (n: number) => (n >= 10_000 ? `${Math.round(n / 1000)}k` : String(n));
const list = (o: Record<string, number>) =>
  Object.entries(o)
    .sort((a, b) => b[1] - a[1])
    .map(([x, n]) => `${x} ${n}`)
    .join(", ");
const ids = (xs: string[]) =>
  xs.length ? ` [${xs[0]}${xs.length > 1 ? ` +${xs.length - 1}, --json` : ""}]` : "";

export function renderTools(r: ToolUsageReport): string {
  const d = r.dispatches;
  const L = [
    `parity tools — ${r.shell.calls} shell call(s) over ${d.read} dispatch ledger(s)${d.read < d.total ? ` of ${d.total}` : ""}, ${r.sources.length} migration(s), ${r.phases.length} phase(s)`,
    "  names and counts only; '-' = not measured, never 0",
  ];
  for (const n of r.notes) L.push(`  note: ${n}`);

  L.push(
    "",
    "Parity commands (calls by agents · dispatches · found a difference · could not judge · failed · refused · median time · median output · hub steps)",
  );
  const used = r.commands.filter((c) => c.calls || c.hub.steps || c.help);
  for (const c of used) {
    const refused = Object.values(c.refused).reduce((a, b) => a + b, 0);
    L.push(
      `  ${c.command.padEnd(18)} ${String(c.calls).padStart(5)} ${String(c.dispatches).padStart(4)} ${String(c.differs).padStart(4)} ${String(c.inconclusive).padStart(4)} ${String(c.failed).padStart(4)} ${String(refused).padStart(4)} ${(c.ms ? `${(c.ms.median / 1000).toFixed(1)}s` : "-").padStart(7)} ${(c.outputChars ? k(c.outputChars.median) : "-").padStart(6)} ${String(c.hub.steps).padStart(4)}  ${list(c.byRole)}${c.help ? `  [--help ${c.help}]` : ""}${c.viaExec ? `  [in exec ${c.viaExec}]` : ""}${refused ? `  [refused: ${list(c.refused)}]` : ""}`,
    );
  }
  if (!used.length) L.push("  none called");

  L.push("", "By agent role (shell calls · with a parity command · by hand)");
  for (const role of r.roles)
    L.push(
      `  ${role.role.padEnd(16)} ${String(role.shellCalls).padStart(5)} ${String(role.parityCalls).padStart(5)}  ${list(role.hand as Record<string, number>) || "-"}`,
    );

  if (r.hand.length) {
    L.push("", "Done by hand instead");
    for (const h of r.hand)
      L.push(
        `  ${h.kind.padEnd(16)} ${String(h.calls).padStart(5)} call(s) in ${h.dispatches} dispatch(es): ${list(h.byRole)}${h.answeredBy ? `  — \`parity ${h.answeredBy}\` answers this` : ""}`,
      );
  }

  L.push(
    "",
    `Refused: ${r.refusals.total}${r.refusals.total ? ` (${list(r.refusals.byReason)})` : ""}${r.refusals.withoutCall ? `; ${r.refusals.withoutCall} with no call on record` : ""}`,
  );
  const sum = (k: "differs" | "inconclusive") => r.tools.reduce((n, t) => n + t[k], 0);
  L.push(
    `Failed: ${r.failures.total} (not counted: ${sum("differs")} found a difference, ${sum("inconclusive")} could not judge)`,
  );
  for (const f of r.failures.common)
    L.push(
      `  one cause (${f.cause}): ${f.calls} call(s) in ${f.dispatches.length} dispatch(es), ${f.programs.join(", ")}${ids(f.dispatches)}`,
    );

  const o = r.output;
  L.push(
    "",
    `Text returned to the agents: ${k(o.totalChars)} characters${o.truncated ? ` (${o.truncated} call(s) cut in the ledger, counted at their original size)` : ""}`,
  );
  for (const s of o.bySource)
    L.push(
      `  ${s.source.padEnd(22)} ${pct(s.share).padStart(4)}  ${k(s.chars).padStart(6)} in ${s.calls} call(s)`,
    );
  for (const x of o.largest)
    L.push(
      `  largest: ${k(x.chars)} from ${x.program} (${x.source}), dispatch ${x.dispatch} step ${x.seq}`,
    );
  for (const x of o.repeated)
    L.push(
      `  repeated: one ${x.kind} (${x.target}) read ${x.reads} times by ${x.dispatches} dispatch(es)`,
    );
  for (const x of o.sameCard)
    L.push(
      `  same card ${x.card}: ${x.files} file(s) read and ${x.pages} page(s) fetched by more than one of its agents, ${x.reads} reads${ids(x.dispatches)}`,
    );

  if (r.pilot) {
    L.push(
      "",
      "Typed tools, pilot (each figure per dispatch: dispatches · calls · refused · minutes · cost)",
    );
    const f = (x: number | null, digits = 1) => (x === null ? "-" : x.toFixed(digits));
    for (const p of r.pilot)
      L.push(
        `  ${p.role.padEnd(12)} ${(p.tools === "mcp" ? "with tools" : "by the shell").padEnd(12)} ${String(p.dispatches).padStart(4)} ${f(p.calls).padStart(7)} ${f(p.refused).padStart(6)} ${f(p.minutes).padStart(6)} ${(p.costUsd === null ? "-" : `US$ ${f(p.costUsd, 2)}`).padStart(9)}  (read for ${p.over.calls}, ${p.over.minutes} and ${p.over.cost})`,
      );
    for (const role of new Set(r.pilot.filter((p) => !p.enough).map((p) => p.role)))
      L.push(
        `  ${role}: not enough data to compare (each group needs ${PILOT_FLOOR} finished dispatches)`,
      );
  }

  if (r.skipped.length) {
    L.push(
      "",
      "Told to use and left (expected · used · why not, as the code knows it or the agent said it)",
    );
    for (const s of r.skipped.filter((x) => x.expected > x.used))
      L.push(
        `  ${s.command.padEnd(18)} ${String(s.expected).padStart(4)} ${String(s.used).padStart(4)}  ${list(s.notUsed as Record<string, number>)}`,
      );
  }

  if (r.neverSeen.length) {
    const o = r.neverSeen[0]?.over;
    L.push(
      "",
      `Never called by an agent or a hub step, over ${o?.dispatches} dispatch(es), ${o?.migrations} migration(s), ${o?.phases} phase(s); people: not recorded`,
    );
    // By top-level command, so `cms` and its 40 subcommands are one name; `--json` has each of them.
    const by = (v: string) => {
      const all = r.neverSeen.filter((x) => x.verdict === v).map((x) => x.command);
      const top = [...new Set(all.map((c) => c.split(" ")[0] as string))];
      return all.length
        ? `${all.length} (${top.slice(0, 40).join(", ")}${top.length > 40 ? ", …" : ""})`
        : "";
    };
    if (by("never-seen")) L.push(`  never seen: ${by("never-seen")}`);
    if (by("not-enough-runs")) L.push(`  not enough runs to tell: ${by("not-enough-runs")}`);
    if (by("phases-never-ran"))
      L.push(`  told only in phases that never ran here: ${by("phases-never-ran")}`);
    const told = r.neverSeen.filter((x) => x.told.agents.length && !x.command.includes(" "));
    for (const x of told.slice(0, 15))
      L.push(`  ${x.command}: told to ${x.told.agents.join(", ")}, never called`);
    if (told.length > 15) L.push(`  … and ${told.length - 15} more told and never called (--json)`);
  }

  const c = r.candidates;
  if (c.joins.length + c.failing.length + c.scriptAfter.length + c.largeOutput.length) {
    L.push("", "Candidates, for a person to decide (nothing is removed by this report)");
    for (const j of c.joins)
      L.push(
        `  join? ${j.first} → ${j.next} on the same target ${j.times} of ${j.of} times${ids(j.dispatches)}`,
      );
    for (const f of c.failing)
      L.push(
        `  fails often: ${f.command} ${f.failed} failed + ${f.refused} refused of ${f.calls}${ids(f.dispatches)}`,
      );
    for (const s of c.scriptAfter)
      L.push(
        `  script after it: ${s.command} followed by an own script on its target ${s.times} of ${s.of} times${ids(s.dispatches)}`,
      );
    for (const g of c.largeOutput)
      L.push(
        `  large output: ${g.command} median ${k(g.medianChars)} chars, ${g.filtered} of ${g.calls} cut by a filter${ids(g.dispatches)}`,
      );
  }

  if (r.late.foundLate.length) {
    L.push("", "Found late (QA refused after a command no producer of that card ran)");
    for (const f of r.late.foundLate)
      L.push(
        `  ${f.command}: ${f.cards} card(s), told to the producer on ${f.toldToProducer}${ids(f.dispatches)}`,
      );
  }
  if (r.late.firstBy.length) {
    L.push("", "First caller per card (role/phase × cards)");
    for (const f of r.late.firstBy)
      L.push(
        `  ${f.command.padEnd(18)} ${f.first.map((x) => `${x.role}/${x.phase} ${x.cards}`).join(", ")}`,
      );
  }
  return L.join("\n");
}

/** A `.parity` dir, or a target repo holding one. */
const asParityDir = (d: string) =>
  existsSync(join(d, "events.jsonl")) || basename(d) === ".parity" ? d : join(d, ".parity");

/**
 * The report with this process's CLI registry and agent files: the CLI's and the hub's one way in. `samples`: the
 * hub's screen, behind its token, opens each line on the calls behind it; the CLI's report, which is pasted and
 * filed, carries none.
 */
export function readToolUsage(
  sources: Array<{ dir: string; id?: string }>,
  o: { samples?: boolean } = {},
): ToolUsageResult {
  let kit: string | null = null;
  try {
    kit = agentKitRoot();
  } catch {
    /* no agent files: no "told" map, said in the report by its empty lists */
  }
  return toolUsage(sources, { registry: registry(), kit, samples: o.samples });
}

export function toolsCommand(dirs: string[], opts: ToolsOptions): number {
  const given = (dirs.length ? dirs : [".parity"]).map((d) => asParityDir(resolve(d)));
  // Numbered in the order given (m1, m2…), not by folder name: a path is not printed.
  const r = readToolUsage(given.map((dir) => ({ dir })));
  if (r.noData) {
    console.error(`parity tools: nothing to report — ${r.reason}`);
    return 2;
  }
  console.log(opts.json ? JSON.stringify(r, null, 2) : renderTools(r));
  return 0;
}
