import type { Intake } from "./schema.ts";

/**
 * Which contract items of `discovery` the intake already answers.
 *
 * `phases/discovery.md` runs this (`parity intake gaps`) instead of judging
 * "was this asked?" in prose. The split that matters:
 *  - answered  → not asked; the migration records where it came from (provenance);
 *  - missing   → asked in the contract message, EXCEPT when a person has
 *                confirmed the contract (`autonomy.confirmedBy`): then a missing
 *                item takes its documented default, and is recorded as such;
 *  - `openWhenConfirmed` → never defaulted. The source gate is a hard gate:
 *                `live-only` is the user's own words, so a confirmed intake with
 *                no repo and no `codeAccess` still has to ask that one line.
 */
interface Item {
  item: string;
  /** Dotted intake paths; the item is answered when any of them is set. */
  fields: string[];
  openWhenConfirmed?: true;
  /** Same, but only for this migration kind. */
  openWhenKind?: string;
  /** The question does not exist for this intake (never asked, never defaulted). */
  notApplicable?: (i: Intake) => boolean;
  /** The item exists only for these intakes; elsewhere it is not listed at all. */
  only?: (i: Intake) => boolean;
}

// Only a design stated as a new site has no legacy site to point at. An unstated mode is not
// `new-site`: reading it so would run a redesign with no prod, so `design-mode` is asked instead.
const designOnly = (i: Intake) => i.source?.design?.mode === "new-site";

const isUpgrade = (i: Intake) => i.kind === "framework-upgrade";
/** The site is already hosted where it runs: an optimization creates no site on the control plane. */
const isOptimize = (i: Intake) => i.kind === "optimize";

const ITEMS: Item[] = [
  { item: "kind", fields: ["kind"] },
  {
    item: "design-mode",
    fields: ["source.design.mode"],
    // It decides whether prod exists at all: there is no default to let stand.
    openWhenConfirmed: true,
    only: (i) => i.source?.design !== undefined,
  },
  { item: "prod-url", fields: ["site.prodUrl"], notApplicable: designOnly },
  {
    item: "source",
    // A design file is the source: there is no repo to ask for and no live-only gate to pass.
    fields: ["source.design", "source.repo", "source.dir", "source.codeAccess"],
    openWhenConfirmed: true,
  },
  { item: "target", fields: ["target.id"] },
  // A silently defaulted backend on a swap is the wrong store: the one item that stays open.
  { item: "target-commerce", fields: ["target.commerce"], openWhenKind: "commerce-backend-swap" },
  // Only a framework-upgrade has these questions. Confirmed contracts default them to the
  // owner's decision (v8 / hosted), so they are `defaulted`, never silently `answered`.
  { item: "upgrade-vtex-invoke", fields: ["upgrade.vtexInvoke"], only: isUpgrade },
  { item: "upgrade-content", fields: ["upgrade.content"], only: isUpgrade },
  // When the control-plane site is created. Only tanstack-deco is hosted by the deployer; an
  // upgrade is already hosted. Asked on purpose: left implicit, the create-site hard stop got
  // parked while porting kept going, so the repo never deployed and nobody saw the question.
  {
    item: "hosting",
    fields: ["target.hosting"],
    notApplicable: (i) =>
      isUpgrade(i) || isOptimize(i) || (i.target?.id !== undefined && i.target.id !== "tanstack-deco"),
  },
  { item: "stage", fields: ["scope.stage"] },
  // Always shown with the purchase journey as the recommendation: see DEFAULT_MILESTONE.
  { item: "milestones", fields: ["scope.milestones"] },
  { item: "pr-mode", fields: ["scope.prMode"] },
  { item: "fix-mode", fields: ["scope.fixMode"] },
  { item: "pr-size", fields: ["budget.maxPrFiles", "budget.maxPrLines"] },
  { item: "budgets", fields: ["budget.fixRounds", "budget.maxParallel"] },
  { item: "board", fields: ["board.destination"] },
  { item: "decision-policy", fields: ["autonomy.decisions", "autonomy.mode"] },
  { item: "authorized", fields: ["autonomy.authorized"] },
  { item: "done-when", fields: ["autonomy.doneWhen"] },
  { item: "measured-at", fields: ["autonomy.measuredAt"] },
  { item: "out-of-bounds", fields: ["autonomy.outOfBounds"] },
  { item: "hunt-minutes", fields: ["autonomy.huntMinutes"] },
  { item: "context-restart", fields: ["autonomy.contextRestart"] },
];

const at = (o: unknown, path: string): unknown =>
  path
    .split(".")
    .reduce<unknown>(
      (v, k) => (v && typeof v === "object" ? (v as Record<string, unknown>)[k] : undefined),
      o,
    );

export interface IntakeGaps {
  /** A person confirmed the contract summary (`autonomy.confirmedBy`). */
  confirmed: boolean;
  confirmedBy: { who: string; at: string } | null;
  answered: Array<{ item: string; field: string; value: unknown }>;
  /** Missing, and a confirmed intake lets the default stand. */
  defaulted: string[];
  /** Missing and still asked. */
  ask: string[];
  /** Items that do not apply to this intake (e.g. `prod-url` on a new site from a design). */
  notApplicable: string[];
  /** false = discovery sends no contract message at all. */
  sendContract: boolean;
}

export function intakeGaps(intake: Intake): IntakeGaps {
  const confirmedBy = intake.autonomy?.confirmedBy ?? null;
  const confirmed = confirmedBy !== null;
  const answered: IntakeGaps["answered"] = [];
  const defaulted: string[] = [];
  const ask: string[] = [];
  const notApplicable: string[] = [];
  for (const it of ITEMS) {
    if (it.only && !it.only(intake)) continue;
    const field = it.fields.find((f) => at(intake, f) !== undefined);
    if (!field && it.notApplicable?.(intake)) notApplicable.push(it.item);
    else if (field) answered.push({ item: it.item, field, value: at(intake, field) });
    else if (confirmed && !it.openWhenConfirmed && !(it.openWhenKind && it.openWhenKind === intake.kind)) defaulted.push(it.item);
    else ask.push(it.item);
  }
  return {
    confirmed,
    confirmedBy,
    answered,
    defaulted,
    ask,
    notApplicable,
    sendContract: !confirmed || ask.length > 0,
  };
}
