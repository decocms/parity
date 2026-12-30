/**
 * `parity sweep` findings → deco Studio task-board cards.
 *
 * One card per finding at or above `minSeverity`, plus one summary card per host-month. Cards
 * land in `triage`: a sweep REPORTS, a person (or the board's agent) decides. The dedup boundary
 * is the title (see `skills/board-task-writing`) — the board has no upsert, and without this every
 * monthly run would file the same card again.
 *
 * Recurrence is spelled out rather than silently merged: a card that already exists and is still
 * open gets its description refreshed and a `[parity]` comment naming the month; one that was
 * done/merged gets a NEW card with a "regressão" suffix, because "fixed and came back" is a
 * different piece of work from "still open". An archived card is a decision and is never re-filed.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import type { Issue } from "../types/schema.ts";
import {
  PARITY_COMMENT_PREFIX,
  type StudioConfig,
  type StudioTask,
  type ToolCaller,
  automatedColumns,
  callTool,
  listTasks,
  uploadToLibrary,
} from "./studio.ts";

const QA_PREFIX = "[QA]";
/** A body longer than this links to the report instead of carrying it (skills/board-task-writing). */
export const CARD_BODY_MAX = 1200;
/** Closed because the work was done: a finding that comes back is a regression. */
const CLOSED = new Set(["done", "merged"]);
/**
 * Closed without a fix: a person looked and decided (not applicable, as-is, won't do). Filing the
 * finding again as a "regression" re-opens a question that was answered, so it is skipped.
 */
const DECLINED = new Set(["archived"]);

/** Marker in a card body tying it to one defect on one host, so a retitled card is still found. */
const FP_MARKER = /<!--\s*parity-sweep fp=([0-9a-f]+) host=(\S+?)\s*-->/;

/**
 * Identity of a finding across sweeps: host + the defect (`defectKey`: its `rootCause`, else the
 * `issueKey` with numbers blanked) + the page.
 * Titles carry the raw numbers ("CLS 0.31" one month, "0.28" the next) and the page, so title
 * matching opened a duplicate every time a measurement moved; and with no host in the title a card
 * of another site with the same words was taken for "our" earlier card.
 */
export function issueFingerprint(issue: Issue, host: string): string {
  return createHash("sha1")
    .update(`${host}|${defectKey(issue)}|${pageOf(issue)}`)
    .digest("hex")
    .slice(0, 12);
}

function markerOf(t: StudioTask): { fp: string; host: string } | null {
  const m = FP_MARKER.exec(t.description ?? "");
  return m ? { fp: m[1]!, host: m[2]! } : null;
}
const SEVERITY_RANK: Record<Issue["severity"], number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
};

/** What the card builders need from a sweep run — a subset of the report, not the whole thing. */
export interface SweepRunInfo {
  runId: string;
  url: string;
  timestamp: string;
  reportHtml?: string;
  /** Public base URL where this run's artifacts were uploaded, so screenshot paths become links. */
  artifactsUrl?: string;
  /** Local evidence path → URL it was uploaded to (the org Library). Wins over `artifactsUrl`. */
  evidenceUrls?: Record<string, string>;
  /** Regression spec path → its source, so the card carries the test the fix must make pass. */
  specSources?: Record<string, string>;
  totals: {
    pages: number;
    issues: number;
    critical: number;
    high: number;
    medium: number;
    low: number;
  };
  crawl?: { visited: number; discovered: number; skippedByCap: number };
  /** `flow/probe` names the probes could not verify. */
  unverified?: string[];
  /** Store findings a content site does not file (`splitStoreFindings`), one line each with its reason. */
  outOfScope?: string[];
  /** What produced the findings, for the card footer. Default "parity sweep". */
  source?: string;
  trend?: {
    previousRunId: string;
    recurring: number;
    /** 0 when `incomplete`: what this sweep did not look for is not "resolved". */
    resolved: number;
    new: number;
    /** Set when this sweep did not finish (watchdog cut, a flow or probe that timed out): why. Additive. */
    incomplete?: string;
  } | null;
  flows?: {
    flow: string;
    viewport: string;
    failed: number;
    ok: number;
    skipped: number;
  }[];
}

export function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

function monthOf(iso: string): string {
  return iso.slice(0, 7);
}

/**
 * The page as a path. Checks key pages three ways — `/men::desktop`, `desktop:https://host/men`,
 * or the absolute URL — and a card title cut at 60 chars of `https://host/products/on…` names
 * no page at all, while the three spellings of one page never dedup against each other.
 */
function pageOf(i: Issue): string {
  const raw = (i.page ?? "")
    .replace(/::(mobile|desktop|tablet)$/, "")
    .replace(/^(mobile|desktop|tablet):/, "");
  if (!/^https?:\/\//.test(raw)) return raw;
  try {
    const u = new URL(raw);
    return u.pathname + u.search;
  } catch {
    return raw;
  }
}

/** `[QA] [/vestidos?page=9999] sweep-flows: PLP ?page=9999: HTTP 500` */
export function issueCardTitle(issue: Issue): string {
  const summary = issue.summary
    .replace(/^\[(mobile|desktop|tablet)\]\s*/, "")
    // The occurrence count moves every month; in the title it would turn the same 404 into a
    // new card each sweep instead of updating last month's.
    .replace(/\s*\(×\d+\)$/, "")
    .replace(/\s+/g, " ")
    .trim();
  const page = pageOf(issue);
  const head = `${QA_PREFIX} ${page ? `[${truncate(page, 60)}] ` : ""}${issue.check}: `;
  return `${head}${truncate(summary, Math.max(20, 140 - head.length))}`;
}

/**
 * Warnings about a summary that will not steer an agent or tell the owner anything ("header
 * spacing", "LCP home", a check id). Advisory only: filing is never blocked and the title, which
 * the board dedupes on, is not touched. Rubric: "Summary" in `skills/board-task-writing`.
 */
export function lintSummary(issue: Issue): string[] {
  const text = issue.summary
    .replace(/^\[(mobile|desktop|tablet)\]\s*/, "")
    .replace(/\s*\(×\d+\)$/, "")
    .trim();
  const norm = (x: string) => x.toLowerCase().replace(/[^a-z0-9]+/g, "");
  const out: string[] = [];
  if (norm(text) === norm(issue.check) || /^[a-z0-9]+(-[a-z0-9]+)+$/.test(text))
    out.push("summary is only a check id or component name: say the visible symptom");
  else if (text.split(/\s+/).filter(Boolean).length < 3)
    out.push("summary has fewer than 3 words: start with the area, say what the user sees");
  // ponytail: keyword heuristic, only for terse (<= 4 words, no value, no "area:") summaries.
  if (
    out.length === 0 &&
    text.split(/\s+/).length <= 4 &&
    !/[:\d]/.test(text) &&
    /\b(null|undefined|nan|proxy|spacing|fixed-style)\b/i.test(text)
  )
    out.push("summary is bare jargon: say what the user sees, not the internal cause");
  if (text.length > 90) out.push(`summary is ${text.length} chars: keep it to ~70`);
  return out;
}

export function issueCardBody(issue: Issue, run: SweepRunInfo): string {
  return capBody(issue, run) + specSection(issue, run);
}

/**
 * The body as filed: the text plus the fingerprint marker. Kept out of `issueCardBody` because that
 * is what the body cap is measured on, and the marker is machinery for the next sweep, not text
 * for the owner.
 *
 * The finding's id rides in a second comment (`parity-finding id=`), never inside the fingerprint
 * marker: older CLIs match that marker with `host=…-->` and would stop recognising their own cards.
 * The id is what survives a card-reviewer rewrite (the rewrite changes the summary, so the
 * fingerprint, but keeps the id); standalone readiness matches a run's finding to its card by either.
 */
export function filedCardBody(issue: Issue, run: SweepRunInfo): string {
  const host = hostOf(run.url);
  return `${issueCardBody(issue, run)}\n\n<!-- parity-sweep fp=${issueFingerprint(issue, host)} host=${host} -->\n<!-- parity-finding id=${encodeURIComponent(issue.id)} -->`;
}

function capBody(issue: Issue, run: SweepRunInfo): string {
  const lines: string[] = [
    `Severidade: ${issue.severity}${issue.recurring ? " · RECORRENTE (já estava no sweep anterior)" : ""}`,
    `Categoria: ${issue.category} · Check: ${issue.check}`,
  ];
  const pagePath = pageOf(issue);
  if (pagePath) lines.push(`Página: ${new URL(pagePath, run.url).toString()}`);
  const viewport = issue.summary.match(/^\[(mobile|desktop|tablet)\]/)?.[1];
  if (viewport) lines.push(`Viewport: ${viewport}`);
  lines.push("", "## Observado", issue.summary.replace(/^\[(mobile|desktop|tablet)\]\s*/, ""));
  if (issue.expected) lines.push("", "## Esperado", issue.expected);
  const DETAILS = "\u0000details\u0000";
  const REPRO = "\u0000repro\u0000";
  const HINT = "\u0000hint\u0000";
  if (issue.details) lines.push("", DETAILS);
  if (issue.reproduction) lines.push("", "## Como reproduzir", REPRO);
  const media = (issue.evidence ?? []).filter(
    (e) => (e.kind === "screenshot" || e.kind === "video") && e.path,
  );
  if (media.length) {
    lines.push("", "## Evidência");
    for (const m of media.slice(0, 4)) {
      const ref = evidenceRef(m.path, run);
      // A reachable screenshot renders inline; the board shows it without a click.
      if (m.kind === "screenshot" && /^https?:\/\//.test(ref))
        lines.push(`![${m.label ?? "screenshot"}](${ref})`);
      else lines.push(`- ${m.kind === "video" ? "vídeo: " : ""}${ref}`);
    }
  }
  if (issue.suggestedFix) lines.push("", "## Pista de correção", HINT);
  // The board's agent verifies whatever the card tells it to, and with nothing here it verified on
  // its dev server: a fix that was "200 locally" stayed 404 on the deployed build. The board's
  // default prompts have the implementer verify locally and the Reviewer on the preview, so the
  // card asks for a production build in both. See skills/board-task-writing/SKILL.md.
  lines.push(
    "",
    "## Como verificar",
    issue.verify ??
      `Com o build de produção (local: \`build\` + \`preview\`, não o dev server; na revisão: o preview do PR), abrir ${pagePath ? new URL(pagePath, run.url).pathname : "a mesma página"} e confirmar que o observado acima não acontece mais. Colar no card o que foi checado.`,
  );
  lines.push("", `_${run.source ?? "parity sweep"} ${run.runId} · ${run.timestamp.slice(0, 10)}_`);
  const skeleton = lines.join("\n");
  // Only these three shrink, in this order. Esperado, Evidência and Como verificar never do: the
  // first cap cut the tail and dropped exactly "Como verificar", the evidence and the hint on a
  // real card — the parts the board's agent acts on.
  const parts: [string, string][] = [
    [DETAILS, issue.details ?? ""],
    [HINT, issue.suggestedFix ?? ""],
    [REPRO, issue.reproduction ?? ""],
  ];
  const full = parts.reduce((t, [k, v]) => t.replace(k, v), skeleton);
  if (full.length <= CARD_BODY_MAX) return full;
  const more = run.reportHtml ? `…(cortado — completo em ${run.reportHtml})` : "…(cortado)";
  let room =
    CARD_BODY_MAX -
    parts.reduce((t, [k]) => (skeleton.includes(k) ? t - k.length : t), skeleton.length);
  // Give room back-to-front: reproduction first, then the hint, then details get what is left.
  const kept = new Map<string, string>();
  for (const [k, v] of [...parts].reverse()) {
    const fit =
      v.length <= room
        ? v
        : room > 80
          ? `${v.slice(0, room - more.length - 1)}\n${more}`
          : room >= more.length
            ? more
            : "";
    kept.set(k, fit);
    room = Math.max(0, room - fit.length);
  }
  return parts.reduce((t, [k]) => t.replace(k, kept.get(k) ?? ""), skeleton);
}
/**
 * The regression test, outside the body cap: it is the part the board's agent commits, and a
 * truncated test is worse than none. Every bug the sweep confirms leaves a test in the store's
 * repo, so the suite grows with each fix and the next sweep catches a regression.
 */
function specSection(issue: Issue, run: SweepRunInfo): string {
  const spec = (issue.evidence ?? []).find((e) => e.kind === "spec");
  const src = spec ? run.specSources?.[spec.path] : undefined;
  if (!spec || !src) return "";
  const name = spec.path.split("/").pop() ?? "regression.spec.ts";
  return [
    "",
    "",
    "## Teste de regressão (commitar junto com a correção)",
    `Falha hoje e deve passar depois da correção. Salvar como \`tests/qa/${name}\` e rodar com \`BASE_URL=<base> npx playwright test -c tests/qa/playwright.config.ts ${name}\` (local: build + preview; na revisão: o preview do PR).`,
    "Repositório do cliente: só `tests/qa/` (com um `playwright.config.ts` próprio que lê `BASE_URL`) e `@playwright/test` em devDependencies, se ainda não houver. Não alterar o script `test` nem o CI. O teste é só leitura e não pode levar credencial.",
    "",
    "```ts",
    src.trim().slice(0, 4000),
    "```",
  ].join("\n");
}

function evidenceRef(path: string, run: SweepRunInfo): string {
  const uploaded = run.evidenceUrls?.[path];
  if (uploaded) return uploaded;
  if (!run.artifactsUrl) return path;
  const idx = Math.max(path.indexOf("/screenshots/"), path.indexOf("/videos/"));
  const rel = idx >= 0 ? path.slice(idx + 1) : (path.split("/").pop() ?? path);
  return `${run.artifactsUrl.replace(/\/$/, "")}/${rel}`;
}

export function summaryCardTitle(run: SweepRunInfo): string {
  return `${QA_PREFIX} Sweep ${hostOf(run.url)} ${monthOf(run.timestamp)}`;
}

export function summaryCardBody(
  run: SweepRunInfo,
  filed: { title: string; ref: string; severity: Issue["severity"] }[],
  belowThreshold: number,
): string {
  const t = run.totals;
  const lines: string[] = [
    `Site: ${run.url}`,
    `Run: ${run.runId} (${run.timestamp.slice(0, 10)})`,
    "",
    "## Resultado",
    `${t.issues} achado(s): ${t.critical} critical · ${t.high} high · ${t.medium} medium · ${t.low} low`,
  ];
  if (run.crawl) {
    lines.push(
      `Crawl: ${run.crawl.visited} página(s) visitada(s) de ${run.crawl.discovered} descoberta(s)${
        run.crawl.skippedByCap ? ` (${run.crawl.skippedByCap} fora do limite)` : ""
      }`,
    );
  }
  if (run.flows?.length) {
    const failed = run.flows.filter((f) => f.failed > 0);
    lines.push(
      `Flows: ${run.flows.length} rodado(s), ${failed.length} com falha${
        failed.length
          ? ` (${failed
              .map((f) => `${f.flow}/${f.viewport}`)
              .slice(0, 6)
              .join(", ")})`
          : ""
      }`,
    );
  }
  if (run.trend) {
    lines.push(
      `Vs. sweep anterior (${run.trend.previousRunId}): ${run.trend.new} novo(s) · ${run.trend.recurring} recorrente(s) · ${run.trend.incomplete ? `resolvidos: não comparável (${run.trend.incomplete})` : `${run.trend.resolved} resolvido(s)`}`,
    );
  } else {
    lines.push("Primeiro sweep deste host — sem comparação mensal ainda.");
  }
  lines.push("", "## Cards abertos");
  if (filed.length === 0) lines.push("(nenhum achado ≥ limiar)");
  for (const f of filed.slice(0, 25))
    lines.push(`- ${f.ref} [${f.severity}] ${f.title.replace(`${QA_PREFIX} `, "")}`);
  if (filed.length > 25) lines.push(`- … +${filed.length - 25}`);
  if (belowThreshold > 0)
    lines.push("", `${belowThreshold} achado(s) abaixo do limiar ficaram só no relatório.`);
  if (run.unverified?.length) {
    lines.push(
      "",
      "## Não verificado (cobertura)",
      ...run.unverified.slice(0, 15).map((u) => `- ${u}`),
    );
    if (run.unverified.length > 15) lines.push(`- … +${run.unverified.length - 15}`);
  }
  if (run.outOfScope?.length) {
    lines.push(
      "",
      "## Fora do escopo (site de conteúdo: achados de loja não viram card)",
      ...run.outOfScope.slice(0, 15).map((u) => `- ${u}`),
    );
    if (run.outOfScope.length > 15) lines.push(`- … +${run.outOfScope.length - 15}`);
  }
  if (run.reportHtml) lines.push("", `Relatório: ${run.reportHtml}`);
  return lines.join("\n");
}

export interface FileOptions {
  /**
   * One summary card per host-month. Off for findings that are not a sweep (a migration's triage,
   * the pixel gate): those are cards on their own, and a "Sweep <host> <month>" card would lie.
   */
  summary?: boolean;
  /** Ids the card-reviewer held; any card containing one is not filed. */
  hold?: Set<string>;
  /** Uploads one evidence file and returns its URL (default: the org Library). Injected by tests. */
  upload?: (localPath: string, libraryPath: string) => Promise<string | null>;
  minSeverity?: Issue["severity"];
  repo?: string;
  dryRun?: boolean;
  allowAutomation?: boolean;
  call?: ToolCaller;
}

export interface FilePlanEntry {
  action: "create" | "update" | "regression" | "skip";
  title: string;
  /** The card body as it would be filed — what the card-reviewer agent reads in a dry run. */
  body?: string;
  issue?: Issue;
  existing?: StudioTask;
  /** Why a `skip` was skipped (an earlier decision, or the card already exists). */
  reason?: string;
  /** `lintSummary` findings; shown in the dry run and read by the card-reviewer, never filed. */
  warnings?: string[];
}

export interface FileResult {
  created: number;
  updated: number;
  regressions: number;
  skipped: number;
  summaryRef?: string;
  entries: FilePlanEntry[];
}

/**
 * One key per distinct defect: same check, same text — regardless of viewport, how many captures
 * saw it, or which page. A template-wide 404 or a missing canonical shows up on every crawled
 * page; one card per page buried the three real bugs of the first storefront-tanstack sweep under
 * seventeen copies of one. The page path and the numbers are cut out of the text so "Page peso
 * 18.9MB" on / and "17.1MB" on /men are the same finding.
 */
function issueKey(issue: Issue): string {
  const page = pageOf(issue);
  let summary = issue.summary
    .replace(/^\[(mobile|desktop|tablet)\]\s*/, "")
    .replace(/\s*\(×\d+\)$/, "");
  // picture-missing-dims writes "em desktop:https://host/…" into the text; the viewport prefix kept
  // its desktop and mobile copies apart. Before the page cut, which would eat the URL's slashes.
  summary = summary.replace(/\b(mobile|desktop|tablet):(?=https?:\/\/)/g, "");
  if (page) summary = summary.split(page).join("");
  // Only measurements are blanked, never bare integers: React #418 and #423 are different bugs.
  summary = summary
    .replace(/::(mobile|desktop|tablet)/g, "")
    .replace(/\d+(\.\d+)?\s*(MB|KB|ms|%)/gi, "#")
    .replace(/\b\d+\.\d+\b/g, "#");
  return `${issue.check}|${summary.toLowerCase().slice(0, 160)}`;
}

/**
 * The dedup key across finding sources. The measurement, the hunter, the perf and benchmark
 * passes and source-drift each name a check of their own, so one divergence seen by two of them
 * has two `issueKey`s and became two cards. A `rootCause` is the claim "these name one defect"
 * (the hunter's `route|area|control|symptom|viewport`, or a check's own cross-check key), so when
 * one is set it IS the identity; without it, the text key stays the only evidence of sameness.
 */
function defectKey(issue: Issue): string {
  return issue.rootCause ? `root:${issue.rootCause}` : issueKey(issue);
}

function isClosed(t: StudioTask): boolean {
  return CLOSED.has(t.status) || DECLINED.has(t.status);
}

/**
 * Which findings become cards. Pure, exported for the test.
 *
 * Dedup is the load-bearing part: `parity e2e` captures the home once per flow, so the same
 * hydration error shows up nine times in `allIssues` — nine cards for one bug is the fastest way
 * to make a board unread. First occurrence per `issueKey` wins (the list is severity-sorted); when
 * the same defect hit several pages, the card drops the page from its title and lists them all.
 */
export function selectIssues(
  issues: Issue[],
  minSeverity: Issue["severity"] = "medium",
  /**
   * Ids the card-reviewer held. A hold drops the whole card (the group), not the one id: removing
   * only that id let its siblings — the mobile twin, the same defect on another page — rebuild the
   * card it had just stopped, and the first review had to list 139 ids to hold 31 cards.
   */
  hold: Set<string> = new Set(),
): Issue[] {
  const max = SEVERITY_RANK[minSeverity];
  const groups = new Map<string, Issue[]>();
  for (const i of issues
    .filter((i) => !i.inconclusive && !i.accepted && SEVERITY_RANK[i.severity] <= max)
    .sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity])) {
    const k = defectKey(i);
    const g = groups.get(k);
    if (g) g.push(i);
    else groups.set(k, [i]);
  }
  return [...groups.values()]
    .filter((group) => !group.some((i) => hold.has(i.id)))
    .map((group) => {
      const first = group[0]!;
      const pages = [...new Set(group.map(pageOf).filter(Boolean))];
      if (pages.length < 2) return first;
      const list = pages.slice(0, 15).map((p) => `- ${p}`);
      if (pages.length > 15) list.push(`- … +${pages.length - 15}`);
      return {
        ...first,
        // No page and no count in the title: planCards matches last month's card by title, and
        // "14 páginas" becoming "15 páginas" would open a duplicate instead of updating it.
        page: undefined,
        details: [`Páginas afetadas (${pages.length}):`, ...list, first.details ?? ""]
          .join("\n")
          .trim(),
      };
    });
}

/** Decide create / update / regression per finding against the live board. Pure, exported for the test. */
export function planCards(
  issues: Issue[],
  existing: StudioTask[],
  run: SweepRunInfo,
): FilePlanEntry[] {
  const byTitle = new Map(existing.map((t) => [t.title, t]));
  const host = hostOf(run.url);
  // This host's cards by fingerprint; an open card wins over a closed one for the same defect.
  const byFp = new Map<string, StudioTask>();
  for (const t of existing) {
    const m = markerOf(t);
    if (!m || m.host !== host) continue;
    const prev = byFp.get(m.fp);
    if (!prev || (isClosed(prev) && !isClosed(t))) byFp.set(m.fp, t);
  }
  const month = monthOf(run.timestamp);
  const entries: FilePlanEntry[] = [];
  const planned = new Set<string>();
  for (const issue of issues) {
    const title = issueCardTitle(issue);
    const w = lintSummary(issue);
    const warnings = w.length ? { warnings: w } : {};
    // Two findings can collapse onto one title (truncation); the board must still get one card.
    if (planned.has(title)) continue;
    planned.add(title);
    // Fingerprint first. A title match is only trusted when the card is not marked as another
    // host's: unmarked cards predate the marker and keep matching by title.
    const byTitleHit = byTitle.get(title);
    const titleMark = byTitleHit ? markerOf(byTitleHit) : null;
    const found =
      byFp.get(issueFingerprint(issue, host)) ??
      (byTitleHit && (!titleMark || titleMark.host === host) ? byTitleHit : undefined);
    if (!found) {
      entries.push({ action: "create", title, issue, ...warnings });
      continue;
    }
    if (DECLINED.has(found.status)) {
      entries.push({
        action: "skip",
        title: found.title,
        issue,
        existing: found,
        reason: `card ${found.title} was archived (a decision); not re-filed`,
        ...warnings,
      });
      continue;
    }
    if (CLOSED.has(found.status)) {
      const regTitle = `${title} (regressão ${month})`;
      if (byTitle.get(regTitle))
        entries.push({
          action: "skip",
          title: regTitle,
          issue,
          existing: byTitle.get(regTitle),
          ...warnings,
        });
      else
        entries.push({
          action: "regression",
          title: regTitle,
          issue,
          existing: found,
          ...warnings,
        });
      continue;
    }
    entries.push({
      action: "update",
      title,
      issue,
      existing: found,
      ...warnings,
    });
  }
  return entries;
}

export async function fileSweepCards(
  issues: Issue[],
  runIn: SweepRunInfo,
  cfg: StudioConfig,
  opts: FileOptions = {},
): Promise<FileResult> {
  const call = opts.call ?? callTool;
  const board = await listTasks(cfg, call);
  if (!opts.allowAutomation) {
    const automated = await automatedColumns(cfg, call);
    if (automated.includes("triage")) {
      throw new Error(
        "the board starts an agent on every card that lands in `triage` — filing a sweep there would start one run per finding. Re-run with --allow-automation if that is what you want.",
      );
    }
  }
  if (opts.repo && board.repos.length && !board.repos.includes(opts.repo)) {
    throw new Error(
      `repo "${opts.repo}" is not imported into this org. Board repos: ${board.repos.join(", ")}`,
    );
  }

  const selected = selectIssues(issues, opts.minSeverity, opts.hold);
  const entries = planCards(selected, board.items, runIn);
  const withSpecs = { ...runIn, specSources: readSpecs(entries) };
  // The dry run renders the URLs the upload WOULD produce, without uploading: a card's length is
  // checked against the body cap in the dry run (the card-reviewer reads it there), and local paths
  // are ~85 chars shorter per image than the Library URLs the real filing embeds.
  const run = {
    ...withSpecs,
    evidenceUrls: opts.dryRun
      ? plannedEvidenceUrls(entries, runIn, cfg)
      : await uploadEvidence(entries, runIn, cfg, call, opts),
  };
  const result: FileResult = {
    created: 0,
    updated: 0,
    regressions: 0,
    skipped: 0,
    entries,
  };
  const filed: { title: string; ref: string; severity: Issue["severity"] }[] = [];
  const month = monthOf(run.timestamp);

  for (const e of entries) {
    if (e.action === "skip") {
      result.skipped += 1;
      continue;
    }
    const body = filedCardBody(e.issue!, run);
    e.body = body;
    if (opts.dryRun) {
      if (e.action === "create") result.created += 1;
      else if (e.action === "update") result.updated += 1;
      else result.regressions += 1;
      filed.push({
        title: e.title,
        ref: "(dry-run)",
        severity: e.issue!.severity,
      });
      continue;
    }
    if (e.action === "update") {
      await call(cfg, "TASK_BOARD_ITEM_UPDATE", {
        id: e.existing!.id,
        description: body,
      });
      await call(cfg, "TASK_BOARD_COMMENT_CREATE", {
        taskBoardItemId: e.existing!.id,
        body: `${PARITY_COMMENT_PREFIX} ainda reproduz no sweep ${month} (run ${run.runId}).`,
      });
      result.updated += 1;
      filed.push({
        title: e.title,
        ref: refOf(e.existing!),
        severity: e.issue!.severity,
      });
      continue;
    }
    const created = await call<{ item?: StudioTask }>(cfg, "TASK_BOARD_ITEM_CREATE", {
      title: e.title,
      description:
        e.action === "regression"
          ? `REGRESSÃO — card anterior ${refOf(e.existing!)} estava ${e.existing!.status}.\n\n${body}`
          : body,
      status: "triage",
      ...(opts.repo ? { repo: opts.repo } : {}),
      ...(cfg.project ? { virtualMcpId: cfg.project } : {}),
    });
    if (e.action === "regression") result.regressions += 1;
    else result.created += 1;
    filed.push({
      title: e.title,
      ref: created.item ? refOf(created.item) : "?",
      severity: e.issue!.severity,
    });
  }

  if (opts.summary === false) return result;
  // Summary card — one per host-month, upserted by title.
  const sTitle = summaryCardTitle(run);
  const belowThreshold =
    issues.filter((i) => !i.inconclusive && !i.accepted).length - selected.length;
  const sBody = summaryCardBody(run, filed, belowThreshold);
  const existingSummary = board.items.find((t) => t.title === sTitle);
  if (!opts.dryRun) {
    if (existingSummary) {
      await call(cfg, "TASK_BOARD_ITEM_UPDATE", {
        id: existingSummary.id,
        description: sBody,
      });
      result.summaryRef = refOf(existingSummary);
    } else {
      const created = await call<{ item?: StudioTask }>(cfg, "TASK_BOARD_ITEM_CREATE", {
        title: sTitle,
        description: sBody,
        status: "triage",
        ...(opts.repo ? { repo: opts.repo } : {}),
        ...(cfg.project ? { virtualMcpId: cfg.project } : {}),
      });
      result.summaryRef = created.item ? refOf(created.item) : undefined;
    }
  }
  return result;
}

/** Sources of the regression specs attached to the cards being filed. Missing files are skipped. */
function readSpecs(entries: FilePlanEntry[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (const e of entries)
    for (const ev of e.issue?.evidence ?? [])
      if (ev.kind === "spec" && existsSync(ev.path)) out[ev.path] = readFileSync(ev.path, "utf8");
  return out;
}

function evidenceLibraryPath(p: string, run: SweepRunInfo): string {
  const idx = Math.max(p.indexOf("/screenshots/"), p.indexOf("/videos/"));
  const rel = idx >= 0 ? p.slice(idx + 1) : (p.split("/").pop() ?? p);
  return `parity-sweep/${hostOf(run.url)}/${run.runId}/${rel}`;
}

function cardEvidencePaths(entries: FilePlanEntry[]): Set<string> {
  const paths = new Set<string>();
  for (const e of entries) {
    if (e.action === "skip" || !e.issue) continue;
    for (const m of (e.issue.evidence ?? [])
      .filter((x) => (x.kind === "screenshot" || x.kind === "video") && x.path)
      .slice(0, 4))
      paths.add(m.path);
  }
  return paths;
}

/** What uploadEvidence would return, without uploading. Empty when the endpoint names no org. */
function plannedEvidenceUrls(
  entries: FilePlanEntry[],
  run: SweepRunInfo,
  cfg: StudioConfig,
): Record<string, string> {
  const base = cfg.url.match(/^(https?:\/\/[^/]+\/api\/[^/]+)\/mcp(\/|$)/)?.[1];
  if (!base) return {};
  const out: Record<string, string> = {};
  for (const p of cardEvidencePaths(entries))
    if (existsSync(p))
      out[p] = `${base}/fs/org/read?path=${encodeURIComponent(evidenceLibraryPath(p, run))}`;
  return out;
}

/** The screenshots and videos the cards will show, uploaded once each. Missing files are skipped. */
async function uploadEvidence(
  entries: FilePlanEntry[],
  run: SweepRunInfo,
  cfg: StudioConfig,
  call: ToolCaller,
  opts: FileOptions,
): Promise<Record<string, string>> {
  const upload =
    opts.upload ?? ((local: string, lib: string) => uploadToLibrary(cfg, local, lib, call));
  const out: Record<string, string> = {};
  for (const p of cardEvidencePaths(entries)) {
    if (!existsSync(p)) continue;
    const url = await upload(p, evidenceLibraryPath(p, run));
    if (url) out[p] = url;
  }
  return out;
}

function refOf(t: StudioTask): string {
  return t.keySeq != null ? `#${t.keySeq}` : t.id;
}

function truncate(s: string, n: number): string {
  return s.length <= n ? s : `${s.slice(0, n - 1)}…`;
}
