/**
 * The first screen of a migration (#1075), as data: what is happening now, in one sentence with the store's name,
 * and the one thing the person can do. Pure on purpose (no React, no fetch): the mapping from the record to that
 * sentence is what the owner reads first, so it is what a test pins.
 *
 * Two rules are easy to break, so both live here:
 *  - "nada precisa de você" is said only of a run that is running and has no open question. A run that is not
 *    running is never "all fine": the old strip said "Nada te bloqueia" right after a launch, while nothing ran
 *    and the missing step (the contract) was five screens below.
 *  - what was not read is said as not read. A failed read of the run is not an idle run, a missing event log is not
 *    an empty setup, and a hub without the run route (an MCP host, an older hub) falls back to the event log's own
 *    status, never to "not started".
 */
import type {
  ContractItem,
  ContractRead,
  HubEvent,
  HubOverview,
  InventoryProgress,
  Question,
  RunRead,
} from "./hub.ts";
import { S, type Tone } from "./strings.ts";
import { budgetSpent } from "./verdict.ts";
import { PLATFORM_WORD } from "./wizard.ts";

export type HomeKind =
  | "loading"
  | "unknown"
  | "not-started"
  | "setting-up"
  | "working"
  | "waiting"
  | "stopped"
  | "done";

/** The one button. `disabled`: why it cannot be pressed now, in words, shown where the button is. */
export type HomeAction =
  | { do: "start"; label: string; disabled?: string }
  | { do: "resume"; label: string; disabled?: string }
  | { do: "accounts"; label: string }
  | { do: "budget"; label: string }
  | { do: "pr"; label: string; url: string }
  | { do: "reload"; label: string };

export interface SetupStep {
  id: string;
  label: string;
  /** `stopped`: started and not ended while the run is not running (its process went away). */
  state: "pending" | "running" | "done" | "failed" | "waiting" | "stopped" | "unknown";
  startedAt: string | null;
  endedAt: string | null;
}

export interface HomeQuestion {
  id: string;
  text: string;
  options: string[];
  revision?: string;
  note?: string;
  /** Open questions after this one. */
  more: number;
}

export interface HomeState {
  kind: HomeKind;
  tone: Tone;
  /** The state in two or three words, for the header chip. */
  chip: string;
  /** One sentence with the store's name. */
  title: string;
  /** What else the person should know, in words. */
  lines: string[];
  /** When the shown state began, when the record says. */
  since: string | null;
  action: HomeAction | null;
  question?: HomeQuestion;
  steps?: SetupStep[];
  /**
   * The server's own reason, in its words (English, may name a file): kept off the card's text and shown behind one
   * click, so the person can still hand it to whoever fixes it.
   */
  technical?: string;
}

export interface HomeInput {
  /** The store's name as the person knows it. */
  name: string;
  /** `undefined` while the first read is in flight; `null` when it failed. */
  hub: HubOverview | null | undefined;
  /** `null`: could not be read, or this hub has no run route (an MCP host, an older hub). */
  run: RunRead | null | undefined;
  contract: ContractRead | null | undefined;
  /** `null`: not read. */
  questions: Question[] | null;
  /** `null`: the event log could not be read. */
  events: HubEvent[] | null;
  /** The last start this page asked for was refused for want of an account. */
  startFix?: "accounts" | null;
  now: number;
}

const hhmm = (iso: string) =>
  new Date(iso).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });

/** The phases of the setup, before the first triage. A run in one of them shows the setup's live list. */
const SETUP_PHASES = new Set([
  "discovery",
  "reconcile",
  "client-notes",
  "repo-setup",
  "template-bootstrap",
  "workflows",
  "transpile",
  "migrate-script",
  "porting",
  "framework-upgrade",
  "content",
  "catalog",
  "build-green",
]);

/**
 * The setup steps the run records, in the order a person thinks of them. `end`/`done` mirror `STEP_ENDS`
 * (src/hub/run-router.ts), which a test holds this list to: a status added there and not here would show a step that
 * went through as failed. `start`: the step's own start event, when it writes one; every step the run loop starts
 * also writes `run-step-start`.
 */
export const SETUP_STEPS = [
  {
    id: "inventory",
    label: "Inventário da loja",
    start: "inventory-start",
    end: "inventory-end",
    done: ["complete", "partial", "skipped"],
  },
  {
    id: "discovery",
    label: "Leitura da loja atual",
    start: "discovery-start",
    end: "discovery-end",
    done: ["discovered"],
  },
  { id: "target-repo", label: "Repositório", start: null, end: "target-repo-end", done: ["ready"] },
  { id: "plan", label: "Plano das páginas", start: null, end: "plan-end", done: ["planned"] },
  {
    id: "golden",
    label: "Gravação da loja atual",
    start: null,
    end: "golden-end",
    done: ["recorded", "kept"],
  },
  {
    id: "template",
    label: "Template",
    start: null,
    end: "template-end",
    done: ["bootstrapped", "adopted", "skipped"],
  },
  {
    id: "conventions",
    label: "Regras do projeto",
    start: "conventions-start",
    end: "conventions-end",
    done: ["recorded", "skipped"],
  },
  { id: "workflows", label: "Publicação", start: null, end: "workflows-end", done: ["done"] },
] as const;

/** Install and build run inside the build phase's gates (`pm install`, then the build): one line, timed by the phase. */
const BUILD = { id: "build", label: "Instalação e build" };

/**
 * Each setup step with its state and its time, from the event log. `running`: whether the run loop runs now; a step
 * started and not ended under a run that does not run is `stopped`, not "running" forever. `events: null` (the log
 * could not be read) gives every step `unknown`, never "pending".
 */
export function setupSteps(
  events: HubEvent[] | null,
  running: boolean,
  phase?: string,
): SetupStep[] {
  const all = [...SETUP_STEPS.map((s) => ({ id: s.id, label: s.label })), BUILD];
  if (!events) return all.map((s) => ({ ...s, state: "unknown", startedAt: null, endedAt: null }));
  const rows: SetupStep[] = SETUP_STEPS.map((s) => {
    let startedAt: string | null = null;
    let end: HubEvent | null = null;
    for (const e of events) {
      if (e.type === s.start || (e.type === "run-step-start" && e.step === s.id)) {
        // A new try: what ended before it is the previous try's.
        startedAt = e.ts;
        end = null;
      } else if (e.type === s.end) end = e;
    }
    if (end) {
      const said = String(end.status);
      const state = (s.done as readonly string[]).includes(said)
        ? "done"
        : said === "waiting" || said === "limited"
          ? "waiting"
          : "failed";
      return { id: s.id, label: s.label, state, startedAt, endedAt: end.ts };
    }
    return {
      id: s.id,
      label: s.label,
      state: startedAt ? (running ? "running" : "stopped") : "pending",
      startedAt,
      endedAt: null,
    };
  });
  const enter = events.filter((e) => e.type === "phase-change" && e.phase === "build-green").at(-1);
  const after = phase && !SETUP_PHASES.has(phase) && phase !== "discovery";
  const inBuild = phase === "build-green";
  const left =
    enter &&
    events.find(
      (e) =>
        e.type === "phase-change" &&
        e.phase !== "build-green" &&
        Date.parse(e.ts) > Date.parse(enter.ts),
    );
  rows.push({
    ...BUILD,
    state: inBuild ? (running ? "running" : "stopped") : after && enter ? "done" : "pending",
    startedAt: enter?.ts ?? null,
    endedAt: inBuild ? null : (left?.ts ?? null),
  });
  return rows;
}

/** The go-live PR, from the go-live step's end. */
export function goLivePr(events: HubEvent[] | null): { number: number; url: string } | null {
  const end = (events ?? [])
    .filter((e) => e.type === "golive-end" && e.pr && typeof e.pr === "object")
    .at(-1);
  const pr = end?.pr as { number?: unknown; url?: unknown } | undefined;
  return pr && typeof pr.url === "string" && typeof pr.number === "number"
    ? { number: pr.number, url: pr.url }
    : null;
}

/** A record of a run that went past its first step: a plan, a round, a phase past discovery. */
function wentPastStart(hub: HubOverview | null | undefined): boolean {
  const s = hub?.state;
  return Boolean(s && ((s.phase && s.phase !== "discovery") || (s.round ?? 0) > 0));
}

const SINCE_WORD = (iso: string | null | undefined, now: number) => {
  if (!iso) return "";
  const min = Math.max(0, Math.round((now - Date.parse(iso)) / 60000));
  if (!Number.isFinite(min)) return "";
  const d = new Date(iso);
  const today = new Date(now).toDateString() === d.toDateString();
  return today
    ? ` desde as ${hhmm(iso)}`
    : ` desde ${d.toLocaleDateString("pt-BR", { day: "numeric", month: "short" })}, ${hhmm(iso)}`;
};

/** The memory of the machine, said by the run's halt or by a refused start. */
const MEMORY = /\b(memory|RAM|out of memory|OOM)\b/i;
const ACCOUNT = /\b(account|credential|sign in|signed in|token)\b/i;

/**
 * What the first screen says now. One state, one sentence, one action. Order matters and is the point:
 * done, then a question (answering is what moves a run that waits on it, whatever else is wrong), then a run that
 * runs, then one that never started, then one that stopped.
 */
export function homeState(i: HomeInput): HomeState {
  const n = i.name;
  const hub = i.hub;
  const run = i.run ?? null;
  const rs = hub?.runState;
  const phase = hub?.state?.phase;
  const loading: HomeState = {
    kind: "loading",
    tone: "neutral",
    chip: "lendo…",
    title: `Lendo ${n}…`,
    lines: [],
    since: null,
    action: null,
  };
  if (hub === undefined && i.run === undefined) return loading;
  /** Only once the questions were read: eight of them waited behind "nothing needs you" while the page loaded. */
  const quiet = i.questions ? "Nada precisa de você agora." : "As perguntas ainda não foram lidas.";

  if (run?.state === "done" || phase === "done") {
    const pr = goLivePr(i.events);
    return {
      kind: "done",
      tone: "ok",
      chip: "concluída",
      title: `${n} está migrada.`,
      lines: pr
        ? [`O PR #${pr.number} leva a loja nova ao ar.`]
        : ["O PR de ir ao ar não está no registro desta migração."],
      since: run?.since ?? null,
      action: pr ? { do: "pr", label: "Abrir o PR para ir ao ar", url: pr.url } : null,
    };
  }

  const open = (i.questions ?? []).filter((q) => q.status === "open");
  if (open.length) {
    const q = open[0]!;
    const lines: string[] = [];
    if (run && run.state !== "running" && run.state !== "limit")
      lines.push(
        run.state === "failed"
          ? "A execução também parou com um erro; ela volta quando esta resposta chegar."
          : run.state === "paused"
            ? "A execução está pausada. Retomar segue com o que não depende destas respostas."
            : "A execução fica parada até a resposta.",
      );
    return {
      kind: "waiting",
      tone: "warn",
      chip: "esperando você",
      title:
        open.length > 1
          ? `${n} espera ${open.length} respostas suas.`
          : `${n} espera uma resposta sua.`,
      lines,
      since: run?.since ?? null,
      // Paused by a person, with questions of some pages: the other pages can go on without an answer.
      action:
        run?.state === "paused" && !run.refusal ? { do: "resume", label: "Retomar" } : null,
      question: {
        id: q.id,
        text: q.question ?? "",
        options: q.options ?? [],
        revision: q.revision,
        note: q.untrusted_client_note,
        more: open.length - 1,
      },
      technical: run && run.state === "failed" ? run.reason : undefined,
    };
  }

  if (run?.state === "limit") {
    return {
      kind: "stopped",
      tone: "warn",
      chip: "pausada",
      title: `${n} está pausada pelo limite de uso da conta.`,
      lines: [
        run.until
          ? `Ela volta sozinha às ${hhmm(run.until)}. Outra conta conectada volta antes.`
          : "Ela volta sozinha quando o limite passar. Outra conta conectada volta antes.",
      ],
      since: run.since ?? null,
      action: { do: "accounts", label: "Conectar outra conta" },
      technical: run.reason,
    };
  }

  // The run route is the record; without it (an MCP host, an older hub, a failed read) the event log's own status
  // stands in, and a plugin session that conducts the migration is read from it too.
  const live = run
    ? run.state === "running" || (Boolean(run.plugin) && rs?.status === "running")
    : rs?.status === "running";
  if (live) {
    // The run is read before its phase: until then a run deep in its pages read as one being prepared.
    if (hub === undefined) return loading;
    const setup = hub?.loop ? !hub.loop.setup.done : !phase || SETUP_PHASES.has(phase);
    const plugin = run?.plugin ? ["Uma sessão do plugin conduz esta migração; pause por lá."] : [];
    if (setup) {
      // Does it need me, what now, what next: the three a person opening the screen asks, before the list.
      const steps = setupSteps(i.events, true, phase);
      const names = (st: string) => steps.filter((x) => x.state === st).map((x) => x.label.toLowerCase()).join(", ");
      const now = names("running");
      const next = names("pending");
      // Porting beside production's recording (run-router.ts, `BESIDE_GOLDEN`): two things at once, and no page is
      // judged before the recording is in.
      const beside = phase === "porting" && steps.some((x) => x.id === "golden" && x.state === "running");
      return {
        kind: "setting-up",
        tone: "ok",
        // Agents write the store's components under the setup's last steps: "preparing" hid an hour of paid work.
        chip: phase === "porting" ? "escrevendo componentes" : "preparando",
        title: phase === "porting" ? `${n}: os componentes da loja nova estão sendo escritos.` : `${n} está sendo preparada.`,
        lines: i.events
          ? [
              ...plugin,
              `${quiet}${beside ? " A gravação e os componentes andam juntos." : now ? ` Agora: ${now}.` : ""}`,
              `Depois: ${next ? `${next}; então ` : ""}começa a migração das páginas.`,
            ]
          : [...plugin, "Não deu para ler o registro dos passos agora."],
        since: run?.since ?? null,
        action: null,
        steps,
      };
    }
    return {
      kind: "working",
      tone: "ok",
      chip: "rodando",
      title: `${n} está sendo migrada.`,
      // Only here: the run runs and no question is open (checked above), so nothing waits on the person.
      lines: [
        ...plugin,
        quiet,
      ],
      since: run?.since ?? hub?.stepSince ?? null,
      action: null,
    };
  }

  if (!run) {
    if (!hub)
      return {
        kind: "unknown",
        tone: "warn",
        chip: "desconhecido",
        title: `Não deu para ler o estado de ${n}.`,
        lines: ["Nada aqui diz se ela roda ou não. Tente de novo em instantes."],
        since: null,
        action: { do: "reload", label: "Tentar de novo" },
      };
    if (rs?.status === "paused" || rs?.status === "stopped")
      return {
        kind: "stopped",
        tone: rs.status === "stopped" ? "bad" : "warn",
        chip: rs.status === "stopped" ? "parada" : "pausada",
        title: `${n} está ${rs.status === "stopped" ? "parada" : "pausada"}.`,
        lines: ["Retomar se faz no hub, no navegador."],
        since: rs.lastEventAt,
        action: null,
        technical: rs.reason ?? undefined,
      };
    return {
      kind: "unknown",
      tone: "warn",
      chip: "desconhecido",
      title: `Não dá para saber se ${n} está rodando.`,
      lines: [
        i.events === null
          ? "O registro de eventos não pôde ser lido."
          : "O registro não diz o que ela faz agora.",
      ],
      since: rs?.lastEventAt ?? null,
      action: null,
    };
  }

  const unconfirmed = i.contract?.state === "unconfirmed";
  if (run.state === "idle" || (run.state === "waiting" && unconfirmed)) {
    // A migration the plugin conducted before the hub: it has a record and no hub run. It is not "ready to start".
    if (run.state === "idle" && wentPastStart(hub) && !unconfirmed)
      return {
        kind: "stopped",
        tone: "warn",
        chip: "parada",
        title: `${n} está parada${SINCE_WORD(rs?.lastEventAt, i.now)}.`,
        lines: ["Ela era conduzida pelo plugin. Retomar continua de onde parou, agora pelo hub."],
        since: rs?.lastEventAt ?? null,
        action: {
          do: "resume",
          label: "Retomar",
          ...(run.refusal ? { disabled: refusalWords(run.refusal) } : {}),
        },
        technical: run.refusal ?? undefined,
      };
    const c = i.contract;
    // "The contract is not confirmed" is what Começar does first: it is no reason to keep the button off.
    const refusal =
      run.refusal && !(unconfirmed && /contract/i.test(run.refusal)) ? run.refusal : null;
    const disabled =
      c === null
        ? "Não deu para ler o contrato da migração agora."
        : c?.open.length
          ? `Falta responder: ${c.open.map(itemWord).join(", ")}.`
          : refusal
            ? refusalWords(refusal)
            : undefined;
    return {
      kind: "not-started",
      tone: "info",
      chip: "não iniciada",
      title: disabled ? `${n} ainda não começou.` : "Tudo pronto para começar.",
      lines: c ? contractSummary(c, hub) : [],
      since: null,
      // A start refused for want of an account: connecting it is what solves it, not pressing Começar again.
      action:
        i.startFix === "accounts"
          ? { do: "accounts", label: "Conectar conta" }
          : { do: "start", label: "Começar", ...(disabled ? { disabled } : {}) },
      technical: refusal ?? undefined,
    };
  }

  // paused, failed, or waiting with no open question: it stopped, and the button is what moves it again.
  const halt = rs?.halts?.[0];
  const accounts =
    i.startFix === "accounts" ||
    halt?.reason === "auth" ||
    (run.state === "failed" && ACCOUNT.test(run.reason));
  const memory = halt?.reason === "machine-down" || MEMORY.test(run.reason);
  const budget = budgetSpent(hub?.state ?? null, rs?.status);
  const lines: string[] = [];
  if (run.state === "paused")
    lines.push(
      /no record of its end/.test(run.reason)
        ? "Ela parou sem registrar o fim: o hub reiniciou ou o processo caiu. Nada se perdeu."
        : "Alguém pausou a execução.",
    );
  else if (run.state === "failed") lines.push("A execução parou com um erro.");
  // No question is open (that is the `waiting` kind): what it waits on now is someone to start it again.
  else
    lines.push(`Tudo respondido${accounts || budget || run.refusal ? "." : ": ela volta a andar quando alguém tocar em Retomar."}`);
  if (budget) lines.push("As rodadas de correção do orçamento acabaram.");
  if (accounts) lines.push("Falta uma conta conectada para ela seguir.");
  else if (memory)
    lines.push("A máquina ficou sem memória: feche o que não é desta migração e retome.");
  if (run.refusal && !accounts) lines.push(refusalWords(run.refusal));
  return {
    kind: "stopped",
    tone: run.state === "failed" ? "bad" : "warn",
    chip: run.state === "failed" ? "parada" : "pausada",
    title: `${n} está ${run.state === "failed" ? "parada" : "pausada"}${SINCE_WORD(run.since, i.now)}.`,
    lines,
    since: run.since ?? null,
    action: accounts
      ? { do: "accounts", label: "Conectar conta" }
      : budget
        ? { do: "budget", label: "Aumentar orçamento" }
        : {
            do: "resume",
            label: "Retomar",
            ...(run.refusal ? { disabled: refusalWords(run.refusal) } : {}),
          },
    technical: [run.reason, run.refusal].filter(Boolean).join(" · ") || undefined,
  };
}

/** Why the run may not start, in words. The server's reasons are English; the known ones are said here. */
export function refusalWords(refusal: string): string {
  // First: its sentence ends "or the plugin keeps conducting it", and read as a plugin session it named none.
  if (/contract is supervised/.test(refusal))
    return "O contrato é supervisionado: o hub só conduz uma migração autônoma.";
  if (/plugin/i.test(refusal))
    return "Uma sessão do plugin conduz esta migração: encerre-a antes de começar pelo hub.";
  if (/contract/i.test(refusal)) return "O contrato da migração não está confirmado.";
  if (/already runs|another/i.test(refusal)) return "A execução já roda em outro lugar.";
  if (ACCOUNT.test(refusal)) return "Falta uma conta conectada.";
  return "O hub não deixa começar agora (veja o motivo técnico).";
}

// ── the contract, in words ─────────────────────────────────────────────────────────────────────

const TARGET_WORD: Record<string, string> = {
  "faststore-v4": "FastStore v4",
  "faststore-deco-file": "FastStore com CMS da deco",
  "tanstack-deco": "deco TanStack",
};
const STACK_WORD: Record<string, string> = {
  ...PLATFORM_WORD,
  "salesforce-commerce": "Salesforce Commerce",
  figma: "Figma",
  other: "",
};

/** "VTEX IO → FastStore v4", or null when either side is unknown: never a raw id. */
export function routeWords(stack: string | undefined, platform: string | undefined): string | null {
  const from = stack ? STACK_WORD[stack] : undefined;
  const to = platform ? TARGET_WORD[platform] : undefined;
  if (from && to) return `${from} → ${to}`;
  return to ? `para ${to}` : null;
}

/** Each contract item's name, as a person says it. */
export const ITEM_WORD: Record<string, string> = {
  kind: "Tipo de migração",
  "prod-url": "Loja no ar",
  source: "Código da loja atual",
  "design-mode": "Uso do Figma",
  target: "Destino",
  "target-repo": "Repositório novo",
  "target-branch": "Branch",
  "target-commerce": "E-commerce da loja nova",
  hosting: "Quando publicar",
  "optimize-pages": "O que é medido",
  "optimize-budget": "Até onde otimizar",
  framework: "Versão do framework",
  "upgrade-vtex-invoke": "Chamadas à VTEX",
  "upgrade-content": "Conteúdo",
  stage: "Até onde ir",
  pages: "Páginas",
  milestones: "Marcos",
  routes: "Rotas",
  "pr-mode": "Como as correções entram",
  "fix-mode": "Quem corrige",
  navigation: "Navegação",
  rendering: "Renderização",
  markup: "HTML",
  "cms-content": "Conteúdo do CMS",
  catalog: "Catálogo",
  board: "Quadro de tarefas",
  "board-org": "Organização do quadro",
  "login-test": "Teste de login",
  "fix-rounds": "Rodadas de correção",
  "max-parallel": "Agentes ao mesmo tempo",
  tokens: "Limite de tokens",
  "max-usd": "Teto de gasto",
  "max-pr-files": "Arquivos por PR",
  "max-pr-lines": "Linhas por PR",
  mode: "Autonomia",
  decisions: "Decisões de escopo",
  "on-doubt": "Na dúvida",
  "hard-stops": "Para e pergunta antes de",
  authorized: "Autorizado sem perguntar",
  "target-score": "Nota visual para uma página estar pronta",
  "done-when": "Pronto quando",
  "measured-at": "Medido em",
  "out-of-bounds": "Fora dos limites",
  "hunt-minutes": "Minutos de caça a defeitos",
  "context-restart": "Reinício de contexto",
  merge: "Quem mergeia",
};
export const itemWord = (item: string) => ITEM_WORD[item] ?? item;

const VALUE_WORD: Record<string, Record<string, string>> = {
  source: { "live-only": "sem código: a loja no ar é a fonte", design: "o arquivo do Figma" },
  kind: {
    framework: "troca de framework",
    "storefront-replatform": "troca da loja virtual",
    "commerce-backend-swap": "troca do e-commerce",
    "new-site": "site novo",
    "framework-upgrade": "atualização do framework",
    optimize: "só otimizar, sem migrar",
  },
  stage: { pages: "páginas inteiras", components: "só componentes", polish: "acabamento" },
  hosting: { start: "desde o começo", end: "só na ida ao ar" },
  "pr-mode": { true: "um preview com tudo junto", false: "cada correção entra sozinha" },
  "fix-mode": { plugin: "os agentes", board: "o quadro de tarefas" },
  navigation: { "as-source": "como na loja atual", decide: "decidida página a página" },
  rendering: { "as-source": "como na loja atual", decide: "decidida página a página" },
  markup: { "as-source": "mesma estrutura da loja atual", free: "livre" },
  board: { terminal: "só no hub", studio: "no deco Studio" },
  mode: {
    autonomous: "sozinha, sem pedir confirmação a cada passo",
    supervised: "pedindo confirmação",
  },
  decisions: { owner: "ficam com você", delegated: "a execução decide e registra" },
  "on-doubt": { conservative: "faz o mais seguro" },
  "design-mode": { "new-site": "site novo", redesign: "redesign da loja atual" },
  "upgrade-content": { hosted: "hospedado" },
};
const STOP_WORD: Record<string, string> = {
  "create-repo": "criar repositório",
  deploy: "publicar",
  "publish-cms-production": "publicar no CMS de produção",
  domain: "mexer no domínio",
  delete: "apagar algo",
  "missing-credential": "faltar uma credencial",
};

/** Who merges (`autonomy.contract.merge`), and where: "Começar" confirms it, so the card has to say it. */
export function mergeWords(v: unknown): string {
  const m = v as { by?: string; repo?: string | null; base?: string; migrationOnly?: boolean };
  if (m.by !== "hub") return "uma pessoa mergeia";
  return `o hub mergeia sozinho em ${m.repo ?? "(repositório não definido)"}, branch ${m.base ?? "(não definida)"}${m.migrationOnly ? " (repositório só da migração)" : ""}`;
}

/**
 * One item's value in words, or null when it has none a person would read (an object, an unknown key): the raw value
 * is then one click further, never JSON on the card.
 */
export function valueWords(i: Pick<ContractItem, "item" | "value" | "from">): string | null {
  const v = i.value;
  // The run's dollar ceiling (`run-ceiling.ts`) has no default: unset is no ceiling, never "the run's default".
  if (i.item === "max-usd")
    return typeof v === "number" ? `até US$ ${v}, a preço de tabela` : "sem teto";
  if (v === null || v === undefined)
    return i.from === "unset" ? "não definido" : "sem limite";
  if (i.item === "target" && typeof v === "string") return TARGET_WORD[v] ?? null;
  if (i.item === "merge") return mergeWords(v);
  if (
    (i.item === "hard-stops" || i.item === "authorized" || i.item === "out-of-bounds") &&
    Array.isArray(v)
  )
    return v.length ? v.map((x) => STOP_WORD[String(x)] ?? String(x)).join(", ") : "nada";
  if (i.item === "routes") {
    if (v === "whole site") return "o site inteiro";
    const r = v as { allow?: string[]; invalid?: string };
    if (r.invalid) return "a lista de rotas está inválida";
    return r.allow?.length
      ? `só ${r.allow.length} ${r.allow.length === 1 ? "caminho" : "caminhos"}`
      : "o site inteiro";
  }
  if (i.item === "milestones" && Array.isArray(v))
    return v.length
      ? v
          .map((m) => (m as { name?: string }).name)
          .filter(Boolean)
          .join(", ")
      : "nenhum";
  // A value with no word (a repository slug as the source) is shown as written, never as "see the raw value".
  const word = (typeof v === "string" || typeof v === "boolean") && VALUE_WORD[i.item]?.[String(v)];
  if (word) return word;
  if (typeof v === "boolean") return v ? "sim" : "não";
  if (typeof v === "number") return String(v);
  if (typeof v === "string") return v;
  if (Array.isArray(v) && v.every((x) => typeof x === "string"))
    return v.length ? v.join(", ") : "nenhum";
  return null;
}

/** The contract as two or three sentences: what will be migrated, how far, how on its own. */
export function contractSummary(c: ContractRead, hub?: HubOverview | null): string[] {
  const get = (k: string) => c.items.find((x) => x.item === k);
  const out: string[] = [];
  const route = routeWords(
    hub?.state?.stack,
    (get("target")?.value as string | undefined) ?? hub?.state?.platform,
  );
  const repo = get("target-repo")?.value;
  const scope = valueWords(
    get("routes") ?? { item: "routes", value: "whole site", from: "default" },
  );
  out.push(
    `Vai migrar ${scope ?? "o site inteiro"}${route ? `, ${route.startsWith("para") ? route : `de ${route.replace(" → ", " para ")}`}` : ""}${typeof repo === "string" && repo ? `, no repositório ${repo}` : ""}.`,
  );
  const rounds = get("fix-rounds")?.value;
  const mode = get("mode");
  const how = [
    typeof rounds === "number" ? `até ${rounds} rodadas de correção por página` : null,
    mode ? valueWords(mode) : null,
  ].filter(Boolean);
  if (how.length) out.push(`${how.join(", ")}.`.replace(/^./, (x) => x.toUpperCase()));
  const merge = get("merge")?.value;
  if (merge) out.push(`${mergeWords(merge).replace(/^./, (x) => x.toUpperCase())}.`);
  const stops = get("hard-stops");
  if (stops) out.push(`Para e pergunta antes de ${valueWords(stops)}.`);
  return out;
}

// ── progress ───────────────────────────────────────────────────────────────────────────────────

export const KIND_LABEL: Record<string, string> = {
  home: "Página inicial",
  plp: "Categoria",
  pdp: "Produto",
  search: "Busca",
  auth: "Conta e login",
  other: "Outras páginas",
};

export interface PageRow {
  kind: string;
  label: string;
  routes: number | null;
  /** % of its sections migrated; null = not measured. */
  pct: number | null;
  /** The lowest parity score among its templates: the one that holds the kind back. `said`: its groups in words. */
  score: number | null;
  said?: string;
  next: string;
  /** Sections its score leaves out because their app was left out (#1067), as `section (app x)`; empty = none. */
  notCovered: string[];
}

/**
 * The table of pages: one row per page kind, from the inventory's progress. Several templates of a kind (two product
 * layouts) are one row: their mean %, their lowest score. Null when nothing was inventoried: the panel is not drawn.
 */
export function pageRows(
  v:
    | {
        inventory: { kinds: Record<string, { routes: number }> } | null;
        progress: InventoryProgress;
      }
    | null
    | undefined,
): PageRow[] | null {
  if (!v?.inventory || !v.progress.templates.length) return null;
  const kinds = [...new Set(v.progress.templates.map((t) => t.kind))];
  const order = Object.keys(KIND_LABEL);
  const rank = (k: string) => (order.includes(k) ? order.indexOf(k) : order.length);
  kinds.sort((a, b) => rank(a) - rank(b));
  return kinds.map((kind) => {
    const ts = v.progress.templates.filter((t) => t.kind === kind);
    const pcts = ts.map((t) => t.pct).filter((x): x is number => typeof x === "number");
    const scored = ts.flatMap((t) => (typeof t.score?.value === "number" ? [{ ...t.score, value: t.score.value }] : []));
    // At target is the server's word, group by group; an older hub only had the one number.
    const ok = (s: (typeof scored)[number]) => s.atTarget ?? s.value >= 100;
    const worst = scored.sort((a, b) => Number(ok(a)) - Number(ok(b)) || a.value - b.value)[0];
    const pct = pcts.length ? Math.round(pcts.reduce((a, b) => a + b, 0) / pcts.length) : null;
    const score = worst?.value ?? null;
    const pending = ts.reduce((a, t) => a + t.pending, 0);
    const next = ts.some((t) => !t.covered)
      ? "entrar no plano"
      : pending > 0
        ? `migrar ${pending} ${pending === 1 ? "seção" : "seções"}`
        : !worst
          ? "medir contra a loja atual"
          : !ok(worst)
            ? "corrigir as diferenças"
            : "pronta";
    return {
      kind,
      label: KIND_LABEL[kind] ?? kind,
      routes: v.inventory?.kinds[kind]?.routes ?? null,
      pct,
      score,
      ...(worst?.said ? { said: worst.said } : {}),
      next,
      notCovered: [
        ...new Set(ts.flatMap((t) => (t.notCovered ?? []).map((n) => S.mig.notCoveredItem(n.section, n.app)))),
      ],
    };
  });
}

/** Page loops running now, each with the worker that runs it: a start with no end of the same id. */
export function runningWorkers(
  events: HubEvent[] | null,
): Array<{ page: string; by: string | null; since: string }> {
  const ended = new Set((events ?? []).filter((e) => e.type === "page-loop-end").map((e) => e.id));
  return (events ?? [])
    .filter((e) => e.type === "page-loop-start" && !ended.has(e.id) && typeof e.page === "string")
    .map((e) => ({
      page: e.page as string,
      by: typeof e.by === "string" ? e.by : null,
      since: e.ts,
    }));
}
