import { appendFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import chalk from "chalk";

/**
 * `parity knowledge gap|gaps` — the skill-gap log (ARTEX `db/skill_gaps.go`).
 *
 * An agent that finds no playbook for its card (the knowledge map has no entry,
 * or the file it was sent to does not cover the case) records the miss in
 * `<dir>/skill-gaps.jsonl`. Without it, gaps in `skills/` are found by someone
 * noticing; with it, `gaps` ranks them by how often a run hit them.
 */
const FILE = "skill-gaps.jsonl";

export function knowledgeGapCommand(
  topic: string,
  opts: { dir: string; agent?: string; looked?: string },
): number {
  const t = topic.trim();
  if (!t) {
    console.error(chalk.red("topic is empty"));
    return 1;
  }
  const dir = resolve(opts.dir);
  mkdirSync(dir, { recursive: true });
  const line = {
    ts: new Date().toISOString(),
    topic: t.slice(0, 300),
    agent: opts.agent ?? process.env.PARITY_AGENT,
    looked: opts.looked,
  };
  appendFileSync(join(dir, FILE), `${JSON.stringify(line)}\n`);
  console.log(`${chalk.green("✓")} gap logged → ${join(dir, FILE)}`);
  return 0;
}

interface Gap {
  topic: string;
  count: number;
  agents: string[];
  last: string;
}

/** Rank gaps across one or more `.parity/` dirs; same topic (case/space-folded) counts once per line. */
export function aggregateGaps(texts: string[]): Gap[] {
  const by = new Map<string, Gap>();
  for (const text of texts)
    for (const raw of text.split("\n")) {
      if (!raw.trim()) continue;
      let r: { topic?: unknown; agent?: unknown; ts?: unknown };
      try {
        r = JSON.parse(raw);
      } catch {
        continue;
      }
      if (typeof r.topic !== "string" || !r.topic.trim()) continue;
      const key = r.topic.trim().toLowerCase().replace(/\s+/g, " ");
      const g = by.get(key) ?? { topic: r.topic.trim(), count: 0, agents: [], last: "" };
      g.count++;
      if (typeof r.agent === "string" && !g.agents.includes(r.agent)) g.agents.push(r.agent);
      if (typeof r.ts === "string" && r.ts > g.last) g.last = r.ts;
      by.set(key, g);
    }
  return [...by.values()].sort((a, b) => b.count - a.count || b.last.localeCompare(a.last));
}

export function knowledgeGapsCommand(dirs: string[], opts: { json?: boolean }): number {
  const files = (dirs.length ? dirs : [".parity"])
    .map((d) => join(resolve(d), FILE))
    .filter(existsSync);
  // No log anywhere is "nothing recorded", not "no gaps": exit 2, like `parity time`.
  if (!files.length) {
    console.error(chalk.yellow(`nothing recorded: no ${FILE} in ${dirs.join(", ") || ".parity"}`));
    return 2;
  }
  const gaps = aggregateGaps(files.map((f) => readFileSync(f, "utf8")));
  if (opts.json) {
    console.log(JSON.stringify({ files: files.length, gaps }, null, 2));
    return 0;
  }
  console.log(chalk.dim(`${gaps.length} gap(s) from ${files.length} file(s)`));
  for (const g of gaps)
    console.log(
      `${String(g.count).padStart(4)}  ${g.topic}${g.agents.length ? chalk.dim(`  (${g.agents.join(", ")})`) : ""}`,
    );
  return 0;
}
