/**
 * `DeckModel` — the narrow view a presentation deck needs, derived from a `Run`. Issues #289/#290.
 *
 * `report.json` is an engineering artifact: 80+ raw issues, 34 checks, per-page captures. A deck
 * page shows four tiles and eight rows. Reaching into the run from the renderer would put that
 * reduction in the template, where it is invisible and untestable, so the reduction lives here and
 * the renderer stays dumb.
 *
 * What this deliberately does NOT do is invent narrative. Section prose, the before/after mapping
 * and the "why" column are human judgment; a generator that guesses them produces a document
 * nobody trusts. The deck carries what the run measured, and leaves space for the rest.
 */

import {
  type ComponentStatus,
  type MigrationPlan,
  type VerificationVerdict,
  key as nameKey,
} from "../migrate/plan.ts";
import type { Issue, Run, RunCaveat, Severity } from "../types/schema.ts";

/**
 * A string in both locales. The deck is bilingual end to end, so a label that exists in only one
 * language is a bug the renderer refuses at build time rather than a blank cell after someone
 * flips the toggle. Issue #293.
 */
export interface I18nText {
  pt: string;
  en: string;
}

/** A term that reads the same in both languages (`critical`, `Pix`, `FAQ`). */
export function same(text: string): I18nText {
  return { pt: text, en: text };
}

export interface DeckTile {
  value: string;
  label: I18nText;
  sub: I18nText | null;
  tone: "good" | "warn" | "bad" | "neutral";
}

export interface DeckModule {
  module: string;
  /** `null` = the module measured nothing; drawn as `—`, never as a number. */
  score: number | null;
  status: string;
  tone: DeckTile["tone"];
}

export interface DeckFinding {
  severity: Severity;
  category: string;
  summary: string;
  /** Findings the run itself flagged as untrustworthy — rendered as a caveat, not a defect. */
  inconclusive: boolean;
}

export interface DeckModel {
  prodUrl: string;
  candUrl: string;
  timestamp: string;
  runId: string;
  score: number;
  status: string;
  /** Conditions limiting how far these numbers go — from `Run.caveats` (#292). */
  caveats: RunCaveat[];
  headline: DeckTile[];
  modules: DeckModule[];
  findings: DeckFinding[];
  /** Findings above the cap, stated rather than silently dropped. */
  findingsOmitted: number;
  visual: { pagesChecked: number; pagesPassed: number; pagesWithDiffs: number } | null;
  /**
   * Block-by-block table + heat map, from `migration-plan.json` (#291). `null` means no plan was
   * read — the renderer then omits both pages rather than drawing an empty grid, which would read
   * as "every block is fine" about blocks nobody looked at.
   */
  blocks: DeckBlocks | null;
}

/** Heat-map tone, one per `.cell-*` class in the template. */
export type DeckBlockTone = "ok" | "new" | "warn" | "gap";

export interface DeckBlock {
  component: string;
  role: string;
  /** The plan's status, verbatim — the deck reports what the plan says, it does not infer one. */
  status: ComponentStatus;
  tone: DeckBlockTone;
  /** Last recorded validation; `null` when nobody checked it, which is not the same as a pass. */
  verified: VerificationVerdict | null;
  /** `reference.note` — hand-written judgment. Left empty rather than generated. */
  note: string;
}

export interface DeckZone {
  /** A page path, `global` for the shell (header/footer/nav), or `unassigned`. */
  zone: string;
  components: string[];
  /** Blocks in this zone at `done` or `upgrade` — the numerator of the zone score. */
  settled: number;
}

export interface DeckBlocks {
  rows: DeckBlock[];
  zones: DeckZone[];
}

/** How many findings a deck page can hold before it stops being readable. */
const MAX_FINDINGS = 12;

function toneForStatus(status: string): DeckTile["tone"] {
  if (status === "pass") return "good";
  if (status === "warn") return "warn";
  // Not "bad": an inconclusive run found no problems, it just found nothing at all. Colouring it
  // red in a stakeholder deck asserts a result that was never measured (#350).
  if (status === "inconclusive") return "neutral";
  return "bad";
}

/**
 * `as-is`, `skipped` and `vanished` are not gaps (nobody will open work for them) but they are not
 * parity either — `as-is` accepts a delta against prod, `vanished` ships disabled — so they sit
 * with `partial` in the amber band instead of being folded into green.
 */
const TONE_BY_STATUS: Record<ComponentStatus, DeckBlockTone> = {
  done: "ok",
  upgrade: "new",
  partial: "warn",
  "as-is": "warn",
  skipped: "warn",
  vanished: "warn",
  pending: "gap",
};

/**
 * Zones are pages, plus `global` for shell components. Global components are not page members in
 * the capture (#294), so grouping by page alone would drop the header and footer from the map
 * without a trace. Page-scoped rows no page claims go to `unassigned` — the board's bucket, same
 * rule. Region-within-page (top / buy box / below the fold) is not in the plan and is not guessed.
 */
export function buildDeckBlocks(plan: MigrationPlan): DeckBlocks {
  const rows: DeckBlock[] = plan.components.map((c) => ({
    component: c.name,
    role: c.role,
    status: c.status,
    // A hand-edited plan can carry a status this build does not know; unknown is not parity.
    tone: TONE_BY_STATUS[c.status] ?? "gap",
    verified: c.verified?.verdict ?? null,
    note: c.reference?.note ?? "",
  }));
  const byKey = new Map(rows.map((r) => [nameKey(r.component), r]));
  const isGlobal = new Set(rows.filter((_, i) => plan.components[i]?.scope === "global"));

  const zones: DeckZone[] = [];
  const push = (zone: string, members: DeckBlock[]) => {
    if (members.length === 0) return;
    zones.push({
      zone,
      components: members.map((m) => m.component),
      settled: members.filter((m) => m.tone === "ok" || m.tone === "new").length,
    });
  };

  push("global", [...isGlobal]);
  const placed = new Set<DeckBlock>();
  for (const page of plan.pages) {
    const members = new Set<DeckBlock>();
    for (const name of page.components ?? []) {
      const row = byKey.get(nameKey(name));
      if (row && !isGlobal.has(row)) members.add(row);
    }
    for (const m of members) placed.add(m);
    push(page.path, [...members]);
  }
  push(
    "unassigned",
    rows.filter((r) => !isGlobal.has(r) && !placed.has(r)),
  );

  return { rows, zones };
}

export function buildDeckModel(run: Run, plan: MigrationPlan | null = null): DeckModel {
  const v = run.verdict;

  // Ranked, deduped findings first — `topIssues` is what the run already decided matters. Fall
  // back to the raw list so a run without ranking still produces a deck.
  const source = run.topIssues.length > 0 ? run.topIssues : run.issues;
  const ranked = [...source].sort(bySeverity);
  const findings: DeckFinding[] = ranked.slice(0, MAX_FINDINGS).map((i) => ({
    severity: i.severity,
    category: i.category,
    summary: i.summary,
    inconclusive: Boolean(i.inconclusive),
  }));

  return {
    prodUrl: run.prodUrl,
    candUrl: run.candUrl,
    timestamp: run.timestamp,
    runId: run.id,
    score: v.score,
    status: v.status,
    caveats: run.caveats ?? [],
    headline: [
      {
        value: `${v.score}/100`,
        label: { pt: "score parity", en: "parity score" },
        sub: v.pagesAnalyzed
          ? {
              pt: `${v.pagesAnalyzed} páginas analisadas`,
              en: `${v.pagesAnalyzed} pages analyzed`,
            }
          : null,
        tone: toneForStatus(v.status),
      },
      {
        value: String(v.critical),
        label: same("critical"),
        sub: { pt: "bloqueiam launch", en: "block launch" },
        tone: v.critical > 0 ? "bad" : "good",
      },
      {
        value: String(v.high),
        label: same("high"),
        sub: { pt: "corrigir antes de produção", en: "fix before production" },
        tone: v.high > 0 ? "warn" : "good",
      },
      {
        value: `${v.checksPassed}/${v.checksRun}`,
        label: { pt: "checks passados", en: "checks passed" },
        // A skipped check is not a passing one, so it is stated rather than folded into the ratio.
        sub:
          v.checksSkipped > 0
            ? { pt: `${v.checksSkipped} pulados`, en: `${v.checksSkipped} skipped` }
            : null,
        tone: v.checksFailed > 0 ? "bad" : "good",
      },
    ],
    modules: [
      ...(run.moduleVerdicts ?? []).map((m) => ({
        module: m.module,
        score: m.score,
        status: m.status,
        tone: toneForStatus(m.status),
      })),
      ...(v.modulesNotMeasured ?? []).map((module) => ({
        module,
        score: null,
        status: "not measured",
        tone: "neutral" as const,
      })),
    ],
    findings,
    findingsOmitted: Math.max(0, ranked.length - findings.length),
    visual: run.visualDiff
      ? {
          pagesChecked: run.visualDiff.pagesChecked,
          pagesPassed: run.visualDiff.pagesPassed,
          pagesWithDiffs: run.visualDiff.pagesWithDiffs,
        }
      : null,
    blocks: plan ? buildDeckBlocks(plan) : null,
  };
}

const SEVERITY_ORDER: Record<Severity, number> = { critical: 0, high: 1, medium: 2, low: 3 };

/**
 * Severity first, then conclusive before inconclusive: a finding the run could not stand behind
 * should never outrank one it could, at the same severity.
 */
function bySeverity(a: Issue, b: Issue): number {
  const bySev = SEVERITY_ORDER[a.severity] - SEVERITY_ORDER[b.severity];
  if (bySev !== 0) return bySev;
  return Number(Boolean(a.inconclusive)) - Number(Boolean(b.inconclusive));
}
