/**
 * "Onde a migração está", for a person who does not know parity: the big step, each group of pages with how many are
 * ready, what is done on each page in hand right now, and what comes after. In words (pt-BR), and here rather than in
 * the cockpit for the reason `question-words.ts` gives: the MCP App bundle has no room for them, so it renders what it
 * is handed.
 *
 * Only what is recorded is said. A count is of READY pages (`done` in the plan), never of fix rounds: those are a
 * ceiling per page and say nothing of how much is left. What no record says reads "não há registro", never as calm.
 *
 * Beside `data.ts` and not in it: the routers read `data.ts` as they load, and this reads the routers.
 */
import { loadMilestones } from "../commands/milestones.ts";
import type { MigrationEvent } from "../events.ts";
import { normPath } from "../migrate/coverage.ts";
import { type PageReading, groupRows, groupsSaid } from "../migrate/milestones.ts";
import { pageScoresOfRecord } from "../migrate/page-score.ts";
import { type MigrationPlan, type PlanPage, key, loadPlan } from "../migrate/plan.ts";
import { type Question, readQuestions } from "../questions.ts";
import type { Run } from "../timeline/compute.ts";
import { defaultOutput, hubOverview, liveRule, readEvents, readJson } from "./data.ts";
import { openRunSteps } from "./hub-only.ts";
import { queueOf } from "./queue-overlay.ts";
import { type QueueCard, parseQueueItem } from "./queue.ts";
import { targetOf } from "./router-input.ts";
import { belongs } from "./router.ts";
import { pageOrderOf } from "./run-router.ts";
import { type RunView, runRecord } from "./run-start.ts";
import { slicesOf, toPort } from "./slices.ts";

export interface WhereView {
  /** The big steps, and which one the run is in; null = a phase that is none of them (an optimize run's). */
  steps: string[];
  step: number | null;
  /** One per kind of page, in the order the run takes them; empty = no plan. `aside`: left out, not in `total`. */
  groups: Array<{ name: string; ready: number; total: number; aside: number; state: string }>;
  /** Each page in hand: what was measured and solved, and what is being done to it. */
  now: Array<{ name: string; path: string; facts: string; doing: string; rest?: string }>;
  /**
   * Every page with a measured score, the ones in hand first. The whole migration has one number only after all its
   * pages were measured in one run, so until then these are the scores there are. `old`: of the previous recording.
   */
  scores: PageScores[];
  /** With no page in hand (or on the usage limit): what the run does instead, or why nothing moves. */
  idle?: string;
  next?: string;
}

export interface PageScores {
  name: string;
  path: string;
  score: number;
  groups: ReturnType<typeof groupRows>;
  old?: true;
}

export interface WhereInput {
  phase?: string;
  plan: MigrationPlan | null;
  /** The plan's pages in the order the run works them (`pageOrderOf`). */
  pages: PlanPage[];
  /** The paths a loop holds now. */
  inHand: string[];
  /** The pages porting was last entered for; absent = the run does not port by slices. */
  slice?: string[];
  cards: Array<QueueCard & { merged?: boolean }>;
  decisions: Array<{ surface?: string; decision?: string; page?: string }>;
  /** The open ones. */
  questions: Question[];
  /** Live agents and commands only. */
  live: Array<{ does: string; page?: string; cards: string[]; component?: string }>;
  /** The run's own steps going on (`porting`, `verification`…). */
  running: string[];
  run: Pick<RunView, "state" | "reason">;
  /** The event log's word, for a run the plugin conducts. */
  logged: string;
  /** By normalized path; no entry = never measured, `score: null` = measured with no verdict. */
  measured: Record<
    string,
    Partial<Pick<PageReading, "score" | "groups" | "left" | "waiting" | "beforeRecording">> & {
      target: number | null;
    }
  >;
}

const STEPS = ["Preparação", "Componentes e páginas", "Revisão final", "No ar"];
/** The phases of `run-router.ts`. Content and catalog come after the first components, so they are never a step back. */
const PHASES = [
  "discovery reconcile client-notes repo-setup template-bootstrap workflows transpile migrate-script",
  "porting build-green framework-upgrade content catalog nav-strategy triage fix parity performance benchmark qa-sweep source-drift",
  "stack-review go-live",
  "done",
].map((p) => p.split(" "));

/** As `KIND_LABEL` in the cockpit's `lib/home.ts` says them; a test holds the two together. */
export const GROUP_NAME: Record<string, string> = {
  home: "Página inicial",
  pdp: "Produto",
  plp: "Categoria",
  search: "Busca",
  other: "Outras páginas",
};
const groupOf = (p: PlanPage) => (p.kind in GROUP_NAME ? p.kind : "other");
const n = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

const WRITERS = new Set([
  "fixer",
  "fallbacker",
  "perf-optimizer",
  "cms-writer",
  "porter",
  "builder",
]);
const TEST = "testando a correção";
const DOES: Record<string, string> = {
  triager: "um agente separa os problemas a corrigir",
  "card-reviewer": "um agente separa os problemas a corrigir",
  reviewer: "um agente revisa a correção",
  security: "um agente revisa a correção",
  build: TEST,
  gate: TEST,
  "login-test": TEST,
  "security-test": TEST,
  "checkout-test": "testando a compra com a correção",
  deterministic: "comparando a correção com a loja atual",
  "route-check": "conferindo se a correção passou por tudo",
  merge: "juntando a correção à loja nova",
  measure: "conferindo com a loja atual",
  "file-findings": "anotando os problemas encontrados",
};
/** What the run does when no page is in hand. */
const RUN_STEP: Record<string, string> = {
  verification: "Conferindo todas as páginas juntas com a loja atual.",
  "go-live-sources": "Fazendo as últimas checagens antes de ir ao ar.",
  "perf-optimization": "Deixando as páginas mais rápidas.",
  "go-live": "Preparando a ida ao ar.",
};

export function whereView(i: WhereInput): WhereView {
  const has = (paths: string[], p: PlanPage) => paths.some((x) => normPath(x) === normPath(p.path));
  const cardsOf = (p: PlanPage) => i.cards.filter((c) => belongs(c, p));
  const idOf = (c: QueueCard) => c.id ?? c.title;
  const asks = (p: PlanPage) =>
    i.questions.some(
      (q) =>
        (q.page && normPath(q.page) === normPath(p.path)) ||
        cardsOf(p).some((c) => q.cards?.includes(idOf(c))),
    );
  const porters = i.live.filter((l) => l.does === "porter" && !l.page).length;
  const porting = porters > 0 || i.running.includes("porting");

  // ---- the groups ---------------------------------------------------------------------------------
  const kinds = [...new Set(i.pages.map(groupOf))];
  const groups = kinds.map((kind, at) => {
    const all = i.pages.filter((p) => groupOf(p) === kind);
    const pages = all.filter((p) => p.status !== "skipped");
    const ready = pages.filter((p) => p.status === "done").length;
    const known = pages.some((p) => p.components);
    const names = new Set(pages.flatMap((p) => (p.components ?? []).map(key)));
    // What is on every page is ported with the first group, and would otherwise be counted in each.
    const left = (i.plan?.components ?? []).filter(
      (c) =>
        toPort(c) &&
        (c.scope === "global"
          ? at === 0
          : names.has(key(c.name)) || (!!c.liveName && names.has(key(c.liveName)))),
    ).length;
    const held = pages.filter((p) => has(i.inHand, p));
    const ports = porting && (i.slice ? pages.some((p) => has(i.slice ?? [], p)) : left > 0);
    const open = ready < pages.length;
    const waits = open && !held.length && pages.some((p) => p.status !== "done" && asks(p));
    const missing = `${left === 1 ? "falta" : "faltam"} ${n(left, "componente", "componentes")}`;
    const state = !pages.length
      ? "fora desta migração"
      : !open
        ? pages.length === 1
          ? "pronta"
          : "prontas"
        : held.length
          ? held.some((p) => cardsOf(p).length)
            ? "corrigindo"
            : "conferindo com a loja atual"
          : ports
            ? left
              ? `fazendo os componentes, ${left === 1 ? "falta" : "faltam"} ${left}`
              : "componentes prontos, sendo testados juntos"
            : waits
              ? "esperando você"
              : left
                ? missing
                : known
                  ? "componentes prontos, esperando a vez"
                  : "esperando a vez";
    const row = { name: GROUP_NAME[kind] as string, ready, total: pages.length };
    return {
      ...row,
      aside: all.length - pages.length,
      state,
      open,
      waits,
      missing,
      left,
      known,
      busy: held.length > 0 || ports,
    };
  });

  // ---- now ----------------------------------------------------------------------------------------
  const accepted = (c: QueueCard, p: PlanPage) => {
    const row = i.plan?.components.find((x) => c.component && key(x.name) === key(c.component));
    const names = [c.id, c.component].flatMap((x) => (x ? [key(x)] : []));
    return (
      ["as-is", "upgrade", "skipped", "vanished"].includes(row?.status ?? "") ||
      i.decisions.some(
        (d) =>
          /^(as-is|upgrade)\b/i.test(d.decision ?? "") &&
          names.includes(key(d.surface ?? "")) &&
          (!d.page || normPath(d.page) === normPath(p.path)),
      )
    );
  };
  const facts = (p: PlanPage) => {
    const m = i.measured[normPath(p.path)];
    const goal = m?.target == null ? "" : `, meta ${m.target}`;
    // The average only shows progress: the groups beside it say what is missing, and no one target holds the average.
    const score =
      m?.score === undefined
        ? `ainda sem nota${goal}`
        : m.score === null
          ? `a última medição não deu nota${goal}`
          : `nota ${m.score}${m.groups ? ` · ${groupsSaid(m.groups, m.target)}` : goal}${
              // Production was recorded again since: the number is of the old recording, never read as the new one's.
              m.beforeRecording ? " · medida na gravação anterior da loja, será medida de novo" : ""
            }`;
    const cards = cardsOf(p);
    // Closed by a fix, left for later, or accepted as it is: three ends, and only the first one solves anything.
    const later = cards.filter((c) => !c.merged && c.status === "deferred").length;
    const asIs = cards.filter(
      (c) => !c.merged && c.status !== "deferred" && !c.pr && accepted(c, p),
    ).length;
    const solved = cards.filter(
      (c) => c.merged || (c.status === "done" && (c.pr || !accepted(c, p))),
    ).length;
    const found = cards.length
      ? [
          `${solved} de ${n(cards.length, "problema resolvido", "problemas resolvidos")}`,
          ...(later ? [`${n(later, "deixado", "deixados")} para depois`] : []),
          ...(asIs ? [`${n(asIs, "aceito", "aceitos")} como está`] : []),
        ].join(", ")
      : typeof m?.score === "number"
        ? "nenhum problema anotado"
        : "problemas ainda não levantados";
    const w = m?.waiting ?? [];
    const waits = w.length
      ? ` · links à espera de ${w.slice(0, 3).join(", ")}${w.length > 3 ? ` e mais ${w.length - 3}` : ""}`
      : "";
    // The page loop walks no flow: a 100 in behaviour is without these, and must not read as if they had been tried.
    const left = m?.left?.length
      ? " · o que depende de navegar pela loja (compra, busca) é conferido na revisão final"
      : "";
    const rest = `${found}${waits}${left}`;
    // `rest`: the same without the scores, for a screen that draws those.
    return { facts: `${score} · ${rest}`, ...(typeof m?.score === "number" && m.groups ? { rest } : {}) };
  };
  const says = (l: WhereInput["live"][number]) => {
    if (l.does === "qa")
      return `um agente compara a ${l.cards.length ? "correção" : "página"} com a loja atual`;
    if (!WRITERS.has(l.does))
      return DOES[l.does] ?? "um passo sem nome conhecido está em andamento";
    if (l.cards.length > 1) return `um agente corrige ${l.cards.length} problemas juntos`;
    const title = i.cards.find((c) => idOf(c) === l.cards[0])?.title ?? l.component;
    if (!title) return "um agente corrige a página";
    return `um agente corrige “${title.length > 70 ? `${title.slice(0, 69).trimEnd()}…` : title}”`;
  };
  const now = i.pages
    .filter((p) => has(i.inHand, p))
    .map((p) => {
      const ids = new Set(cardsOf(p).map(idOf));
      // `runningAgents` cuts an agent's page at 80 characters.
      const mine = i.live.filter((l) =>
        l.page
          ? normPath(p.path).slice(0, 80) === normPath(l.page).slice(0, 80)
          : l.cards.some((c) => ids.has(c)),
      );
      const all = [...new Set(mine.map(says)), ...(asks(p) ? ["esperando a sua resposta"] : [])];
      const more = all.length > 2 ? `; e mais ${n(all.length - 2, "trabalho", "trabalhos")}` : "";
      const doing = all.length
        ? `${all.slice(0, 2).join("; ")}${more}`
        : "não há registro do que é feito neste momento";
      return { name: GROUP_NAME[groupOf(p)] as string, path: p.path, ...facts(p), doing };
    });

  const asked = i.questions.length;
  const idle = (): string => {
    if (i.run.state === "limit" || (i.run.state === "idle" && i.logged === "paused"))
      return "A migração está pausada pelo limite de uso da conta. Volta sozinha quando ele passar.";
    if (i.run.state === "done" || i.phase === "done") return "A migração terminou.";
    if (porters)
      return `${n(porters, "agente escreve", "agentes escrevem")} componentes da loja nova.`;
    if (porting) return "Os componentes do próximo grupo estão sendo feitos.";
    const step = i.running.find((s) => RUN_STEP[s]);
    if (step) return RUN_STEP[step] as string;
    if (asked)
      return `Nada está andando: ${n(asked, "pergunta espera", "perguntas esperam")} a sua resposta.`;
    if (i.run.state === "paused")
      return /no record of its end/.test(i.run.reason)
        ? "Parada: a execução acabou sem registrar o motivo. Falta alguém retomar."
        : "A execução está pausada. Falta alguém retomar.";
    if (i.run.state === "waiting")
      return "Nada espera resposta, mas a execução está parada. Falta alguém retomar.";
    if (i.run.state === "failed") return "A execução parou com um erro.";
    if (i.run.state === "idle" && i.logged === "stopped")
      return "A execução está parada, e não há registro do motivo.";
    return "Não há registro do que está sendo feito neste momento.";
  };

  // ---- next ---------------------------------------------------------------------------------------
  const step = PHASES.findIndex((p) => p.includes(i.phase ?? ""));
  const then = (): string | undefined => {
    if (!groups.length || step === 3 || step < 0) return undefined;
    // In the order of the pages still open, not of the rows: a milestone can put one page of a kind first.
    const first = i.pages.find((p) => {
      const g = groups[kinds.indexOf(groupOf(p))];
      return g && !g.busy && !g.waits && p.status !== "done" && p.status !== "skipped";
    });
    const g = first && groups[kinds.indexOf(groupOf(first))];
    if (g) {
      const pages = `${n(g.total - g.ready, "página", "páginas")} para conferir`;
      return `${g.name} (${g.left ? g.missing : g.known ? `componentes prontos, ${pages}` : pages}).`;
    }
    if (groups.some((x) => x.waits)) return "depende da sua resposta.";
    return step === 2 ? "ir ao ar." : "a revisão final da loja inteira.";
  };
  const next = then();
  return {
    steps: STEPS,
    step: step < 0 ? null : step,
    groups: groups.map(({ name, ready, total, aside, state }) => ({
      name,
      ready,
      total,
      aside,
      state,
    })),
    now,
    scores: [...i.pages]
      .sort((a, b) => Number(has(i.inHand, b)) - Number(has(i.inHand, a)))
      .flatMap((p) => {
        const m = i.measured[normPath(p.path)];
        if (typeof m?.score !== "number" || !m.groups) return [];
        const row = { name: GROUP_NAME[groupOf(p)] as string, path: p.path, score: m.score };
        return [{ ...row, groups: groupRows(m.groups, m.target), ...(m.beforeRecording ? { old: true as const } : {}) }];
      }),
    ...(now.length && i.run.state !== "limit" ? {} : { idle: idle() }),
    ...(next ? { next } : {}),
  };
}

/**
 * Scores, targets and milestones are read out of every run report, and the overview is polled: read again only when a
 * report was added, or the pages in hand or what sets a target changed.
 */
const memo = new Map<string, { at: string; value: ReturnType<typeof readRuns> }>();
// biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
function readRuns(dir: string, output: string, state: Record<string, any>, paths: string[]) {
  const { milestones } = loadMilestones(dir, output);
  const read = paths.length ? pageScoresOfRecord(dir, output, paths) : new Map();
  const measured: WhereInput["measured"] = Object.fromEntries(
    paths.map((p) => [
      normPath(p),
      {
        ...{ score: read.get(p)?.score, groups: read.get(p)?.groups, left: read.get(p)?.left },
        target: targetOf(milestones, state, p),
        waiting: read.get(p)?.waiting,
        beforeRecording: read.get(p)?.beforeRecording,
      },
    ]),
  );
  return { milestones, measured };
}

/** Commands of the page loops with no end, by the rule the agents are judged by. */
function liveSteps(events: MigrationEvent[], now: number): WhereInput["live"] {
  const ended = new Set(events.flatMap((e) => (e.type === "step-stop" ? [e.id] : [])));
  const alive = liveRule(events, now);
  return events.flatMap((e) =>
    e.type === "step-start" &&
    !ended.has(e.id) &&
    alive({ startMs: Date.parse(e.ts), session: e.session } as Run)
      ? [
          {
            does: String(e.step),
            page: String(e.page),
            cards: Array.isArray(e.cards) ? e.cards.map(String) : [],
          },
        ]
      : [],
  );
}

/** The overview every surface is handed: `hubOverview`, and where the migration is in words (absent with no state). */
export function overviewWithWhere(dir: string, output = defaultOutput(dir), now = Date.now()) {
  const hub = hubOverview(dir, output, now);
  if (!hub.state) return hub;
  const events = readEvents(dir);
  const plan = loadPlan(dir);
  // biome-ignore lint/suspicious/noExplicitAny: migration.json is free-form
  const state = readJson<Record<string, any>>(`${dir}/migration.json`) ?? {};
  const inHand = hub.state.currentPages;
  const at = JSON.stringify([
    ...[
      output,
      hub.coverage.runs,
      hub.verdict?.runId,
      inHand,
      state.milestones,
      state.activeMilestone,
    ],
    ...[state.parity?.target, plan?.pages.map((p) => [p.path, p.kind, p.status])],
  ]);
  let runs = memo.get(dir);
  if (runs?.at !== at) {
    // Every page of the plan, not only the ones in hand: between rounds no page is, and the scores are still there.
    const paths = [...new Set([...inHand, ...(plan?.pages ?? []).map((p) => p.path)])];
    runs = { at, value: readRuns(dir, output, state, paths) };
    memo.set(dir, runs);
  }
  const slices = slicesOf(events);
  const where = whereView({
    phase: hub.state.phase,
    plan,
    pages: pageOrderOf({
      ...{ plan, slices, milestones: runs.value.milestones },
      activeMilestone: typeof state.activeMilestone === "string" ? state.activeMilestone : null,
    }),
    inHand,
    slice: slices.at(-1),
    cards: queueOf(dir, state).flatMap((raw) => {
      const c = parseQueueItem(raw);
      return c ? [{ ...c, merged: (raw as { prState?: unknown }).prState === "merged" }] : [];
    }),
    decisions: Array.isArray(state.decisions) ? state.decisions : [],
    questions: readQuestions(dir).filter((q) => q.status === "open"),
    live: [
      ...hub.agents.map((a) => ({
        ...{ does: a.agent.replace(/^parity:/, ""), page: a.page, component: a.component },
        cards:
          a.card
            ?.split("+")
            .map((c) => c.trim())
            .filter(Boolean) ?? [],
      })),
      ...liveSteps(events, now),
    ],
    running: openRunSteps(dir)?.steps ?? [],
    run: runRecord(dir, now),
    logged: hub.runState.status,
    measured: runs.value.measured,
  });
  return { ...hub, where };
}
