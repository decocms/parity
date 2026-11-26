/**
 * Turn a cluster into something a human reviews in a PR:
 *  - a failure gap → a draft knowledge file + the INDEX.md row that routes to it;
 *  - covered-not-loaded → a sharper INDEX.md "when to load" (the file exists, agents miss it);
 *  - a tool gap → an issue draft for the missing `parity` command.
 *
 * The template is deterministic and only states what the events say. An LLM,
 * when asked, writes the body from the same evidence and must keep to it: it
 * gets the signals, never the transcripts, and is told to mark guesses.
 */
import { callMessage } from "../llm/client.ts";
import type { Cluster, LearnRun } from "./analyze.ts";
import { type KnowledgeEntry, bestSection, sectionDir } from "./knowledge.ts";
import { slug } from "./text.ts";

export interface Draft {
  cluster: string;
  kind: "knowledge" | "index-route" | "tool-issue";
  /** Where the file would go in the parity repo (knowledge) or a title (issue). */
  path: string;
  indexRow?: string;
  body: string;
  by: "template" | "llm";
}

const dur = (ms: number) => {
  const m = Math.round(ms / 60_000);
  return m >= 60 ? `${Math.floor(m / 60)}h${String(m % 60).padStart(2, "0")}m` : `${m}m`;
};
const tok = (t: Cluster["tokens"]) =>
  t.measuredRuns
    ? `${Math.round(t.total / 1000)}k tokens over ${t.measuredRuns} measured run(s)`
    : "tokens not measured";

function evidence(c: Cluster, runs: LearnRun[]): string {
  const L = [
    `- Seen ${c.runs.length}× in ${c.migrations.length} migration(s) (${c.migrations.join(", ")}), first in ${c.first.migration} at ${c.first.ts.slice(0, 16).replace("T", " ")}`,
    `- Agents: ${c.agents.join(", ")}${c.pages.length ? ` · pages: ${c.pages.slice(0, 6).join(", ")}` : ""}`,
    `- Cost: ${dur(c.durationMs)} of agent time, ${tok(c.tokens)}`,
  ];
  const reworked = runs.filter((r) => r.reworked).length;
  if (reworked) L.push(`- ${reworked} of these runs had to be redone (same card dispatched again)`);
  const found = runs.flatMap((r) => r.defects);
  if (found.length) {
    const by = [...new Set(found.map((d) => d.foundBy))].join(", ");
    const fups = [
      ...new Set(found.flatMap((d) => (d.followup ? [`${d.followup} (of ${d.card})`] : []))),
    ];
    L.push(
      `- ${found.length} defect(s) found after the work was reported done, by ${by}${fups.length ? `; follow-up card(s): ${fups.slice(0, 6).join(", ")}` : ""}`,
    );
  }
  L.push("", "Signals as the agents reported them:", "", ...c.examples.map((e) => `> ${e}`));
  return L.join("\n");
}

export function templateDraft(c: Cluster, runs: LearnRun[], knowledge: KnowledgeEntry[]): Draft {
  if (c.kind === "tool-gap") {
    return {
      cluster: c.id,
      kind: "tool-issue",
      path: `parity probe gap: ${c.label}`,
      by: "template",
      body: [
        `# Command gap: ${c.label}`,
        "",
        "Agents wrote their own browser script because no `parity` command answered this.",
        "Each script is a launch, two viewports, scrolls and sleeps that the next migration writes again.",
        "",
        "## Evidence",
        "",
        evidence(c, runs),
        "",
        "## Proposal",
        "",
        "- [ ] A `parity probe` flag (or `inventory` kind) that answers the question above, with exit 2 when it cannot.",
        "- [ ] Point the agents at it in `agents/fixer.md` / `agents/porter.md` next to the probe table.",
      ].join("\n"),
    };
  }
  if (c.status === "covered-not-loaded" && c.coverage) {
    return {
      cluster: c.id,
      kind: "index-route",
      path: c.coverage.path,
      by: "template",
      indexRow: `| \`${c.coverage.path}\` | ${c.coverage.when}; also: ${c.words.slice(0, 6).join(", ")} |`,
      body: [
        `# Routing miss: \`${c.coverage.path}\``,
        "",
        "The knowledge exists, but the agents that hit this failure did not report loading it",
        '(`refsUsed` in their `PARITY_RESULT`). The "when to load" text likely does not match how the',
        "failure shows up. Proposed: add the failure's own words to the INDEX row.",
        "",
        "## Evidence",
        "",
        evidence(c, runs),
        "",
        "## Current row",
        "",
        `| \`${c.coverage.path}\` | ${c.coverage.when} |`,
      ].join("\n"),
    };
  }
  const words = new Set(c.words);
  const section = bestSection(words, knowledge);
  const dir = sectionDir(section, knowledge);
  const path = `${dir}/${slug(c.label)}.md`;
  return {
    cluster: c.id,
    kind: "knowledge",
    path,
    by: "template",
    indexRow: `| \`${path}\` | ${c.examples.slice(0, 2).join(" · ")} |`,
    body: [
      `# ${c.label}`,
      "",
      `> Draft from \`parity learn\` (${c.runs.length} occurrence(s), ${c.migrations.length} migration(s)). Review before merging: the sections below the evidence are to fill.`,
      "",
      "## Symptom",
      "",
      evidence(c, runs),
      "",
      "## Cause",
      "",
      "_To fill: what in the source or target makes this happen._",
      "",
      "## Fix",
      "",
      "_To fill: the change that made the card pass the comparator._",
      "",
      "## How to verify",
      "",
      "_To fill: the `parity probe` / `parity gate` call that shows it fixed._",
    ].join("\n"),
  };
}

const SYSTEM = `You write reference files for the agents that migrate e-commerce storefronts with the parity tool, whatever the migration: deco Fresh/Preact → TanStack/React, deco v7 → v8, FastStore, on VTEX or another platform. Write the lesson for that kind of migration, and say which kind it applies to when it does not apply to all.
A reference file is short, imperative Markdown that an agent loads when it sees a symptom: "# Title", "## Symptom", "## Cause", "## Fix", "## How to verify".
Rules:
- Use ONLY what the evidence says plus well-known framework behaviour. When you infer a cause, write "Likely:" in front of it.
- Never invent client names, URLs, numbers or file paths that are not in the evidence.
- Keep the Evidence block exactly as given, under "## Symptom".
- "## How to verify" names a parity command first (\`parity probe --cand <url> --page <path> --images|--text|--sections|--select <css>\`, \`parity gate\`), manual DevTools only as a fallback.
- At most 60 lines. No preamble, output the Markdown only.`;

/** The same draft with Cause/Fix/Verify written by the LLM. Falls back to the template on any failure. */
export async function llmDraft(
  c: Cluster,
  runs: LearnRun[],
  knowledge: KnowledgeEntry[],
): Promise<Draft> {
  const base = templateDraft(c, runs, knowledge);
  if (base.kind !== "knowledge") return base;
  const related = knowledge
    .filter((k) => c.words.some((w) => k.tokens.has(w)))
    .slice(0, 5)
    .map((k) => `- ${k.path}: ${k.when}`)
    .join("\n");
  const text = await callMessage({
    feature: "explain",
    systemPrompt: SYSTEM,
    userText: [
      "Write the reference file for this recurring migration failure.",
      "",
      "## Evidence",
      evidence(c, runs),
      "",
      "Existing reference files on nearby topics (do not repeat them; link one if it helps):",
      related || "(none)",
    ].join("\n"),
    maxTokens: 1500,
    timeoutMs: 120_000,
  }).catch(() => null);
  if (!text?.trim()) return base;
  return { ...base, body: text.trim(), by: "llm" };
}
