/**
 * The owner's tasks (`inbox.jsonl`) as cards of the run: what the plugin's orchestrator did by hand (SKILL.md, "Owner
 * tasks"). The run loop takes them at a round boundary, as it reads the source drift asked in the hub (`drift-now.ts`),
 * and their cards open a round on their pages.
 *
 * - The card's id is the task's: `parity queue sync` closes the task by it when the card's PR merges.
 * - The card has no route, so it takes the router's full chain: the reviewer and the QA agent judge the request
 *   (`skills/dispatch`, "owner-request"). Only `deterministic` measures without reading the card, and it is not in it.
 * - Each task's `task-status` is its record, one event a task. A try killed before it finds the card on the queue and
 *   files nothing again. `queued` names the page; its round is open once a `round-start` names the task.
 * - A page is never guessed: a task that names none the run can work is `deferred`, with what to do, on Tarefas.
 */
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { emitEvent } from "../events.ts";
import { normPath } from "../migrate/coverage.ts";
import { type MigrationPlan, key, loadPlan } from "../migrate/plan.ts";
import { type RoutesScope, inScope, resolveRoutesScope } from "../scope/routes.ts";
import type { Issue } from "../types/schema.ts";
import { type Task, listTasks, readEvents, readJson } from "./data.ts";
import { type GoLiveSourcesDeps, fileFindings } from "./go-live-sources.ts";
import type { Json } from "./page-loop-record.ts";
import { candidateOf } from "./page-loop-steps.ts";

type Ev = ReturnType<typeof readEvents>[number];

/** Tasks nobody took, oldest first. A comment, a message and a budget line have a `kind`: none is a task. */
const waiting = (dir: string, events: Ev[]): Task[] =>
  listTasks(dir, events)
    // `received`: the plugin's hook delivered it, and its session recorded nothing since.
    .filter((t) => !t.kind && (t.status === "sent" || t.status === "received"))
    .reverse();

/** For the run router: the tasks to take, the step's ends, and the cards filed that no round was opened for yet. */
export function ownerTasksOf(dir: string, events: Ev[]) {
  const opened = new Set(
    events.flatMap((e) => (e.type === "round-start" && Array.isArray(e.tasks) ? e.tasks : [])),
  );
  const filed = events.filter(
    (e) => e.type === "task-status" && e.by === "owner-tasks" && e.status === "queued",
  );
  const left = filed.filter((e) => !opened.has(e.task));
  return {
    open: waiting(dir, events).map((t) => t.id),
    ends: events
      .filter((e) => e.type === "owner-tasks-end")
      .map((e) => ({
        ...{ atMs: Date.parse(e.ts), failed: typeof e.reason === "string" },
        ...(typeof e.reason === "string" ? { reason: e.reason } : {}),
      })),
    filed: left.length
      ? {
          ids: left.map((e) => String(e.task)),
          pages: [...new Set(left.map((e) => String(e.page)))].sort(),
        }
      : null,
  };
}

const AGAIN = "Envie de novo pelo Lado a lado, na página certa, ou escolhendo um componente.";

/** The plan page whose loop takes the task, or why none does, in the owner's words. */
function pageOf(
  plan: MigrationPlan,
  scope: RoutesScope | null,
  t: Task,
): { page: string } | { why: string } {
  const takes = (p: MigrationPlan["pages"][number]) =>
    p.status !== "skipped" &&
    // Done by a person's hand: no round reopens it (`opensRound`), and the card would wait for ever.
    !(p.status === "done" && !p.closed) &&
    (!scope || inScope(normPath(p.path), scope));
  if (t.page) {
    const want = normPath(t.page);
    const p = plan.pages.find((x) => normPath(x.path) === want);
    if (!p) return { why: `A página ${want} não está no plano desta migração. ${AGAIN}` };
    if (!takes(p))
      return {
        why: `A página ${want} está fora do que a migração trabalha, ou foi marcada como pronta por uma pessoa. Ponha a página de volta em andamento e envie de novo.`,
      };
    return { page: p.path };
  }
  if (!t.component) return { why: `A tarefa não diz em que página mexer. ${AGAIN}` };
  const name = key(t.component);
  const p = plan.pages.find((x) => takes(x) && x.components?.some((c) => key(c) === name));
  return p
    ? { page: p.path }
    : {
        why: `Nenhuma página em andamento no plano tem o componente ${t.component}. ${AGAIN}`,
      };
}

function issueOf(dir: string, t: Task, page: string): Issue {
  const shot = t.screenshot ? resolve(dir, t.screenshot) : undefined;
  const title = t.text.replace(/\s+/g, " ").trim();
  const at = [
    ["Selector", t.selector],
    ["Side the owner pointed at", t.side],
    ["Viewport", t.viewport],
    ["Screenshot", shot],
  ].flatMap(([k, v]) => (v ? [`${k}: ${v}`] : []));
  return {
    ...{ id: t.id, severity: "high", category: "functional", page, check: t.component ?? "" },
    summary: title.length > 160 ? `${title.slice(0, 159)}…` : title,
    details: [`The owner's request, in full:\n${t.text}`, ...at].join("\n"),
    // The owner's word is the proof: the gate asks for something to re-run or open, and the request itself is it. A
    // picture that is not on disk would hold the card back, so it is only named above.
    verify: "parity task ls --json",
    ...(shot && existsSync(shot) ? { evidence: [{ kind: "screenshot", path: shot }] } : {}),
  };
}

/**
 * One step of the run: takes every waiting task. `reason` on its end: the tasks with a page were not filed, and they
 * keep waiting; the router runs the step again and asks a person after two.
 */
export async function runOwnerTasks(
  o: { dir: string; signal?: AbortSignal },
  deps: GoLiveSourcesDeps,
): Promise<void> {
  const dir = resolve(o.dir);
  const signal = o.signal ?? new AbortController().signal;
  const end = (r: { queued?: number; deferred?: number; reason?: string }) => {
    emitEvent(dir, "owner-tasks-end", r);
  };
  const state = readJson<Json>(join(dir, "migration.json")) ?? {};
  const round = Number(state.round) || 0;
  const cand = candidateOf(state);
  const plan = loadPlan(dir);
  if (!plan) return end({ reason: "there is no migration-plan.json" });
  if (!cand) return end({ reason: "no candidate URL is recorded, and a card is filed against it" });
  const routes = resolveRoutesScope(dir);
  const scope = routes.state === "valid" ? routes.scope : null;

  const placed: Array<{ task: Task; page: string }> = [];
  let deferred = 0;
  for (const task of waiting(dir, readEvents(dir))) {
    const at = pageOf(plan, scope, task);
    if ("page" in at) placed.push({ task, page: at.page });
    else {
      deferred++;
      const said = { task: task.id, status: "deferred", reason: at.why };
      emitEvent(dir, "task-status", { ...said, by: "owner-tasks" });
    }
  }

  /** The tasks whose card is on the queue: a try killed after filing left them there. */
  const carded = () =>
    new Set(
      ((readJson<Json>(join(dir, "migration.json"))?.queue ?? []) as Json[]).map((c) => c?.id),
    );
  const had = carded();
  const fresh = placed.filter((p) => !had.has(p.task.id));
  let reason: string | undefined;
  if (fresh.length) {
    try {
      const r = await fileFindings(
        {
          ...{ dir, round, source: "owner", cand, state },
          // Its own folder: the card names the file, so a later batch must not write over it.
          folder: `owner-tasks-${fresh[0]?.task.id}`,
          issues: fresh.map((p) => issueOf(dir, p.task, p.page)),
        },
        deps,
        signal,
      );
      if ("reason" in r) reason = r.reason;
    } catch (e) {
      reason = (e as Error).message;
    }
  }
  const now = carded();
  const queued = placed.filter((p) => now.has(p.task.id));
  for (const { task, page } of queued)
    emitEvent(dir, "task-status", {
      ...{ task: task.id, status: "queued", round: round + 1, page, by: "owner-tasks" },
    });
  if (!reason && queued.length < placed.length)
    reason = `${placed.length - queued.length} task(s) became no card`;
  end({ queued: queued.length, deferred, ...(reason ? { reason } : {}) });
}
