/**
 * "Ver e testar" (`hub-live.tsx`) in plain Portuguese, and the calls it makes. Web app only, like `card-words.ts`: the
 * MCP bundle never imports it (it shows no live preview), so none of this reaches its size budget.
 */
import { base } from "./hub.ts";
import { hubFetch } from "./session.ts";

export type LiveState = "starting" | "up" | "failed" | "no-room" | "waiting" | "stopped";
export type Bench = { mode: "bench"; path: string } | { mode: "page"; why: "no-route" | "no-block" | "too-big"; status?: number };

/** `GET /api/live` (src/hub/component-live.ts, `liveView`). */
export interface LiveRead {
  live?: {
    state: LiveState;
    component: string;
    branch: string;
    sha: string | null;
    by: string;
    startedAt: string;
    upAt?: string;
    stoppedAt?: string;
    stopAt?: string;
    url?: string;
    borrowed?: boolean;
    why?: string;
    detail?: string;
    limitedBy?: string;
    phase?: "checkout" | "install" | "build" | "start";
    bench?: Bench;
  };
  component?: { name: string; known: boolean; selector: string | null; pages: string[]; prodShot: { file: string; viewport: string }[] };
  prodUrl: string | null;
  lastMs: number | null;
}

const adminHeaders = (admin: string): Record<string, string> => ({
  "content-type": "application/json",
  ...(admin && admin !== "session" ? { "x-parity-admin": admin } : {}),
});

export async function readLive(component: string, looking: boolean): Promise<LiveRead | null> {
  try {
    const r = await hubFetch(`${base()}/api/live?component=${encodeURIComponent(component)}${looking ? "&looking=1" : ""}`);
    return r.ok ? ((await r.json()) as LiveRead) : null;
  } catch {
    return null;
  }
}

/** A door of the live preview; the error in the hub's words, with its code (`busy`, `no-branch`). */
export async function liveDoor(door: "start" | "stop" | "say", admin: string, body: Record<string, unknown>): Promise<{ ok: true; body: unknown } | { error: string; code?: string }> {
  try {
    const r = await hubFetch(`${base()}/api/live/${door}`, { method: "POST", headers: adminHeaders(admin), body: JSON.stringify(body) });
    const b = (await r.json().catch(() => ({}))) as { error?: string; code?: string };
    return r.ok ? { ok: true, body: b } : { error: b.error ?? `HTTP ${r.status}`, code: b.code };
  } catch (e) {
    return { error: (e as Error).message };
  }
}

/** Only what has code behind it can be tried; a component nobody ported yet has nothing to open. */
export const hasBuilt = (status: string, verdict?: string | null) => status === "done" || status === "partial" || !!verdict;

export const WIDTHS = [
  { id: "phone", w: 390, label: "Celular", hint: "390 px" },
  { id: "tablet", w: 768, label: "Tablet", hint: "768 px" },
  { id: "desktop", w: 1440, label: "Computador", hint: "1440 px" },
] as const;

const mmss = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
};
const hhmm = (iso: string) => new Date(iso).toLocaleTimeString("pt-BR", { hour: "2-digit", minute: "2-digit" });
const short = (sha: string | null | undefined) => (sha ? sha.slice(0, 7) : "?");

const PHASE: Record<string, string> = {
  checkout: "separando o código deste commit",
  install: "instalando as dependências",
  build: "compilando o site",
  start: "ligando o servidor",
};
const LIMITED: Record<string, string> = {
  memory: "memória",
  cpu: "processador",
  swap: "memória (a máquina já está usando swap)",
  disk: "disco",
  max: "o limite de agentes ao mesmo tempo",
  unknown: "uma leitura que não deu para fazer",
};

export const L = {
  open: "Ver e testar",
  openHint: "Abre o componente funcionando no site novo, para passar o mouse, abrir menus, digitar e mudar o tamanho da tela, ao lado da loja atual.",
  title: (name: string) => `Ver e testar · ${name}`,
  close: "Fechar",
  widths: "Largura da tela",
  free: "Livre",
  freeHint: "Largura em pixels",
  modes: { cand: "Só o novo", side: "Lado a lado", over: "Sobrepor", heat: "Heatmap" } as const,
  loading: "carregando…",
  heatLabel: "Heatmap ao vivo",
  heatSub: "vermelho é o que difere da loja atual agora, preto é igual. Banner que gira e preço que muda também ficam vermelhos",
  site: {
    down: "O site novo não está no ar agora.",
    other: "Este é o preview de uma tarefa. Para ver as páginas como estão na migração, suba o site dela.",
    start: "Subir o site novo para ver",
    hint: "Sobe um servidor descartável com o código da migração. Desliga sozinho 5 minutos depois que ninguém olhar.",
  },
  modesAria: "Como mostrar",
  opacity: "Opacidade do site novo",
  reload: "Recarregar",
  newTab: "Abrir em outra aba",
  stop: "Desligar",
  retry: "Ligar de novo",
  waitRoom: "Abrir quando houver espaço",
  cancelWait: "Desistir de esperar",
  cand: "Site novo",
  prod: "Loja atual",
  prodLive: "ao vivo pelo proxy do hub: dá para clicar",
  prodRec: "imagem da gravação: só olhar",
  prodLiveBtn: "Ao vivo",
  prodRecBtn: "Gravação",
  noProd: "Não há endereço da loja atual nem gravação deste componente para pôr ao lado.",
  benchAlone: "Sozinho",
  benchPage: "Na página",
  mounted: (b: Bench | undefined, page: string) =>
    b?.mode === "bench"
      ? "Montado sozinho, com o conteúdo que o port gravou no CMS (rota de bancada do site novo)."
      : `Aberto na página ${page}, rolado até o componente e contornado em roxo. ${
          b?.why === "no-block"
            ? "Não achei o bloco do CMS dele para montá-lo sozinho."
            : b?.why === "too-big"
              ? "O conteúdo dele é grande demais para montá-lo sozinho."
              : "O site novo não tem a rota que monta um componente sozinho."
        }`,
  notOnPage: "Se o contorno não aparecer, o componente não está nesta página no site novo.",
  state: (r: LiveRead["live"], now: number, lastMs: number | null): string => {
    if (!r) return "";
    if (r.state === "starting") {
      const took = lastMs ? ` Da última vez levou ${mmss(lastMs)}.` : " Costuma levar de 1 a 3 minutos.";
      return `Subindo o site novo no commit ${short(r.sha)}: ${PHASE[r.phase ?? "checkout"]}… ${mmss(now - Date.parse(r.startedAt))}.${took} Pode fechar e voltar: continua subindo.`;
    }
    if (r.state === "up")
      return `Ao vivo: o site novo no commit ${short(r.sha)} (${r.branch}). Fica no ar enquanto esta tela estiver aberta${r.stopAt ? ` e desliga sozinho às ${hhmm(r.stopAt)} se ninguém olhar` : ""}.`;
    if (r.state === "no-room")
      return `A máquina está sem espaço agora (${LIMITED[r.limitedBy ?? "unknown"] ?? r.limitedBy}). Os agentes do run têm prioridade, então nada foi ligado.`;
    if (r.state === "waiting") return "Esperando espaço na máquina: abre sozinho quando houver. Deixe esta tela aberta.";
    if (r.state === "failed")
      return r.why === "build-failed"
        ? `O site novo não subiu: a compilação falhou no commit ${short(r.sha)}. Isso é do código portado, não do hub.`
        : r.why === "no-branch"
          ? "Não achei no GitHub o branch para abrir."
          : `Não deu para ligar a prévia: ${r.detail ?? "motivo desconhecido"}.`;
    return r.why === "idle"
      ? "Desligado porque ninguém olhava há 5 minutos."
      : r.why === "agent-needed"
        ? "Desligado: um agente do run precisou do espaço. O trabalho do run vem primeiro."
        : r.why === "gone"
          ? "A prévia parou sozinha."
          : "Desligado.";
  },
  borrowed: "É a mesma prévia que o run usa para medir as páginas: continua no ar depois.",
  busy: (e: string) => {
    const m = /^(.+) is looking at (.+) \((.+)\) now/.exec(e);
    return m
      ? `${m[1] === "hub admin token" ? "Outra pessoa" : m[1]} está vendo ${m[2] === "the site" ? "o site inteiro" : m[2]} (${m[3]}) agora. Só uma prévia por migração: esta abre quando essa pessoa sair ou desligar.`
      : e;
  },
  noBranch: "Não achei no GitHub um branch com este componente: ainda não há o que abrir.",
  readOnly: "Só administradores ligam a prévia. Quando alguém ligar, ela aparece aqui.",
  apart: "Por segurança, o site novo só abre num endereço separado do hub: o código dele foi escrito por um agente. Este hub não tem esse endereço. Entre pelo endereço de administrador que o `parity hub` mostra no terminal, ou use o login.",
  technical: "Detalhes técnicos",
  ask: "O que você viu?",
  ok: "Está certo",
  problem: "Tem um problema",
  problemPh: "O que está errado? Vira um comentário no card deste componente, que o run lê.",
  send: "Enviar",
  sending: "Enviando…",
  sentOk: "Anotado. Isso não aprova o componente: quem aprova é o QA.",
  sentProblem: (w: number, sha: string | null) =>
    `Enviado: virou um comentário no card deste componente, com a largura (${w} px) e o commit ${short(sha)}. O run lê na próxima volta.`,
  failed: (e: string) => `Não foi enviado: ${e}`,
  overLabel: "Site novo sobre a loja atual",
  overSub: (o: number) => `o novo com ${o}% de opacidade: mova a barra para ver um e o outro`,
  steps: [
    { id: "checkout", label: "Separar o código do commit" },
    { id: "install", label: "Instalar as dependências" },
    { id: "build", label: "Compilar o site novo" },
    { id: "start", label: "Ligar o servidor" },
  ],
  now: "agora",
  stepsAfter: "Depois disso o componente aparece aqui, funcionando, ao lado da loja atual.",
};
