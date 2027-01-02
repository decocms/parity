import { decisionNaming } from "../diff/decision-match.ts";
import { diffInventory, emptyReason, readInventory } from "../diff/page-inventory.ts";
import { type ProductsDiffer, productsDiffer } from "../diff/product-identity.ts";
import { type SectionRead, alignSections, couldBe, readSections } from "../diff/section-align.ts";
import {
  DIFF_KINDS,
  type OneSided,
  PRODUCT_VALUES_RULE,
  type RuleCounts,
  SERVER_HTML_RULES,
  type ServerDoc,
  type ServerHtmlRule,
  type Unsettled,
  diffServerHtml,
  onlyOnServerOf,
  readServerHtml,
} from "../diff/server-html.ts";
import type { CheckResult, ExpectedDivergence, Issue } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { unitCounts } from "./lib/counts.ts";
import { asDevServerInconclusive, isCandDevServer } from "./lib/dev-server.ts";
import { type PagePair, pairCaptures } from "./lib/pairing.ts";
import { isPdpPage } from "./lib/product-evidence.ts";
import { TOLERANCES } from "./tolerances.ts";

const T = TOLERANCES.serverHtml;
const NAME = "server-html-parity";
const DIFFERS = "server-html:differs:";
const MOVED = /^server-html:(prod|cand)-only:/;
const UNSETTLED = "server-html:sections-unsettled:";
const STRUCTURE = "server-html:structure:";
/** Could not tell which section is which: the page is not judged by structure, and that is never a pass. */
const UNTOLD = /^server-html:sections-(unaligned|unmatched):/;
/** Sections named in one finding: a large page can have dozens. */
const NAMED = 10;

/**
 * Did both servers send the same HTML (#999 d)? Compared from the navigation responses' own bytes
 * (`PageCapture.serverHtml`), not from the rendered DOM.
 *
 * WHY not in `html-structural-diff`: that one counts tags in the page AFTER its JavaScript ran, with exclusions
 * for what vendors inject there, and runs behind the rendered snapshot's guard. A section that moved from the
 * server to the browser is invisible to it by construction, and nothing of its counting applies here.
 *
 * What costs score is only WHERE a section renders, and only with `ctx.keepRendering` (a migration whose contract
 * keeps the source's rendering): a section that one side sends and the other renders later is `high` when cand lost
 * it from the server, `medium` when cand moved it there. In a plain run nobody asked for that: a note.
 *
 * A section partly sent, or made mostly of links the menu has too, is neither: one `sections-unsettled` finding per
 * page names them, inconclusive, and the page does not count as judged. A note in a plain run.
 *
 * Every other difference is a note always, with its counts, examples and `samePct`. Two frameworks never send the
 * same nodes, so as a finding it would sit on every page of a correct port and no fixer could close it.
 *
 * A note is `inconclusive` and `low` (no penalty, no say in the verdict) and does not make its page unjudged. A dev
 * server renders on the client in several frameworks: there a moved section is not judged.
 */
export function serverHtmlParity(ctx: CheckContext): CheckResult {
  const start = Date.now();
  const { pairs } = pairCaptures(ctx.prodPages, ctx.candPages);
  const keep = ctx.keepRendering === true;
  const dev = isCandDevServer(ctx.candPages, ctx.candIsProduction);
  const issues: Issue[] = [];
  const judged: string[] = [];
  const unjudged: string[] = [];
  const pages: Array<Record<string, unknown>> = [];
  const totals: Record<"prod" | "cand", RuleCounts> = { prod: {}, cand: {} };
  const common = { category: "functional" as const, check: NAME };

  for (const pair of pairs) {
    const docs = read(pair);
    if ("why" in docs) {
      unjudged.push(pair.key);
      issues.push({
        ...common,
        id: `server-html:not-compared:${pair.key}`,
        severity: "low",
        inconclusive: true,
        page: pair.key,
        summary: `${pair.key}: the servers' HTML was not compared (${docs.why})`,
        details: "Nothing was compared for this page, which is not the same as no difference.",
      });
      continue;
    }
    judged.push(pair.key);
    const { prod, cand } = docs;
    for (const [side, doc] of [
      ["prod", prod],
      ["cand", cand],
    ] as const)
      for (const [rule, n] of Object.entries(doc.rules) as Array<[ServerHtmlRule, number]>)
        totals[side][rule] = (totals[side][rule] ?? 0) + n;

    const found: Issue[] = [];
    const t = {
      absent: T.absentShare.value,
      present: T.presentShare.value,
      min: T.minContent.value,
      sent: T.sentShare.value,
    };
    const section = (s: OneSided, on: "prod" | "cand", severity: Issue["severity"]) => {
      const other = on === "prod" ? "cand" : "prod";
      const n = found.filter((i) => i.id.startsWith(`server-html:${on}-only:${s.name}`)).length;
      found.push({
        ...common,
        id: `server-html:${on}-only:${s.name}${n ? `#${n + 1}` : ""}:${pair.key}`,
        severity,
        page: pair.key,
        summary: `${s.name} is in ${on}'s server HTML and only arrives later on ${other}`,
        details: `[${pair.viewport}] ${pair[other].url}: of the ${s.total} texts and links ${on}'s server sends for it, ${s.inServerHtml} are in ${other}'s server HTML and ${s.inRenderedPage} in ${other}'s page once it ran${s.shared ? ` (${s.shared} more were not counted: ${other} has them in another place too)` : ""}. Not sent, for example: ${s.missing
          .slice(0, 5)
          .map((x) => JSON.stringify(x.slice(0, 80)))
          .join(", ")}.`,
      });
    };
    // Without the rendered page, "later" cannot be told from "never": the sections are not judged.
    const rendered = (side: "prod" | "cand") =>
      readServerHtml(pair[side].html ?? "", pair[side].finalUrl, hostsOf(pair));
    const canTell = Boolean(pair.prod.html && pair.cand.html);
    if (keep && !canTell)
      issues.push({
        ...common,
        id: `server-html:sections-not-judged:${pair.key}`,
        severity: "low",
        inconclusive: true,
        page: pair.key,
        summary: `${pair.key}: no rendered page on a side, so where its sections render was not judged`,
      });
    const unsettled: string[] = [];
    const unsure = (s: Unsettled, on: "prod" | "cand") =>
      unsettled.push(
        `- ${s.name} (${s.later} of ${s.total} texts and links in ${on}'s server HTML arrive later on ${on === "prod" ? "cand" : "prod"})`,
      );
    if (canTell) {
      const onProd = onlyOnServerOf(prod, cand, rendered("cand"), t);
      const onCand = onlyOnServerOf(cand, prod, rendered("prod"), t);
      for (const s of onProd.moved) section(s, "prod", "high");
      for (const s of onCand.moved) section(s, "cand", "medium");
      for (const s of onProd.unsettled) unsure(s, "prod");
      for (const s of onCand.unsettled) unsure(s, "cand");
    }
    if (unsettled.length)
      issues.push({
        ...common,
        id: `${UNSETTLED}${pair.key}`,
        severity: "low",
        inconclusive: true,
        page: pair.key,
        summary: `${pair.key}: where ${unsettled.length} section(s) render was not settled: one server sends them, the other sends a part and the rest arrives later`,
        details: [
          `[${pair.viewport}] Look at them by hand, in the two servers' HTML:`,
          ...unsettled.slice(0, NAMED),
          ...(unsettled.length > NAMED ? [`- and ${unsettled.length - NAMED} more`] : []),
        ].join("\n"),
      });

    const path = pair.key.split("::")[0] ?? pair.key;
    const products = productsDiffer(
      path,
      pair.prod.html || pair.prod.serverHtml,
      pair.cand.html || pair.cand.serverHtml,
      ctx.differentProduct,
    );
    // Two products: their texts, links and images are not differences, so the page's HTML is compared without them.
    const masked = products ? read(pair, { structureOnly: true }) : null;
    const diff =
      masked && !("why" in masked)
        ? diffServerHtml(masked.prod, masked.cand)
        : diffServerHtml(prod, cand);
    const differing = DIFF_KINDS.reduce((n, k) => n + diff.counts[k], 0);
    const kinds = DIFF_KINDS.filter((k) => diff.counts[k]);
    for (const i of found) {
      if (!keep)
        issues.push({
          ...i,
          severity: "low",
          inconclusive: true,
          details: `For information: no migration contract asks for the source's rendering here.\n\n${i.details}`,
        });
      else issues.push(dev ? asDevServerInconclusive(i) : i);
    }
    if (diff.unaligned || differing)
      issues.push({
        ...common,
        id: `${DIFFERS}${pair.key}`,
        severity: "low",
        inconclusive: true,
        page: pair.key,
        summary: diff.unaligned
          ? `${pair.key}: at most ${diff.samePct}% of prod's server HTML is the same on cand; the two are too different to be lined up (${prod.tokens.length} and ${cand.tokens.length} nodes)`
          : `${pair.key}: ${diff.samePct}% of prod's server HTML is the same on cand; ${differing} difference(s) (${kinds.map((k) => `${diff.counts[k]} ${k}`).join(", ")})`,
        details: [
          "For information: it costs no score.",
          ...kinds.map(
            (k) => `${k} (${diff.counts[k]}):\n${diff.examples[k].map((x) => `- ${x}`).join("\n")}`,
          ),
          `Left out by rule (prod / cand):\n${ruleLines({ prod: prod.rules, cand: cand.rules }).join("\n")}${masked && !("why" in masked) ? `\n- product-values: ${masked.prod.masked ?? 0} / ${masked.cand.masked ?? 0}. ${PRODUCT_VALUES_RULE}` : ""}`,
        ].join("\n\n"),
      });
    // Across two stacks, or two products, the token diff above judges nothing: the sections are lined up by meaning.
    // Both marked, each by its own platform: a page that marks nothing is read as it always was, by its tokens.
    const across =
      platformOf(prod) !== "none" &&
      platformOf(cand) !== "none" &&
      platformOf(prod) !== platformOf(cand);
    const structure =
      across || products
        ? structureOf(
            pair,
            products,
            canTell ? { prod: rendered("prod"), cand: rendered("cand") } : null,
            {
              decisions: ctx.decisions ?? [],
              platforms: { prod: platformOf(prod), cand: platformOf(cand) },
            },
          )
        : null;
    if (structure) issues.push(...structure.issues);
    pages.push({
      page: pair.key,
      samePct: diff.samePct,
      nodes: { prod: prod.tokens.length, cand: cand.tokens.length },
      sections: {
        ...{ prod: prod.sections.length, cand: cand.sections.length },
        ...{ judged: canTell && !unsettled.length, unsettled: unsettled.length },
      },
      ...(diff.unaligned ? { unaligned: true } : { differences: diff.counts }),
      ...(structure ? { structure: structure.data } : {}),
    });
  }

  const live = issues.filter((i) => !i.inconclusive);
  const compared = judged.length;
  const moved = issues.filter((i) => MOVED.test(i.id)).length;
  const unsure = issues.filter((i) => i.id.startsWith(UNSETTLED)).length;
  const differ = issues.filter((i) => i.id.startsWith(DIFFERS)).length;
  const byStructure = pages.filter((p) => p.structure).length;
  const informational = (i: Issue) =>
    i.id.startsWith(DIFFERS) ||
    i.id.startsWith(STRUCTURE) ||
    (!keep && (MOVED.test(i.id) || i.id.startsWith(UNSETTLED)));
  // With the contract, a page nobody could judge must not read as one that is right. Nor, contract or not, a page
  // whose sections could not be lined up: that was the comparison this check was asked to make of it.
  const open = issues.some(
    (i) => i.inconclusive && !informational(i) && (keep || UNTOLD.test(i.id)),
  );
  return {
    name: NAME,
    status: live.some((i) => i.severity === "high")
      ? "fail"
      : compared === 0
        ? "skipped"
        : live.length || open
          ? "warn"
          : "pass",
    severity: "high",
    durationMs: Date.now() - start,
    summary:
      compared === 0
        ? `nothing compared: ${pairs.length ? `no server HTML on a side of ${pairs.length} page pair(s)` : "no prod x cand page pairs"}`
        : `${compared} page pair(s) compared: ${moved} section(s) on the server on one side only${keep ? "" : " (for information)"}${unsure ? `, ${unsure} page(s) with sections not settled` : ""}, ${differ} page(s) whose HTML differs otherwise (for information)${byStructure ? `, ${byStructure} page(s) lined up by structure (two stacks or two products)` : ""}${unjudged.length ? `, ${unjudged.length} not compared` : ""}`,
    issues,
    // Units nobody asked to have judged: counted as a gap, they would take the verdict of a plain run with them.
    ...(keep || compared
      ? unitCounts({ unit: "page-pair", judged, unjudged, issues, informational })
      : {}),
    data: {
      compared,
      notCompared: unjudged.length,
      keepRendering: keep,
      rules: (Object.keys(SERVER_HTML_RULES) as ServerHtmlRule[]).map((id) => ({
        id,
        what: SERVER_HTML_RULES[id],
        prod: totals.prod[id] ?? 0,
        cand: totals.cand[id] ?? 0,
      })),
      pages,
    },
  };
}

const hostsOf = (p: PagePair) =>
  [p.prod.finalUrl, p.cand.finalUrl].flatMap((u) => (URL.canParse(u) ? [new URL(u).host] : []));

function read(
  pair: PagePair,
  o: { structureOnly?: boolean } = {},
): { prod: ServerDoc; cand: ServerDoc } | { why: string } {
  const docs = (["prod", "cand"] as const).map((side) =>
    pair[side].serverHtml
      ? readServerHtml(pair[side].serverHtml, pair[side].finalUrl, hostsOf(pair), o)
      : null,
  );
  const [prod, cand] = docs;
  if (prod?.tokens.length && cand?.tokens.length) return { prod, cand };
  const none = (["prod", "cand"] as const).filter((_, i) => !docs[i]?.tokens.length);
  return { why: `no server HTML on ${none.join(" and ")}` };
}

const ruleLines = (by: Record<"prod" | "cand", RuleCounts>) =>
  (Object.keys(SERVER_HTML_RULES) as ServerHtmlRule[]).map(
    (r) => `- ${r}: ${by.prod[r] ?? 0} / ${by.cand[r] ?? 0}. ${SERVER_HTML_RULES[r]}`,
  );

/** The platform whose markup split the page; a page no platform marks has none, and two of those are one stack. */
const platformOf = (doc: ServerDoc) =>
  doc.sections.find((s) => s.by && s.by !== "landmark" && s.by !== "block")?.by ?? "none";

/** A section of fewer elements is a spacer or an empty slot: missing, it is nothing a reader lost. */
const MIN_SECTION = 3;
/** A part a product page cannot lose, whatever product it shows. The rest are worth a look, not a failed page. */
const CORE_PART = new Set(["h1", "price", "gallery", "buy-missing", "variant-missing"]);

/**
 * The page by what it is made of (#1067): which section of prod's page is which of cand's, lined up by meaning on the
 * rendered pages (a section cand renders later is not missing from it). What it judges:
 *
 * - a prod section nothing on cand can be, of some size: `section-missing`, medium. Decided out in the plan, it is
 *   still filed, and the score accepts it by the plan's rule; this check leaves it out of the page's figure and lists
 *   it, with the decision, beside both figures, so leaving it out never raises a number unseen;
 * - sections paired out of order: `sections-reordered`, once per page, medium;
 * - with two products, a product page's parts (title, gallery, price, installments, variants, buy button…) that prod
 *   has and cand lacks, read without their values (`diffInventory`): `part-missing`, high for the core ones.
 *
 * What it cannot tell is said, never passed: too little paired (`sections-unaligned`), or a prod section that one of
 * cand's leftovers could be (`sections-unmatched`), each with what was found on each side.
 */
function structureOf(
  pair: PagePair,
  products: ProductsDiffer | null,
  docs: { prod: ServerDoc; cand: ServerDoc } | null,
  o: { decisions: readonly ExpectedDivergence[]; platforms: { prod: string; cand: string } },
): { issues: Issue[]; data: Record<string, unknown> } {
  const common = { category: "functional" as const, check: NAME, page: pair.key };
  const differ = products
    ? `structure only: products differ (${products.by === "declared" ? "declared" : `${products.by}: prod ${JSON.stringify(products.prod)}, cand ${JSON.stringify(products.cand)}`})`
    : "";
  const base = {
    platforms: o.platforms,
    ...(products ? { products: { differ: true, by: products.by } } : {}),
  };
  if (!docs)
    return {
      issues: [
        {
          ...common,
          id: `server-html:sections-unaligned:${pair.key}`,
          severity: "low",
          inconclusive: true,
          summary: `${pair.key}: the sections were not lined up: no rendered page on a side`,
          details: `Prod's page is split by ${o.platforms.prod}, cand's by ${o.platforms.cand}${differ ? `; ${differ}` : ""}. Nothing was compared by structure, which is not the same as no difference.`,
        },
      ],
      data: { ...base, compared: false },
    };
  const P = readSections(docs.prod);
  const C = readSections(docs.cand);
  const a = alignSections(P, C);
  const list = (xs: SectionRead[]) => xs.map((s) => s.name).join(", ") || "none";
  const decided = P.map((s, i) =>
    decisionNaming([s.name, docs.prod.sections[i]?.heading ?? ""], o.decisions),
  );
  const issues: Issue[] = [];

  if (a.unaligned) {
    issues.push({
      ...common,
      id: `server-html:sections-unaligned:${pair.key}`,
      severity: "low",
      inconclusive: true,
      summary: `${pair.key}: the two pages' sections could not be lined up (${P.length} on prod, ${C.length} on cand)`,
      details: `[${pair.viewport}] Too few of prod's sections have a counterpart by name, heading, landmark or content to tell which is which, so no section was judged missing or moved.${differ ? ` ${differ}.` : ""}\nprod (${o.platforms.prod}): ${list(P)}\ncand (${o.platforms.cand}): ${list(C)}`,
    });
    return {
      issues,
      data: { ...base, unaligned: true, sections: { prod: P.length, cand: C.length } },
    };
  }

  const left = a.candOnly.map((j) => C[j] as SectionRead);
  const missing: number[] = [];
  const unmatched: number[] = [];
  for (const i of a.prodOnly) {
    const s = P[i] as SectionRead;
    if (s.size < MIN_SECTION) continue;
    (left.some((c) => couldBe(s, c)) ? unmatched : missing).push(i);
  }
  const ids = new Map<string, number>();
  for (const i of missing) {
    const s = P[i] as SectionRead;
    const d = decided[i];
    const n = (ids.get(s.name) ?? 0) + 1;
    ids.set(s.name, n);
    issues.push({
      ...common,
      id: `server-html:section-missing:${s.name}${n > 1 ? `#${n}` : ""}:${pair.key}`,
      severity: "medium",
      // The heading too: a plan row may name the section as a reader does, and the score accepts by the summary.
      summary: `${s.name}${s.heading ? ` (${JSON.stringify(s.heading)})` : ""} is on prod's page and nothing on cand's is it`,
      details: `[${pair.viewport}] ${pair.cand.url}: prod's section ${JSON.stringify(s.name)}${s.heading ? ` (heading ${JSON.stringify(s.heading)})` : ""}, made of ${[...s.parts].join(", ") || "no named part"}, has no counterpart on cand by name, heading, landmark, content or place, and nothing left over on cand is made like it.${d ? `\nLeft out by decision: ${d.note}.` : ""}${differ ? `\n${differ}.` : ""}`,
    });
  }
  if (unmatched.length)
    issues.push({
      ...common,
      id: `server-html:sections-unmatched:${pair.key}`,
      severity: "low",
      inconclusive: true,
      summary: `${pair.key}: ${unmatched.length} prod section(s) not lined up; cand has sections left over that could be them`,
      details: `[${pair.viewport}] Look at them by hand:\nprod: ${unmatched.map((i) => P[i]?.name).join(", ")}\ncand, left over: ${list(left)}`,
    });
  if (a.moved.length) {
    const pairOf = new Map(a.pairs.map((p) => [p.prod, p.cand]));
    const order = (side: "prod" | "cand") =>
      a.pairs
        .filter((p) => p.by !== "position")
        .sort((x, y) => (side === "prod" ? x.prod - y.prod : x.cand - y.cand))
        .map((p) => P[p.prod]?.name)
        .join(" → ");
    issues.push({
      ...common,
      id: `server-html:sections-reordered:${pair.key}`,
      severity: "medium",
      summary: `${pair.key}: ${a.moved.length} section(s) in another order on cand: ${a.moved.map((i) => P[i]?.name).join(", ")}`,
      details: `[${pair.viewport}] Sections paired by meaning, by prod's names:\nprod: ${order("prod")}\ncand: ${order("cand")}\nMoved: ${a.moved.map((i) => `${P[i]?.name} (cand's ${C[pairOf.get(i) as number]?.name})`).join(", ")}`,
    });
  }

  // Two products: what each product page is made of, without what it says. A missing price or gallery is a defect
  // whatever the product; another price or another photo is not.
  const parts: string[] = [];
  if (products && isPdpPage({ url: pair.prod.url, html: pair.prod.html })) {
    const hosts = hostsOf(pair);
    const pi = readInventory(pair.prod.html ?? "", "pdp", hosts);
    const ci = readInventory(pair.cand.html ?? "", "pdp", hosts);
    if (!emptyReason(pi))
      for (const f of diffInventory(pi, ci)) {
        parts.push(f.code);
        issues.push({
          ...common,
          id: `server-html:part-missing:${f.code}:${pair.key}`,
          severity: CORE_PART.has(f.code) ? "high" : "medium",
          summary: `${pair.key}: ${f.message}`,
          details: `[${pair.viewport}] ${differ}: the product's values are not compared, but that a ${f.code} of the same kind is there is.`,
        });
      }
  }

  const counted = P.map((s, i) => i).filter((i) => (P[i] as SectionRead).size >= MIN_SECTION);
  const paired = new Set(a.pairs.map((p) => p.prod));
  const pct = (xs: number[]) =>
    xs.length ? Math.floor((100 * xs.filter((i) => paired.has(i)).length) / xs.length) : 0;
  const leftOut = counted.filter((i) => decided[i]);
  const kept = counted.filter((i) => !decided[i]);
  const figure = { pct: pct(kept), ...(leftOut.length ? { pctWithLeftOut: pct(counted) } : {}) };
  const by = (k: string) => a.pairs.filter((p) => p.by === k).length;
  issues.push({
    ...common,
    id: `${STRUCTURE}${pair.key}`,
    severity: "low",
    inconclusive: true,
    summary: `${pair.key}: ${figure.pct}% of prod's sections found on cand by structure${leftOut.length ? ` (${figure.pctWithLeftOut}% with the ${leftOut.length} left out by decision)` : ""}${differ ? `; ${differ}` : ""}`,
    details: [
      `For information. Prod's page split by ${o.platforms.prod} into ${P.length} section(s), cand's by ${o.platforms.cand} into ${C.length}; paired by name ${by("name")}, heading ${by("heading")}, landmark ${by("landmark")}, content ${by("content")}, place ${by("position")}.`,
      a.pairs.map((p) => `- ${P[p.prod]?.name} → ${C[p.cand]?.name} (${p.by})`).join("\n"),
      ...(leftOut.length
        ? [
            `Left out of the figure by decision (still filed, and accepted by the score from the same plan rows):\n${leftOut.map((i) => `- ${P[i]?.name}: ${decided[i]?.note}`).join("\n")}`,
          ]
        : []),
      ...(products
        ? [
            "Where a section renders is looked up by its content, so the product's own sections are not judged for it here.",
          ]
        : []),
    ].join("\n\n"),
  });
  return {
    issues,
    data: {
      ...base,
      sections: { prod: P.length, cand: C.length, paired: a.pairs.length, moved: a.moved.length },
      ...figure,
      missing: missing.map((i) => P[i]?.name),
      ...(unmatched.length ? { unmatched: unmatched.map((i) => P[i]?.name) } : {}),
      ...(parts.length ? { partsMissing: parts } : {}),
      ...(leftOut.length
        ? { leftOut: leftOut.map((i) => ({ section: P[i]?.name, decision: decided[i]?.note })) }
        : {}),
    },
  };
}
