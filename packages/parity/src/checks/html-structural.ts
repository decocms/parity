import { loadHtml } from "../diff/load-html.ts";
import { diffDom, snapshotDom } from "../diff/dom.ts";
import { hostsOf, linkInventory, multisetDiff } from "../diff/inventory.ts";
import type { CheckResult, Issue, PageCapture } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { unitCounts } from "./lib/counts.ts";
import { pairCaptures } from "./lib/pairing.ts";
import { STAGING_NOTE, isCandOnStagingHost, registrableDomain } from "./lib/staging.ts";
import { UNBOUNDED_NOTE, pairIsUnbounded } from "./lib/unbounded.ts";
import { tagManagerAbsentOnCand, tagManagerVendorOrigins } from "./lib/tag-manager.ts";
import { TOLERANCES } from "./tolerances.ts";

const COUNT_TOLERANCE = TOLERANCES.imagesDom.domCountTolerance.value;

export function htmlStructuralDiff(ctx: CheckContext): CheckResult {
  const start = Date.now();
  const { pairs } = pairCaptures(ctx.prodPages, ctx.candPages);
  const issues: Issue[] = [];
  const staging = isCandOnStagingHost(ctx.prodPages, ctx.candPages, ctx.candIsProduction);
  /** page key → per-tag vendor-origin deltas excluded from the count on a staging host. */
  const vendorDeltas: Array<{ page: string; lines: string[] }> = [];
  /** page key → tag-manager vendor scripts excluded from the count (container absent on cand). */
  const tagManagerDeltas: Array<{ page: string; lines: string[] }> = [];

  /** page key → count deltas not judged because the page appends content on scroll. */
  const unboundedDeltas: Array<{ page: string; summary: string }> = [];

  const shells = { prod: bodyShell(ctx.prodPages), cand: bodyShell(ctx.candPages) };

  for (const pair of pairs) {
    const prodSnap = snapshotDom(pair.prod.html ?? "");
    const candSnap = snapshotDom(pair.cand.html ?? "");
    const diff = diffDom(prodSnap, candSnap, { countTolerance: COUNT_TOLERANCE });

    // Controls a vendor appends to <body> (accessibility bar, cookie notice) exist only where the
    // vendor runs: taken out of both sides before counting, and listed once with the vendors.
    const injectedLines: string[] = [];
    let prodHtml = pair.prod.html ?? "";
    let candHtml = pair.cand.html ?? "";
    if (staging) {
      const prod = withoutInjected(prodHtml, shells.prod);
      const cand = withoutInjected(candHtml, shells.cand);
      prodHtml = prod.html;
      candHtml = cand.html;
      const prodLeft = snapshotDom(prodHtml).counts;
      const candLeft = snapshotDom(candHtml).counts;
      for (const tag of COUNTED_CONTROLS) {
        delete diff.countsDelta[tag];
        const delta = candLeft[tag] - prodLeft[tag];
        if (Math.abs(delta) > COUNT_TOLERANCE)
          diff.countsDelta[tag] = { prod: prodLeft[tag], cand: candLeft[tag], delta };
      }
      for (const [side, names] of [["prod", prod.names], ["cand", cand.names]] as const)
        if (names.length) injectedLines.push(`added to <body> after load, only counted apart (${side}): ${names.join(", ")}`);
    }

    // On a staging host, vendors licensed per domain (pixels, anti-fraud, checkout SDKs like
    // Trinio's iframe) mount on prod and stay silent on cand, and each one drops its own
    // <script>/<iframe> into the DOM. Counted raw, that is a `high` on every page that flips by
    // itself on the domain switch. Count only what the site itself ships (inline, relative, or on
    // either side's own domain); the vendor delta is reported once, inconclusive, with the origins.
    if (staging) {
      const site = new Set(
        [pair.prod, pair.cand].map((p) => hostDomain(p.finalUrl || p.url)).filter(Boolean),
      );
      const lines: string[] = [...injectedLines];
      for (const tag of ["scripts", "iframes"] as const) {
        const prod = embeds(pair.prod.html ?? "", tag, site);
        const cand = embeds(pair.cand.html ?? "", tag, site);
        // Inline <script>s that prod has and a staging cand lacks are the tag manager's and the
        // pixels' (`fbq` init, dataLayer pushes, custom HTML tags): prod carries dozens, the
        // candidate without the container none, and they cannot be told from the site's own inline
        // state. Counted, `scripts: 81→7` was a `high` on every page while the same pass said the
        // third-party scripts were "not counted". Only the prod-side surplus is set aside; inline
        // scripts cand has MORE of, and every script with a first-party `src`, still count.
        const inlineLost = tag === "scripts" ? Math.max(0, prod.inline - cand.inline) : 0;
        prod.firstParty -= inlineLost;
        delete diff.countsDelta[tag];
        const d = cand.firstParty - prod.firstParty;
        if (Math.abs(d) > COUNT_TOLERANCE) {
          diff.countsDelta[tag] = { prod: prod.firstParty, cand: cand.firstParty, delta: d };
        }
        const vendorLine = originDelta(prod.vendor, cand.vendor);
        const inlineLine = inlineLost > 0 ? `(inline) ×${prod.inline}→${cand.inline}` : null;
        const both = [vendorLine, inlineLine].filter(Boolean).join(", ");
        if (both) lines.push(`${tag}: ${both}`);
      }
      if (lines.length > 0) vendorDeltas.push({ page: pair.key, lines });
    } else if (tagManagerAbsentOnCand(pair.prod, pair.cand)) {
      // Same cause as analytics-beacon:tag-manager-absent, third time: each tag the container never
      // injected is one fewer <script>, so `scripts: 26→4` is mostly the container's absence. Take
      // out only the scripts of analytics/marketing vendors the container loads (per origin, no
      // more than cand lacks); inline scripts the container writes cannot be attributed and stay
      // counted, so a large unexplained gap still fails. Listed once, below.
      const vendors = tagManagerVendorOrigins(pair.prod);
      const site = new Set(
        [pair.prod, pair.cand].map((p) => hostDomain(p.finalUrl || p.url)).filter(Boolean),
      );
      const prod = embeds(pair.prod.html ?? "", "scripts", site);
      const cand = embeds(pair.cand.html ?? "", "scripts", site);
      const lines: string[] = [];
      let lost = 0;
      for (const [origin, n] of prod.vendor) {
        const gone = Math.max(0, n - (cand.vendor.get(origin) ?? 0));
        if (!vendors.has(origin) || gone === 0) continue;
        lost += gone;
        lines.push(`${origin} ×${n}→${cand.vendor.get(origin) ?? 0}`);
      }
      const tag = "scripts" as const; // computed key: same shape the staging branch deletes with
      const scripts = diff.countsDelta[tag];
      if (lost > 0 && scripts) {
        const delta = scripts.delta + lost;
        if (Math.abs(delta) > COUNT_TOLERANCE) {
          diff.countsDelta[tag] = { prod: scripts.prod - lost, cand: scripts.cand, delta };
        } else {
          delete diff.countsDelta[tag];
        }
        tagManagerDeltas.push({ page: pair.key, lines });
      }
    }

    // Counts on a page that appends content as it is scrolled measure how many batches the capture
    // let land. Even with both sides stopped at the cap, one in-flight batch may or may not have
    // landed at snapshot time, so the counts are never compared here: one note, inconclusive.
    if (pairIsUnbounded(pair) && Object.keys(diff.countsDelta).length > 0) {
      const summary = Object.entries(diff.countsDelta)
        .map(([k, v]) => `${k}: ${v?.prod}→${v?.cand} (Δ${v?.delta})`)
        .join(", ");
      unboundedDeltas.push({ page: pair.key, summary });
      diff.countsDelta = {};
    }

    // Split the count deltas: structural tags (h1/forms/buttons/…) are a
    // reliable regression signal, but `imgs` (and to a lesser degree `links`)
    // are noisy when prod and cand use different render strategies — prod
    // defers everything (Lazy), cand SSRs; carousels clone slides for the
    // infinite loop; dynamic content (map markers, geocoding) inflates one
    // side. Reporting a raw img-count delta as `high` is a false-positive
    // (a content site: "imgs 80→25" while the settled DOM had cand > prod).
    // Keep structural counts high; demote imgs to informational (#252).
    const NOISY = new Set(["imgs"]);
    // The <script> count is the same kind of noise, in both directions: one stack bundles what the
    // other ships as dozens of tags (`scripts: 203→9`), another streams its state in inline chunks
    // whose number changes between two loads of one page. It measures the bundler, and no fix
    // closes it. It is recorded, never judged. What extra scripts cost is the network and vitals
    // checks' to judge (network-summary-delta reads the request volume), and a script that is
    // really missing shows up where it matters (console errors, flows, the elements it renders).
    const entries = Object.entries(diff.countsDelta);
    const bundling = entries.filter(([k]) => k === "scripts");
    // MORE links or controls on cand is not a loss: one stack writes the closed menu, the shelf's
    // arrows or the other viewport's copy into the HTML and the other builds them when they are
    // needed. What a visitor sees twice is the visual comparison's to judge. Recorded, by name.
    const surplus = entries.filter(([k, v]) => (COUNTED_CONTROLS as readonly string[]).includes(k) && (v?.delta ?? 0) > 0);
    const structural = entries.filter((e) => !NOISY.has(e[0]) && e[0] !== "scripts" && !surplus.includes(e));
    const noisy = entries.filter(([k]) => NOISY.has(k));

    if (structural.length > 0) {
      const summary = structural
        .map(([k, v]) => `${k}: ${v?.prod}→${v?.cand} (Δ${v?.delta})`)
        .join(", ");
      issues.push({
        id: `html-structural:counts:${pair.key}`,
        severity: "high",
        category: "functional",
        page: pair.key,
        check: "html-structural-diff",
        summary: `Contagem de elementos divergente em ${pair.key}: ${summary}`,
        ...(() => {
          const details = [
            staging
              ? "cand em host de staging: scripts/iframes contados só first-party (inline, relativos ou do domínio do site); os de terceiros estão no issue html-structural:staging-vendors."
              : "",
            structural.some(([k]) => k === "links") ? whichLinks({ ...pair.prod, html: prodHtml }, { ...pair.cand, html: candHtml }) : "",
            whichControls(prodHtml, candHtml, structural.map(([k]) => k)),
          ].filter(Boolean);
          return details.length ? { details: details.join("\n") } : {};
        })(),
        evidence: [
          { kind: "screenshot", path: pair.prod.screenshotPath, label: "prod" },
          { kind: "screenshot", path: pair.cand.screenshotPath, label: "cand" },
        ],
      });
    }

    if (surplus.length > 0) {
      const names = surplus.map(([k]) => k);
      issues.push({
        id: `html-structural:surplus-informational:${pair.key}`,
        severity: "low",
        category: "functional",
        page: pair.key,
        check: "html-structural-diff",
        inconclusive: true,
        summary: `Mais elementos em cand em ${pair.key} (informativo — nada falta): ${surplus.map(([k, v]) => `${k}: ${v?.prod}→${v?.cand} (Δ${v?.delta})`).join(", ")}`,
        details: [
          names.includes("links") ? whichLinks({ ...pair.prod, html: prodHtml }, { ...pair.cand, html: candHtml }) : "",
          whichControls(prodHtml, candHtml, names),
        ]
          .filter(Boolean)
          .join("\n"),
      });
    }

    if (bundling.length > 0) {
      issues.push({
        id: `html-structural:scripts-informational:${pair.key}`,
        severity: "low",
        category: "functional",
        page: pair.key,
        check: "html-structural-diff",
        inconclusive: true,
        summary: `${(bundling[0]?.[1]?.delta ?? 0) < 0 ? "Menos" : "Mais"} <script> em cand em ${pair.key} (informativo — como cada stack empacota o JS): ${bundling.map(([k, v]) => `${k}: ${v?.prod}→${v?.cand} (Δ${v?.delta})`).join(", ")}`,
        details:
          "A contagem de <script> mede como cada stack empacota o JS, não a estrutura da página: não é julgada, nem na queda nem no aumento. O peso dos scripts aparece nos checks de network e vitals.",
      });
    }

    if (noisy.length > 0) {
      // Unique-src count collapses carousel clones — a more reliable read than
      // raw <img> count. Report as low + inconclusive so it never fails the
      // module on its own.
      const prodUnique = new Set(prodSnap.imageStats.src).size;
      const candUnique = new Set(candSnap.imageStats.src).size;
      const summary = noisy
        .map(([k, v]) => `${k}: ${v?.prod}→${v?.cand} (Δ${v?.delta})`)
        .join(", ");
      issues.push({
        id: `html-structural:counts-informational:${pair.key}`,
        severity: "low",
        category: "visual",
        page: pair.key,
        check: "html-structural-diff",
        inconclusive: true,
        summary: `Contagem de imagens divergente em ${pair.key} (informativo — estratégias de render diferentes): ${summary}. Imagens únicas por src: prod=${prodUnique} cand=${candUnique}`,
        details:
          "Contagem bruta de <img> não é sinal confiável quando prod defere (Lazy) e cand faz SSR, ou quando há clones de carousel / conteúdo dinâmico (geocoding). Compare imagens únicas por src acima.",
      });
    }

    if (diff.decoSectionsOnlyProd.length > 0) {
      issues.push({
        id: `html-structural:deco-missing:${pair.key}`,
        severity: "high",
        category: "functional",
        page: pair.key,
        check: "html-structural-diff",
        summary: `Sections renderizadas em prod ausentes em cand (${pair.key}): ${diff.decoSectionsOnlyProd.join(", ")}`,
      });
    }
  }

  if (vendorDeltas.length > 0) {
    issues.push({
      id: "html-structural:staging-vendors",
      severity: "low",
      inconclusive: true,
      category: "functional",
      page: vendorDeltas[0]!.page,
      check: "html-structural-diff",
      summary: `Scripts/iframes de terceiros divergentes em ${vendorDeltas.length} página(s) — não contados (cand em host de staging)`,
      details: `${vendorDeltas.map((v) => `${v.page}\n  ${v.lines.join("\n  ")}`).join("\n")}\n\n${STAGING_NOTE}`,
    });
  }

  for (const u of unboundedDeltas) {
    issues.push({
      id: `html-structural:counts-unbounded:${u.page}`,
      severity: "low",
      inconclusive: true,
      category: "functional",
      page: u.page,
      check: "html-structural-diff",
      summary: `Contagem de elementos não comparada em ${u.page}: a página acrescenta conteúdo ao rolar (${u.summary})`,
      details: `${UNBOUNDED_NOTE}. Element counts are not a verdict here: re-check the page with the same number of items on both sides.`,
    });
  }

  if (tagManagerDeltas.length > 0) {
    issues.push({
      id: "html-structural:tag-manager-scripts",
      severity: "low",
      inconclusive: true,
      category: "functional",
      page: tagManagerDeltas[0]!.page,
      check: "html-structural-diff",
      summary: `Scripts de vendors do tag manager ausentes em ${tagManagerDeltas.length} página(s) — descontados da contagem (tag manager ausente no candidato)`,
      details: `${tagManagerDeltas.map((v) => `${v.page}\n  ${v.lines.join("\n  ")}`).join("\n")}\n\nMesma causa de analytics-beacon:tag-manager-absent: o container não carregou no candidato, então as tags que ele injetaria não existem. Scripts inline escritos pelo container não são atribuídos e continuam na contagem.`,
    });
  }

  const hasBlocking = issues.some((i) => i.severity === "high" && !i.inconclusive);
  return {
    name: "html-structural-diff",
    status: hasBlocking ? "fail" : issues.length > 0 ? "warn" : "pass",
    severity: "high",
    durationMs: Date.now() - start,
    summary: `${issues.length} divergência(s) estrutural(is) detectada(s)`,
    issues,
    // Both inconclusive issues below are side notes on pages this check DID judge (render-strategy
    // img counts, staging vendors it already excluded from the count) — not "could not judge".
    ...unitCounts({
      unit: "page-pair",
      judged: pairs.map((p) => p.key),
      issues,
      informational: (i) =>
        i.id.startsWith("html-structural:counts-informational:") ||
        i.id.startsWith("html-structural:scripts-informational:") ||
        i.id.startsWith("html-structural:surplus-informational:") ||
        i.id === "html-structural:staging-vendors",
    }),
  };
}

const COUNTED_CONTROLS = ["links", "buttons", "inputs", "forms"] as const;

/** What a direct child of <body> is called, stable enough to find it in another page's HTML. */
const topName = (el: { attribs?: Record<string, string> }): string =>
  el.attribs?.id ? `#${el.attribs.id}` : el.attribs?.class ? `.${el.attribs.class.trim().split(/\s+/)[0]}` : "";

/**
 * The containers a side's server writes directly under <body>, over all its pages: a page recorded
 * without its server HTML is read by its siblings'. `null` = no page has it, and nothing is known.
 */
function bodyShell(pages: PageCapture[]): Set<string> | null {
  const served = pages.filter((p) => p.serverHtml);
  if (served.length === 0) return null;
  const names = new Set<string>();
  for (const p of served)
    for (const el of loadHtml(p.serverHtml ?? "")("body").children().toArray()) names.add(topName(el));
  return names;
}

/**
 * The page without the containers a script appended to <body> after the server answered: that is
 * where vendors put their widgets, while the site renders inside the root its server sent (an empty
 * root of a client-rendered site is in the server HTML too, so it stays counted). A container with
 * no id and no class cannot be named, so it stays as well: unknown is not evidence.
 */
function withoutInjected(html: string, shell: Set<string> | null): { html: string; names: string[] } {
  if (!shell) return { html, names: [] };
  const $ = loadHtml(html);
  const names: string[] = [];
  for (const el of $("body").children().toArray()) {
    const name = topName(el);
    if (!name || shell.has(name) || $(el).find("a[href],button,input,form").length === 0) continue;
    names.push(name);
    $(el).remove();
  }
  return names.length ? { html: $.html(), names } : { html, names };
}

const WHICH_LINKS = 10;

/**
 * The count says `links: 216→190`; a fixer needs to know WHICH ones. Multiset diff of the
 * normalised hrefs (own host, hash, trailing slash and tracking params removed), first
 * 10 each way, so the report already answers it without a second tool (`parity probe
 * --links` gives the full list, scoped).
 */
function whichLinks(
  prod: { html?: string; finalUrl?: string; url: string },
  cand: { html?: string; finalUrl?: string; url: string },
): string {
  const ownHosts = hostsOf(prod.finalUrl || prod.url, cand.finalUrl || cand.url);
  const d = multisetDiff(
    linkInventory(prod.html ?? "", { ownHosts }).items,
    linkInventory(cand.html ?? "", { ownHosts }).items,
  );
  const fmt = (xs: typeof d.missingOnCand) =>
    xs
      .slice(0, WHICH_LINKS)
      .map((x) => x.item)
      .join(", ") + (xs.length > WHICH_LINKS ? `, … +${xs.length - WHICH_LINKS} more` : "");
  const lines = [
    d.missingOnCand.length ? `links only on prod (${d.missingOnCand.length}): ${fmt(d.missingOnCand)}` : "",
    d.extraOnCand.length ? `links only on cand (${d.extraOnCand.length}): ${fmt(d.extraOnCand)}` : "",
  ].filter(Boolean);
  return lines.join("\n");
}

const CONTROLS: Record<string, string> = { inputs: "input", buttons: "button", forms: "form" };
const WHICH_CONTROLS = 10;

interface Control {
  type: string;
  /** What a person or a screen reader calls it; "" when nothing names it. */
  label: string;
  ids: string[];
  desc: string;
}

/**
 * `buttons: 20→10` is a card nobody can work on: name the controls one side has and the other does
 * not. Each is paired once, by what it is called, then by `name`/`id`, then (nothing names either)
 * by type. One that was renamed is on both lists, so the lists can be longer than the delta.
 */
function whichControls(prodHtml: string, candHtml: string, counts: string[]): string {
  const lines: string[] = [];
  for (const count of counts) {
    const tag = CONTROLS[count];
    if (!tag) continue;
    const prod = listControls(prodHtml, tag);
    const cand = listControls(candHtml, tag);
    for (const same of [
      (a: Control, b: Control) => a.label !== "" && a.label.toLowerCase() === b.label.toLowerCase(),
      (a: Control, b: Control) => a.ids.some((id) => b.ids.includes(id)),
      (a: Control, b: Control) => !a.label && !b.label && a.type === b.type,
    ]) {
      for (const p of [...prod]) {
        const i = cand.findIndex((c) => same(p, c));
        if (i < 0) continue;
        cand.splice(i, 1);
        prod.splice(prod.indexOf(p), 1);
      }
    }
    for (const [side, left] of [
      ["prod", prod],
      ["cand", cand],
    ] as const) {
      if (left.length === 0) continue;
      const times = new Map<string, number>();
      for (const c of left) times.set(c.desc, (times.get(c.desc) ?? 0) + 1);
      const shown = [...times].slice(0, WHICH_CONTROLS);
      const more = times.size - shown.length;
      lines.push(
        `${count} only on ${side} (${left.length}): ${shown.map(([d, n]) => (n > 1 ? `${d} ×${n}` : d)).join("; ")}${more > 0 ? `; … +${more} more` : ""}`,
      );
    }
  }
  return lines.join("\n");
}

function listControls(html: string, tag: string): Control[] {
  const $ = loadHtml(html);
  const clean = (s: string | undefined) => (s ?? "").replace(/\s+/g, " ").trim().slice(0, 60);
  return $(tag)
    .toArray()
    .map((el) => {
      const e = $(el);
      const type = clean(e.attr("type"));
      const label =
        clean(e.attr("aria-label")) ||
        // A form's text is everything inside it, which names nothing.
        (tag === "button" ? clean(e.text()) : "") ||
        clean(e.attr("placeholder")) ||
        clean(e.attr("title")) ||
        (/^(submit|button|reset)$/i.test(type) ? clean(e.attr("value")) : "") ||
        clean(e.find("img[alt]").attr("alt"));
      const ids = [clean(e.attr("name")), clean(e.attr("id"))].filter(Boolean);
      const box = e
        .parents("[id],[aria-label],[data-section],form,dialog,header,footer,nav,main")
        .first();
      const boxName =
        clean(box.attr("data-section")) || clean(box.attr("aria-label")) || clean(box.attr("id"));
      const where = box.length ? ` in <${box.prop("tagName")?.toLowerCase()}${boxName ? ` "${boxName}"` : ""}>` : "";
      const desc = `<${tag}${type ? ` type=${type}` : ""}> ${label ? `"${label}"` : ids.length ? "" : "(no name)"}${ids.length ? ` [${ids.join(", ")}]` : ""}${where}`;
      return { type, label, ids, desc: desc.replace(/\s+/g, " ") };
    });
}

function hostDomain(url: string): string | null {
  try {
    return registrableDomain(new URL(url).hostname);
  } catch {
    return null;
  }
}

/**
 * Split a page's <script>/<iframe> into what the site ships and what a vendor put there. Inline and
 * `data:` scripts are the site's own (framework state, deco runtime). A src-less iframe is the
 * opposite: sites render iframes with a src, vendors (pixels, consent, ads) inject blank ones to
 * sandbox themselves — so it goes to the vendor bucket, keyed "(sem src)".
 */
function embeds(
  html: string,
  tag: "scripts" | "iframes",
  site: Set<string | null>,
): { firstParty: number; inline: number; vendor: Map<string, number> } {
  const $ = loadHtml(html);
  let firstParty = 0;
  let inline = 0;
  const vendor = new Map<string, number>();
  $(tag === "scripts" ? "script" : "iframe").each((_, el) => {
    const src = ($(el).attr("src") ?? "").trim();
    let origin: string | null;
    if (!src || src === "about:blank") origin = tag === "scripts" ? null : "(sem src)";
    else if (/^(data|blob|javascript):/i.test(src) || !/^(https?:)?\/\//i.test(src)) origin = null;
    else {
      const d = hostDomain(src.startsWith("//") ? `https:${src}` : src);
      origin = d && !site.has(d) ? d : null;
    }
    if (origin == null) {
      firstParty++;
      if (tag === "scripts" && !src) inline++;
    } else vendor.set(origin, (vendor.get(origin) ?? 0) + 1);
  });
  return { firstParty, inline, vendor };
}

/** `checkout.trinio.co ×1→0, criteo.com ×2→1` — only the origins whose counts differ. */
function originDelta(prod: Map<string, number>, cand: Map<string, number>): string | null {
  const parts: string[] = [];
  for (const origin of new Set([...prod.keys(), ...cand.keys()])) {
    const p = prod.get(origin) ?? 0;
    const c = cand.get(origin) ?? 0;
    if (p !== c) parts.push(`${origin} ×${p}→${c}`);
  }
  return parts.length > 0 ? parts.join(", ") : null;
}
