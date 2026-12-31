/**
 * Run caveats — the conditions that make a number in this run less trustworthy than it looks.
 * Issue #292.
 *
 * Every one of these is already known at run time and was already in `report.json` somewhere; what
 * was missing is saying it out loud. A score measured against a dev server, or with different
 * content on each side, or with whole modules skipped because no LLM was configured, is not
 * comparable to one measured properly — and the reader has no way to tell from the number.
 *
 * This is deliberately not a scoring change. It labels the run; it does not move the verdict.
 */

import { isCandDevServer } from "../checks/lib/dev-server.ts";
import { isCandOnStagingHost, isLoopbackHost, siteHost } from "../checks/lib/staging.ts";
import { describeDiffer } from "../diff/expected-divergence.ts";
import type { PageCapture, Run, Verdict } from "../types/schema.ts";
import type { CandHealthReport } from "./cand-health.ts";
import { isColdCandidate } from "./cand-prime.ts";
import { isLocalhost } from "../util/localhost.ts";
import { isUncaptured } from "../checks/lib/captured.ts";
import { captureKey } from "../checks/lib/pairing.ts";
import { describeMix, stackCounts } from "./variant.ts";

export interface RunCaveat {
  id: string;
  /** `warn` — a number in this run is probably not comparable. `info` — worth knowing, not alarming. */
  level: "warn" | "info";
  summary: string;
  detail: string;
}

export interface DetectRunCaveatsInput {
  prodUrl: string;
  candUrl: string;
  prodPages: PageCapture[];
  candPages: PageCapture[];
  verdict?: Pick<Verdict, "checksRun" | "checksSkipped"> | null;
  /** False when no LLM provider was configured or visual pages were zeroed out. */
  llmEnabled: boolean;
  partial?: boolean;
  partialReason?: string;
  /** `--cand-is-production` — no staging caveat, the checks judge noindex as a defect. */
  candIsProduction?: boolean;
  /** `--prod-cookie`/`--prod-header` (or rc `pin.prod`) was given — the A/B split is already handled. */
  prodPinned?: boolean;
  /** Warm-up + priming loads of the run, both sides: how many, and how many never answered. */
  warmLoads?: { total: number; failed: number };
  /** The run's watch on a local candidate (engine/cand-health.ts); absent when nothing was watched. */
  candHealth?: CandHealthReport;
  /** `--flows none`: no flow was captured, so the checks that read one reported `skipped`. */
  flowsSkipped?: boolean;
  /** Pages whose sides show different products (`applyProductDivergence`). */
  products?: Run["products"];
}

export function detectRunCaveats(input: DetectRunCaveatsInput): RunCaveat[] {
  const out: RunCaveat[] = [];

  if (input.flowsSkipped) {
    out.push({
      id: "flows-skipped",
      level: "info",
      summary: "No flow was captured (--flows none)",
      detail:
        "The purchase journey, search, cart and the other functional flows did not run, so their checks are reported as skipped, not passed. The pages named by --pages were still captured and compared. Run once without --flows none (or with --flows purchase-journey) before treating the migration as signed off.",
    });
  }

  // Localhost alone is not a dev server: a production build served locally is a legitimate
  // measurement and its cache/volume/vitals findings are live. Only when the captures POSITIVELY
  // show a loopback build with no dev toolchain do we say so; with no network read at all we
  // cannot tell, and the dev-server caveat stays (the cautious reading).
  const candHost = siteHost(input.candPages);
  const localBuild =
    isLocalhost(input.candUrl) &&
    !input.candIsProduction &&
    candHost !== null &&
    isLoopbackHost(candHost) &&
    input.candPages.some((p) => (p.network?.length ?? 0) > 0) &&
    !isCandDevServer(input.candPages, input.candIsProduction);
  if (localBuild) {
    out.push({
      id: "cand-local-build",
      level: "info",
      summary: "Candidato servido localmente, sem sinais de dev server",
      detail:
        "Nenhum marcador de dev server (HMR, módulos sem bundle) nas capturas: cache, volume de requests e vitals foram julgados como num host remoto. Se este local é na verdade um dev server, os números de performance não são representativos.",
    });
  } else if (isLocalhost(input.candUrl)) {
    out.push({
      id: "cand-dev-server",
      level: "warn",
      summary: "Candidato medido num dev server",
      detail:
        "Vitals, cache e bundle de um dev server não são representativos: sem minificação, sem cache de edge, HMR aberto. Reconfirme num build de produção antes de tratar qualquer número de performance como resultado.",
    });
  }
  if (input.warmLoads && isColdCandidate(input.warmLoads)) {
    const { failed, total } = input.warmLoads;
    out.push({
      id: "cand-cold",
      level: "warn",
      summary: `${failed} of ${total} warm-up/priming loads never answered — the server looked cold or unhealthy`,
      detail:
        "Pages that did not answer are missing from this run or were measured cold, so counts, vitals and status findings of the affected routes are not a fair comparison. Wait for the candidate to finish starting, or request each route once, then re-run.",
    });
  }
  if (input.candHealth?.degraded) {
    const h = input.candHealth;
    const kb = (n: number | null) => (n === null ? "?" : `${Math.round(n / 1024)} KB`);
    const what = (e: CandHealthReport["evidence"][number]) =>
      `${e.url} (${kb(e.before.bytes)} / ${e.before.status} / ${Math.round(e.before.ms)} ms at priming, ${kb(e.after.bytes)} / ${e.after.status} / ${Math.round(e.after.ms)} ms after the passes)`;
    out.push({
      id: "cand-degraded",
      level: "warn",
      summary: `The candidate server degraded during the run — ${h.captures} capture(s) were withheld as inconclusive`,
      detail: `A local dev server can wedge mid-run (aborted requests leave loaders that never settle), after which pages come back truncated. ${h.captures} candidate capture(s) carrying their own evidence of it (document collapsed against the priming baseline, no answer after a good prime, a 5xx priming did not see) were not judged by any check; the score does not include them, so it is optimistic by exactly those pages. Captures without that evidence were judged normally. Restart the server and re-run (or use a production build). Re-request after the passes: ${h.evidence.length > 0 ? h.evidence.map(what).join("; ") : "answered like at priming (the degradation was seen in the captures)"}.`,
    });
  }
  if (isLocalhost(input.prodUrl)) {
    out.push({
      id: "prod-dev-server",
      level: "warn",
      summary: "Referência (prod) medida num dev server",
      detail:
        "O lado de referência também é local, então a comparação mede duas máquinas de desenvolvimento — útil para regressão relativa, não para números absolutos.",
    });
  }

  if (isCandOnStagingHost(input.prodPages, input.candPages, input.candIsProduction)) {
    out.push({
      id: "cand-staging-host",
      level: "warn",
      summary: "Candidato num host de staging — noindex e terceiros não julgados",
      detail:
        "cand está noutro host e marca noindex em todas as páginas que prod indexa (é o comportamento de um host de staging), ou é um dev server local, onde rastreamento e vendors não são ligados. noindex/nofollow, terceiros ausentes e requests a terceiros que falham só em cand ficaram inconclusivos. Reconfira depois da troca de domínio, ou rode com --cand-is-production se cand já é o domínio final.",
    });
  }

  for (const side of ["prod", "cand"] as const) {
    const keys = uncapturedKeys(side === "prod" ? input.prodPages : input.candPages);
    if (keys.length === 0) continue;
    const shown = `${keys.slice(0, 5).join(", ")}${keys.length > 5 ? `, … +${keys.length - 5}` : ""}`;
    out.push({
      id: `${side}-pages-not-captured`,
      level: "warn",
      summary: `${keys.length} ${side === "cand" ? "candidate" : "prod"} page(s) were not captured: ${shown}`,
      detail: `These captures recorded no HTTP answer (status 0: timeout or refused connection), so they were measured by nothing — not compared, and not a status divergence. Page-pair checks withheld them as inconclusive; the score does not include them, so it is optimistic by exactly these pages. Re-run against a warm server (a cold dev server is the usual cause). All: ${keys.join(", ")}.`,
    });
  }

  const mismatched = pairedPathMismatches(input.prodPages, input.candPages);
  if (mismatched.length > 0) {
    out.push({
      id: "paths-differ",
      level: "warn",
      summary: `${mismatched.length} página(s) comparadas em caminhos diferentes`,
      detail: `Os dois lados não estão no mesmo conteúdo (${mismatched
        .slice(0, 3)
        .join(
          ", ",
        )}${mismatched.length > 3 ? "…" : ""}). O módulo visual vai apontar diferenças que são de produto, não de migração — leia estrutura e hierarquia, não conteúdo.`,
    });
  }

  // Beside the score: a number over two different products judges structure only, and says what it left out.
  const products = input.products ?? [];
  if (products.length > 0) {
    const empty = products.filter((p) => !p.comparable).map((p) => p.page);
    const set = products.reduce((n, p) => n + p.notCompared.length, 0);
    const named = products
      .slice(0, 5)
      .map((p) => `${p.page} (${describeDiffer(p)})`)
      .join("; ");
    out.push({
      id: "products-differ",
      level: "warn",
      summary: `${products.length} page(s) show a different product on each side: structure judged, not text, images, prices or catalog counts${empty.length ? ` — nothing comparable left on ${empty.join(", ")} (not judged)` : ""}`,
      detail: `${named}${products.length > 5 ? "…" : ""}. ${set} finding(s) about the product's values were set aside (inconclusive, outside the score; \`products[].notCompared\` in report.json lists them). Sections, their order, sizes, styles, a missing part (gallery, price, buy button) and behaviour are still judged.`,
    });
  }

  for (const side of ["prod", "cand"] as const) {
    const mix = describeMix(
      stackCounts(side === "prod" ? input.prodPages : input.candPages, captureKey),
    );
    if (!mix) continue;
    out.push({
      id: `${side}-mixed-variants`,
      level: "warn",
      summary: `${side} served mixed variants: ${mix} — pin with --${side}-cookie/--${side}-header`,
      detail: `${side} answered with more than one build in this run (an A/B split between stacks), so its pages are not one reference. Script counts, network volume and vitals of pairs served by different stacks were marked inconclusive. Ask the site owner for the bucket/fallback cookie or header that forces one build, and pass it with --${side}-cookie name=value or --${side}-header "Name: value".`,
    });
  }
  // A uniform run can still have drawn the wrong bucket: say the split exists.
  if (!input.prodPinned && !out.some((c) => c.id === "prod-mixed-variants")) {
    const abCookies = new Set(
      input.prodPages.flatMap((p) =>
        (p.variant?.signals ?? []).filter((s) => s.startsWith("cookie:")).map((s) => s.slice(7)),
      ),
    );
    if (abCookies.size > 0) {
      out.push({
        id: "prod-ab-unpinned",
        level: "info",
        summary: `prod sets A/B cookie(s) ${[...abCookies].join(", ")} and no variant was pinned`,
        detail:
          "Every page here came from one build, but which one was the bucket each fresh context drew. If prod is splitting traffic between builds, pin the reference with --prod-cookie/--prod-header.",
      });
    }
  }

  if (!input.llmEnabled) {
    out.push({
      id: "llm-disabled",
      level: "info",
      summary: "Sem provedor de LLM — ranking de issues em modo determinístico",
      detail:
        "O ranking/agrupamento das top issues depende de LLM e caiu no fallback determinístico. O módulo visual não depende de LLM (motor heatmap) e rodou normalmente.",
    });
  }

  const skipped = input.verdict?.checksSkipped ?? 0;
  if (skipped > 0) {
    out.push({
      id: "checks-skipped",
      level: "info",
      summary: `${skipped} de ${input.verdict?.checksRun ?? "?"} checks pulados`,
      detail:
        "Um check pulado não é um check que passou. Veja `checks[]` no report.json para quais e por quê.",
    });
  }

  if (input.partial) {
    out.push({
      id: "partial-run",
      level: "warn",
      summary: "Run interrompido — veredito parcial",
      detail: input.partialReason
        ? `Parou em: ${input.partialReason}. O que não rodou não conta como aprovado.`
        : "O que não rodou não conta como aprovado.",
    });
  }

  return out;
}

/** Keys (`path::viewport`) whose final capture on this side is status 0. Last capture per key wins, as in pairing. */
function uncapturedKeys(pages: PageCapture[]): string[] {
  const last = new Map<string, PageCapture>();
  for (const p of pages) last.set(captureKey(p), p);
  return [...last].filter(([, p]) => isUncaptured(p)).map(([k]) => k);
}

/**
 * Page pairs whose prod and cand paths differ. A partial migration routinely compares a reference
 * PDP against a product the candidate has not ported, which is legitimate — but it means the
 * visual verdict is about two different products, and that has to be said.
 */
function pairedPathMismatches(prodPages: PageCapture[], candPages: PageCapture[]): string[] {
  const out: string[] = [];
  for (const cand of candPages) {
    if (!cand.pairKey) continue;
    const prod = prodPages.find((p) => p.pairKey === cand.pairKey);
    if (!prod) continue;
    const prodPath = pathOf(prod.url);
    const candPath = pathOf(cand.url);
    if (prodPath && candPath && prodPath !== candPath) out.push(`${prodPath} → ${candPath}`);
  }
  return [...new Set(out)];
}

function pathOf(raw: string): string | null {
  try {
    return new URL(raw).pathname;
  } catch {
    return null;
  }
}
