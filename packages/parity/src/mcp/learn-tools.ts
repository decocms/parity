import { readFileSync } from "node:fs";
import { findIndex, lessonRepo, loadMigrations, storeMap } from "../commands/learn.ts";
import { analyze } from "../learn/analyze.ts";
import { parseKnowledgeIndex } from "../learn/knowledge.ts";
import { type WriteInput, lessonTargets, writeLesson } from "../learn/write.ts";
import { type ToolDef, fail, json } from "./rpc.ts";

/**
 * `parity learn` over MCP: the same analysis and the same lesson writer, so a migration agent (or
 * a QA flow) can ask what the finished work should teach, and turn one returned card into a lesson
 * the next migration reads — FastStore, TanStack or deco v8 alike, since all of them log the same
 * events.jsonl.
 */
export interface LearnToolContext {
  /** The `.parity/` dir the server was started on: the default log to learn from. */
  planDir: string;
  /** For tests: replaces the lesson-writing agent. */
  lessonAgent?: WriteInput["agent"];
}

const STRS = { type: "array", items: { type: "string" } } as const;
const strs = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string" && !!x) : [];
const s = (v: unknown) => (typeof v === "string" && v ? v : undefined);

function load(ctx: LearnToolContext, args: Record<string, unknown>) {
  const warnings: string[] = [];
  const dirs = strs(args.dirs);
  const migrations = loadMigrations(dirs.length ? dirs : [ctx.planDir], [], (m) =>
    warnings.push(m),
  );
  const indexPath = findIndex(s(args.knowledge));
  const knowledge = indexPath ? parseKnowledgeIndex(readFileSync(indexPath, "utf8")) : [];
  if (!indexPath) warnings.push("skills/knowledge/INDEX.md not found: coverage is unknown");
  return { migrations, indexPath, report: analyze(migrations, knowledge), warnings };
}

export function learnTools(ctx: LearnToolContext): ToolDef[] {
  return [
    {
      name: "LEARN_REPORT",
      description:
        "What finished migrations should teach the next one: runs and outcomes, the cards that shipped a defect (sent back by review, QA or a later follow-up — each a candidate lesson for LEARN_WRITE), and the recurring failures the knowledge base does not cover yet. Reads events.jsonl; `dirs` takes several `.parity/` dirs (or `name=path`) to learn across migrations, default the one this server runs on. No LLM, no writes.",
      inputSchema: {
        type: "object",
        properties: { dirs: STRS, knowledge: { type: "string" }, all: { type: "boolean" } },
        additionalProperties: false,
      },
      handler: (args) => {
        const { migrations, report, warnings } = load(ctx, args);
        if (!migrations.length) return fail(`nothing recorded: ${warnings.join("; ")}`);
        const clusters = report.clusters.filter(
          (c) =>
            args.all === true || (c.status !== "covered" && (c.recurring || c.kind === "tool-gap")),
        );
        return json({
          migrations: report.migrations.map((m) => ({
            name: m.name,
            from: m.from,
            runs: m.runs,
            outcomes: m.outcomes,
            defects: m.defects.total,
          })),
          totals: report.totals,
          defects: lessonTargets(report.runs),
          clusters: clusters.map((c) => ({
            id: c.id,
            kind: c.kind,
            status: c.status,
            recurring: c.recurring,
            label: c.label,
            runs: c.runs.length,
            migrations: c.migrations,
            coverage: c.coverage?.path ?? null,
            examples: c.examples.slice(0, 3),
          })),
          notes: [...warnings, ...report.notes],
        });
      },
    },
    {
      name: "LEARN_WRITE",
      description:
        "Turn one card that shipped a defect into a lesson in parity's skills/knowledge: an agent reads the card's events (and, with `store`, the store's fix commit), writes the lesson on its own branch from origin/main, and parity refuses it if it names the store, a card, a commit or a PR, or edits outside skills/knowledge or a vendored file. Takes minutes and costs up to `budget` USD (default 3). `pr: true` also pushes the branch and opens a draft PR for review — nothing reaches main without a human. `card` is the card id or a follow-up's.",
      inputSchema: {
        type: "object",
        properties: {
          card: { type: "string" },
          dirs: STRS,
          store: { type: "string" },
          repo: { type: "string" },
          knowledge: { type: "string" },
          model: { type: "string" },
          budget: { type: "number" },
          pr: { type: "boolean" },
        },
        required: ["card"],
        additionalProperties: false,
      },
      writes: true,
      handler: async (args) => {
        const card = s(args.card);
        if (!card) return fail("card is required");
        const { migrations, indexPath, report, warnings } = load(ctx, args);
        if (!migrations.length) return fail(`nothing recorded: ${warnings.join("; ")}`);
        const repo = lessonRepo(s(args.repo), indexPath);
        if (!repo) return fail("not a parity checkout (no skills/knowledge/INDEX.md): pass `repo`");
        const target = lessonTargets(report.runs, [card])[0];
        if (!target) return fail(`no card ${card} in these logs`);
        const store = s(args.store);
        const r = await writeLesson({
          repo,
          target,
          events: migrations.find((m) => m.name === target.migration)?.events ?? [],
          store: store ? storeMap([store], migrations).get(target.migration) : undefined,
          model: s(args.model),
          budgetUsd: typeof args.budget === "number" && args.budget > 0 ? args.budget : 3,
          pr: args.pr === true,
          agent: ctx.lessonAgent,
        });
        return r.ok ? json({ target, ...r }) : fail(JSON.stringify({ target, ...r }, null, 2));
      },
    },
  ];
}
