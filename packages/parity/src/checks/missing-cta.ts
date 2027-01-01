import type * as cheerio from "cheerio";
import { loadHtml } from "../diff/load-html.ts";
import type { CheckResult, Issue, Viewport } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { unitCounts } from "./lib/counts.ts";
import { pairCaptures } from "./lib/pairing.ts";
import { TOLERANCES } from "./tolerances.ts";

// domhandler is not a direct dependency: take the element type from what cheerio hands back.
const firstEl = (c: cheerio.CheerioAPI) => c("x").toArray()[0]!;
type El = ReturnType<typeof firstEl>;

const T = TOLERANCES.missingCta;
const NAME = "missing-cta";

/** Viewport widths the Tailwind breakpoints are resolved against (the widths capture uses). */
const WIDTH: Record<Viewport, number> = { mobile: 390, tablet: 820, desktop: 1440 };
const BREAKPOINT: Record<string, number> = { sm: 640, md: 768, lg: 1024, xl: 1280, "2xl": 1536 };
const SHOWS = /^(block|flex|grid|inline|inline-block|inline-flex|contents|table)$/;

/**
 * Not the page's call to action: cookie/LGPD banners, chat widgets and carousel chrome (arrows,
 * numbered dots). They differ between two healthy builds, so a "missing" one is noise. Matched on
 * the id/class of the element and its ancestors, and on the text.
 */
const NOISE_CONTAINER =
  /cookie|lgpd|consent|onetrust|cmplz|gdpr|chat|intercom|zendesk|jivo|tawk|crisp|drift|livechat|whatsapp-?(float|widget|button)|carousel|slick|swiper|splide|glide|flickity|\bdots?\b|bullet/i;
const NOISE_TEXT =
  /cookie|lgpd|privacidade|aceit|recus|rejeit|concordo|permitir|entendi|fechar|^close$|pular|skip to|ir para o conteudo|proximo|anterior|^next$|prev(ious)?$|slide|voltar ao topo|back to top|chat|^ok$/;

/**
 * What a CTA is FOR, so a rename inside the same intent ("Comprar" → "Adicionar à sacola") is the
 * same CTA, not a missing one. Deliberately coarse: a button that changed intent is a defect, a
 * button that changed wording is a migration.
 */
const INTENT: Array<[string, RegExp]> = [
  ["buy", /\b(compr\w*|adicion\w*|sacola|carrinho|bag|cart|buy|basket)\b/],
  ["size-guide", /\b(medidas?|tamanhos?|size guide)\b/],
  ["wishlist", /\b(favorit\w*|wishlist|lista de desejos|salvar)\b/],
  ["share", /\b(compartilh\w*|share)\b/],
  ["shipping", /\b(calcul\w*|frete|cep|prazo|entrega)\b/],
  ["notify", /\b(avis\w*|notific\w*|indisponivel)\b/],
  ["filter", /\b(filtr\w*|ordenar|sort|filters?)\b/],
  ["reviews", /\b(avalia\w*|reviews?|coment\w*)\b/],
];

export interface Cta {
  /** As written, for the issue. */
  text: string;
  norm: string;
  intent?: string;
  /** Stable identifiers that survive a re-wording: element id, test id, link path. */
  ids: string[];
}

function normCta(text: string): string {
  return text
    .toLowerCase()
    .normalize("NFD")
    .replace(/\p{M}/gu, "")
    .replace(/\d+/g, "#")
    .replace(/[^a-z#\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function hiddenAt(el: El, $: cheerio.CheerioAPI, vw: number): boolean {
  for (const n of [el, ...$(el).parents().toArray()]) {
    const $n = $(n);
    const style = ($n.attr("style") ?? "").replace(/\s+/g, "");
    if (
      $n.attr("hidden") !== undefined ||
      $n.attr("aria-hidden") === "true" ||
      $n.attr("inert") !== undefined ||
      /display:none|visibility:hidden/.test(style) ||
      ($n.attr("type") ?? "") === "hidden"
    )
      return true;
    const tokens = ($n.attr("class") ?? "").split(/\s+/);
    let hidden = tokens.some((t) => t === "hidden" || t === "d-none" || t === "invisible");
    for (const t of tokens) {
      const [bp, rest] = t.split(":");
      if (rest && BREAKPOINT[bp!] !== undefined && BREAKPOINT[bp!]! <= vw) {
        if (SHOWS.test(rest)) hidden = false;
        else if (rest === "hidden") hidden = true;
      }
      const max = /^max-(sm|md|lg|xl):hidden$/.exec(t);
      if (max && vw < BREAKPOINT[max[1]!]!) hidden = true;
    }
    if (hidden) return true;
  }
  return false;
}

function noisy(el: El, $: cheerio.CheerioAPI): boolean {
  for (const n of [el, ...$(el).parents().toArray()]) {
    const $n = $(n);
    if (/^(header|footer|nav|dialog)$/.test(n.name)) return true;
    if (/^(navigation|banner|contentinfo|dialog|alertdialog)$/.test($n.attr("role") ?? ""))
      return true;
    if (NOISE_CONTAINER.test(`${$n.attr("id") ?? ""} ${$n.attr("class") ?? ""}`)) return true;
  }
  return false;
}

/**
 * Visible interactive elements with text, in the main content and the buy box (header, footer, nav,
 * dialogs and the noise above excluded). Buttons always; links only when styled as a button, since
 * the plain links of a listing are catalog content, not CTAs. "Visible" is read from the markup
 * (hidden attribute, `display:none`, Tailwind `hidden`/`md:block` resolved at this viewport): a CTA
 * hidden at the viewport on both sides is on neither list.
 */
export function listCtas(html: string, viewport: Viewport): Cta[] {
  const $ = loadHtml(html);
  const vw = WIDTH[viewport];
  const out = new Map<string, Cta>();
  $("button, [role=button], input[type=submit], input[type=button], a[href]").each((_, node) => {
    const el = node as El;
    const $el = $(el);
    if (el.name === "a" && !/(^|[\s_-])(btn|button|cta)\b/i.test($el.attr("class") ?? "")) return;
    const text = (el.name === "input" ? ($el.attr("value") ?? "") : $el.text())
      .replace(/\s+/g, " ")
      .trim();
    const norm = normCta(text);
    if (norm.length < 2 || norm.length > 60 || !/[a-z]{2}/.test(norm) || /r\s?\$/i.test(text))
      return;
    if (NOISE_TEXT.test(norm) || noisy(el, $) || hiddenAt(el, $, vw)) return;
    if (out.has(norm)) return;
    const href = el.name === "a" ? ($el.attr("href") ?? "").split(/[?#]/)[0] : "";
    out.set(norm, {
      text,
      norm,
      intent: INTENT.find(([, re]) => re.test(norm))?.[0],
      ids: [
        $el.attr("id"),
        $el.attr("data-testid"),
        $el.attr("name"),
        href && href !== "/" ? href : "",
      ]
        .filter((x): x is string => !!x)
        .map((x) => x.toLowerCase()),
    });
  });
  return [...out.values()];
}

const tokens = (s: string) => new Set(s.split(" ").filter((t) => t.length >= 3));

/** The cand CTA that stands in for `p`: same text, same intent, shared identifier or wording. */
function hasCounterpart(p: Cta, cand: Cta[]): boolean {
  const pt = tokens(p.norm);
  return cand.some((c) => {
    if (c.norm === p.norm) return true;
    if (p.intent && c.intent === p.intent) return true;
    if (p.ids.some((id) => c.ids.includes(id))) return true;
    const ct = tokens(c.norm);
    const shared = [...pt].filter((t) => ct.has(t)).length;
    return pt.size > 0 && shared / Math.max(pt.size, ct.size) >= 0.5;
  });
}

/**
 * A button on prod that cand does not have. The real defect: a PDP button "Como fica em mim?" was
 * on prod and missing on the candidate, and the only signal was an anonymous "buttons: Δ" count
 * from `html-structural-diff`. This names it: one issue per missing CTA, with its text.
 *
 * Judges one side's CTAs against the other's, so it only judges when both sides were read: a cand
 * list shorter than `minCandCtas` is a page that did not hydrate (inconclusive), and prod with no
 * CTA has nothing to lose. Ceiling: the counterpart match is intent- and wording-based, so a
 * second "buy" button lost while another remains is not seen.
 */
export function missingCta(ctx: CheckContext): CheckResult {
  const start = Date.now();
  const { pairs } = pairCaptures(ctx.prodPages, ctx.candPages);
  const issues: Issue[] = [];
  const judged: string[] = [];
  const unjudged: string[] = [];

  for (const { prod, cand, key, viewport } of pairs) {
    const prodCtas = listCtas(prod.html ?? "", viewport);
    const candCtas = listCtas(cand.html ?? "", viewport);
    if (prodCtas.length === 0) {
      unjudged.push(key);
      continue;
    }
    if (candCtas.length < T.minCandCtas.value) {
      unjudged.push(key);
      issues.push({
        id: `${NAME}:cand-empty:${key}`,
        severity: "low",
        inconclusive: true,
        category: "functional",
        check: NAME,
        page: key,
        summary: `CTAs não comparados em ${key}: cand não listou nenhum botão visível (prod: ${prodCtas.length})`,
        details:
          "The candidate snapshot has no visible button in the main content: it did not hydrate or is not the same page. Not a finding about any single CTA.",
      });
      continue;
    }
    judged.push(key);
    const missing = prodCtas
      .filter((p) => !hasCounterpart(p, candCtas))
      .sort(
        (a, b) =>
          Number(b.intent === "buy") - Number(a.intent === "buy") || a.norm.localeCompare(b.norm),
      );
    for (const p of missing.slice(0, T.maxPerPage.value)) {
      issues.push({
        id: `${NAME}:${key}:${p.norm}`,
        severity: p.intent === "buy" ? "high" : "medium",
        category: "functional",
        check: NAME,
        page: key,
        summary: `CTA '${p.text}' missing on cand (${key})`,
        details: `Visible on prod, no button with the same text, intent or identifier on cand. Prod lists ${prodCtas.length} CTA(s), cand ${candCtas.length}.`,
      });
    }
    if (missing.length > T.maxPerPage.value)
      issues.push({
        id: `${NAME}:overflow:${key}`,
        severity: "low",
        category: "functional",
        check: NAME,
        page: key,
        summary: `+${missing.length - T.maxPerPage.value} more CTA(s) missing on cand in ${key} (not listed)`,
      });
  }

  const live = issues.filter((i) => !i.inconclusive);
  return {
    name: NAME,
    status: live.some((i) => i.severity === "high")
      ? "fail"
      : issues.length > 0 || judged.length === 0
        ? "warn"
        : "pass",
    severity: "high",
    durationMs: Date.now() - start,
    summary: `${live.length} CTA(s) de prod sem equivalente em cand, ${judged.length} página(s) comparada(s)`,
    issues,
    ...unitCounts({ unit: "page-pair", judged, unjudged, issues }),
  };
}
