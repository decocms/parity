import type { ScenarioCell } from "./hub.ts";
import type { Tone } from "./strings.ts";

/**
 * The Cenários screen's four states, in the owner's words. Only the web app imports this (the MCP bundle has no
 * Cenários screen), so these strings never reach the bundle's size budget.
 */
export type Verdict = "same" | "different" | "unjudged" | "not-run";
export const VERDICT: Record<Verdict, { tone: Tone; label: string }> = {
  same: { tone: "ok", label: "igual" },
  different: { tone: "bad", label: "diferente" },
  unjudged: { tone: "warn", label: "não deu para julgar" },
  "not-run": { tone: "neutral", label: "não rodado" },
};
export const ORDER: Verdict[] = ["different", "unjudged", "same", "not-run"];

/** A cell's state in the owner's words. A scenario the pass did not ask for has no cell: it was not run. */
export function verdictOf(requested: boolean, c: ScenarioCell | undefined): Verdict {
  if (!requested) return "not-run";
  if (c?.state === "pass") return "same";
  if (c?.state === "fail" || c?.state === "warn") return "different";
  return "unjudged";
}

/** The checks' and the capture's reasons are English: said plainly here, the original kept as the title. */
export function plainReason(r: string | undefined): string {
  if (!r) return "";
  const known: Array<[RegExp, string]> = [
    [/^não capturado|^a página não respondeu|^só a abertura/, r],
    [/never answered|net::|ERR_/i, "a página não respondeu"],
    [/timeout|timed out/i, "a página passou do tempo limite"],
    [/scenario not applied/i, "o navegador não conseguiu aplicar a condição do cenário"],
    [/stored nothing on the first visit/, "a candidata não gravou nada na primeira visita: não há o que comparar na volta"],
    [/arrival params not read/, "os parâmetros de chegada não foram lidos"],
    [/no LCP reading/, "faltou a medida de carregamento (LCP) de um dos lados"],
    [/animations not read/, "as animações não foram lidas"],
    [/storage not read/, "cookies e armazenamento não foram lidos"],
  ];
  return known.find(([re]) => re.test(r))?.[1] ?? "o resultado não pôde ser lido";
}


/** `/p/x::mobile` → `/p/x` + `mobile`. */
export const pageParts = (key: string) => {
  const i = key.lastIndexOf("::");
  return i < 0 ? { path: key, vp: "" } : { path: key.slice(0, i), vp: key.slice(i + 2) };
};

/**
 * "Testar só este" on a row: that scenario on the page on screen. The milestone only when no page is shown: a person
 * reading one page's row asked about that page, and with no current milestone (round-verify has none) the server
 * refuses a milestone ask every time.
 */
export const testOneAsk = (scenario: string, shown: string | null) =>
  shown
    ? { kind: "scenarios", scope: "page", page: pageParts(shown).path, scenarios: [scenario] }
    : { kind: "scenarios", scope: "milestone", scenarios: [scenario] };
