import { existsSync } from "node:fs";
import { join } from "node:path";
import { type ToolDef, fail, json } from "../mcp/rpc.ts";
import { type ToolContext, createTools } from "../mcp/tools.ts";
import { migrationOverview } from "../server/cockpit-actions.ts";
import { cockpitApi } from "../server/cockpit-api.ts";
import { wakeSession } from "../task/wake.ts";
import { componentCard } from "./card.ts";
import { capacityView, milestonesReport } from "./milestones.ts";
import { readiness } from "./readiness.ts";
import { sessionsView } from "./sessions.ts";
import { unpublishedRead } from "./unpublished.ts";
import { summarizeUsage } from "../llm/usage.ts";
import { capabilitiesView } from "../scope/capabilities.ts";
import {
  addTask,
  cards,
  answerQuestion,
  eventsTail,
  huntSummary,
  readEvents,
  readJsonl,
  listTasks,
  hubOverview,
  forAgent,
  readQuestions,
  roundText,
  roundsList,
} from "./data.ts";

export const HUB_UI_URI = "ui://parity/hub";
/** `text/html;profile=mcp-app` — the MCP Apps (SEP-1865) UI mime type. */
export const HUB_UI_MIME = "text/html;profile=mcp-app";

const cockpitCtx = (c: ToolContext) => ({
  planDir: c.planDir,
  output: c.output,
  benchDir: join(c.output, "bench"),
  prodUrl: c.prodUrl,
  candUrl: c.candUrl,
});
const NONE = { type: "object", properties: {}, additionalProperties: false } as const;
const STR = { type: "string" } as const;
const str = (a: Record<string, unknown>, k: string) =>
  typeof a[k] === "string" ? (a[k] as string) : "";

/**
 * The hub's own tools plus the stdio set, unchanged. Only two of them write —
 * `ANSWER_QUESTION` and `TASK_ADD` — and each appends one line to a file the
 * loop already reads. The plan-mutating tools stay behind `allowWrites`, which
 * the hub never turns on.
 */
export function hubTools(ctx: ToolContext, via: "web" | "mcp"): ToolDef[] {
  const dir = ctx.planDir;
  return [
    ...createTools(ctx),
    {
      name: "RUN_OVERVIEW",
      description:
        "One call for the whole run: phase, round and budget, last scores and verdict, running agents, open questions, task counts, and RUN STATE — `stopped`/`stale` means the loop is not progressing and a person should look. Opens the hub view in hosts that render MCP Apps.",
      inputSchema: NONE,
      _meta: { ui: { resourceUri: HUB_UI_URI }, "ui/resourceUri": HUB_UI_URI },
      handler: () => json(hubOverview(dir, ctx.output)),
    },
    // The React cockpit's reads. In a host (MCP App) the view cannot fetch the hub, so every
    // route it GETs over HTTP has a tool here; the cockpit maps route -> tool (lib/api.ts).
    {
      name: "PLAN_OVERVIEW",
      description: "The plan as the cockpit draws it: progress, pages, components with their verification.",
      inputSchema: NONE,
      handler: () => {
        const o = migrationOverview(dir);
        return o ? json(o) : fail("no migration.json or plan in this dir");
      },
    },
    {
      name: "COMPONENTS",
      description: "The whole component library: scope, status, disposition, selector and the pages each appears on.",
      inputSchema: NONE,
      handler: () => json(cockpitApi("/api/components", new URLSearchParams(), cockpitCtx(ctx))?.body ?? []),
    },
    {
      name: "COMPONENT_CARD",
      description: "One component's card: verification, bench, related findings, timeline, parked questions, thread.",
      inputSchema: { type: "object", properties: { name: STR }, required: ["name"], additionalProperties: false },
      handler: (a) => {
        const c = componentCard(dir, ctx.output, str(a, "name"));
        return c ? json(c) : fail(`no component "${str(a, "name")}"`);
      },
    },
    {
      name: "READINESS",
      description:
        "Go-live readiness from files on disk: each item pass | fail | unknown (never measured, NOT a pass) with its detail and evidence. `ready` only when every item passes. Read-only; there is deliberately no tool that changes the round budget.",
      inputSchema: NONE,
      handler: () => json(readiness(dir, { output: ctx.output, outputIsDefault: ctx.outputIsDefault })),
    },
    {
      name: "CAPABILITIES",
      description:
        "What this migration turns on and off (capabilities.json): each capability with its state, where it comes from (`source` file | default) and the checks, flows, agents and readiness items it owns. `state: invalid` means nothing is known, NOT all on; `inForce: false` means a run ignores it. Read-only: changing it takes the owner's admin token, over HTTP.",
      inputSchema: NONE,
      handler: () => json(capabilitiesView(dir)),
    },
    {
      name: "MILESTONES",
      description:
        "Each milestone resolved to plan pages (what could not be found is `missing`), its progress on the component ruler, readiness scoped to its pages and flows, and an ESTIMATE range from this migration's own measured agent times over this machine's slots. `estimate.status` is `none` (with a reason) when too few agent runs were timed: never a made-up number. A milestone with a `target` also has `attainment` (`pages[{path, score, runId, atTarget}]`, `complete`, `done`): a page not measured is `score: null` and never at target; `done` is the only verdict on the target.",
      inputSchema: NONE,
      handler: () => json(milestonesReport(dir, { output: ctx.output, outputIsDefault: ctx.outputIsDefault })),
    },
    {
      name: "CAPACITY",
      description: "How many agents this machine can run at once and what limits it (memory | cpu | swap | disk | max | unknown).",
      inputSchema: NONE,
      handler: () => {
        return json(capacityView(dir));
      },
    },
    {
      name: "HUB_CONTEXT",
      description: "The production and candidate URLs of this migration, and whether a plan exists.",
      inputSchema: NONE,
      handler: () =>
        json({
          prodUrl: ctx.prodUrl ?? null,
          candUrl: ctx.candUrl ?? null,
          hasPlan: existsSync(join(dir, "migration-plan.json")),
        }),
    },
    {
      name: "SESSIONS",
      description:
        "Every agent the log knows, grouped by role (orchestrator, porter, fixer, triager, runner, other, system for halts/pauses/resumes): running | finished | lost | halted, task, age, transcript path, and its own events. `running: 0` = no subagent in flight. A lost agent has `halt` (the recorded reason: usage-limit, waiting-owner...; absent = nothing recorded). A stopped agent has `unpublished` (its worktree's commits no remote has, uncommitted files). `unpublishedReadAt: null` means the worktrees have NOT been read yet (the first call after a hub restart starts the read): then an absent or empty `unpublished` means unknown, NOT `nothing unpublished`; ask again in a few seconds.",
      inputSchema: NONE,
      handler: () => json(sessionsView(readEvents(dir), Date.now(), unpublishedRead(dir))),
    },
    {
      name: "LLM_USAGE",
      description:
        "The CLI's LLM usage ledger (llm-usage.jsonl) aggregated: calls, errors, tokens and cost in total, per UTC day and per feature. Totals are null when nothing reported tokens (not measured, never 0).",
      inputSchema: NONE,
      handler: () => json(summarizeUsage(readJsonl(join(dir, "llm-usage.jsonl")))),
    },
    {
      name: "EVENTS_TAIL",
      description:
        "The newest events from events.jsonl. High-volume bookkeeping (work, measure, build, test…) is hidden unless `all` is true; `hidden` says how many were left out.",
      inputSchema: {
        type: "object",
        properties: { limit: { type: "number" }, all: { type: "boolean" } },
        additionalProperties: false,
      },
      handler: (a) =>
        json(
          eventsTail(dir, {
            limit: typeof a.limit === "number" ? a.limit : undefined,
            all: a.all === true,
          }),
        ),
    },
    {
      name: "ROUNDS",
      description:
        "Without `name`, the rounds/*.md files, newest first. With `name`, that file's markdown text.",
      inputSchema: { type: "object", properties: { name: STR }, additionalProperties: false },
      handler: (a) => {
        const name = str(a, "name");
        if (!name) return json(roundsList(dir));
        const t = roundText(dir, name);
        return t === null
          ? fail(`no round file ${name}`)
          : { content: [{ type: "text", text: t }] };
      },
    },
    {
      name: "HUNT",
      description:
        "The hunter's findings for a round (default: the latest hunt/round-N.json): id, severity, title, class, disposition.",
      inputSchema: { type: "object", properties: { round: STR }, additionalProperties: false },
      handler: (a) => json(huntSummary(dir, str(a, "round") || undefined)),
    },
    {
      name: "CARDS",
      description:
        "The work queue from migration.json (owner and hunter cards with severity) and the issues in the three newest qa/*.json files.",
      inputSchema: NONE,
      handler: () => json(cards(dir)),
    },
    {
      name: "QUESTIONS",
      description:
        "Questions the run parked in questions.jsonl (last line per id), open and answered, with options and the default the run applied.",
      inputSchema: NONE,
      handler: () => json(readQuestions(dir).map(forAgent)),
    },
    {
      name: "ANSWER_QUESTION",
      description:
        "Answer an open parked question: one of its options, or free text. Appends the answer line `/parity:decide` writes; the running loop applies it on its next step. Writes questions.jsonl only.",
      inputSchema: {
        type: "object",
        properties: { id: STR, answer: STR },
        required: ["id", "answer"],
        additionalProperties: false,
      },
      handler: (a) => {
        const r = answerQuestion(dir, str(a, "id"), str(a, "answer"));
        // Like `parity task add`: an idle session has no Stop to deliver the answer on, so it is nudged.
        return r.ok ? json({ ok: true, id: str(a, "id"), wake: wakeSession(dir) }) : fail(r.error);
      },
    },
    {
      name: "TASK_ADD",
      description:
        "Hand the run a task as the owner. It is appended to inbox.jsonl; the orchestrator decides the round (now or later, with a reason) and reports through task-status events. Optional component/page/selector/side/viewport/screenshot say where it applies. Writes inbox.jsonl only.",
      inputSchema: {
        type: "object",
        properties: {
          text: STR,
          component: STR,
          page: STR,
          selector: STR,
          side: { type: "string", enum: ["prod", "cand"] },
          viewport: STR,
          screenshot: STR,
          kind: { type: "string", enum: ["comment", "message"] },
          to: STR,
        },
        required: ["text"],
        additionalProperties: false,
      },
      handler: (a) => {
        const side = str(a, "side");
        const r = addTask(dir, str(a, "text"), via, {
          component: str(a, "component"),
          page: str(a, "page"),
          selector: str(a, "selector"),
          side: side === "prod" || side === "cand" ? side : undefined,
          viewport: str(a, "viewport"),
          screenshot: str(a, "screenshot"),
          kind: str(a, "kind") === "comment" ? "comment" : str(a, "kind") === "message" ? "message" : undefined,
          to: str(a, "kind") === "message" ? str(a, "to") : undefined,
        });
        if (!r.ok) return fail(r.error);
        // A chat line is a conversation: an idle session would only read it at its next turn,
        // which may be never. A task waits for the loop (it was always delivered at a Stop).
        return json({ ok: true, id: r.id, status: "sent", ...(str(a, "kind") === "message" ? { wake: wakeSession(dir) } : {}) });
      },
    },
    {
      name: "TASK_LIST",
      description:
        "Owner tasks, newest first, with the status from task-status events (sent until the loop acknowledges: received | queued | deferred | in-progress | done | dropped), plus round, reason and PR.",
      inputSchema: NONE,
      handler: () => json(listTasks(dir)),
    },
  ];
}
