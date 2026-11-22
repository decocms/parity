import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type MigrationInput, analyze } from "../learn/analyze.ts";
import { type Draft, llmDraft, templateDraft } from "../learn/draft.ts";
import { parseKnowledgeIndex } from "../learn/knowledge.ts";
import { renderLearn } from "../learn/render.ts";
import { disableLlm, getProvider, setForcedProvider } from "../llm/client.ts";
import type { Provider } from "../llm/models.ts";
import { parseEvents } from "../timeline/compute.ts";
import { loadUsage } from "./timeline.ts";

/**
 * `parity learn --dir <a>/.parity [--dir <b>/.parity …]` — what the finished
 * migrations should teach the next one. Reads each events.jsonl (and the
 * transcripts, for tokens), clusters the failures and probe gaps across
 * migrations, checks each against skills/knowledge/INDEX.md and writes a report
 * plus one draft per gap for a human to review. Writes nothing outside --out.
 * Exit 0 report written, 2 nothing to learn from.
 */
export interface LearnOptions {
  dir: string[];
  knowledge?: string;
  transcripts?: string[];
  out?: string;
  all?: boolean;
  llm?: string;
  json?: boolean;
}

const here = dirname(fileURLToPath(import.meta.url));

function findIndex(explicit?: string): string | null {
  const cands = explicit
    ? [resolve(explicit)]
    : [
        resolve(here, "../../../../skills/knowledge/INDEX.md"), // src/commands in the monorepo
        resolve(here, "../../../skills/knowledge/INDEX.md"), // dist/
        resolve("skills/knowledge/INDEX.md"),
      ];
  return cands.find((c) => existsSync(c)) ?? null;
}

function nameOf(dir: string): { name: string; dir: string } {
  const eq = dir.indexOf("=");
  if (eq > 0) return { name: dir.slice(0, eq), dir: dir.slice(eq + 1) };
  const abs = resolve(dir);
  return { name: basename(abs) === ".parity" ? basename(dirname(abs)) : basename(abs), dir };
}

const LLM: Record<string, Provider> = {
  anthropic: "anthropic",
  openrouter: "openrouter",
  "claude-code": "claude-agent-sdk",
};

export async function learnCommand(o: LearnOptions): Promise<number> {
  const migrations: MigrationInput[] = [];
  for (const raw of o.dir.length ? o.dir : [".parity"]) {
    const { name, dir } = nameOf(raw);
    const file = join(dir, "events.jsonl");
    if (!existsSync(file)) {
      console.error(`parity learn: ${file} not found, skipped`);
      continue;
    }
    const { events, skipped } = parseEvents(readFileSync(file, "utf8"));
    if (skipped) console.error(`parity learn: ${name}: ${skipped} unreadable line(s) skipped`);
    if (!events.length) continue;
    const window: [number, number] = [
      Date.parse(events[0]?.ts as string),
      Date.parse(events.at(-1)?.ts as string),
    ];
    const hasPointers = events.some(
      (e) => typeof e.transcript === "string" || typeof e.agentTranscript === "string",
    );
    const usage =
      hasPointers || o.transcripts?.length
        ? loadUsage(
            events,
            window,
            (o.transcripts ?? []).map((t) => resolve(t)),
          ).runs
        : undefined;
    migrations.push({ name, events, usage });
  }
  if (!migrations.length) {
    console.error("parity learn: nothing recorded — no events.jsonl with events in any --dir");
    return 2;
  }

  const indexPath = findIndex(o.knowledge);
  if (!indexPath) console.error("parity learn: skills/knowledge/INDEX.md not found (--knowledge)");
  const knowledge = indexPath ? parseKnowledgeIndex(readFileSync(indexPath, "utf8")) : [];
  const report = analyze(migrations, knowledge);

  if (o.llm && o.llm !== "none") {
    if (o.llm === "auto") setForcedProvider(null);
    else {
      const p = LLM[o.llm];
      const err = p ? setForcedProvider(p) : `--llm: invalid provider "${o.llm}"`;
      if (err) {
        console.error(`parity learn: ${err}`);
        return 2;
      }
    }
    if (!getProvider())
      report.notes.push("--llm given but no provider available: drafts are templates");
  } else disableLlm();

  const targets = report.clusters.filter(
    (c) => c.status !== "covered" && (o.all || c.recurring || c.kind === "tool-gap"),
  );
  const runsOf = (c: (typeof targets)[number]) =>
    report.runs.filter((r) => c.runs.includes(`${r.migration}/${r.key}`));
  const drafts: Draft[] = [];
  for (const c of targets)
    drafts.push(
      getProvider()
        ? await llmDraft(c, runsOf(c), knowledge)
        : templateDraft(c, runsOf(c), knowledge),
    );

  const out = resolve(o.out ?? join(nameOf(o.dir[0] ?? ".parity").dir, "learn"));
  mkdirSync(join(out, "drafts"), { recursive: true });
  const md = renderLearn(report, drafts);
  writeFileSync(join(out, "report.md"), md);
  writeFileSync(join(out, "report.json"), `${JSON.stringify({ ...report, drafts }, null, 2)}\n`);
  for (const d of drafts) {
    const file = join(out, "drafts", `${d.cluster}.md`);
    const head =
      d.kind === "tool-issue"
        ? "<!-- issue draft -->\n"
        : `<!-- target: ${d.path}${d.indexRow ? `\n     INDEX.md row: ${d.indexRow}` : ""} -->\n`;
    writeFileSync(file, `${head}${d.body}\n`);
  }

  if (o.json) console.log(JSON.stringify({ ...report, drafts }, null, 2));
  else {
    console.log(md);
    console.log(
      `written: ${join(out, "report.md")}, report.json, ${drafts.length} draft(s) in drafts/`,
    );
  }
  return 0;
}
