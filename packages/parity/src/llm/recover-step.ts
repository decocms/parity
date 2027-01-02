import * as cheerio from "cheerio";
import type { Platform } from "../learned/platform.ts";
import { callTool } from "./client.ts";
import { isSemanticClassToken } from "./html-compact.ts";
import { detectedStacks, recordedStacks, skillFor, stackOfPlatform } from "./stacks.ts";
import { wrapUntrusted } from "./untrusted.ts";

export type RecoveryAction = "click" | "fill" | "press";

export interface RecoverySuggestion {
  selector: string;
  action: RecoveryAction;
  value?: string;
  reasoning?: string;
}

const RECOVER_STEP_INPUT_SCHEMA = {
  type: "object",
  properties: {
    selector: {
      type: "string",
      description: "CSS or Playwright selector that targets the element",
    },
    action: { type: "string", enum: ["click", "fill", "press"] },
    value: { type: "string", description: "For 'fill' or 'press', the text/key to use" },
    reasoning: { type: "string" },
  },
  required: ["selector", "action"],
} as const;

/**
 * Compact HTML to just interactive elements for the recovery prompt.
 * Drops scripts/styles/SVG and strips Tailwind utility-class soup +
 * URL-encoded JSON noise in data-event attrs so the LLM sees the
 * structural cues (data-*, aria-*, role, semantic class names, text)
 * without drowning in `class="w-full h-12 flex items-center ..."`.
 */
export function compactHtmlForRecovery(html: string, maxChars = 12_000): string {
  try {
    const $ = cheerio.load(html);
    $("script, style, noscript, svg, picture source, link, meta").remove();
    // Strip noisy attrs and Tailwind utility classes — same logic as
    // compactHtmlForSelectors. Keeps the prompt focused on semantic
    // attributes (data-*, aria-*, role, name, type, semantic class).
    $("*").each((_, el) => {
      const attrs = (el as { attribs?: Record<string, string> }).attribs ?? {};
      for (const name of Object.keys(attrs)) {
        if (name === "data-event" || name === "data-track" || name === "data-analytics") {
          const value = attrs[name] ?? "";
          if (value.length > 100) attrs[name] = "[…]";
        }
        if (name === "style") delete attrs[name];
      }
      if (attrs.class) {
        const tokens = attrs.class.split(/\s+/).filter(Boolean);
        const kept = tokens.filter((t) => isSemanticClassToken(t));
        const joined = kept.join(" ");
        if (joined) {
          attrs.class = joined;
        } else {
          // biome-ignore lint/performance/noDelete: cheerio attribs need the key gone, not undefined.
          delete attrs.class;
        }
      }
    });
    // Keep only elements likely to be interactive or contain them. Added
    // `[aria-label]` so static text-only elements (like store-b's
    // `[aria-label='Tamanho P - Disponível']` size buttons) survive even
    // when they don't carry a role/button tag explicitly.
    const allowed = $(
      "header, nav, main, footer, dialog, [role='dialog'], form, button, a, input, [data-buy-button], [data-checkout], [data-minicart], [data-product-list], [role='button'], [aria-label]",
    )
      .map((_, el) => $.html(el))
      .get()
      .join("\n");
    const truncated =
      allowed.length > maxChars ? `${allowed.slice(0, maxChars)}\n<!-- TRUNCATED -->` : allowed;
    return truncated;
  } catch {
    return html.slice(0, maxChars);
  }
}

export interface RecoverInput {
  stepName: string;
  intendedAction: string;
  html: string;
  /** Optional: hint of what selectors were already tried */
  alreadyTried?: string[];
  /**
   * Optional: concrete evidence about WHY the step failed, e.g.
   * "waited 4000ms/4000ms — present-but-hidden: [data-qa-minicart]". When set,
   * this is more informative than a bare "not found" — it tells the LLM
   * whether the right element exists but stayed hidden (an animation/timing
   * problem, not a selector problem) vs never appeared at all.
   */
  diagnostics?: string;
  /** The page's URL: with `html`, what the platform is detected from. */
  url?: string;
  /** The platform detected on prod's home. A port keeps prod's markup, so it holds for cand too. */
  platform?: Platform;
  /** The run's migration folder (`--plan-dir`), where its recorded stacks are read. */
  parityDir?: string;
}

/**
 * Stacks whose markup the prompt may describe: prod's platform, this page's own, and the migration's
 * recorded source and target. Any other stack's patterns would send the model after elements that
 * do not exist on this page (#916).
 */
function recoveryStacks(input: RecoverInput) {
  return [
    stackOfPlatform(input.platform),
    ...detectedStacks([{ url: input.url ?? "about:blank", html: input.html }]),
    ...recordedStacks(input.parityDir),
  ].filter((s) => s !== null);
}

/**
 * Ask the LLM to suggest a selector + action to recover the failed step.
 * Returns null when no API key is set or LLM call fails.
 */
export async function suggestRecovery(input: RecoverInput): Promise<RecoverySuggestion | null> {
  const compacted = compactHtmlForRecovery(input.html);
  const inp = await callTool<{
    selector?: string;
    action?: RecoveryAction;
    value?: string;
    reasoning?: string;
  }>({
    feature: "step-recovery",
    systemPrompt: skillFor("step-recovery", recoveryStacks(input)),
    userText: `Step: ${input.stepName}\nAção desejada: ${input.intendedAction}\n${input.alreadyTried?.length ? `Já tentei (não repita estes): ${input.alreadyTried.join(", ")}\n` : ""}${input.diagnostics ? `Diagnóstico: ${input.diagnostics}\n` : ""}\nHTML compactado da página NESTE momento:\n${wrapUntrusted("page-html", compacted)}`,
    maxTokens: 400,
    tool: {
      name: "suggest_recovery",
      description: "Suggest a selector and action to recover a failed E2E step",
      inputSchema: RECOVER_STEP_INPUT_SCHEMA,
    },
  });
  // Empty selector = LLM explicitly signaled "I don't know" per the prompt.
  if (inp?.selector?.trim() && inp.action) {
    return {
      selector: inp.selector.trim(),
      action: inp.action,
      value: inp.value,
      reasoning: inp.reasoning,
    };
  }
  return null;
}
