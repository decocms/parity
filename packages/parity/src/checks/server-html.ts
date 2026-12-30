import {
  DIFF_KINDS,
  type OneSided,
  type RuleCounts,
  SERVER_HTML_RULES,
  type ServerDoc,
  type ServerHtmlRule,
  type Unsettled,
  diffServerHtml,
  onlyOnServerOf,
  readServerHtml,
} from "../diff/server-html.ts";
import type { CheckResult, Issue } from "../types/schema.ts";
import type { CheckContext } from "./index.ts";
import { unitCounts } from "./lib/counts.ts";
import { asDevServerInconclusive, isCandDevServer } from "./lib/dev-server.ts";
import { type PagePair, pairCaptures } from "./lib/pairing.ts";
import { TOLERANCES } from "./tolerances.ts";

const T = TOLERANCES.serverHtml;
const NAME = "server-html-parity";
const DIFFERS = "server-html:differs:";
const MOVED = /^server-html:(prod|cand)-only:/;
const UNSETTLED = "server-html:sections-unsettled:";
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

    const diff = diffServerHtml(prod, cand);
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
          `Left out by rule (prod / cand):\n${ruleLines({ prod: prod.rules, cand: cand.rules }).join("\n")}`,
        ].join("\n\n"),
      });
    pages.push({
      page: pair.key,
      samePct: diff.samePct,
      nodes: { prod: prod.tokens.length, cand: cand.tokens.length },
      sections: {
        ...{ prod: prod.sections.length, cand: cand.sections.length },
        ...{ judged: canTell && !unsettled.length, unsettled: unsettled.length },
      },
      ...(diff.unaligned ? { unaligned: true } : { differences: diff.counts }),
    });
  }

  const live = issues.filter((i) => !i.inconclusive);
  const compared = judged.length;
  const moved = issues.filter((i) => MOVED.test(i.id)).length;
  const unsure = issues.filter((i) => i.id.startsWith(UNSETTLED)).length;
  const differ = issues.filter((i) => i.id.startsWith(DIFFERS)).length;
  const informational = (i: Issue) =>
    i.id.startsWith(DIFFERS) || (!keep && (MOVED.test(i.id) || i.id.startsWith(UNSETTLED)));
  // With the contract, a page nobody could judge must not read as one that is right.
  const open = keep && issues.some((i) => i.inconclusive && !informational(i));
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
        : `${compared} page pair(s) compared: ${moved} section(s) on the server on one side only${keep ? "" : " (for information)"}${unsure ? `, ${unsure} page(s) with sections not settled` : ""}, ${differ} page(s) whose HTML differs otherwise (for information)${unjudged.length ? `, ${unjudged.length} not compared` : ""}`,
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

function read(pair: PagePair): { prod: ServerDoc; cand: ServerDoc } | { why: string } {
  const docs = (["prod", "cand"] as const).map((side) =>
    pair[side].serverHtml
      ? readServerHtml(pair[side].serverHtml, pair[side].finalUrl, hostsOf(pair))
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
