import type { Row } from "./activity.ts";
import { SETUP_STEPS } from "./home.ts";
/**
 * The event log in plain Portuguese, for the web hub's Atividade screen and the events beside a session. Web only: the
 * MCP bundle is at its size budget, and it keeps `S.event`'s shorter list (strings.ts).
 *
 * Every type the repo emits has a label here or in `S.event`; `tests/cockpit/event-words.test.ts` lists what the code
 * emits and fails on a type with neither. A type that still arrives with none (a newer agent, a hand-written
 * `parity event`) reads as a sentence made of its name, never as `run-step-start`.
 */
import type { HubEvent } from "./hub.ts";
import { taskLine } from "./session-words.ts";
import { S, phaseWord } from "./strings.ts";

/** Labels for the types `S.event` does not name. */
export const EVENT_WORDS: Record<string, string> = {
  "account-lease-failed": "conta do Claude não cedida",
  "account-report-failed": "uso da conta não informado",
  "account-unknown": "conta desconhecida",
  "agent-backgrounded": "agente passou para segundo plano",
  "baseline-end": "medição de partida terminou",
  "budget-usage": "uso do orçamento",
  "candidate-recorded": "endereço do site novo registrado",
  "capabilities-changed": "permissões mudaram",
  "card-comment": "comentário num card",
  "card-route": "card encaminhado",
  "card-thread": "conversa do card",
  "catalog-end": "catálogo terminou",
  "catalog-load": "catálogo carregado",
  "catalog-mapping": "mapa do catálogo",
  "catalog-plan": "plano do catálogo",
  "catalog-verify": "catálogo conferido",
  "chat-delivered": "mensagem entregue ao agente",
  "claim-lost": "página perdida para outro trabalhador",
  "client-notes-end": "notas do cliente lidas",
  "content-dispatch": "conteúdo enviado a um agente",
  "content-end": "conteúdo terminou",
  "content-page": "conteúdo de uma página",
  "context-drain": "sessão esvaziou o contexto",
  "context-restart": "sessão reiniciada (contexto cheio)",
  "context-restart-skipped": "reinício de sessão pulado",
  "component-shot": "foto do componente no fim de uma tarefa",
  "component-shot-start": "foto de um componente pedida no hub",
  "component-live": "prévia ao vivo de um componente",
  "component-live-said": "opinião sobre um componente ao vivo",
  "conventions-end": "regras do projeto lidas",
  "conventions-start": "lendo as regras do projeto",
  "credential-scope": "escopo da credencial",
  "drift-accounted": "mudança da loja atual considerada",
  "drift-ask": "pedido para comparar a loja atual",
  "drift-now-end": "comparação com a loja atual terminou",
  "drift-now-start": "comparação com a loja atual começou",
  "final-measure-end": "medição final terminou",
  "findings-left-out": "achados que a triagem deixou sem card",
  "framework-upgrade-end": "atualização do framework terminou",
  "gate-no-baseline": "verificação sem medição de partida",
  "golden-again-ask": "pedido para gravar a loja atual de novo",
  "golden-again-end": "nova gravação da loja atual terminou",
  "golden-again-start": "nova gravação da loja atual começou",
  "golive-source": "fonte de verificação do go-live",
  "golive-sources-end": "fontes do go-live lidas",
  "golive-sources-error": "fonte do go-live falhou",
  "golive-sources-start": "lendo as fontes do go-live",
  heartbeat: "sinal de vida",
  "hub-chat-asked": "pergunta enviada ao chat do hub",
  "hub-merged": "o hub juntou um PR",
  "hub-pushed": "o hub enviou código",
  "hunt-unfiled": "defeito achado sem card",
  "index-complete": "índice do site completo",
  "index-progress": "índice do site avançou",
  "index-start": "índice do site começou",
  "judge-head": "versão julgada",
  "lesson-outcome": "resultado de uma lição",
  "lesson-proposed": "lição proposta",
  "lesson-retired": "lição aposentada",
  "lesson-withdrawn": "lição retirada",
  "lessons-given": "lições passadas a um agente",
  "lessons-used": "lições usadas",
  "machine-up": "máquina ligada",
  "merge-refused": "junção de PR recusada",
  "model-relay-usage": "uso do modelo pelo hub",
  "nav-strategy-end": "estratégia de navegação decidida",
  "nav-strategy-start": "decidindo a navegação",
  "page-components": "medição dos componentes da página",
  "perf-opt-step": "passo de otimização de velocidade",
  "plan-page-added": "página que faltava entrou no plano",
  "plan-redone": "o plano foi refeito",
  "port-batch": "lote de portes",
  "port-gates": "verificações do porte",
  "port-stale": "porte parado",
  "porting-end": "porte das páginas terminou",
  "porting-start": "porte das páginas começou",
  "preview-check": "prévia conferida",
  "queue-drift": "fila fora de sincronia",
  "resume-failed": "retomada falhou",
  "resume-skipped": "retomada pulada",
  "routes-changed": "rotas mudaram",
  "run-ceiling-refused": "agente recusado pelo teto do run",
  "run-ceiling-set": "teto do run definido",
  "run-loop-start": "a migração começou",
  "run-loop-wait": "a migração espera",
  "run-step-paused": "passo pausado",
  "run-step-start": "passo começou",
  "scaffold-end": "estrutura do projeto criada",
  "owner-tasks-end": "suas tarefas viraram cards",
  "section-keys": "chaves das seções",
  "self-check": "autoverificação",
  "site-create-unapproved": "criação de site sem aprovação",
  "source-run": "rodada na loja atual",
  span: "trecho de trabalho",
  "span-start": "trecho de trabalho começou",
  "span-stop": "trecho de trabalho terminou",
  "state-stray-key": "chave estranha no estado",
  "steps-lost": "passos de um agente perdidos",
  "target-branch-created": "branch criada",
  "target-repo-created": "repositório criado",
  "target-repo-end": "repositório pronto",
  "template-end": "template terminou",
  "token-switched": "conta trocada",
  "transpile-end": "conversão de código terminou",
  "transpile-findings": "achados da conversão",
  "transpile-start": "conversão de código começou",
  "verify-end": "verificação terminou",
  "verify-step": "passo de verificação",
  "worker-account-limited": "conta de trabalhador no limite",
  "worker-golden-missing": "tarefa sem a gravação da produção",
  "worker-golden-sent": "gravação da produção enviada a um trabalhador",
  "worker-kept-here": "trabalho mantido nesta máquina",
  "worker-task": "tarefa de trabalhador",
  "worker-task-start": "tarefa de trabalhador começou",
  "workers-down": "trabalhadores desligados",
  "workers-up": "trabalhadores ligados",
  "workflows-end": "publicação configurada",
  "worktree-removed": "cópia de trabalho removida",
};

/** A label for any type: ours, then `S.event`, then its own name as words ("worker-task" → "worker task"). */
export const eventLabel = (type: string): string =>
  EVENT_WORDS[type] ?? S.event[type] ?? type.replace(/-/g, " ");

/** Step ids the run loop starts (`run-step-start`), as the overview names them; the rest by their phase's word. */
const STEP_NAME: Record<string, string> = {
  ...Object.fromEntries(SETUP_STEPS.map((s) => [s.id, s.label])),
  "nav-strategy": "Estratégia de navegação",
  transpile: "Conversão do código",
  scaffold: "Estrutura do projeto",
  content: "Conteúdo",
  "framework-upgrade": "Atualização do framework",
  "client-notes": "Notas do cliente",
  catalog: "Catálogo",
  baseline: "Medição de partida",
  "final-measure": "Medição final",
  "owner-tasks": "Suas tarefas",
};
export const stepName = (id: string) => STEP_NAME[id] ?? phaseWord(id);

/** Every `done` status of the run loop's step ends (run-router.ts's STEP_ENDS; a test holds them together). */
export const DONE = new Set([
  "complete",
  "partial",
  "skipped",
  "discovered",
  "ready",
  "planned",
  "recorded",
  "kept",
  "bootstrapped",
  "adopted",
  "decided",
  "done",
  "transpiled",
  "none",
  "written",
  "unsourced",
  "upgraded",
  "read",
  "loaded",
  "measured",
  "unchanged",
]);
const FAILED = new Set(["failed", "error", "blocked", "refused", "timeout", "lost"]);
const STATUS_WORD: Record<string, string> = {
  complete: "completo",
  partial: "parcial",
  skipped: "pulado",
  failed: "falhou",
  error: "falhou",
  blocked: "bloqueado",
  waiting: "esperando",
  limited: "no limite da conta",
};

const str = (v: unknown) => (typeof v === "string" ? v : typeof v === "number" ? String(v) : "");
const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
/** A reason is a log line: its first clause is the sentence, the rest is for whoever opens the event. */
const reasonOf = (e: HubEvent) =>
  str(e.reason)
    .split(/\s+\/\s+|\n/)[0]
    ?.trim()
    .slice(0, 160) ?? "";
const plural = (n: number, one: string, many: string) => `${n} ${n === 1 ? one : many}`;
const basename = (v: unknown) => str(v).split("/").filter(Boolean).at(-1) ?? "";

/**
 * Who did it, as a person knows them. An agent keeps its persona; a person who signed something keeps their address;
 * the hub's own parts — the loop, a step ("repo-setup", "discovery"), a run id, a machine — are "o hub".
 */
function who(e: HubEvent, hubRun: boolean): string | undefined {
  if (str(e.agent)) return undefined;
  const by = str(e.by);
  if (by.includes("@")) return by;
  return hubRun || by === "hub" || /(^|\/)run-[\w-]{8,}$/.test(by) ? "o hub" : undefined;
}

/**
 * What a row says of one event, over what `activityRows` made of it: the line, the target, the result, and who. `null`:
 * nothing to add. `hubRun`: the log has the hub's loop in it, so an event with no agent is the hub's.
 */
export function eventWords(events: HubEvent[]): (e: HubEvent) => Partial<Row> | null {
  const hubRun = events.some((x) => x.type === "run-loop-start");
  return (e) => {
    const agent = who(e, hubRun);
    const out: Partial<Row> = agent ? { agent } : {};
    const status = str(e.status);
    const end = e.type.endsWith("-end") && status;
    if (end) {
      const bad = FAILED.has(status);
      out.result = {
        ok: !bad && DONE.has(status),
        text: bad ? "falhou" : DONE.has(status) ? "feito" : (STATUS_WORD[status] ?? status),
      };
      if (bad && reasonOf(e))
        out.what = `${eventLabel(e.type).replace(/ terminou$/, "")} falhou: ${reasonOf(e)}`;
    }
    switch (e.type) {
      case "run-loop-start":
        return { ...out, what: "o hub começou a conduzir a migração" };
      case "run-step-paused":
        return { ...out, what: `pausado: ${stepName(str(e.step))}; não conta como falha` };
      case "run-step-start": {
        const attempt = num(e.attempt);
        return {
          ...out,
          what: `começou: ${stepName(str(e.step))}${attempt && attempt > 1 ? ` (${attempt}ª tentativa)` : ""}`,
        };
      }
      case "state-set":
        return { ...out, what: `gravou "${str(e.key)}" no estado da migração` };
      case "contract-confirmed":
        return {
          ...out,
          what: `contrato confirmado${str(e.mode) === "autonomous" ? ": a migração anda sozinha" : ""}`,
        };
      case "inventory-end": {
        if (out.result && !out.result.ok) return out;
        const [r, t, s, a] = [num(e.routes), num(e.templates), num(e.sections), num(e.attention)];
        const parts = [
          r !== null && plural(r, "rota", "rotas"),
          t !== null && plural(t, "modelo de página", "modelos de página"),
          s !== null && plural(s, "seção", "seções"),
        ].filter(Boolean);
        return {
          ...out,
          what: `inventário: ${parts.join(", ") || "sem números"}${a ? `; ${plural(a, "pede", "pedem")} atenção` : ""}`,
        };
      }
      case "plan-start":
        return { ...out, what: "montando o plano das páginas (captura da loja atual)" };
      case "plan-end": {
        const thin = Array.isArray(e.thin) ? e.thin.length : 0;
        if (status === "waiting")
          return {
            ...out,
            what: `o plano tem pouco do que a loja mostra em ${plural(thin, "página", "páginas")}: a migração pergunta antes de portar`,
          };
        if (out.result && !out.result.ok) return out;
        const p = e.pages as { inScope?: number; total?: number } | undefined;
        return {
          ...out,
          what: `${
            p?.inScope !== undefined
              ? `plano pronto: ${plural(p.inScope, "página", "páginas")}`
              : "plano pronto"
          }${e.redone ? ", refeito das seções da loja" : ""}${
            thin ? `; ${plural(thin, "segue", "seguem")} com pouco do que a loja mostra, por escolha do dono` : ""
          }`,
        };
      }
      case "plan-redone": {
        const rows = e.rows as { before?: number; after?: number } | undefined;
        return {
          ...out,
          what: `o plano foi refeito das seções que a loja declara${
            rows?.before !== undefined ? `: ${rows.before} → ${plural(rows.after ?? 0, "linha", "linhas")}` : ""
          }${num(e.removed) ? `, ${num(e.removed)} marcadas como sumidas` : ""}`,
        };
      }
      case "golden-start": {
        const pages = Array.isArray(e.pages) ? e.pages.length : null;
        return {
          ...out,
          what: `gravando a loja atual${pages ? `: ${plural(pages, "página", "páginas")}` : ""}`,
        };
      }
      case "inventory-start":
        return { ...out, what: "lendo o mapa do site e as páginas da loja atual" };
      case "hub-chat-asked":
        return { ...out, what: "uma pergunta sobre uma sessão foi para o chat do hub" };
      case "discovery-start":
        return { ...out, what: "lendo a loja atual" };
      case "discovery-end":
        return out.result?.ok === false ? out : { ...out, what: "a loja atual foi lida" };
      case "target-repo-created":
        return { ...out, what: "criou o repositório do site novo", page: basename(e.repo) };
      case "target-branch-created":
        return {
          ...out,
          what: `criou a branch ${str(e.branch)}${str(e.from) ? ` a partir de ${str(e.from)}` : ""}`,
          page: basename(e.repo),
        };
      case "target-repo-end": {
        if (out.result && !out.result.ok) return { ...out, page: basename(e.repo) };
        const missing = Array.isArray(e.missing) ? e.missing.length : 0;
        return {
          ...out,
          what: `repositório pronto${str(e.branch) ? `, na branch ${str(e.branch)}` : ""}${missing ? `; ${plural(missing, "coisa ainda falta", "coisas ainda faltam")}` : ""}`,
          page: basename(e.repo),
        };
      }
      // Its `reason` is the loop's note to itself ("discovery went through"): the phase says it.
      case "phase-change":
        return { ...out, what: S.feed.phase(str(e.phase ?? e.to), str(e.round)) };
      case "agent-start":
        return {
          ...out,
          what: taskLine({
            agent: str(e.agent),
            role: "",
            state: "",
            task: str(e.task),
            page: str(e.page) || undefined,
            component: str(e.component) || undefined,
            startedAt: e.ts,
          }),
        };
      default:
        return Object.keys(out).length ? out : null;
    }
  };
}
