/**
 * Tunables for `parity gate`, in the shape of `src/checks/tolerances.ts` (value / unit / basis /
 * note). Every one is `assumed`: the gate has been run on fixtures, not calibrated on a corpus of
 * real storefronts, and each number trades a missed regression against a false alarm that costs
 * an agent a revert. They are NOT flags: a verdict that moves with a flag is a verdict nobody can
 * compare between two runs. The thresholds the gate shares with other checks (click-blocker
 * share, document-collapse) are read from `TOLERANCES`, not copied.
 */

export interface GateTunable {
  value: number;
  unit: string;
  basis: "assumed";
  note: string;
}

export const GATE_TOLERANCES = {
  heightRel: {
    value: 0.05,
    unit: "ratio (0-1) of the baseline page height",
    basis: "assumed",
    note: "A page whose scroll height after the autoscroll moved by more than this share of its baseline height is changed. Lazy images and webfonts settle a page by a percent or two between two loads of the same code; a missing section or a crashed list moves it by tens of percent.",
  },
  heightMinPx: {
    value: 100,
    unit: "px",
    basis: "assumed",
    note: "A height change under this is never reported, whatever the ratio: on a short page 5% is a few pixels, which a font swap or a carousel slide alone can produce. A section is rarely shorter than this.",
  },
  interactiveDropRel: {
    value: 0.1,
    unit: "ratio (0-1) of the baseline element count",
    basis: "assumed",
    note: "The interactive element count (links, buttons, fields) falling by at least this share is a regression. Only a DROP counts: a page that gains elements (a new section, a hydrated shelf) is not broken.",
  },
  interactiveDropMin: {
    value: 3,
    unit: "elements",
    basis: "assumed",
    note: "A drop smaller than this is never reported: on a small page one removed link is 10%. A section that disappears takes more than three links or buttons with it.",
  },
  htmlCollapseRatio: {
    value: 0.5,
    unit: "ratio (0-1) of the baseline server HTML bytes",
    basis: "assumed",
    note: "A server document smaller than this share of the baseline's is a regression (a loader that now throws and renders its empty branch). Looser than candHealth.bytesCollapseRatio on purpose: that one says a SERVER is sick, this one says the CODE changed what it serves, and a changed page can legitimately shrink by a third.",
  },
} as const satisfies Record<string, GateTunable>;
