/**
 * A parked question, in the words a person reads it in (pt-BR). The stored question stays English: the CLI, the
 * routers and the agents read it, and it is the one record of what the run saw. These words are only how the hub,
 * the chat bot and the alert say it: what stopped, why in one plain sentence, what the person does (or that it is
 * nothing of theirs), and what each answer causes. The original is always one click away, never replaced.
 *
 * Every writer of `questions.jsonl` names its shape (`code`, required by `ParkInput`'s type); `WORDS` has one entry
 * per shape, so a question that parks with no words does not compile, and `tests/hub/question-words.test.ts` counts
 * them. A question written before the code existed is read by its `blocks` (an identifier, not a sentence), and its
 * step, count and reason by the sentence only for the shapes whose words need them; an unknown one is shown as it
 * was written.
 *
 * Pure and with no imports: the server attaches the words to what `QUESTIONS` returns, so the MCP App bundle, which
 * has no room for them, renders what it is handed.
 */

/** What the run knew when it asked, apart from the sentence. Additive on the question record. */
export interface QuestionCause {
  /** The step that stopped: a run step id (`golden`), a page step (`merge`), a go-live item. */
  step?: string;
  /** How many tries ended this way in a row. */
  count?: number;
  /** The raw reason of the last one, as the step wrote it (English). */
  reason?: string;
}

/** The fields of a question these words read. `Question` (`questions.ts`) satisfies it. */
export interface AskedQuestion {
  id: string;
  code?: string;
  cause?: QuestionCause;
  kind?: string;
  phase?: string;
  question?: string;
  options?: string[];
  blocks?: string;
  step?: string;
  page?: string;
  round?: number;
}

export interface AnswerWords {
  /** The value sent: the option as the run wrote it. */
  value: string;
  /** The button's words: what happens, not the value. */
  label: string;
  /** What this answer causes, in one sentence. */
  effect: string;
  /** Asked again before it is sent: it ends work that cannot be resumed by a click. */
  confirm?: boolean;
}

export interface QuestionWords {
  code: string;
  /** What stopped, or what is asked: the line a person reads first. */
  title: string;
  /** Why, in one plain sentence. Empty when the title says it. */
  why: string;
  /** What the person should do, or that it is nothing of theirs. */
  todo: string;
  /** Whether the person must act outside the answer (log in, merge, fix): false = an answer is all it takes. */
  yours: boolean;
  /** The cause is parity's own (memory, a crash with no message, our tool's timeout): said, with what solves it. */
  ours?: string;
  /** The stored question is the content to decide on (a list, a mapping, a client's note): shown, not hidden. */
  body?: boolean;
  /** Whether free text is a real answer here (a URL, a path, a name, one line per item). */
  text?: boolean;
  /** The typed answer is the real one (a URL, a path, a number), the options only a way out: the box comes first. */
  textFirst?: boolean;
  /** What the box takes, as an example. */
  placeholder?: string;
  answers: AnswerWords[];
}

/** The screen names of the steps (`cockpit/src/lib/home.ts` SETUP_STEPS, asserted equal in the test). */
export const STEP_NAMES: Record<string, string> = {
  inventory: "Inventário da loja",
  discovery: "Leitura da loja atual",
  "target-repo": "Repositório",
  plan: "Plano das páginas",
  golden: "Gravação da loja atual",
  template: "Template",
  conventions: "Regras do projeto",
  workflows: "Publicação",
  "nav-strategy": "Navegação entre páginas",
  transpile: "Tradução do código",
  scaffold: "Estrutura do site",
  content: "Conteúdo do CMS",
  "framework-upgrade": "Atualização do framework",
  "client-notes": "Comentários do cliente",
  catalog: "Catálogo de produtos",
  baseline: "Medição inicial",
  "final-measure": "Medição final",
  porting: "Porte dos componentes",
  verification: "Verificação da rodada",
  "go-live-sources": "Conferência antes do go-live",
  "drift-now": "Mudanças da loja atual",
  "golden-again": "Nova gravação da loja atual",
  "owner-tasks": "Suas tarefas",
  "perf-optimization": "Otimização de desempenho",
  "go-live": "Go-live",
};
const stepName = (s: string | undefined) => (s ? (STEP_NAMES[s] ?? s) : "Um passo");

/** What an answer's value says on its button, when the shape does not say better. */
const LABELS: Record<string, string> = {
  retry: "Tentar de novo",
  stop: "Parar a migração",
  skip: "Pular",
  "from-capture": "Refazer a partir da loja no ar",
  merged: "Já fiz o merge",
  seen: "Entendi",
  approve: "Aprovar",
  deny: "Recusar",
  done: "Já fiz",
  failed: "Não passou",
  "as-is": "Aceitar como está",
  defer: "Deixar para depois",
  advance: "Aceitar a rodada e seguir",
  write: "Pode escrever",
  leave: "Deixar em código",
  create: "Criar",
  replan: "Planejar de novo",
  apply: "Usar esta proposta",
  defaults: "Usar o padrão",
  accept: "Aceitar as diferenças",
  load: "Pode carregar",
  "live-only": "Usar só a loja no ar",
  spa: "Sem recarregar a página",
  reload: "Recarregando a página",
  keep: "Manter",
  "merge by hand": "Vou juntar à mão",
  upgrade: "Atualizar",
  noted: "Anotado",
  "another repository": "Vou indicar outro",
  disable: "Pode desligar",
  disabled: "Já desliguei",
  "keep on": "Deixar ligado",
  ported: "Já foi portado",
  deferred: "Deixar para depois",
  reuse: "Reaproveitar",
  port: "Refazer",
  "leave-out": "Deixar de fora",
};
/** What an answer causes, when the shape does not say better. */
const EFFECTS: Record<string, string> = {
  retry: "A migração tenta esse passo outra vez.",
  stop: "A migração para aqui. Para retomar, é preciso iniciá-la de novo.",
  skip: "A migração segue sem essa parte.",
  seen: "A pergunta sai da lista e a migração segue.",
  done: "A migração segue a partir do que você fez.",
};
const STOP_CONFIRM = new Set(["stop"]);

/** Why a step ended, said plainly; the raw reason stays under "Detalhes técnicos". */
const PLAIN: Array<[RegExp, string | ((m: RegExpExecArray) => string)]> = [
  [
    /spawn (?:\S*\/)?([\w.-]+) ENOENT/,
    (m) => `o programa ${m[1]} não está instalado na máquina que roda a migração`,
  ],
  [/heap out of memory|out of memory|ENOMEM|allocation failed/i, "o parity ficou sem memória"],
  [
    /exit (null|13[47]|139)|SIGKILL|SIGSEGV|SIGABRT|node::|core dumped|segmentation/i,
    "o processo do parity caiu sem dizer por quê",
  ],
  [/usage limit|rate limit|limit reached|overloaded/i, "a conta do Claude chegou ao limite de uso"],
  [/github.*(credential|token)|bad credentials|401|403|permission/i, "faltou acesso ao GitHub"],
  [/timed? ?out|timeout|took too long|too long/i, "passou do tempo"],
  [/ENOTFOUND|ECONNREFUSED|ECONNRESET|net::|fetch failed|network/i, "a rede falhou"],
  [/ENOSPC|no space left/i, "o disco da máquina encheu"],
];
export function plainReason(reason: string | undefined): string {
  if (!reason?.trim()) return "";
  for (const [re, said] of PLAIN) {
    const m = re.exec(reason);
    if (m) return typeof said === "string" ? said : said(m);
  }
  return "";
}

/**
 * The parity's own causes: nothing the person did, nothing in the store. A timeout counts only for a step that is
 * our tool's own work (recording, reading, measuring), not for an agent's or a person's.
 */
const OWN_TOOL = new Set([
  "inventory",
  "golden",
  "plan",
  "discovery",
  "baseline",
  "final-measure",
  "verification",
  "go-live-sources",
]);
function oursOf(reason: string | undefined, step: string | undefined): string | undefined {
  if (!reason) return undefined;
  const what = /heap out of memory|out of memory|ENOMEM|allocation failed/i.test(reason)
    ? "ficou sem memória"
    : /exit (null|13[47]|139)|SIGKILL|SIGSEGV|SIGABRT|node::|core dumped|segmentation/i.test(reason)
      ? "caiu sem deixar mensagem"
      : step && OWN_TOOL.has(step) && /timed? ?out|timeout|took too long/i.test(reason)
        ? "passou do próprio tempo limite"
        : null;
  return what ?? undefined;
}
/** Said once: the "why" above already names the cause when it has words for it. */
const oursSaid = (what: string, said: boolean) =>
  `Isso é uma falha do próprio parity${said ? "" : ` (${what})`}, não da loja nem de algo que você fez. Uma atualização do parity costuma resolver.`;

interface Ctx {
  q: AskedQuestion;
  c: QuestionCause;
  step: string;
  /** The page's path, or "" when the question names none. */
  page: string;
}
/** The component a porting question is about, named: with two such questions open, "um componente" tells them apart by nothing. */
const componentOf = (x: Ctx): string => {
  const n = /^porting: component (\S+)/.exec(x.q.blocks ?? "")?.[1];
  return n ? `O componente ${n}` : "Um componente";
};
/** " 41" after "o PR", from what the question blocks (`porting: merge PR 41`), or nothing. */
const pr = (x: Ctx) => {
  const n = /\bPR (\d+)\b/.exec(x.q.blocks ?? "")?.[1];
  return n ? ` ${n}` : "";
};
/** " /x" after "a página", or nothing: "o trabalho na página parou" still reads. */
const pg = (x: Ctx) => (x.page ? ` ${x.page}` : "");
type Say = string | ((x: Ctx) => string);
interface Shape {
  title: Say;
  why?: Say;
  todo: Say;
  /** Default true: the person acts outside the answer. */
  yours?: boolean;
  body?: boolean;
  text?: boolean;
  textFirst?: boolean;
  placeholder?: string;
  /** Per answer: its label and effect here, over `LABELS` and `EFFECTS`. */
  answers?: Record<string, { label?: string; effect: string }>;
  /** Whether a raw reason on this shape can be parity's own (see `oursOf`). */
  own?: boolean;
}

const NOT_YOURS = "Não é nada do seu lado: basta escolher uma resposta.";
const tries = (n?: number) =>
  n ? `${n} vez${n > 1 ? "es" : ""} seguida${n > 1 ? "s" : ""}` : "de novo";
const reasonSaid = (x: Ctx, lead = "Da última vez") => {
  const p = plainReason(x.c.reason);
  return p ? `${lead}, ${p}.` : "";
};

/** One entry per question shape the run parks. The key is the `code` every writer passes. */
export const WORDS = {
  // ---- the run loop and its router (`run-router.ts`, `run-loop.ts`, `run-steps.ts`, `run-ceiling.ts`) ----
  "run-step-failed": {
    title: (x) => `${stepName(x.step)} parou`,
    why: (x) => `Falhou ${tries(x.c.count)}. ${reasonSaid(x)}`.trim(),
    todo: 'Veja o motivo em "Detalhes técnicos", resolva o que impede e toque em "Tentar de novo".',
    own: true,
    answers: {
      retry: {
        effect:
          "O passo roda outra vez; se falhar de novo duas vezes, a migração pergunta de novo.",
      },
      stop: { effect: "A migração para aqui. Para retomar, é preciso iniciá-la de novo." },
    },
  },
  "run-limit": {
    title: "A conta do Claude chegou ao limite de uso",
    why: (x) =>
      `${x.c.count ? `${x.c.count} tentativas seguidas` : "As últimas tentativas"} pararam no limite da conta.`,
    todo: 'Libere outra conta em Configurações › Contas do Claude, ou espere o limite renovar, e toque em "Tentar de novo".',
    answers: { retry: { effect: "A migração volta a trabalhar com a conta que estiver livre." } },
  },
  "run-phase-missing": {
    title: "A migração não sabe em que fase está",
    why: "A fase não foi gravada, mas o trabalho já passou da leitura da loja.",
    todo: 'Quem opera o hub grava a fase certa (parity state set phase) e toca em "Tentar de novo".',
  },
  "run-phase-by-hand": {
    title: (x) => `A fase "${x.step}" é feita à mão`,
    why: "O hub ainda não sabe fazer essa fase sozinho.",
    todo: "Faça o que a pergunta completa pede e escolha a fase para onde a migração segue.",
    body: true,
  },
  "run-phase-unknown": {
    title: "A fase gravada não existe",
    why: (x) => `A fase "${x.step}" não é nenhuma que a migração conhece.`,
    todo: 'Quem opera o hub corrige a fase no estado da migração e toca em "Tentar de novo".',
  },
  "run-contract-supervised": {
    title: "O contrato da execução pede supervisão",
    why: "Com supervisão, a migração não roda sozinha.",
    todo: 'Confirme o contrato como autônomo em "Contrato da execução", na visão geral, e toque em "Tentar de novo".',
  },
  "run-contract-unconfirmed": {
    title: "O contrato da execução não foi confirmado",
    why: "As páginas só começam depois que o contrato é confirmado.",
    todo: 'Confirme o contrato em "Contrato da execução", na visão geral, e toque em "Tentar de novo".',
  },
  "run-porting-waiting": {
    title: "O porte dos componentes parou sem pergunta",
    why: "Ele disse que esperava algo, mas não deixou nenhuma pergunta aberta.",
    todo: 'Quem opera o hub olha o registro do passo (em "Detalhes técnicos") e toca em "Tentar de novo".',
  },
  "run-plan-missing": {
    title: "Não há plano das páginas",
    why: "Sem o plano, a migração não sabe quais páginas fechar.",
    todo: 'Refaça o passo "Plano das páginas" e toque em "Tentar de novo".',
  },
  "run-candidate": {
    title: "Onde está o site novo?",
    why: "Nenhum endereço do site novo foi gravado, então nada pode ser medido contra a loja atual.",
    todo: "Escreva o endereço (http ou https) em que o site novo está publicado e envie.",
    text: true,
    textFirst: true,
    placeholder: "https://…",
    answers: {
      retry: { label: "Já gravei o endereço", effect: "A migração lê o endereço gravado e segue." },
    },
  },
  "run-routes-invalid": {
    title: "A lista de rotas da migração está com erro",
    why: "O arquivo de rotas não pôde ser lido.",
    todo: 'Quem opera o hub corrige o arquivo (o erro está em "Detalhes técnicos") e toca em "Tentar de novo".',
  },
  "run-page-unproven": {
    title: (x) => `A página${pg(x)} diz que chegou à meta, mas nenhuma medição mostra`,
    why: "Sem uma medição que prove, ela não é dada como pronta.",
    todo: 'Meça a página de novo (em Medir agora) e toque em "Tentar de novo".',
  },
  "run-page-ended": {
    title: (x) => `O trabalho na página${pg(x)} parou sem pergunta`,
    why: "Ele terminou esperando algo, mas não deixou nenhuma pergunta aberta.",
    todo: 'Quem opera o hub olha o registro do passo (em "Detalhes técnicos") e toca em "Tentar de novo".',
  },
  "run-page-failed": {
    title: (x) => `O trabalho na página${pg(x)} parou`,
    why: (x) => `Falhou ${tries(x.c.count)}. ${reasonSaid(x)}`.trim(),
    todo: 'Veja o motivo em "Detalhes técnicos", resolva o que impede e toque em "Tentar de novo".',
    own: true,
    answers: {
      stop: {
        label: "Deixar esta página",
        effect: "A página fica de fora desta rodada; as outras seguem.",
      },
    },
  },
  "run-no-pages": {
    title: "Não há páginas para migrar",
    why: "O plano não tem nenhuma página dentro das rotas da migração.",
    todo: 'Confira o plano e as rotas e toque em "Tentar de novo".',
  },
  "run-golive-devserver": {
    title: "O site novo ainda está num servidor de desenvolvimento",
    why: "Assim não dá para medir velocidade nem julgar o go-live.",
    todo: 'Publique o ramo da migração, grave o endereço dele e toque em "Tentar de novo".',
  },
  "run-golive-held": {
    title: "A conferência antes do go-live não terminou",
    why: (x) => reasonSaid(x, "Ela parou porque") || "Ela não chegou ao fim.",
    todo: 'Resolva o que a segura e toque em "Tentar de novo", ou aceite a rodada como está.',
    own: true,
    answers: {
      advance: {
        effect:
          "A rodada é aceita como está e a migração segue para a otimização; a checagem final ainda julga cada item.",
      },
    },
  },
  "run-cutover": {
    title: "Falta virar a loja para o site novo",
    why: "A entrega foi respondida, mas os itens da virada ainda não passam.",
    todo: 'Registre cada item da virada conforme o site muda e toque em "Tentar de novo".',
    body: true,
  },
  "run-phase-optimization": {
    title: "A fase de otimização está numa migração que não é de otimização",
    why: "Essa fase só existe numa execução do tipo otimizar.",
    todo: 'Quem opera o hub corrige a fase e toca em "Tentar de novo".',
  },
  "run-optimize-merge": {
    title: "A rodada deixou o site mais rápido: falta o merge",
    why: "A próxima rodada parte desse ramo, então o PR precisa entrar antes.",
    todo: 'Faça o merge do PR (o número está em "Detalhes técnicos") e toque em "Já fiz o merge".',
    answers: {
      stop: {
        label: "Parar as rodadas",
        effect: "As rodadas param aqui; a medição final ainda mede esse PR.",
      },
    },
  },
  "run-verification-held": {
    title: "A rodada não passou na verificação",
    why: "A verificação não deixou a rodada seguir sozinha.",
    todo: NOT_YOURS,
    yours: false,
    answers: {
      advance: { effect: "A rodada é aceita como está e a migração segue para a próxima etapa." },
    },
  },
  "run-ceiling": {
    title: "A migração chegou ao teto de gastos",
    why: "Nada novo começa depois do teto.",
    todo: "Responda com um novo teto em dólares para continuar.",
    text: true,
    textFirst: true,
    placeholder: "Por exemplo: 200",
    answers: {
      stop: { label: "Parar no teto", effect: "A migração fica parada até alguém subir o teto." },
    },
  },
  "run-inherited": {
    title: "Havia perguntas abertas antes do hub assumir",
    why: "Nenhum passo do hub lê as respostas delas.",
    todo: "Faça à mão o que cada uma pede e responda cada uma para sair da lista.",
    body: true,
  },
  "run-loop-restarted": {
    title: "A migração foi iniciada de novo, mas tinha sido parada",
    why: "Uma pergunta anterior foi respondida com algo que não era seguir.",
    todo: NOT_YOURS,
    yours: false,
    answers: {
      retry: {
        label: "Seguir com a migração",
        effect: "A migração volta a trabalhar de onde parou.",
      },
      stop: { label: "Manter parada", effect: "A migração continua parada." },
    },
  },
  "run-loop-stuck": {
    title: "A migração está andando em círculos",
    why: "Ela decidiu a mesma coisa de novo sem que nada mudasse.",
    todo: 'Isso é um defeito do parity, não da loja. Quem opera o hub olha o registro (em "Detalhes técnicos"); uma atualização do parity costuma resolver.',
    answers: { retry: { effect: "A migração tenta seguir de novo." } },
  },
  "run-preflight": {
    title: "A migração não pode escrever no repositório",
    why: (x) => reasonSaid(x, "O motivo") || "Uma proteção do repositório recusou a escrita.",
    todo: 'Resolva o que impede (o detalhe está em "Detalhes técnicos") e toque em "Tentar de novo".',
  },
  "github-credential": {
    title: "A credencial do GitHub da organização não funciona",
    why: (x) => `Sem ela, ${stepName(x.step).toLowerCase()} não chega ao repositório.`,
    todo: 'Um admin da organização adiciona ou troca a credencial em Configurações › Credenciais › GitHub; depois toque em "Tentar de novo".',
  },

  // ---- a page's loop (`page-loop.ts`, `router.ts`) ----
  "page-hand-over": {
    title: (x) =>
      `A página${pg(x)} precisa de você: ${x.step === "merge" ? "fazer o merge" : `passo "${x.step}"`}`,
    why: "Esse passo é feito por uma pessoa.",
    todo: (x) =>
      x.step === "merge"
        ? 'Faça o merge só com os checks verdes e quando o site novo já mostrar o código; depois toque em "Já fiz".'
        : 'Faça o passo e toque em "Já fiz", ou em "Não passou".',
    answers: { failed: { effect: "A página volta para correção." } },
  },
  "page-loop-restarted": {
    title: (x) => `O trabalho na página${pg(x)} foi iniciado de novo, mas tinha sido parado`,
    why: "Uma pergunta anterior dessa página foi respondida com algo que não era seguir.",
    todo: NOT_YOURS,
    yours: false,
    answers: {
      retry: { label: "Seguir com a página", effect: "O trabalho na página volta de onde parou." },
      stop: { label: "Manter parada", effect: "A página continua parada; as outras seguem." },
    },
  },
  "page-loop-stuck": {
    title: (x) => `O trabalho na página${pg(x)} está andando em círculos`,
    why: "Ele decidiu a mesma coisa de novo sem que nada mudasse.",
    todo: "Isso é um defeito do parity, não da loja. Uma atualização do parity costuma resolver.",
    answers: { stop: { label: "Deixar esta página", effect: "A página para; as outras seguem." } },
  },
  "page-guard": {
    title: (x) => `A página${pg(x)} não pode seguir`,
    why: "Falta algo que a página precisa para seguir.",
    todo: 'Leia o motivo em "Detalhes técnicos", resolva e toque em "Tentar de novo".',
    answers: { stop: { label: "Deixar esta página", effect: "A página para; as outras seguem." } },
  },
  "page-tokens": {
    title: "O orçamento de tokens da migração acabou",
    why: "Nenhum agente novo começa sem orçamento.",
    todo: 'Suba o orçamento de tokens da migração e toque em "Tentar de novo".',
  },
  "page-empty-triage": {
    title: (x) =>
      x.c.reason
        ? `A triagem da página${pg(x)} deixou uma decisão para você`
        : `A triagem da página${pg(x)} não achou o que corrigir`,
    // The agent's own text: what it asks is the whole point of this card, so it is not behind "Detalhes técnicos".
    why: (x) => x.c.reason ?? "A medição diz que falta algo, mas a triagem não abriu nenhum cartão.",
    todo: 'Abra um cartão com o que falta, ou toque em "Tentar de novo" para triar outra vez.',
  },
  "page-nothing-measured": {
    title: (x) => `A medição da página${pg(x)} não mediu nada`,
    why: (x) =>
      `Aconteceu ${tries(x.c.count)}: o site novo ou a ferramenta de medição não respondeu.`,
    todo: 'Confira se o site novo está no ar e toque em "Tentar de novo".',
    own: true,
  },
  "page-qa-refused": {
    title: (x) => `O QA recusou a página${pg(x)}`,
    why: "Isso foi depois do merge do porte dos componentes.",
    todo: 'Corrija o que o QA apontou e toque em "Tentar de novo".',
  },
  "page-qa-silent": {
    title: (x) => `O QA não deu veredito sobre a página${pg(x)}`,
    why: (x) => `Tentou ${tries(x.c.count)} sem resposta.`,
    todo: NOT_YOURS,
    yours: false,
  },
  "page-fix-rounds": {
    title: (x) => `As rodadas de correção da página${pg(x)} acabaram`,
    why: "Ela ainda está abaixo da meta.",
    todo: "Suba o número de rodadas para continuar, ou pare e aceite como está.",
  },
  "page-stagnant": {
    title: (x) => `A página${pg(x)} parou de melhorar`,
    why: "As últimas rodadas não subiram a nota, e ela está abaixo da meta.",
    todo: NOT_YOURS,
    yours: false,
    answers: {
      retry: { label: "Continuar tentando", effect: "A página ganha mais rodadas de correção." },
      stop: { label: "Parar nesta página", effect: "A página fica como está; as outras seguem." },
    },
  },
  "page-step-silent": {
    title: (x) => `A página${pg(x)} ficou sem resposta de um agente`,
    why: (x) => `O passo "${x.step}" tentou ${tries(x.c.count)} sem resultado.`,
    todo: NOT_YOURS,
    yours: false,
  },
  "card-give-up": {
    title: (x) => `Um cartão da página${pg(x)} não foi resolvido`,
    why: "Os agentes tentaram e não conseguiram corrigir.",
    todo: "Leia o cartão e decida: tentar de novo, aceitar como está ou deixar para depois.",
    yours: false,
    body: true,
    answers: {
      retry: { effect: "O cartão volta para um agente corrigir." },
      "as-is": { effect: "A diferença é aceita e o cartão fecha." },
      defer: { effect: "O cartão fica para depois; a página segue sem ele." },
    },
  },

  // ---- porting (`porting-router.ts`) ----
  "porting-scope": {
    title: "O escopo do porte está com erro",
    why: "A lista do que portar não pôde ser lida.",
    todo: 'Corrija o escopo (o erro está em "Detalhes técnicos") e toque em "Tentar de novo".',
  },
  "porting-tokens": {
    title: "O orçamento de tokens acabou no meio do porte",
    why: "Nenhum agente novo começa sem orçamento.",
    todo: 'Suba o orçamento de tokens da migração e toque em "Tentar de novo".',
  },
  "porting-budget": {
    title: "O porte chegou ao limite de gastos",
    why: "O próximo componente passaria do limite de dólares, turnos ou agentes.",
    todo: NOT_YOURS,
    yours: false,
    answers: {
      retry: {
        label: "Liberar o mesmo tanto de novo",
        effect: "O porte segue com mais um limite igual ao anterior.",
      },
    },
  },
  "porting-component-unknown": {
    title: (x) => `${componentOf(x)} não tem de onde ser portado`,
    why: "O plano não diz onde está o código dele.",
    todo: "Escolha: refazê-lo a partir da loja no ar, pular, ou indicar a origem no plano e tentar de novo.",
    yours: false,
    answers: {
      "from-capture": { effect: "O componente é refeito olhando a página da loja no ar." },
      skip: { effect: "O componente fica de fora; o resto segue." },
    },
  },
  "porting-component-failed": {
    title: (x) => `${componentOf(x)} não foi portado`,
    why: (x) => `Tentou ${tries(x.c.count)} sem conseguir. ${reasonSaid(x)}`.trim(),
    todo: 'Leia o motivo em "Detalhes técnicos" e escolha tentar de novo ou pular.',
    yours: false,
    own: true,
    answers: { skip: { effect: "O componente fica de fora; o resto segue." } },
  },
  "porting-gate": {
    title: "As checagens do repositório não respondem",
    why: (x) =>
      `Elas não deram veredito ${tries(x.c.count)}, então nenhum componente entra. ${reasonSaid(x)}`.trim(),
    todo: 'Veja o motivo em "Detalhes técnicos", resolva e toque em "Tentar de novo".',
    own: true,
  },
  "porting-pr-closed": {
    title: (x) => `O PR${pr(x)} do porte foi fechado sem merge`,
    why: "Os componentes portados não entraram.",
    todo: NOT_YOURS,
    yours: false,
    answers: {
      retry: { label: "Abrir outro PR", effect: "Um PR novo é aberto a partir do mesmo ramo." },
    },
  },
  "porting-merge": {
    title: (x) => `O PR${pr(x)} do porte está pronto: falta o merge`,
    why: "Os componentes portados só valem depois do merge.",
    todo: (x) => `Faça o merge do PR${pr(x)} no GitHub e toque em "Já fiz o merge".`,
    answers: { merged: { effect: "A migração confere no GitHub e segue." } },
  },
  "porting-build": {
    title: "O site novo não compila",
    why: (x) => reasonSaid(x) || "O build falhou depois de várias tentativas de corrigir.",
    todo: 'Veja o fim do log em "Detalhes técnicos", corrija e toque em "Tentar de novo".',
    own: true,
  },

  // ---- the setup steps ----
  "plan-thin": {
    title: "O plano tem pouco do que a loja mostra em algumas páginas",
    why: "Portar assim termina com essas páginas faltando partes: o plano é o que os agentes constroem.",
    todo: 'A lista das páginas e do que falta está em "O plano", no início. Escolha abaixo.',
    yours: false,
    answers: {
      redo: {
        label: "Refazer o plano",
        effect:
          "O plano é refeito das seções que a loja declara, do que já está gravado, sem visitar a loja. O que foi portado fica.",
      },
      continue: {
        label: "Seguir assim",
        effect:
          "A migração porta com o plano como está; essas páginas vão terminar faltando partes.",
      },
      stop: { label: "Parar aqui", effect: "A migração espera até alguém mudar o plano." },
    },
  },
  "content-write": {
    title: "Posso escrever o conteúdo das páginas no CMS?",
    why: "O contrato não autoriza escrever no CMS. Cada página vira um commit num ramo de trabalho, nunca no principal.",
    todo: NOT_YOURS,
    yours: false,
    answers: {
      write: {
        effect:
          "O conteúdo é escrito no ramo de trabalho; publicar continua sendo com você, no Admin.",
      },
      skip: {
        label: "Não escrever",
        effect: "O conteúdo fica de fora e as páginas ficam em código.",
      },
    },
  },
  "content-login": {
    title: "O CMS recusou a migração",
    why: "Falta uma credencial do CMS, ou ela venceu.",
    todo: 'Um admin adiciona ou renova a credencial do vtex-cms em Configurações › Credenciais; depois toque em "Tentar de novo".',
  },
  "content-tokens": {
    title: "O orçamento de tokens acabou no meio do conteúdo",
    why: "Falta escrever o conteúdo de algumas páginas.",
    todo: 'Suba o orçamento de tokens da migração e toque em "Tentar de novo".',
  },
  "content-mapping": {
    title: (x) => `Os campos da página${pg(x)} têm nomes diferentes no site novo`,
    why: "Decidir como eles se correspondem é com você.",
    todo: "Leia o mapeamento abaixo e escolha.",
    yours: false,
    body: true,
    answers: {
      write: {
        label: "Escrever com este mapeamento",
        effect: "O conteúdo da página é escrito com esses campos.",
      },
      leave: { effect: "O conteúdo dessa página fica de fora; ela fica em código." },
    },
  },
  "content-create": {
    title: "Algumas páginas não existem no CMS do site novo",
    why: "Criar uma entrada faz aparecer uma cópia vazia no principal na hora; desfazer é apagar a entrada.",
    todo: "Leia a lista abaixo e escolha.",
    yours: false,
    body: true,
    answers: {
      create: {
        label: "Criar as entradas",
        effect: "Uma entrada é criada para cada página e o conteúdo é escrito.",
      },
      leave: { effect: "Essas páginas ficam em código." },
    },
  },
  "discovery-source": {
    title: "Onde está o código da loja atual?",
    why: "Sem ele, a leitura da loja não sabe de onde portar.",
    todo: "Escreva o caminho de uma cópia do código nesta máquina, ou use só a loja no ar.",
    yours: false,
    text: true,
    textFirst: true,
    placeholder: "/caminho/do/código/da/loja",
    answers: { "live-only": { effect: "Cada componente é refeito a partir da loja no ar." } },
  },
  "nav-unmeasured": {
    title: "Como os links navegam na loja atual?",
    why: "Ninguém conseguiu medir em algumas rotas.",
    todo: "Leia as rotas abaixo e escolha, para todas ou uma por uma.",
    yours: false,
    body: true,
    text: true,
    answers: {
      spa: {
        label: "Sem recarregar (todas)",
        effect: "Todas essas rotas navegam sem recarregar a página.",
      },
      reload: {
        label: "Recarregando (todas)",
        effect: "Todas essas rotas recarregam a página ao navegar.",
      },
    },
  },
  "nav-agent-question": {
    title: "O agente de navegação tem uma pergunta",
    why: "",
    todo: "Leia a pergunta abaixo e responda com as suas palavras.",
    yours: false,
    body: true,
    text: true,
  },
  "merge-default-branch": {
    title: "Um PR precisa de merge no ramo principal",
    why: "A migração não faz merge no ramo principal sozinha.",
    todo: 'Faça o merge do PR (o link está em "Detalhes técnicos") e toque em "Já fiz".',
  },
  approval: {
    title: "Um agente pede aprovação",
    why: "Essa ação mexe em algo que só você pode liberar.",
    todo: "Leia o que ele quer fazer e aprove ou recuse.",
    yours: false,
    body: true,
    // The Aprovações screen's words for the same two buttons.
    answers: {
      approve: {
        label: "Aprovar esta execução",
        effect: "Vale para uma execução exatamente desta chamada.",
      },
      deny: { label: "Negar", effect: "O agente não faz isso e segue sem essa chamada." },
    },
  },
  "catalog-source": {
    title: "Em que plataforma a loja atual vende?",
    why: "O catálogo de produtos muda de plataforma, e a migração não sabe a de origem.",
    todo: "Escolha a plataforma, ou pule o catálogo.",
    yours: false,
    answers: { skip: { label: "Pular o catálogo", effect: "Nenhum produto é movido." } },
  },
  "catalog-credential": {
    title: "A loja de destino recusou o catálogo",
    why: "Falta a credencial da loja, ou ela foi recusada.",
    todo: 'Um admin adiciona ou renova a credencial em Configurações › Credenciais; depois toque em "Tentar de novo".',
  },
  "catalog-load-approve": {
    title: "Posso carregar o catálogo na loja de destino?",
    why: "Carregar escreve na loja no ar.",
    todo: "Leia o plano abaixo e aprove ou pule.",
    yours: false,
    body: true,
    answers: {
      load: { label: "Carregar este plano", effect: "Os produtos do plano são escritos na loja." },
      skip: { label: "Pular o catálogo", effect: "Nenhum produto é escrito." },
    },
  },
  "catalog-load-stuck": {
    title: "A carga do catálogo parou no meio",
    why: "Parte dos produtos já foi escrita.",
    todo: "Resolva a causa e retome, planeje de novo, ou deixe o catálogo parcial.",
    own: true,
    answers: {
      retry: { label: "Retomar a carga", effect: "A carga continua de onde parou." },
      replan: {
        effect:
          "Um plano novo é feito; o que já foi escrito é pulado, e o plano volta para aprovação.",
      },
      skip: { label: "Deixar parcial", effect: "O catálogo fica como está." },
    },
  },
  "catalog-mapping": {
    title: "O catálogo precisa de um mapeamento",
    why: "Decidir como os dados passam de uma plataforma para a outra é com você. Nada é escrito antes da sua aprovação do plano.",
    todo: "Leia a proposta abaixo e escolha.",
    yours: false,
    body: true,
  },
  "catalog-verify": {
    title: "O catálogo carregado tem diferenças",
    why: "A conferência achou produtos diferentes da origem.",
    todo: "Aceite como diferenças conhecidas, ou corrija e confira de novo.",
    yours: false,
    answers: { retry: { label: "Conferir de novo", effect: "O catálogo é conferido outra vez." } },
  },
  "go-live-item": {
    title: (x) =>
      x.step === "deploy"
        ? "Go-live: publicar o site novo"
        : x.step === "dns"
          ? "Go-live: apontar o domínio para o site novo"
          : x.step === "actions"
            ? "Go-live: religar o GitHub Actions"
            : `Go-live: ${x.step}`,
    why: "Esse passo é feito por uma pessoa; o hub não publica nem faz merge.",
    todo: 'Siga o passo a passo abaixo e toque em "Já fiz".',
    body: true,
  },
  "hosting-not-connected": {
    title: "O hub não alcança a plataforma da deco",
    why: "Sem ela, o site novo não pode ser publicado.",
    todo: 'Conecte com um login do Studio e toque em "Tentar de novo".',
  },
  "hosting-no-org": {
    title: "Qual organização é dona do site?",
    why: "O login da plataforma da deco não tem organização verificada.",
    todo: 'Peça a um admin da deco para incluir o login e toque em "Tentar de novo".',
  },
  "hosting-create-site": {
    title: "Posso criar o site na plataforma da deco?",
    why: "Isso escreve na plataforma de produção da deco.",
    todo: NOT_YOURS,
    yours: false,
    answers: {
      approve: { label: "Criar o site", effect: "O site é criado na plataforma da deco." },
    },
  },
  "hosting-app": {
    title: "Falta instalar o app de hospedagem no GitHub",
    why: "Sem ele, a plataforma da deco não lê o repositório.",
    todo: 'Instale o app deco-hosting no repositório e toque em "Tentar de novo".',
  },
  "hosting-name-taken": {
    title: "O nome do site já é de outra organização",
    why: "Costuma ser o site antigo que está sendo migrado.",
    todo: 'Peça a um admin da deco para mover o site, ou indique outro nome, e toque em "Tentar de novo".',
    text: true,
    textFirst: true,
    placeholder: "nome-do-site",
  },
  "scaffold-theme-conflict": {
    title: "O site novo tem dois arquivos de tema",
    why: "A migração manteve um deles e deixou o outro como estava.",
    todo: "Compare os dois e diga se algo do antigo deve passar para o novo.",
    yours: false,
    answers: {
      keep: { label: "Manter como está", effect: "Fica só o tema que a migração escolheu." },
      "merge by hand": { effect: "Você junta os dois à mão; a migração segue." },
    },
  },
  "client-notes-login": {
    title: "O Studio não deixou ler os comentários do cliente",
    why: "Falta um login do Studio nesta máquina.",
    todo: 'Faça o login do Studio na máquina do hub e toque em "Tentar de novo", ou pule os comentários nesta execução.',
    answers: {
      skip: {
        label: "Pular os comentários",
        effect: "Os comentários ficam sem leitura nesta execução.",
      },
    },
  },
  "client-note": {
    title: (x) => `O cliente comentou a página${pg(x)}`,
    why: "Um comentário é uma proposta: a migração não mudou nada por ele.",
    todo: "Leia o comentário e decida.",
    yours: false,
    body: true,
    answers: {
      keep: { label: "Manter como está", effect: "Nada muda na página." },
      upgrade: {
        label: "Melhorar a página",
        effect: "A página passa a buscar o que o cliente pediu.",
      },
      "as-is": { effect: "A página é aceita como está." },
      noted: { effect: "O comentário fica registrado e a migração segue." },
    },
  },
  "repo-missing": {
    title: "O repositório do site novo não existe",
    why: "A migração precisa de um repositório para escrever.",
    todo: "Deixe a migração criar um (privado), ou indique um que já existe no formulário.",
    yours: false,
    answers: {
      create: {
        label: "Criar o repositório",
        effect: "Um repositório privado é criado com um README.",
      },
      "another repository": {
        effect: "A migração espera você indicar outro repositório no formulário.",
      },
    },
  },
  "repo-actions": {
    title: "Posso desligar o GitHub Actions do repositório?",
    why: "Ligado, cada envio da migração roda os workflows, gastando os minutos da organização.",
    todo: NOT_YOURS,
    yours: false,
    answers: {
      disable: { effect: "Todos os workflows ficam desligados até o go-live." },
      disabled: { effect: "A migração confere que estão desligados e segue." },
      "keep on": { effect: "Cada envio da migração roda os workflows." },
    },
  },
  "repo-package-manager": {
    title: "Qual gerenciador de pacotes o repositório usa?",
    why: "O repositório tem arquivos de mais de um.",
    todo: NOT_YOURS,
    yours: false,
  },
  "source-drift": {
    title: "A loja atual mudou depois do corte da migração",
    why: "Alguns arquivos mudaram e nenhum componente novo foi feito a partir deles.",
    todo: "Diga se a mudança já está no site novo ou se fica para depois. A migração segue enquanto isso.",
    yours: false,
    body: true,
  },
  "app-decisions": {
    title: "Alguns apps da loja não puderam ser classificados",
    why: "Nada mostra se o site novo pode chamar o mesmo serviço.",
    todo: "Responda uma palavra para todos, ou uma linha por app.",
    yours: false,
    body: true,
    text: true,
    answers: {
      reuse: { label: "Reaproveitar todos", effect: "O site novo chama os mesmos serviços." },
      port: { label: "Refazer todos", effect: "Cada app é refeito no site novo." },
      "leave-out": { label: "Deixar todos de fora", effect: "Nenhum deles vai para o site novo." },
    },
  },
  "framework-major": {
    title: "Não dá para saber a versão do framework do site novo",
    why: "O repositório não diz qual versão usa.",
    todo: NOT_YOURS,
    yours: false,
    answers: {
      upgrade: {
        label: "Atualizar para a 8",
        effect: "O script de atualização da 7 para a 8 roda.",
      },
      skip: { effect: "A migração segue para o conteúdo sem atualizar." },
    },
  },
  agent: {
    title: "A migração fez uma pergunta",
    why: "",
    todo: "Leia a pergunta abaixo e responda.",
    yours: false,
    body: true,
    text: true,
  },
} satisfies Record<string, Shape>;

export type QuestionCode = keyof typeof WORDS;
export const QUESTION_CODES = Object.keys(WORDS) as QuestionCode[];

/**
 * A question written before `code`, by what it blocks (the run's identifier for it). Null = a shape these words do
 * not know: shown as written.
 */
const BY_BLOCKS: Array<[RegExp, QuestionCode | ((q: AskedQuestion) => QuestionCode | null)]> = [
  [
    /^run: loop$/,
    (q) => (/started again/.test(q.question ?? "") ? "run-loop-restarted" : "run-loop-stuck"),
  ],
  [/^run: preflight$/, "run-preflight"],
  [/^run: github credential$/, "github-credential"],
  [/^run: budget\.maxUsd$/, "run-ceiling"],
  [/^run: questions before the hub$/, "run-inherited"],
  [/^run: limit$/, "run-limit"],
  [/^run: candidate$/, "run-candidate"],
  [
    /^run: contract$/,
    (q) =>
      /supervised/.test(q.question ?? "") ? "run-contract-supervised" : "run-contract-unconfirmed",
  ],
  [/^run: plan$/, "run-plan-missing"],
  [/^run: routes$/, "run-routes-invalid"],
  [/^run: pages$/, "run-no-pages"],
  [/^run: go-live candidate$/, "run-golive-devserver"],
  [/^run: go-live cutover$/, "run-cutover"],
  [/^run: go-live r\d+$/, "run-golive-held"],
  [/^run: optimize merge r\d+$/, "run-optimize-merge"],
  [/^run: verification r\d+$/, "run-verification-held"],
  [/^run: phase optimization$/, "run-phase-optimization"],
  [/^run: phase$/, "run-phase-missing"],
  [
    /^run: phase /,
    (q) =>
      /none the run knows/.test(q.question ?? "") ? "run-phase-unknown" : "run-phase-by-hand",
  ],
  [
    /^run: page /,
    (q) =>
      /stopped at its target/.test(q.question ?? "")
        ? "run-page-unproven"
        : /failed or lost/.test(q.question ?? "")
          ? "run-page-failed"
          : "run-page-ended",
  ],
  [
    /^run: porting$/,
    (q) => (/failed \d+ times/.test(q.question ?? "") ? "run-step-failed" : "run-porting-waiting"),
  ],
  [
    /^run: [\w-]+$/,
    (q) => (/failed \d+ times in a row/.test(q.question ?? "") ? "run-step-failed" : null),
  ],
  [
    /^page .+: loop$/,
    (q) => (/started again/.test(q.question ?? "") ? "page-loop-restarted" : "page-loop-stuck"),
  ],
  [/^page .+: budget\.fixRounds/, "page-fix-rounds"],
  [/^page .+: stagnant at round/, "page-stagnant"],
  [/^page .+: measurement$/, "page-nothing-measured"],
  [
    /^page .+: QA after porting$/,
    (q) => (/refused/.test(q.question ?? "") ? "page-qa-refused" : "page-qa-silent"),
  ],
  [/^page .+: empty triage/, "page-empty-triage"],
  [/^page .+: triage of round/, "page-step-silent"],
  [
    /^page .+: (score target|round budget|routes\.json|capabilities\.json|route scope)$/,
    "page-guard",
  ],
  [/^card /, "card-give-up"],
  [/^budget\.tokens/, "page-tokens"],
  [/^porting: scope$/, "porting-scope"],
  [/^porting: tokens$/, "porting-tokens"],
  [/^porting: budget$/, "porting-budget"],
  [/^porting: gate$/, "porting-gate"],
  [/^porting: build$/, "porting-build"],
  [/^porting: closed PR/, "porting-pr-closed"],
  [/^porting: merge PR/, "porting-merge"],
  [
    /^porting: component /,
    (q) =>
      (q.options ?? []).includes("from-capture")
        ? "porting-component-unknown"
        : "porting-component-failed",
  ],
  [/^plan: thin$/, "plan-thin"],
  [/^content: cms-write$/, "content-write"],
  [/^content: cms login$/, "content-login"],
  [/^content: tokens$/, "content-tokens"],
  [/^content: create the missing entries$/, "content-create"],
  [/^content: mapping /, "content-mapping"],
  [/^discovery: source$/, "discovery-source"],
  [/^nav-strategy: unmeasured routes$/, "nav-unmeasured"],
  [/^nav-strategy: decision$/, "nav-agent-question"],
  [/^catalog: credential$/, "catalog-credential"],
  [/^catalog: source commerce$/, "catalog-source"],
  [/^catalog: load stuck /, "catalog-load-stuck"],
  [/^catalog: load /, "catalog-load-approve"],
  [/^catalog: mapping /, "catalog-mapping"],
  [/^catalog: verify /, "catalog-verify"],
  [/^go-live: drift /, "source-drift"],
  [/^go-live: /, "go-live-item"],
  [/^workflows: hosting$/, (q) => hostingOf(q.question ?? "")],
  [/^migrate-script: theme-block-conflict$/, "scaffold-theme-conflict"],
  [/^client-notes: studio$/, "client-notes-login"],
  [/^repo-setup: create-repo:/, "repo-missing"],
  [/^repo-setup: disable-actions:/, "repo-actions"],
  [/^repo-setup: package manager$/, "repo-package-manager"],
  [/^framework-upgrade: major$/, "framework-major"],
  [/^the decision of the apps: /, "app-decisions"],
  [/: merge /, "merge-default-branch"],
];
function hostingOf(text: string): QuestionCode {
  if (/cannot reach the deco control plane/.test(text)) return "hosting-not-connected";
  if (/no verified org/.test(text)) return "hosting-no-org";
  if (/^Create the site/.test(text)) return "hosting-create-site";
  if (/deco-hosting GitHub App/.test(text)) return "hosting-app";
  return "hosting-name-taken";
}

/** The shape of a question: its `code`, or what its record says of it. Null = unknown. */
export function codeOf(q: AskedQuestion): QuestionCode | null {
  if (q.code && q.code in WORDS) return q.code as QuestionCode;
  if (q.id.startsWith("q-approval-")) return "approval";
  if (
    q.step &&
    q.page &&
    (q.options ?? []).includes("done") &&
    (q.options ?? []).includes("failed")
  )
    return "page-hand-over";
  if (q.phase === "client-notes" && q.kind === "judgement") return "client-note";
  const b = q.blocks ?? "";
  for (const [re, code] of BY_BLOCKS) {
    if (!re.test(b)) continue;
    const c = typeof code === "function" ? code(q) : code;
    if (c) return c;
  }
  return null;
}

/** The cause of a question written before `cause`: parsed only from the sentences the words need. */
function causeOf(q: AskedQuestion, code: QuestionCode | null): QuestionCause {
  if (q.cause) return q.cause;
  const text = q.question ?? "";
  const b = q.blocks ?? "";
  const c: QuestionCause = {};
  const failed = /failed (\d+) times in a row, the last with: ([\s\S]*?)\. Fix what stops it/.exec(
    text,
  );
  if (code === "run-step-failed") {
    c.step = /^run: ([\w-]+)$/.exec(b)?.[1];
    if (failed) [c.count, c.reason] = [Number(failed[1]), failed[2]];
  } else if (code === "porting-gate") {
    const m = /no verdict (\d+) times? in a row[\s\S]*?The last time: ([\s\S]*)$/.exec(text);
    if (m) [c.count, c.reason] = [Number(m[1]), m[2]];
  } else if (code === "run-page-failed") {
    const m =
      /^(\d+) loops of .+? failed or lost the page, the last with: ([\s\S]*?)\. Fix what stops it/.exec(
        text,
      );
    if (m) [c.count, c.reason] = [Number(m[1]), m[2]];
  } else if (code === "run-limit") {
    c.count = Number(/^(\d+) /.exec(text)?.[1]) || undefined;
  } else if (code === "run-phase-by-hand" || code === "run-phase-unknown") {
    c.step = /^run: phase (.+)$/.exec(b)?.[1];
  } else if (code === "github-credential") {
    c.step = /so ([\w-]+) cannot reach/.exec(text)?.[1];
  } else if (code === "go-live-item") {
    c.step = /^go-live: (.+)$/.exec(b)?.[1];
  } else if (code === "run-preflight") {
    c.reason = /^The run does not write to the target: ([\s\S]*?)\. Fix it/.exec(text)?.[1];
  }
  return c;
}

/** The page a question is about: its field, or the one its `blocks` names. */
function pageOf(q: AskedQuestion): string {
  if (q.page) return q.page;
  const m =
    /^(?:run: )?page (\S+)(?::|$)/.exec(q.blocks ?? "") ??
    /^content: mapping (\S+)/.exec(q.blocks ?? "");
  return m?.[1] ?? "";
}

/**
 * One line for a post outside the hub (the chat bot, the alert): the words, or the question as written when the
 * shape is an agent's own or unknown, whose title would say less than the sentence.
 */
export function wordsLine(q: AskedQuestion): {
  line: string;
  known: boolean;
  words: QuestionWords;
} {
  const words = wordsOf(q);
  const known = words.code !== "unknown" && words.code !== "agent";
  const line = known ? [words.title, words.why].filter(Boolean).join(" — ") : (q.question ?? q.id);
  return { line, known, words };
}

const say = (s: Say | undefined, x: Ctx) => (typeof s === "function" ? s(x) : (s ?? ""));

/** The words of one question. Never throws; an unknown shape is "a question", with its text as the body. */
export function wordsOf(q: AskedQuestion): QuestionWords {
  const code = codeOf(q);
  const shape: Shape = WORDS[code ?? "agent"];
  const c = causeOf(q, code);
  const x: Ctx = { q, c, step: c.step ?? q.step ?? "", page: pageOf(q) };
  const own = shape.own ? oursOf(c.reason, c.step) : undefined;
  const answers = (q.options ?? []).map((value): AnswerWords => {
    const here = shape.answers?.[value];
    return {
      value,
      label: here?.label ?? LABELS[value] ?? value,
      effect: here?.effect ?? EFFECTS[value] ?? "",
      ...(STOP_CONFIRM.has(value) ? { confirm: true } : {}),
    };
  });
  const why = say(shape.why, x);
  const plain = plainReason(c.reason);
  const ours = own && oursSaid(own, !!plain && why.includes(plain));
  return {
    code: code ?? "unknown",
    title: say(shape.title, x),
    why,
    // Ours: nothing the person did, and a retry is only worth it after the update.
    todo: ours
      ? 'Não é nada do seu lado. Peça a quem cuida do hub para atualizar o parity e depois toque em "Tentar de novo".'
      : say(shape.todo, x),
    yours: ours ? false : (shape.yours ?? true),
    ...(ours ? { ours } : {}),
    ...(shape.body || !code ? { body: true } : {}),
    ...(shape.text || !code || !answers.length ? { text: true } : {}),
    ...(shape.textFirst ? { textFirst: true } : {}),
    ...(shape.placeholder ? { placeholder: shape.placeholder } : {}),
    answers,
  };
}
