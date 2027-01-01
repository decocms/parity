/**
 * What opens on the store (a side menu, the minicart, a mega menu), in the owner's words. Web app only, like
 * `plan-words.ts`: the MCP bundle never imports it, so these strings cost its size budget nothing.
 */

const n = (k: number, one: string, many: string) => `${k} ${k === 1 ? one : many}`;
const on = (vp: string) => (vp === "mobile" ? "no celular" : vp === "desktop" ? "no computador" : `em ${vp}`);
/** "No celular e no computador": one sentence for the viewports that read the same. */
const where = (vps: string[]) => {
  const s = vps.map(on).join(" e ");
  return s.charAt(0).toUpperCase() + s.slice(1);
};

export interface LinkDiff {
  prod: number;
  cand: number;
  missing: string[];
  extra: string[];
  outOfOrder: { at: number; prod: string; cand: string } | null;
  levels: { prod: [number, number]; cand: [number, number] };
}
export interface Facts {
  focusInside: boolean | null;
  escapeCloses: boolean | null;
  outsideCloses: boolean | null;
  focusOpens: boolean | null;
}
export interface Compared {
  verdict: "same" | "differs" | "inconclusive";
  side?: "prod" | "cand";
  reason?: string;
  links?: LinkDiff;
  panel?: { prod: [number, number]; cand: [number, number] };
  facts?: { prod: Facts; cand: Facts };
  geometry?: { deltas: number; onlyInProd: number; onlyInCand: number };
  candTrigger?: string;
}
export interface OpeningViewport {
  viewport: string;
  status: "open" | "navigates" | "did-not-open";
  why?: string;
  links: number;
  levels: number;
  secondLevelLinks: number;
  escapeCloses: boolean | null;
  outsideCloses: boolean | null;
  shot: boolean;
  candShot: boolean;
  compared: Compared | null;
}
export interface Opening {
  id: string;
  kind: string;
  label: string;
  global: boolean;
  pages: number;
  viewports: OpeningViewport[];
  row: { name: string; as: string; status: string; closedEmpty: boolean } | null;
}
export interface OpeningsView {
  recorded: boolean;
  recordedAt: string | null;
  truncated: boolean;
  recording: boolean;
  hasRecording: boolean;
  canRecord?: boolean;
  counts: { exist: number; recorded: number; ported: number; compared: number; same: number; differs: number; inconclusive: number };
  openings: Opening[];
  emptyRows: string[];
}

const KIND: Record<string, string> = {
  menu: "Menu lateral",
  minicart: "Sacola",
  search: "Busca",
  megamenu: "Menu suspenso",
  filters: "Filtros",
  "size-guide": "Guia de tamanhos",
  modal: "Janela",
  disclosure: "Bloco que expande",
};

const PORTED = new Set(["done", "partial", "as-is", "upgrade"]);
const textOf = (key: string) => key.split(" → ")[0] || key;
const list = (keys: string[]) => `${keys.slice(0, 4).map(textOf).join(", ")}${keys.length > 4 ? ` e mais ${keys.length - 4}` : ""}`;

export const OPEN = {
  title: "O que abre com um clique",
  what: "menu, sacola, busca: abertos na loja e no novo site",
  noRecording: "A loja ainda não foi gravada. O que abre com um clique é gravado junto com ela.",
  notRecorded:
    "A gravação da loja é de antes disto: nela, menus, sacola e janelas estão fechados. Um menu fechado comparado com outro fechado sempre parece igual, então nada disso foi conferido ainda.",
  needsYou: "Precisa de você: gravar o que abre. Leva alguns minutos; as páginas já gravadas ficam como estão.",
  record: "Gravar o que abre",
  recording: "Gravando: abrindo cada menu, sacola e janela da loja, no celular e no computador…",
  started: "Começou. Esta parte se atualiza sozinha quando terminar.",
  counts: (c: OpeningsView["counts"]) =>
    c.exist === 0
      ? "Nada que abre com um clique foi encontrado na loja (menu, sacola, busca, janela)."
      : `A loja tem ${n(c.exist, "abertura", "aberturas")}: ${c.recorded} ${c.recorded === 1 ? "gravada aberta" : "gravadas abertas"}, ${c.ported} ${c.ported === 1 ? "portada" : "portadas"}, ${c.compared} ${c.compared === 1 ? "comparada" : "comparadas"} no novo site.`,
  verdicts: (c: OpeningsView["counts"]) => {
    const parts = [
      c.same ? `${c.same} ${c.same === 1 ? "igual" : "iguais"} à loja` : "",
      c.differs ? `${c.differs} ${c.differs === 1 ? "diferente" : "diferentes"}` : "",
      c.inconclusive ? `${c.inconclusive} sem como comparar` : "",
    ].filter(Boolean);
    return parts.length ? `Contando cada tela (celular, computador): ${parts.join(" · ")}.` : "";
  },
  truncated: "Havia mais do que o limite de uma gravação: nem tudo o que abre foi gravado.",
  emptyRows: (rows: string[]) =>
    `Vazias ao carregar, e nada que as abra foi encontrado: ${rows.join(", ")}. O agente que portar cada uma precisa achar o que a abre.`,
  closed: "fechado",
  closedEmpty: "vazio até abrir",
  hidden: "escondido até abrir",
  openProd: (vp: string) => `aberto na loja · ${vp === "mobile" ? "celular" : vp === "desktop" ? "computador" : vp}`,
  openCand: (vp: string) => `aberto no novo site · ${vp === "mobile" ? "celular" : vp === "desktop" ? "computador" : vp}`,
  notYet: "ainda não comparado",
  noPicture: "sem imagem",
};

export function kindWords(o: Pick<Opening, "kind" | "label" | "global" | "pages">): string {
  const k = KIND[o.kind] ?? o.kind;
  const on = o.global ? "em todas as páginas" : n(o.pages, "página", "páginas");
  return `${k}${o.label ? ` · “${o.label}”` : ""} (${on})`;
}

/** Where it is in the plan, and whether it is ported. */
export function rowWords(o: Opening): string {
  const r = o.row;
  if (!r) return "Ainda não está no plano: nenhum agente vai portá-lo até estar.";
  const done = PORTED.has(r.status) ? "já portado" : "ainda não portado";
  if (r.as === "panel")
    return `É a linha ${r.name} do plano${r.closedEmpty ? ", que na gravação das páginas aparece vazia: só aparece depois de abrir" : ""} (${done}).`;
  if (r.as === "part") return `Faz parte de ${r.name} e é portado com ela (${done}).`;
  return `Tem linha própria no plano: ${r.name} (${done}).`;
}

/** What production shows when it opens, at one viewport. */
export function prodWords(v: OpeningViewport, vps: string[] = [v.viewport]): string {
  if (v.status === "navigates") return `${where(vps)}, na loja, isto leva para outra página: não é uma abertura.`;
  if (v.status === "did-not-open") return `${where(vps)}, na loja, não abriu na gravação.`;
  const closes =
    v.escapeCloses === true
      ? "Esc fecha"
      : v.outsideCloses === true
        ? "clicar fora fecha"
        : v.escapeCloses === false
          ? "Esc não fecha"
          : "";
  const sub = v.levels ? `, e ${n(v.levels, "submenu", "submenus")} com ${n(v.secondLevelLinks, "link", "links")}` : "";
  return `${where(vps)}, na loja, abre com ${n(v.links, "link", "links")}${sub}${closes ? `; ${closes}` : ""}.`;
}

/** What differs, one line each, from the comparison's fields (never its English lines). */
export function differenceWords(c: Compared): string[] {
  const out: string[] = [];
  const l = c.links;
  if (l?.missing.length) out.push(`faltam ${n(l.missing.length, "link", "links")} da loja: ${list(l.missing)}`);
  if (l?.extra.length) out.push(`${n(l.extra.length, "link", "links")} que a loja não tem: ${list(l.extra)}`);
  if (l?.outOfOrder) out.push(`a ordem dos links muda a partir do ${l.outOfOrder.at + 1}º`);
  if (l && l.levels.prod[1] > 0 && l.levels.cand[1] === 0)
    out.push(`a loja tem submenu (${n(l.levels.prod[1], "link", "links")}); o novo site não abre nenhum`);
  const p = c.panel;
  if (p && (Math.abs(p.prod[0] - p.cand[0]) > 4 || Math.abs(p.prod[1] - p.cand[1]) > 4))
    out.push(`tamanho aberto: ${p.prod[0]}×${p.prod[1]} na loja, ${p.cand[0]}×${p.cand[1]} no novo site`);
  const f = c.facts;
  const fact = (a: boolean | null | undefined, b: boolean | null | undefined, what: string) => {
    if (a == null || b == null || a === b) return;
    out.push(a ? `${what} na loja; no novo site, não` : `${what} no novo site; na loja, não`);
  };
  fact(f?.prod.escapeCloses, f?.cand.escapeCloses, "Esc fecha");
  fact(f?.prod.outsideCloses, f?.cand.outsideCloses, "clicar fora fecha");
  fact(f?.prod.focusInside, f?.cand.focusInside, "o foco do teclado vai para dentro");
  fact(f?.prod.focusOpens, f?.cand.focusOpens, "abre pelo teclado");
  const g = c.geometry;
  if (g && g.deltas + g.onlyInProd + g.onlyInCand > 0)
    out.push(`e ${n(g.deltas + g.onlyInProd + g.onlyInCand, "diferença", "diferenças")} de estilo ou posição dentro dele`);
  return out;
}

/** The port's side, at one viewport: the verdict, why it matters, and what comes next. */
export function candWords(o: Opening, v: OpeningViewport): { tone: "ok" | "warn" | "bad" | "muted"; head: string; lines: string[] } {
  const c = v.compared;
  const row = o.row?.name;
  if (!c)
    return {
      tone: "muted",
      head: "Ainda não comparado no novo site.",
      lines: row && !PORTED.has(o.row?.status ?? "") ? [`Próximo: portar ${row} com esta abertura; a conferência do agente e a do QA a comparam aberta.`] : [],
    };
  if (c.verdict === "same")
    return { tone: "ok", head: "No novo site: igual à loja (mesmos links, na mesma ordem, fecha do mesmo jeito).", lines: [] };
  if (c.verdict === "differs")
    return {
      tone: "bad",
      head: "No novo site: diferente da loja.",
      lines: [
        ...differenceWords(c),
        `Importa: é o que a pessoa vê ao tocar${row ? `. Próximo: corrigir ${row}` : ""}.`,
      ],
    };
  if (c.side === "prod") return { tone: "muted", head: "Sem como comparar: não abriu na gravação da loja.", lines: [] };
  const never = /leaves the page/.test(c.reason ?? "")
    ? "No novo site, o botão leva para outra página em vez de abrir."
    : /no .* trigger like/.test(c.reason ?? "")
      ? "No novo site não há um botão parecido com o da loja."
      : /did not load/.test(c.reason ?? "")
        ? "A página do novo site não carregou."
        : `No novo site não abre${c.candTrigger ? ` (“${c.candTrigger}”)` : ""}.`;
  return {
    tone: "warn",
    head: never,
    lines: [`Importa: sem abrir, não há como conferir, e a pessoa não acha o que procura${row ? `. Próximo: fazer ${row} abrir` : ""}.`],
  };
}

/** The viewports of one opening, those that read the same said once ("No celular e no computador, …"). */
export function viewportGroups(o: Opening): Array<{ vps: string[]; v: OpeningViewport }> {
  const out: Array<{ vps: string[]; v: OpeningViewport; key: string }> = [];
  for (const v of o.viewports) {
    const key = JSON.stringify([prodWords(v, ["x"]), candWords(o, v)]);
    const same = out.find((g) => g.key === key);
    if (same) same.vps.push(v.viewport);
    else out.push({ vps: [v.viewport], v, key });
  }
  return out.map(({ vps, v }) => ({ vps, v }));
}
