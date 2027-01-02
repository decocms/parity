/**
 * The board as the whole plan (#908), in the owner's words. The server lists every step the run will take, in the
 * order the routers take them (`packages/parity/src/hub/plan-board.ts`); this file only words and groups them.
 *
 * Web app only, like `scenario-verdict.ts`: the MCP bundle is at its size budget and never imports this (App.tsx hands
 * the board to the Quadro screen through `EmptyNote`), so the host keeps the board it had.
 */
import { type BoardCard, byPriority } from "./studio-board.ts";
import { KIND_LABEL } from "./home.ts";
import { PERSONAS, agentKey } from "./personas.ts";
import { source } from "./api.ts";

/** Mirrors `PlanCard` in packages/parity/src/hub/plan-board.ts: the server decides, the client draws. */
export interface PlanCard {
  id: string;
  kind: "setup" | "component" | "page" | "fix" | "golive";
  step: string;
  subject?: string;
  role?: string;
  lane: "done" | "in_review" | "doing" | "todo";
  order: number;
  next?: boolean;
  agent?: string;
  working?: boolean;
  waits?: string[];
  missing?: "merge" | "page-qa";
  status?: "failed" | "waiting";
  group: string;
  pages?: string[];
  pr?: number;
  hidden?: boolean;
  score?: number | null;
  target?: number | null;
  /** The groups of `score` in words, from the server. */
  said?: string;
}
export interface PlanBoardData {
  plan: "ok" | "none" | "empty";
  phase: string | null;
  cards: PlanCard[];
  decision: { do: string; step?: string; page?: string; component?: string; for?: string; reason: string } | null;
  porting: { done: number; total: number; writing: string[] } | null;
}

/** The run's own read (`GET /api/loop/run?view=board`); null = this hub could not say (a migration on another machine). */
export const loadPlanBoard = () => source().json<PlanBoardData>("/api/loop/run?view=board");

// ── words ─────────────────────────────────────────────────────────────────────────────────────

export const LANES = ["todo", "doing", "in_review", "done"] as const;
export type PlanLane = (typeof LANES)[number];
export const LANE: Record<PlanLane, { label: string; guide: string }> = {
  todo: { label: "A fazer", guide: "Na ordem em que a execução vai fazer. \"próximo\" é o que ela faz em seguida." },
  doing: { label: "Fazendo", guide: "Um agente ou a própria execução está nisso agora." },
  in_review: { label: "Em revisão", guide: "Pronto, esperando o que falta para contar como feito: um merge, o QA da página." },
  done: { label: "Feito", guide: "Terminado e registrado." },
};

/** The filter by kind of task, in a shop person's words. `fix` also takes the findings and the owner's tasks. */
export const KINDS = ["setup", "component", "page", "fix", "golive"] as const;
export type PlanKindFilter = (typeof KINDS)[number];
export const KIND_WORD: Record<PlanKindFilter, string> = {
  setup: "Preparar",
  component: "Componente",
  page: "Página / QA",
  fix: "Correção",
  golive: "Publicação",
};

const STEP_TITLE: Record<string, string> = {
  discovery: "Ler a loja atual",
  inventory: "Inventário da loja",
  "target-repo": "Preparar o repositório",
  plan: "Plano das páginas",
  golden: "Gravar a loja atual",
  template: "Template da loja nova",
  conventions: "Regras do projeto",
  workflows: "Publicação do candidato",
  transpile: "Conversão automática do código",
  scaffold: "Completar a estrutura do projeto",
  build: "Instalação e build",
  content: "Conteúdo no CMS",
  catalog: "Catálogo de produtos",
  "framework-upgrade": "Atualizar o framework",
  "nav-strategy": "Navegação entre páginas",
  "client-notes": "Notas do cliente",
  review: "Revisão do lote de componentes",
  merge: "Merge do lote de componentes",
  verification: "Verificação da rodada",
  "go-live-sources": "Últimas checagens antes de ir ao ar",
  "perf-optimization": "Otimização de desempenho",
  "go-live": "Ir ao ar",
};

const PAGE_STEP: Record<string, (page: string) => string> = {
  measure: (p) => `Medir ${p}`,
  qa: (p) => `QA julga ${p}`,
  fix: (p) => `Correções em ${p}`,
  gate: (p) => `Fechar ${p} na meta`,
};

/** The section names a plan gives most often, said as a shop person says them; any other is its name made readable. */
const ROLE: Record<string, string> = {
  header: "Cabeçalho",
  nav: "Menu",
  menu: "Menu",
  footer: "Rodapé",
  hero: "Banner principal",
  banner: "Banner",
  "product-carousel": "Carrossel de produtos",
  "product-shelf": "Vitrine de produtos",
  shelf: "Vitrine de produtos",
  "product-card": "Card de produto",
  "product-gallery": "Galeria do produto",
  "product-info": "Informações do produto",
  breadcrumb: "Trilha de navegação",
  search: "Busca",
  searchbar: "Busca",
  minicart: "Carrinho",
  cart: "Carrinho",
  filters: "Filtros",
  newsletter: "Newsletter",
  "cookie-consent": "Aviso de cookies",
  "whatsapp-button": "Botão do WhatsApp",
  // What only shows when opened, a component of its own (`open-states-plan.ts` names it `<kind>-open`).
  "menu-open": "Menu lateral aberto",
  "minicart-open": "Carrinho aberto",
  "megamenu-open": "Menu suspenso aberto",
  "filters-open": "Filtros abertos",
  "search-open": "Busca aberta",
  "size-guide-open": "Tabela de medidas aberta",
  "modal-open": "Janela aberta",
};

export function roleWords(role: string | undefined, name: string): string {
  const r = (role ?? name).toLowerCase();
  // A second header is another component ("header-2"): told apart, or the board shows one card twice.
  if (ROLE[r]) return `${ROLE[r]}${/-(\d+)$/.exec(name)?.[1]?.replace(/^/, " ") ?? ""}`;
  const sub = /^(.+)-submenu$/.exec(r);
  if (sub) return `Submenu ${sub[1]?.replace(/[-_]+/g, " ")}`;
  const plain = (role ?? name).replace(/[-_]+/g, " ").trim();
  return plain.charAt(0).toUpperCase() + plain.slice(1);
}

/** A page as the shop knows it: "Página inicial", "Categoria /calcados". */
export function pageWords(path: string, kind?: string): string {
  if (path === "/") return "Página inicial";
  const k = kind && kind !== "other" ? KIND_LABEL[kind] : undefined;
  return k ? `${k} ${path}` : `Página ${path}`;
}

export function titleOf(c: PlanCard): string {
  if (c.kind === "component" && c.subject) return roleWords(c.role, c.subject);
  if ((c.kind === "page" || c.kind === "fix") && c.subject) return (PAGE_STEP[c.step] ?? ((p: string) => `${c.step} ${p}`))(pageWords(c.subject, c.role));
  return STEP_TITLE[c.step] ?? c.step;
}

/** A short name for what a card waits on: "cabeçalho", "instalação e build". */
export function shortOf(c: PlanCard | undefined, id: string): string {
  if (!c) return id;
  return titleOf(c).replace(/^./, (x) => x.toLowerCase());
}

export const personaName = (agent?: string) => (agent ? (PERSONAS[agentKey(agent)]?.name ?? agent) : undefined);

/** What the card says under its title, in order: what is missing, what it waits for, who does it. */
export function cardLines(c: PlanCard, byId: Map<string, PlanCard>): string[] {
  const out: string[] = [];
  if (c.missing === "merge") out.push(`falta o merge do lote${c.pr ? ` (PR #${c.pr})` : ""}`);
  if (c.missing === "page-qa") {
    const pages = (c.pages ?? []).slice(0, 2).join(", ");
    out.push(pages ? `falta o QA da página ${pages}` : "falta o QA da página");
  }
  if (c.status === "failed") out.push("a última tentativa falhou: a execução tenta de novo ou pergunta");
  if (c.status === "waiting") out.push("parado numa pergunta para você (Aprovações)");
  if (c.waits?.length && c.lane === "todo") {
    const names = c.waits.slice(0, 3).map((w) => shortOf(byId.get(w), w));
    const more = c.waits.length > 3 ? ` e mais ${c.waits.length - 3}` : "";
    out.push(`espera: ${names.join(", ")}${more}`);
    if (c.kind === "page" && c.step === "measure" && c.waits.some((w) => w.startsWith("component:")))
      out.push("QA valida depois que os componentes dela estiverem prontos");
  }
  if (c.kind === "fix" && c.lane === "todo") out.push("quantas rodadas, só se sabe depois de medir e do QA");
  if (c.step === "gate" && c.lane !== "done" && c.target != null)
    out.push(c.score != null ? c.said ? `nota ${c.score} · ${c.said}` : `nota ${c.score}, meta ${c.target}` : `meta ${c.target}`);
  const who = personaName(c.agent);
  if (who) out.push(c.working ? `fazendo agora: ${who}` : c.lane === "todo" ? `vai fazer: ${who}` : `feito por: ${who}`);
  return out;
}

// ── the board: plan cards and the queue's, filtered, grouped, counted ─────────────────────────

export interface Row {
  id: string;
  title: string;
  /** The raw id, under details. */
  raw: string;
  kind: PlanKindFilter;
  lane: PlanLane;
  order: number;
  group: string;
  groupTitle: string;
  lines: string[];
  next: boolean;
  working: boolean;
  agents: string[];
  pages: string[];
  hidden: boolean;
  /** What the card drawer resolves it by, where it has one (a component, a task, a finding). */
  ref?: string;
  status?: string;
  /** A finding or an owner task as the queue rated it, for its chip; a plan card has none. */
  rated?: Pick<BoardCard, "kind" | "lane" | "priority">;
  /** Lower-cased words the search reads. */
  text: string;
}

const QUEUE_LANE: Record<string, PlanLane> = { triage: "todo", todo: "todo", in_progress: "doing", in_review: "in_review", done: "done" };

function groupTitle(c: PlanCard): string {
  if (c.group === "setup") return "Preparação";
  if (c.group === "components") return "Componentes";
  if (c.group === "golive") return "Ir ao ar";
  return pageWords(c.group, c.role);
}

/**
 * Plan cards and the queue's (owner tasks, findings) as one list. The queue's component cards are dropped: the plan
 * has every component already, in its place. What matters most comes first among them.
 */
export function rowsOf(plan: PlanBoardData, queue: BoardCard[]): Row[] {
  const byId = new Map(plan.cards.map((c) => [c.id, c]));
  const rows: Row[] = plan.cards.map((c) => {
    const title = titleOf(c);
    const lines = cardLines(c, byId);
    return {
      id: c.id,
      title,
      raw: c.id,
      kind: c.kind,
      lane: c.lane,
      order: c.order,
      group: c.group,
      groupTitle: groupTitle(c),
      lines,
      next: !!c.next,
      working: !!c.working,
      agents: c.working && c.agent ? [c.agent] : [],
      pages: c.pages ?? [],
      hidden: !!c.hidden,
      ref: c.kind === "component" ? c.subject : undefined,
      status: c.status,
      text: `${title} ${c.id} ${c.subject ?? ""} ${c.role ?? ""} ${lines.join(" ")}`.toLowerCase(),
    };
  });
  const base = plan.cards.length;
  queue
    .filter((q) => q.kind !== "component")
    .sort(byPriority)
    .forEach((q, i) =>
      rows.push({
        id: q.id,
        title: q.title,
        raw: q.ref,
        kind: "fix",
        lane: QUEUE_LANE[q.lane] ?? "todo",
        order: base + i,
        group: "findings",
        groupTitle: "Pedidos e achados",
        lines: q.tags.slice(0, 2),
        next: false,
        working: q.agents.length > 0,
        agents: q.agents,
        pages: q.pages,
        hidden: q.hidden,
        ref: q.ref,
        status: q.status,
        rated: q,
        text: `${q.title} ${q.ref} ${q.tags.join(" ")}`.toLowerCase(),
      }),
    );
  return rows;
}

export interface PlanFilters {
  search: string;
  kinds: Set<PlanKindFilter>;
  page: string;
  agent: string;
  showHidden: boolean;
}

export function filterRows(rows: Row[], f: PlanFilters): Row[] {
  const q = f.search.trim().toLowerCase();
  return rows.filter((r) => {
    if (r.hidden && !f.showHidden) return false;
    if (f.kinds.size && !f.kinds.has(r.kind)) return false;
    // A card with no page (a setup step, a shared component) is not filtered out by one.
    if (f.page && r.pages.length && !r.pages.includes(f.page)) return false;
    if (f.agent && !r.agents.some((a) => agentKey(a) === f.agent)) return false;
    if (q && !r.text.includes(q)) return false;
    return true;
  });
}

export interface Group {
  key: string;
  title: string;
  rows: Row[];
}

/**
 * Each lane's cards, grouped. "A fazer" keeps the run's order (the next one first); the other lanes too, so a lane
 * reads as the plan does. Critical findings and owner tasks still to do come before all of it, in a group of their
 * own: behind the plan's cards they were under "mais N". `by`: `step` groups by where a card belongs (setup, components, each page), `kind` by kind.
 * `limit` cards are drawn per lane; `hidden` says how many are left for "mais N".
 */
export function laneGroups(rows: Row[], by: "step" | "kind", limit: number | Record<PlanLane, number>): Record<PlanLane, { count: number; groups: Group[]; hidden: number }> {
  const out = {} as Record<PlanLane, { count: number; groups: Group[]; hidden: number }>;
  for (const l of LANES) {
    const critical = (r: Row) => l === "todo" && r.rated?.priority === "urgent";
    const mine = rows.filter((r) => r.lane === l).sort((a, b) => Number(critical(b)) - Number(critical(a)) || Number(b.next) - Number(a.next) || Number(b.working) - Number(a.working) || a.order - b.order);
    const shown = mine.slice(0, typeof limit === "number" ? limit : limit[l]);
    const groups: Group[] = [];
    const at = new Map<string, Group>();
    for (const r of shown) {
      const key = critical(r) ? "critical" : by === "kind" ? r.kind : r.group;
      let g = at.get(key);
      if (!g) {
        g = { key, title: critical(r) ? "Críticos" : by === "kind" ? KIND_WORD[r.kind] : r.groupTitle, rows: [] };
        at.set(key, g);
        groups.push(g);
      }
      g.rows.push(r);
    }
    out[l] = { count: mine.length, groups, hidden: mine.length - shown.length };
  }
  return out;
}

/** The sentence over the board: what the run does next, or that it waits, or that it is all done. */
export function headline(plan: PlanBoardData, rows: Row[]): string {
  const planRows = rows.filter((r) => !r.hidden && r.group !== "findings");
  if (plan.plan === "none")
    return "Ainda não há plano: os componentes e as páginas aparecem aqui quando o passo \"Plano das páginas\" terminar.";
  if (plan.plan === "empty")
    return "O plano está vazio: nenhuma página nem componente foi mapeado. Isso não quer dizer que não há nada a migrar.";
  if (planRows.length && planRows.every((r) => r.lane === "done")) return `Tudo feito: ${planRows.length} tarefas do plano.`;
  const next = rows.find((r) => r.next);
  const d = plan.decision;
  if (d && (d.do === "park" || (d.do === "wait" && d.for === "answer")))
    return "A execução espera uma resposta sua antes de seguir (veja Aprovações).";
  if (next) return `Próximo: ${next.title}.`;
  const doing = rows.filter((r) => r.working && r.group !== "findings").map((r) => r.title);
  if (doing.length) return `Agora: ${doing.slice(0, 2).join(", ")}. O próximo é escolhido quando ${doing.length > 1 ? "estes terminarem" : "este terminar"}.`;
  return "A execução escolhe o próximo passo quando retomar.";
}

/** While porting runs: how many components are done, and which is written now (the overview's line). */
export function portingLine(p: PlanBoardData["porting"], plan: PlanBoardData | null): string | null {
  if (!p || !p.total) return null;
  const byName = new Map((plan?.cards ?? []).filter((c) => c.kind === "component").map((c) => [c.subject, c]));
  const names = p.writing.map((n) => roleWords(byName.get(n)?.role, n).toLowerCase());
  const now = names.length ? ` Escrevendo: ${names.join(", ")}.` : "";
  // "Escritos", not "prontos": a component that landed waits for its batch's merge and its page's QA (the board's "Em revisão").
  return `Agora: componentes da loja nova, ${p.done} de ${p.total} escritos.${now}`;
}
