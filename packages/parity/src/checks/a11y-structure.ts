import { loadHtml } from "../diff/load-html.ts";
import type { CheckResult, Issue } from "../types/schema.ts";
import { isLocalhost } from "../util/localhost.ts";
import type { CheckContext } from "./index.ts";
import { unitCounts } from "./lib/counts.ts";
import { pairCaptures } from "./lib/pairing.ts";

/**
 * Accessibility STRUCTURE parity: the skeleton assistive tech navigates by, not what it says.
 *
 * A port can carry every product name and still lose its `<main>`, turn the `h1` into a styled
 * `div`, or ship a drawer with `aria-modal` and no `role`. No pixel diff sees any of it, and the
 * single-site axe audit cannot say "prod had it". So this reads the same few facts on both sides
 * and reports only what prod has and cand lost.
 *
 * Deliberately structure, never text: heading TEXT, link counts and product lists are catalog and
 * differ on every capture. Counts of landmarks are not judged either, only presence (two `nav`s vs
 * three is a design choice). Not covered, needs a live browser: focus trap/return on opened
 * dialogs, and the real Tab sequence (this reads `tabindex` from markup, not the focus order).
 */

const NAME = "a11y-structure";

export interface A11yStructure {
  /** Heading levels in document order. */
  headings: number[];
  /** Landmark role -> how many. */
  landmarks: Record<string, number>;
  /** Elements with `tabindex > 0` inside the main content: they reorder Tab away from the DOM. */
  positiveTabindex: number;
  /** `aria-modal="true"` containers with no dialog role (and not a `<dialog>`). */
  modalWithoutRole: number;
  /** `role=dialog|alertdialog` / `<dialog>` with no accessible name. */
  unnamedDialogs: number;
  /** Interactive elements seen: an all-zero read is a page that did not render, not a clean one. */
  focusables: number;
}

const HIDDEN = "[hidden], [aria-hidden='true'], script, style, template, noscript";
const SECTIONING = "main, article, section, aside, nav";

export function readA11yStructure(html: string): A11yStructure {
  const $ = loadHtml(html);
  $(HIDDEN).remove();
  const headings = $("h1, h2, h3, h4, h5, h6, [role=heading]")
    .toArray()
    .map((el) => {
      const lvl = Number($(el).attr("aria-level"));
      const tag = Number((el as { tagName?: string }).tagName?.slice(1));
      return lvl >= 1 && lvl <= 6 ? lvl : Number.isInteger(tag) && tag >= 1 ? tag : 2;
    });
  // header/footer are banner/contentinfo only when not scoped to a section of the page.
  const top = (sel: string) =>
    $(sel)
      .toArray()
      .filter((el) => $(el).parents(SECTIONING).length === 0).length;
  const count = (sel: string) => $(sel).length;
  const landmarks: Record<string, number> = {
    main: count("main, [role=main]"),
    banner: top("header") + count("[role=banner]"),
    contentinfo: top("footer") + count("[role=contentinfo]"),
    navigation: count("nav, [role=navigation]"),
    complementary: count("aside, [role=complementary]"),
    search: count("[role=search]"),
  };
  const main = $("main, [role=main]").first();
  const root = main.length > 0 ? main : $("body");
  const focusableSel = "a[href], button, input:not([type=hidden]), select, textarea, [tabindex]";
  const positiveTabindex = root
    .find("[tabindex]")
    .toArray()
    .filter((el) => Number($(el).attr("tabindex")) > 0).length;
  const dialogs = $("dialog, [role=dialog], [role=alertdialog]");
  const named = (el: Parameters<typeof $>[0]) =>
    Boolean($(el).attr("aria-label")?.trim() || $(el).attr("aria-labelledby")?.trim());
  return {
    headings,
    landmarks,
    positiveTabindex,
    modalWithoutRole: $("[aria-modal='true']")
      .toArray()
      .filter((el) => {
        const tag = (el as { tagName?: string }).tagName;
        return tag !== "dialog" && !/^(alert)?dialog$/.test($(el).attr("role") ?? "");
      }).length,
    unnamedDialogs: dialogs.toArray().filter((el) => !named(el)).length,
    focusables: $(focusableSel).length,
  };
}

/** Level increases of more than one between consecutive headings (h2 -> h4). */
export function headingJumps(levels: number[]): number {
  let n = 0;
  for (let i = 1; i < levels.length; i++) if ((levels[i] ?? 0) - (levels[i - 1] ?? 0) > 1) n++;
  return n;
}

const empty = (s: A11yStructure) =>
  s.headings.length === 0 && s.focusables === 0 && Object.values(s.landmarks).every((n) => n === 0);

const LANDMARK_SEVERITY: Record<string, Issue["severity"]> = {
  main: "high",
  banner: "medium",
  contentinfo: "medium",
  navigation: "medium",
  complementary: "low",
  search: "low",
};

export function a11yStructure(ctx: CheckContext): CheckResult {
  const start = Date.now();
  const { pairs } = pairCaptures(ctx.prodPages, ctx.candPages);
  const issues: Issue[] = [];
  const judged: string[] = [];
  const unjudged: string[] = [];

  const finish = (): CheckResult => {
    const live = issues.filter((i) => !i.inconclusive);
    return {
      name: NAME,
      status:
        pairs.length === 0
          ? "skipped"
          : live.some((i) => i.severity === "high")
            ? "fail"
            : issues.length > 0 || judged.length === 0
              ? "warn"
              : "pass",
      severity: "medium",
      durationMs: Date.now() - start,
      summary:
        pairs.length === 0
          ? "Nenhuma página pareada — estrutura de acessibilidade não comparada"
          : `${live.length} diferença(s) de estrutura de acessibilidade, ${judged.length} página(s) comparada(s)`,
      issues,
      ...(pairs.length === 0 ? {} : unitCounts({ unit: "page-pair", judged, unjudged, issues })),
    };
  };

  for (const { prod, cand, key } of pairs) {
    const a = readA11yStructure(prod.html ?? "");
    const b = readA11yStructure(cand.html ?? "");
    if (empty(a) || empty(b)) {
      unjudged.push(key);
      issues.push({
        id: `${NAME}:unreadable:${key}`,
        severity: "low",
        inconclusive: true,
        category: "a11y",
        check: NAME,
        page: key,
        summary: `${key}: sem estrutura legível em ${empty(a) ? "prod" : "cand"} — não comparado`,
        details:
          "A side with no headings, landmarks or focusable elements did not render (or is not the same page). Judging the other side alone would be a guess.",
      });
      continue;
    }
    judged.push(key);
    // A localhost candidate renders client-side in dev while prod may SSR: a lost heading or
    // landmark is not evidence of a defect there. Same stance as ssr-no-js (#292).
    const dev = isLocalhost(cand.finalUrl);
    const note = dev
      ? "\n\nMedido contra um dev server, que renderiza client-side. Reconfirme num build de produção."
      : "";
    const add = (id: string, severity: Issue["severity"], summary: string, details: string) =>
      issues.push({
        id: `${NAME}:${id}:${key}`,
        severity,
        category: "a11y",
        check: NAME,
        page: key,
        summary: `${key}: ${summary}`,
        details: details + note,
        ...(dev ? { inconclusive: true } : {}),
      });

    const h1a = a.headings.filter((l) => l === 1).length;
    const h1b = b.headings.filter((l) => l === 1).length;
    if (h1a > 0 && h1b === 0)
      add(
        "h1-missing",
        "high",
        "cand sem <h1> (prod tem)",
        "O título da página não é um heading em cand.",
      );
    else if (h1b > 1 && h1a <= 1)
      add(
        "h1-multiple",
        "low",
        `cand tem ${h1b} <h1> (prod ${h1a})`,
        "Mais de um <h1> dilui o título da página.",
      );
    if (headingJumps(b.headings) > headingJumps(a.headings))
      add(
        "heading-jumps",
        "medium",
        `cand pula níveis de heading (${headingJumps(b.headings)} saltos, prod ${headingJumps(a.headings)})`,
        `Níveis de cand: ${b.headings.join(",")}. Prod: ${a.headings.join(",")}. Compara só os níveis, nunca o texto.`,
      );

    for (const [role, n] of Object.entries(a.landmarks)) {
      const m = b.landmarks[role] ?? 0;
      if (n > 0 && m === 0)
        add(
          `landmark-missing:${role}`,
          LANDMARK_SEVERITY[role] ?? "low",
          `landmark ${role} ausente em cand`,
          "Prod expõe este landmark; leitores de tela perdem o atalho.",
        );
      else if (n === 0 && m > 0)
        add(
          `landmark-extra:${role}`,
          "low",
          `landmark ${role} só em cand`,
          "Landmark extra: provável melhoria ou duplicação.",
        );
    }

    if (b.positiveTabindex > a.positiveTabindex)
      add(
        "tab-order",
        "medium",
        `cand tem ${b.positiveTabindex} elemento(s) com tabindex>0 no conteúdo principal (prod ${a.positiveTabindex})`,
        "tabindex positivo tira o Tab da ordem do DOM e inverte a navegação por teclado.",
      );
    if (b.modalWithoutRole > a.modalWithoutRole)
      add(
        "dialog-no-role",
        "medium",
        `${b.modalWithoutRole} modal(is) com aria-modal sem role=dialog em cand`,
        "aria-modal só vale num elemento com role dialog/alertdialog (ou <dialog>).",
      );
    if (b.unnamedDialogs > a.unnamedDialogs)
      add(
        "dialog-unnamed",
        "low",
        `${b.unnamedDialogs} dialog(s) sem nome acessível em cand (prod ${a.unnamedDialogs})`,
        "Falta aria-label ou aria-labelledby.",
      );
  }
  return finish();
}
