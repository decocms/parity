/**
 * The recording of the current store, said for a person (`hub-recorded.tsx`, `parity/src/hub/recorded.ts`). Apart from
 * `strings.ts`: only the browser's app draws it, and the one-file App of a host has no bytes to spare.
 */
import type { RecordedPageView, RecordedView, StoreNoise } from "../../../parity/src/hub/recorded.ts";
import { base } from "./hub.ts";
import { pageWords, roleWords } from "./plan-board.ts";
import { hubFetch } from "./session.ts";

export type { RecordedPageView, RecordedView, StoreNoise };
export type Vp = "desktop" | "mobile";

const get = async <T>(path: string): Promise<T | null> => {
  const r = await hubFetch(`${base()}${path}`).catch(() => null);
  return r?.ok ? ((await r.json().catch(() => null)) as T | null) : null;
};
export const loadRecorded = () => get<RecordedView>("/api/recorded");
export const loadRecordedPage = (path: string) =>
  get<RecordedPageView>(`/api/recorded/page?path=${encodeURIComponent(path)}`);
export const shotUrl = (path: string, vp: Vp, part: "thumb" | number) =>
  `${base()}/api/recorded/shot?path=${encodeURIComponent(path)}&vp=${vp}&part=${part}`;
export const sectionUrl = (name: string) =>
  `${base()}/api/recorded/section?name=${encodeURIComponent(name)}`;

/** Rows of one band of a page's picture, as the server cuts them (`SIZES.band` in recorded.ts). */
export const BAND = 1_200;

export const REC = {
  store: "Loja atual",
  see: "ver as páginas já gravadas",
  vp: { desktop: "Computador", mobile: "Celular" } as Record<Vp, string>,
  viewport: "Tela",
  title: (v: Pick<RecordedView, "pages" | "total">) =>
    v.total
      ? `Loja atual: ${v.pages.length} de ${v.total} ${v.total === 1 ? "página gravada" : "páginas gravadas"}`
      : `Loja atual: ${v.pages.length} ${v.pages.length === 1 ? "página gravada" : "páginas gravadas"}`,
  /** `live`: the recording step runs now; `started`: it ran before (a try that stopped keeps no picture). */
  lead: (v: RecordedView, live: boolean, started = live): string => {
    if (v.state === "installed")
      return `Gravada${v.recordedAt ? ` em ${when(v.recordedAt)}` : ""}. É com estas fotos que o site novo é comparado: cada página migrada precisa ficar igual a elas.`;
    if (v.state === "recording" && live)
      return v.pages.length
        ? "A gravação fotografa cada página da loja atual, no computador e no celular. Cada página aparece aqui assim que fica pronta. Clique numa página para ver as partes dela que serão migradas."
        : "A gravação começou e ainda não fotografou nenhuma página: primeiro ela vê se a loja tem teste A/B e navega por ela. As fotos aparecem aqui assim que ficam prontas.";
    if (v.state === "recording")
      return v.pages.length
        ? "A gravação não está rodando agora. Estas são as páginas que a última tentativa chegou a fotografar; quando a migração for retomada, a gravação recomeça do zero."
        : "A gravação não está rodando agora, e a última tentativa não chegou a fotografar nenhuma página.";
    if (live)
      return "A gravação começou e ainda não fotografou nenhuma página. As fotos aparecem aqui assim que ficam prontas.";
    if (started)
      return "A gravação não está rodando agora, e uma gravação interrompida não guarda fotos: ela recomeça do zero quando a migração for retomada.";
    return "Nada foi gravado ainda. A gravação começa quando o plano das páginas fica pronto, e as fotos aparecem aqui assim que ficam prontas.";
  },
  noShot: (vp: Vp) => `sem foto no ${vp === "desktop" ? "computador" : "celular"}`,
  waiting: (n: number) =>
    n === 1 ? "1 página ainda não gravada" : `${n} páginas ainda não gravadas`,
  waitingMore: (n: number) => `e mais ${n}`,
  showAll: (n: number) => `Ver as ${n} páginas`,
  showLess: "Mostrar menos",
  open: (path: string, kind?: string) => `Abrir ${pageWords(path, kind)}`,
  /** The store against itself. Never "sem ruído" when nothing was compared. */
  noise: (n: StoreNoise) =>
    n.compared
      ? `A loja comparada com ela mesma: ${n.steady} de ${n.compared} ${n.compared === 1 ? "foto igual" : "fotos iguais"}`
      : "A loja ainda não foi comparada com ela mesma",
  noiseHint:
    "A gravação abre cada página duas vezes. O que muda entre uma e outra, ou já tem defeito na loja atual, não tira pontos do site novo. Se o site novo estiver pior, conta.",
  noiseMoves: "Muda sozinho na loja",
  noiseMove: (m: StoreNoise["moves"][number]) =>
    `${m.viewport === "mobile" ? "celular" : "computador"}: ${m.unsteady ? "muda demais para separar, então toda diferença conta" : m.regions === 1 ? "1 parte da página" : `${m.regions} partes da página`}`,
  noiseUnchecked: (n: number) =>
    `${n === 1 ? "1 foto não pôde ser comparada" : `${n} fotos não puderam ser comparadas`}: nessas, toda diferença conta.`,
  noiseFindings: "Já acontece na loja atual",
  noisePages: (n: number) => `em ${n} páginas`,
  noiseNotRead: "Erros e avisos que a loja já tem ainda não foram lidos nesta gravação: por enquanto, contam.",
  noiseNone: "Nenhum erro ou aviso próprio da loja foi encontrado.",
  // The page, opened.
  shotTitle: (vp: Vp) =>
    `Como a página está hoje, no ${vp === "desktop" ? "computador" : "celular"}`,
  noShotHere: (vp: Vp) =>
    `Esta página ainda não tem foto no ${vp === "desktop" ? "computador" : "celular"}.`,
  sectionsTitle: (n: number) =>
    n === 1 ? "O que será migrado: 1 parte" : `O que será migrado: ${n} partes`,
  sectionsHint:
    "De cima para baixo, como o plano as encontrou. Cada parte é migrada uma vez e serve a todas as páginas em que aparece.",
  noSections: "O plano não encontrou partes nesta página.",
  unknownSections: "O plano desta migração não registrou as partes de cada página.",
  everywhere: "aparece em todas as páginas",
  usedOn: (n: number) => (n <= 1 ? "só nesta página" : `aparece em ${n} páginas`),
  capture: "foto da captura do plano",
  noCapture: "sem foto da captura",
  loading: "Carregando…",
  failed: "Não deu para ler a gravação agora. A página tenta de novo sozinha.",
  pageFailed: "Não deu para abrir esta página agora.",
  close: "Fechar",
};

export const pageName = pageWords;
export const sectionName = (s: { role: string; name: string }) => roleWords(s.role, s.name);

function when(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime())
    ? iso
    : d.toLocaleString("pt-BR", {
        day: "2-digit",
        month: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
      });
}
