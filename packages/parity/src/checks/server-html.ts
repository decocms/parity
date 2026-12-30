import {
  DIFF_KINDS,
  type OneSided,
  type RuleCounts,
  SERVER_HTML_RULES,
  type ServerDoc,
  type ServerHtmlRule,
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

/**
 * Did both servers send the same HTML (#999 d)? Compared from the navigation responses' own bytes
 * (`PageCapture.serverHtml`), not from the rendered DOM.
 *
 * WHY not in `html-structural-diff`: that one counts tags in the page AFTER its JavaScript ran, with exclusions
 * for what vendors inject there, and runs behind the rendered snapshot's guard. A section that moved from the
 * server to the browser is invisible to it by construction, and nothing of its counting applies here.
 *
 * It judges only what the migration asked for. With `ctx.keepRendering` (a migration whose contract keeps the
 * source's rendering) a section that one side sends and the other renders later is a finding: `high` when cand
 * lost it from the server, `medium` when cand moved it there. Every other difference is one finding per page.
 * Without it nobody said the two should be equal: the same facts are reported as inconclusive notes, which carry
 * no penalty and never fail a run.
 *
 * Limits: a product that sold out between the two requests is still a difference in its card, which is why a small
 * share of the page is `low`. A dev server renders on the client in several frameworks: everything is inconclusive.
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
        details: `[${pair.viewport}] ${pair[other].url}: of the ${s.total} texts and links ${on}'s server sends for it, ${s.inServerHtml} are in ${other}'s server HTML and ${s.inRenderedPage} in ${other}'s page once it ran. Not sent, for example: ${s.missing
          .slice(0, 5)
          .map((x) => JSON.stringify(x.slice(0, 80)))
          .join(", ")}.`,
      });
    };
    // Without the rendered page, "later" cannot be told from "never": the sections are not judged.
    const rendered = (side: "prod" | "cand") =>
      readServerHtml(pair[side].html ?? "", pair[side].finalUrl, hostsOf(pair));
    const canTell = Boolean(pair.prod.html && pair.cand.html);
    if (canTell) {
      for (const s of onlyOnServerOf(prod, cand, rendered("cand"), t)) section(s, "prod", "high");
      for (const s of onlyOnServerOf(cand, prod, rendered("prod"), t)) section(s, "cand", "medium");
    }

    const diff = diffServerHtml(prod, cand);
    const differing = DIFF_KINDS.reduce((n, k) => n + diff.counts[k], 0);
    const kinds = DIFF_KINDS.filter((k) => diff.counts[k]);
    const small = !diff.unaligned && differing / diff.nodes <= T.smallShare.value;
    if (diff.unaligned || differing)
      found.push({
        ...common,
        id: `server-html:differs:${pair.key}`,
        severity: small ? "low" : "medium",
        page: pair.key,
        summary: diff.unaligned
          ? `${pair.key}: the servers' HTML is too different to be lined up (${prod.tokens.length} and ${cand.tokens.length} nodes)`
          : `${pair.key}: the servers' HTML differs in ${differing} place(s) of ${diff.nodes} nodes (${kinds.map((k) => `${diff.counts[k]} ${k}`).join(", ")})`,
        details: [
          ...kinds.map(
            (k) => `${k} (${diff.counts[k]}):\n${diff.examples[k].map((x) => `- ${x}`).join("\n")}`,
          ),
          `Left out by rule (prod / cand):\n${ruleLines({ prod: prod.rules, cand: cand.rules }).join("\n")}`,
        ].join("\n\n"),
      });
    for (const i of found) {
      const said = dev ? asDevServerInconclusive(i) : i;
      issues.push(
        keep
          ? said
          : {
              ...said,
              inconclusive: true,
              details: `For information: no migration contract asks for the source's rendering here.\n\n${said.details}`,
            },
      );
    }
    pages.push({
      page: pair.key,
      nodes: { prod: prod.tokens.length, cand: cand.tokens.length },
      sections: { prod: prod.sections.length, cand: cand.sections.length, judged: canTell },
      ...(diff.unaligned ? { unaligned: true } : { differences: diff.counts }),
    });
  }

  const live = issues.filter((i) => !i.inconclusive);
  const compared = judged.length;
  const moved = issues.filter((i) => /^server-html:(prod|cand)-only:/.test(i.id)).length;
  const differ = issues.filter((i) => i.id.startsWith("server-html:differs:")).length;
  return {
    name: NAME,
    status: live.some((i) => i.severity === "high")
      ? "fail"
      : compared === 0
        ? "skipped"
        : issues.length
          ? "warn"
          : "pass",
    severity: "high",
    durationMs: Date.now() - start,
    summary:
      compared === 0
        ? `nothing compared: ${pairs.length ? `no server HTML on a side of ${pairs.length} page pair(s)` : "no prod x cand page pairs"}`
        : `${compared} page pair(s) compared: ${moved} section(s) on the server on one side only, ${differ} page(s) with other differences${keep ? "" : " (for information: no contract keeps the source's rendering)"}${unjudged.length ? `, ${unjudged.length} not compared` : ""}`,
    issues,
    ...unitCounts({ unit: "page-pair", judged, unjudged, issues }),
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
