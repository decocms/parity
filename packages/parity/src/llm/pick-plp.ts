import { ACCOUNT_LINK } from "../engine/menu-links.ts";
import { callTool } from "./client.ts";
import { wrapUntrusted } from "./untrusted.ts";

export interface CategoryLinkCandidate {
  text: string;
  href: string;
}

const PATH_BLOCKLIST = [
  "/atendimento",
  "/lojas",
  "/empresa",
  "/sobre",
  "/blog",
  "/vale-presente",
  "/contato",
  "/ajuda",
  "/trabalhe-conosco",
  "/imprensa",
  "/institucional",
  "/privacidade",
  "/termos",
  "/quem-somos",
  "/loja-fisica",
  "/franquia",
];

/**
 * Pick the most likely "real product category" link from a list of header candidates.
 * Deterministic blocklist first; LLM only when ambiguous.
 */
export async function pickCategoryLink(
  candidates: CategoryLinkCandidate[],
): Promise<CategoryLinkCandidate | null> {
  // Account/login/cart links are dropped BEFORE any "only one left" shortcut:
  // on a mobile header they are often the sole visible link, and returning it
  // sent the journey to /login as if it were a PLP (#478). No category is a
  // skip; a login page is a wrong measurement.
  const usable = candidates.filter((c) => !isAccountLink(c));
  if (usable.length === 0) return null;
  if (usable.length === 1) return usable[0]!;

  // Deterministic pass — drop obviously non-category links
  const filtered = usable.filter((c) => !isBlocked(c.href));
  if (filtered.length === 0) return usable[0] ?? null;
  if (filtered.length === 1) return filtered[0]!;

  // Heuristic — prefer URLs with /c/, /category/, /collections/
  const strong = filtered.filter((c) => /\/c\/|\/category\/|\/collections\//.test(c.href));
  if (strong.length === 1) return strong[0]!;
  if (strong.length > 0 && strong.length < filtered.length) {
    // We have strong candidates — try LLM among those
    return (await llmPick(strong)) ?? strong[0]!;
  }

  // LLM among all filtered
  return (await llmPick(filtered)) ?? filtered[0]!;
}

function isAccountLink(c: CategoryLinkCandidate): boolean {
  let path = c.href;
  try {
    path = new URL(c.href, "http://placeholder.invalid").pathname;
  } catch {
    /* keep raw href */
  }
  return ACCOUNT_LINK.test(`${c.text} ${path}`);
}

function isBlocked(href: string): boolean {
  try {
    const path = new URL(href, "http://placeholder.invalid").pathname.toLowerCase();
    return PATH_BLOCKLIST.some((b) => path.startsWith(b));
  } catch {
    return false;
  }
}

async function llmPick(candidates: CategoryLinkCandidate[]): Promise<CategoryLinkCandidate | null> {
  const input = await callTool<{ index?: number }>({
    feature: "plp-matching",
    systemPrompt:
      "Você escolhe links de categoria reais em sites de e-commerce. Categoria real = página que lista produtos à venda. Evite: institucional, atendimento, blog, vale-presente, lojas físicas. Prefira URLs com /c/, /category/, /collections/ ou claramente vinculadas a tipos de produto.",
    userText: `Candidatos:\n${wrapUntrusted("category-links", candidates.map((c, i) => `${i}. "${c.text}" → ${c.href}`).join("\n"))}`,
    maxTokens: 200,
    tool: {
      name: "pick_category",
      description: "Pick the index of the best category link",
      inputSchema: {
        type: "object",
        properties: {
          index: { type: "number", description: "Index in the input list (0-based)" },
          reasoning: { type: "string", description: "1 sentence rationale" },
        },
        required: ["index"],
      },
    },
  });
  const idx = input?.index;
  if (typeof idx === "number" && idx >= 0 && idx < candidates.length) {
    return candidates[idx]!;
  }
  return null;
}
