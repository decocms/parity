/**
 * A card's pictures and history in plain Portuguese (`hub-card-shots.tsx`). Web app only, like `open-overview.ts`: the
 * MCP bundle never imports it (it cannot load an image anyway), so these words cost it nothing.
 */
import type { CardDetail } from "./hub.ts";
import { eventLabel } from "./event-words.ts";
import { statusWord } from "./strings.ts";

type Shot = NonNullable<CardDetail["shots"]>[number];
type Row = CardDetail["timeline"][number];

export const W = {
  section: "O componente, no site atual e no novo",
  prod: "Site atual",
  cand: "Site novo",
  mobile: "Celular",
  desktop: "Computador",
  viewport: "Tamanho da tela",
  fromRecording: "da gravação da loja atual",
  fromCapture: "da captura da descoberta (ainda não há gravação)",
  open: "aberto",
  untested: "O agente entregou sem testar no navegador. Confira o componente antes de confiar nele.",
  wholePage: "a página inteira: o componente não foi achado nela",
  taken: (when: string, who: string, attempt: number | undefined, sha: string | undefined) =>
    `Fotografado há ${when} · ${who}${attempt ? ` · ${attempt}ª tentativa` : ""}${sha ? ` · commit ${sha.slice(0, 7)}` : ""}`,
  attempts: (n: number) => (n === 1 ? "1 tentativa fotografada" : `${n} tentativas fotografadas`),
  attempt: (n: number | undefined, who: string, when: string) => `${n ? `${n}ª` : "Foto"} · ${who} · há ${when}`,
  byHand: "foto pedida no hub",
  enlarge: (side: string) => `Ampliar: ${side}`,
  close: "Fechar",
  shooting: "Fotografando agora: a foto aparece aqui em até 3 minutos.",
  working: (agent: string) => `${agent} está trabalhando nele: a foto sai quando a tarefa terminar.`,
  none: "Ainda sem foto: este componente foi feito antes de o hub fotografar o fim de cada tarefa.",
  noneYet: "Ainda sem foto: nenhum agente terminou uma tarefa nele.",
  captureAlone: "Só a loja atual, da captura da descoberta: o site novo ainda não foi fotografado.",
  shootNow: "Fotografar agora",
  shootNowHint: "Fotografa o componente no commit atual do branch dele, no celular e no computador.",
  shootFailed: (e: string) => `Não deu para pedir a foto: ${e}`,
  sideBySide: "Abrir lado a lado",
  heat: "Heatmap",
  heatNote: "Vermelho é o que difere entre as duas fotos, preto é igual. Serve para achar a diferença; a nota vem da medição da página.",
  heatSizes: (a: string, b: string) => `Os tamanhos são diferentes: atual ${a}, novo ${b}.`,
  verdict: { identical: "igual ao site atual", differs: "diferente do site atual", inconclusive: "não deu para comparar" } as Record<string, string>,
  verdictLine: (v: string, when: string | null) => `Última medição: ${v}${when ? `, há ${when}` : ""}.`,
  technical: "Detalhes técnicos",
  noHistory: "Nada aconteceu com este componente ainda.",
};

/** Why a side has no picture (`ShotWhy` in src/hub/component-shot.ts), for a person. */
const WHY: Record<string, string> = {
  "no-commit": "A tarefa terminou sem commit: não havia o que fotografar.",
  "no-branch": "O branch do componente não pôde ser lido no GitHub.",
  "no-disk": "Faltou espaço em disco nesta máquina para guardar a foto.",
  "no-room": "A máquina estava sem folga para subir o site novo.",
  "no-preview": "Não há uma prévia do site novo para fotografar.",
  "build-failed": "O site novo não compilou neste commit, então não houve foto.",
  timeout: "A foto passou de 3 minutos e foi deixada de lado; a tarefa seguiu.",
  "page-failed": "A página do site novo não abriu.",
  "not-found": "A página inteira: o componente não foi achado nela.",
  "no-recording": "A loja atual ainda não foi gravada.",
  "not-in-recording": "A gravação da loja atual não tem este componente nesta página.",
  "no-selector": "O plano não diz onde o componente fica na loja atual.",
  "did-not-open": "No site novo isto não abriu com o mesmo clique da loja atual.",
  error: "A foto falhou por um erro do hub.",
};
export const whyWords = (why: string | undefined) => (why && WHY[why]) || "Não houve foto.";

/** The pictures of one task (one dispatch), newest task last. */
export interface Attempt {
  id: string;
  agent: string;
  attempt?: number;
  sha?: string;
  ts: string;
  shots: Shot[];
}
export function attemptsOf(shots: Shot[]): Attempt[] {
  const by = new Map<string, Attempt>();
  for (const s of shots) {
    const a = by.get(s.id) ?? { id: s.id, agent: s.agent, attempt: s.attempt, sha: s.sha, ts: s.ts, shots: [] };
    a.shots.push(s);
    a.sha ??= s.sha;
    by.set(s.id, a);
  }
  return [...by.values()].sort((a, b) => a.ts.localeCompare(b.ts));
}

/** Why the newest hand-over was not tested by its author, or null. A later one that was measured clears it. */
export const untestedOf = (timeline: Row[]): string | null =>
  timeline.filter((t) => t.type === "self-check" || (t.type === "port-end" && t.step === "port" && t.outcome === "ok")).at(-1)?.untested ?? null;

const agentWord = (a: string | undefined) => {
  const k = (a ?? "").split(":").pop() ?? "";
  return k ? k.charAt(0).toUpperCase() + k.slice(1) : "O agente";
};
const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const nth = (n: number | undefined) => (n && n > 1 ? ` (${n}ª tentativa)` : "");
const why = (r: string | undefined) => (r ? `: ${r.split(/\n/)[0]?.slice(0, 160)}` : "");

/**
 * One history line, in words. `null` = not worth a line for a person (its raw line stays under "Detalhes técnicos").
 */
export function historyLine(t: Row, name: (agent: string) => string = agentWord): string | null {
  if (t.kind === "status") {
    const [from, to] = t.text.split(" → ");
    return `Status: ${from && from !== "?" ? `${statusWord(from)} → ` : ""}${statusWord(to ?? t.text)}${t.by ? ` (${name(t.by)})` : ""}`;
  }
  if (t.kind === "agent") {
    const who = name(t.by ?? "");
    return t.ended ? (t.ok === false ? `${who} terminou com falha` : `${who} terminou`) : `${who} começou${nth(t.attempt)}`;
  }
  if (t.kind === "decision") return `Decisão: ${t.text}`;
  if (t.kind === "commit") return `Commit: ${t.text}`;
  const ok = t.outcome === "ok";
  switch (t.type) {
    case "port-start":
      return t.step === "port"
        ? `O hub passou o componente ao porter${nth(t.attempt)}`
        : t.step === "land"
          ? "O hub começou a juntar o componente ao lote"
          : `O hub começou: ${t.step ?? "um passo"}`;
    case "port-end":
      if (t.step === "port") return ok ? `O porter entregou o componente${t.untested ? ", sem testar no navegador" : ""}` : `O porte não foi aceito${why(t.reason)}`;
      if (t.step === "land") return ok ? "O componente entrou no lote do PR" : `O componente não entrou no lote${why(t.reason)}`;
      return `${cap(t.step ?? "passo")} terminou${ok ? "" : why(t.reason)}`;
    case "lessons-given":
      return t.count ? `O agente recebeu ${t.count === 1 ? "1 lição" : `${t.count} lições`} de tarefas anteriores` : "O agente recebeu lições de tarefas anteriores";
    case "lessons-used":
      return "O agente disse quais lições usou";
    case "self-check":
      return t.outcome && W.verdict[t.outcome] ? `O agente conferiu o próprio trabalho: ${W.verdict[t.outcome]}` : "O agente não conferiu o próprio trabalho";
    case "component-live-said": {
      const who = !t.by || t.by === "hub admin token" ? "Alguém" : t.by;
      const said = t.text.replace(/^component-live-said \S+( at \d+px)?:? ?/, "");
      return t.outcome === "ok"
        ? `${who} testou ao vivo e disse que está certo (não aprova: quem aprova é o QA)`
        : `${who} testou ao vivo e apontou um problema${said ? `: “${said.slice(0, 160)}”` : ""}`;
    }
    case "verification":
      return `Verificação contra a loja atual: ${t.outcome === "pass" ? "passou" : t.outcome === "fail" ? "falhou" : "inconclusiva"}`;
    default:
      return cap(eventLabel(t.type ?? t.text));
  }
}
