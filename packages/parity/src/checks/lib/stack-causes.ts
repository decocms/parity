import type { Issue, PageCapture, ParityRc } from "../../types/schema.ts";
import { candDecoMajor } from "./deco-major.ts";

/**
 * Causes and fixes that belong to one stack, by the id prefix of the finding they were written for
 * (#916). A finding reports what was measured; the diagnosis lives in `skills/finding-causes/`. The
 * text stays here for two uses only:
 *
 *  - a check prints it where the pages PROVE the stack (`provesDecoTanstack`);
 *  - `parity accept --match` compares against a finding's details, so a rule written on one of these
 *    sentences must keep accepting the finding after the sentence left it (`retiredCauseOf`).
 *
 * Not a place for new causes: those go straight to the skill.
 */
export const STACK_CAUSES = {
  "visual:sections:":
    "Usually missing from registerSections() in src/setup.ts, or the CMS is not resolving those keys in cand.",
  "ssr:blank":
    "Marque seções above-the-fold com `export const neverDefer = true` ou adicione LoadingFallback.",
  "spa-navigation:":
    "Padrão clássico de site-globals/sections carregados apenas no primeiro render (issue #54).",
  "serverfn-hover-flood:":
    'sinal do padrão `preload="intent"` do TanStack Start floodando o worker (issue #54).',
  "lazy:intentional-eager:": [
    "Esse é o padrão `setAsyncRenderingConfig({ respectCmsLazy: false })` —",
    "uma otimização de performance, não regressão.",
    "",
    "Pra confirmar:",
    "  1. Veja se src/setup.ts do site cand chama setAsyncRenderingConfig.",
    '  2. Ou adicione `<html data-deco-async-rendering="eager">` no SSR pra deixar',
    "     explícito (parity respeitará).",
  ].join("\n"),
  "cart-reveal-mode:": [
    "Causas comuns de divergência em migração Deco Fresh→TanStack:",
    "  1. Migração trocou o elemento <a href=...> por <button> (ou vice-versa)",
    "  2. Migração removeu o data-toggle / aria-haspopup que ativava o drawer",
    "  3. Migração desmontou o handler hover-only mas manteve o link de fallback",
  ].join("\n"),
  "click-blocker:invisible:":
    "Typical cause: a drawer, modal or consent section that a signal kept closed in the source mounts open, or without content, in the port.",
  "font:no-font-loaded":
    "Dica: falta @font-face/@import para a família declarada. Verifique o app.css.",
} as const;

/** The sentence this finding used to carry, or "" when it never had one. For matching, never printed. */
export function retiredCauseOf(issue: Pick<Issue, "id">): string {
  // The same check also files hydration findings, which never carried the sentence.
  if (issue.id.startsWith("spa-navigation:") && !issue.id.includes(":verify-section-parity:"))
    return "";
  return Object.entries(STACK_CAUSES).find(([prefix]) => issue.id.startsWith(prefix))?.[1] ?? "";
}

/**
 * Do these pages prove a deco site on TanStack, before v8? Both markers are needed: `$_TSR` alone is
 * any TanStack app, and `data-manifest-key` alone is deco on any framework. v8 is out because these
 * hints name v7's async rendering. Not proven is not "another stack": the hint is just left out.
 */
export function provesDecoTanstack(
  rc: Pick<ParityRc, "candMajor">,
  pages: Pick<PageCapture, "html" | "variant">[],
): boolean {
  return (
    candDecoMajor(rc, pages) !== 8 &&
    pages.some(
      (p) => p.variant?.stack === "tanstack" && /\bdata-manifest-key\s*=/.test(p.html ?? ""),
    )
  );
}
