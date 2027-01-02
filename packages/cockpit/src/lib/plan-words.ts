/**
 * The plan's judgement and its redo, in the owner's words. Web app only, like `scenario-verdict.ts`: the MCP bundle
 * never imports it, so these strings cost its size budget nothing.
 */

const where = (vp: string) => (vp === "mobile" ? "no celular" : vp === "desktop" ? "no computador" : `em ${vp}`);
const pct = (x: number) => `${Math.round(x * 100)}%`;
const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;

export const PLAN = {
  title: "O plano",
  what: "o que cada página vai ter, antes de portar",
  fine: (k: number) =>
    `${n(k, "página medida tem", "páginas medidas têm")} no plano o que a loja mostra: pode portar.`,
  thin: (t: number, k: number) =>
    `${t} de ${n(k, "página tem", "páginas têm")} pouco do que a loja mostra no plano. Portar assim termina com a página faltando partes.`,
  declared: (planned: number, all: number) =>
    `O plano tem linha para ${planned} de ${n(all, "seção", "seções")} que a loja declara${planned / all < 0.8 ? ": o resto não seria portado." : "."}`,
  sections: (held: number, all: number) => `${held} de ${n(all, "seção da loja está", "seções da loja estão")} no plano`,
  height: (vp: string, x: number) => `o plano cobre ${pct(x)} da altura ${where(vp)}`,
  nothing: "nada visível desta página foi lido",
  missing: (ids: string[]) => `falta: ${ids.slice(0, 4).join(", ")}${ids.length > 4 ? ` e mais ${ids.length - 4}` : ""}`,
  min: (s: number, h: number) => `mínimo: ${pct(s)} das seções e ${pct(h)} da altura em cada tela`,
  atWork: (why: string) => `Agentes trabalhando agora (${plainWhy(why)}): o plano só pode ser refeito quando pararem.`,
  redo: "Refazer o plano",
  redoWhat:
    "Lê de novo as seções que a loja declara, do que já está gravado, sem visitar a loja. O que já foi portado ou decidido fica.",
  reading: "Lendo as páginas gravadas… leva perto de meio minuto.",
  preview: (a: number, k: number, r: number, f: number) =>
    [
      `Vai acrescentar ${n(a, "linha", "linhas")}`,
      `manter ${k}`,
      r ? `tirar ${r} (ficam marcadas como sumidas, com o motivo)` : "",
      f ? `e ${n(f, "linha adivinhada vira parte", "linhas adivinhadas viram parte")} de outra` : "",
    ]
      .filter(Boolean)
      .join(", ") + ".",
  rows: (before: number, after: number) => `Linhas do plano: ${before} → ${after}.`,
  thinBeforeAfter: (b: number, a: number) => `Páginas abaixo do mínimo: ${b} antes, ${a} depois.`,
  unread: (k: number) => `${n(k, "página não pôde ser lida e fica", "páginas não puderam ser lidas e ficam")} como estão.`,
  added: "Entram",
  removed: "Saem",
  folded: "Viram parte de outra",
  reopened: "Já escritas, voltam para completar",
  apply: "Aplicar",
  cancel: "Deixar como está",
  applied: "Plano refeito.",
  blocked: (why: string) => `Não aplicado: ${plainWhy(why)}.`,
  unavailable: (why: string) => `Não dá para refazer: ${plainWhy(why)}`,
};

/** The server's reasons are English: said plainly here, the original kept for anything not known. */
export function plainWhy(why: string): string {
  const held = why.match(/^(\d+) page\(s\) held by an agent/);
  if (held) return `${n(Number(held[1]), "página", "páginas")} com agente trabalhando`;
  if (/porting loop is running/.test(why)) return "o laço que porta as páginas está rodando";
  if (/no recording of production and no capture/.test(why))
    return "ainda não há gravação da produção nem captura que tenha lido as seções da loja. Grave a produção ou rode o passo do plano de novo.";
  if (/names sections the store declares/.test(why))
    return "as páginas gravadas não trazem seções declaradas pela loja: esta loja não tem de onde refazer o plano.";
  if (/no plan with pages/.test(why)) return "ainda não há plano com páginas.";
  return why;
}

export interface Coverage {
  sections: { visual: number; inRows: number };
  height?: Record<string, number>;
  missing?: string[];
}

/** One thin page in words: how many sections, the heights under the line, what is missing. */
export function thinWords(p: {
  sections: { visual: number; inRows: number } | null;
  low: Record<string, number>;
  missing: string[];
}): string[] {
  return [
    p.sections ? PLAN.sections(p.sections.inRows, p.sections.visual) : PLAN.nothing,
    ...Object.entries(p.low).map(([vp, h]) => PLAN.height(vp, h)),
    ...(p.missing.length ? [PLAN.missing(p.missing)] : []),
  ];
}
