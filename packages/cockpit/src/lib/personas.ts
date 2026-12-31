/** The cast: one persona per agent in `agents/*.md`, plus the orchestrator (a skill, not an agent file).
 * The single source for names, roles and colours; `scripts/gen-avatars.ts` draws the faces from it and
 * `tests/cockpit/personas.test.ts` fails when an agent ships without one. */
export interface Persona {
  name: string;
  /** One line, pt-BR: what it does on a run. */
  role: string;
  /** Avatar background; mid-lightness so the face reads on both the dark and the light theme. */
  color: string;
}

export const PERSONAS: Record<string, Persona> = {
  orchestrator: { name: "Maestra Olga", role: "rege o run, não toca instrumento", color: "#a78bfa" },
  scout: { name: "Bia Batedora", role: "explora a loja de origem e mapeia o que existe", color: "#34d399" },
  triager: { name: "Tânia Triagem", role: "separa os achados e decide o que vira card", color: "#fbbf24" },
  hunter: { name: "Caio Caçador", role: "caça divergências entre origem e candidato", color: "#fb923c" },
  porter: { name: "Pedro Porteiro", role: "porta cada componente para o novo stack", color: "#60a5fa" },
  fixer: { name: "Fátima Fix", role: "corrige os cards", color: "#f472b6" },
  fallbacker: { name: "Lia Loading", role: "cria os fallbacks de carregamento", color: "#2dd4bf" },
  "perf-optimizer": { name: "Vitor Veloz", role: "mede e melhora a performance", color: "#f87171" },
  reviewer: { name: "Rita Revisão", role: "revisa o código antes do merge", color: "#c084fc" },
  qa: { name: "Quinho QA", role: "testa a jornada como um cliente", color: "#a3e635" },
  security: { name: "Sérgio Sentinela", role: "vigia segurança e vazamento de dados", color: "#94a3b8" },
  "card-reviewer": { name: "Clara Cards", role: "confere se cada card está bem escrito", color: "#38bdf8" },
  "cms-writer": { name: "Carla CMS", role: "escreve as entradas no CMS de destino", color: "#e879f9" },
  reconciler: { name: "Rui Reconcilia", role: "traz as mudanças da loja que seguiu mudando", color: "#facc15" },
  sweeper: { name: "Vera Varredura", role: "varre o que sobrou no fim da rodada", color: "#4ade80" },
  deployer: { name: "Davi Deploy", role: "publica o candidato", color: "#f97316" },
  runner: { name: "Ronaldo Runner", role: "roda os comandos do run", color: "#818cf8" },
  builder: { name: "Bruno Build", role: "constrói e valida o projeto", color: "#d6a77a" },
  "spa-strategist": { name: "Sara SPA", role: "decide a estratégia de navegação", color: "#22d3ee" },
  briefer: { name: "Breno Briefing", role: "escreve o briefing do run", color: "#fda4af" },
  "catalog-migrator": { name: "Kátia Catálogo", role: "migra o catálogo de produtos", color: "#86efac" },
  "parity-specialist": { name: "Pâmela Parity", role: "tira dúvidas sobre o parity e suas checagens", color: "#fcd34d" },
};

/** `parity:fixer` and `fixer` are the same agent. */
/** The activity log also says "orquestrador" for the orchestrator. */
export const agentKey = (agent: string) => {
  const k = agent.replace(/^parity:/, "");
  return k === "orquestrador" ? "orchestrator" : k;
};

/** Filter options for a list of raw agent names: one per agent (`parity:fixer`, `fixer` and the log's "orquestrador" fold), labelled with the persona. */
export function agentOptions(agents: Iterable<string>): Array<{ value: string; label: string }> {
  const byKey = new Map<string, string>();
  for (const a of agents) {
    const k = agentKey(a);
    if (k) byKey.set(k, PERSONAS[k] ? `${PERSONAS[k].name} · ${k}` : k);
  }
  return [...byKey].map(([value, label]) => ({ value, label })).sort((a, b) => a.label.localeCompare(b.label));
}

export const personaOf = (agent: string): Persona | undefined => PERSONAS[agentKey(agent)];

/** Hover text: "Fátima Fix · fixer — corrige os cards", with what it is doing now when known. */
export function personaTip(agent: string, now?: string): string {
  const k = agentKey(agent);
  const p = PERSONAS[k];
  return p ? `${p.name} · ${k} — ${p.role}${now ? ` · agora: ${now}` : ""}` : `${k}${now ? ` · agora: ${now}` : ""}`;
}
