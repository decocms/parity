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
    note: "The interactive element count (links, buttons, fields) falling by at least this share is a regression. Only a DROP counts: a page that gains elements (a new section, a hydrated shelf) is not broken. With a golden the same share is asked against prod's count too: a drop that ends near it is the candidate losing controls prod never had.",
  },
  interactiveDropMin: {
    value: 3,
    unit: "elements",
    basis: "assumed",
    note: "A drop smaller than this is never reported: on a small page one removed link is 10%. A section that disappears takes more than three links or buttons with it.",
  },
  viewportDropRel: {
    value: 0.3,
    unit: "ratio (0-1) of the baseline first-viewport element count",
    basis: "assumed",
    note: "Rendered links and buttons inside the first viewport falling by at least this share is a regression: a header, hero or menu that is still in the DOM but no longer shown (hidden wrapper, collapsed layout) leaves the page-wide count and the height almost where they were. Looser than interactiveDropRel because the first screen holds few elements and a carousel slide or a banner that came or went moves it by a few.",
  },
  viewportDropMin: {
    value: 5,
    unit: "elements",
    basis: "assumed",
    note: "A first-viewport drop smaller than this is never reported, whatever the ratio: one carousel slide holds a couple of links, a cookie banner a few buttons.",
  },
  htmlCollapseRatio: {
    value: 0.5,
    unit: "ratio (0-1) of the baseline server HTML bytes",
    basis: "assumed",
    note: "A server document smaller than this share of the baseline's is a regression (a loader that now throws and renders its empty branch). Looser than candHealth.bytesCollapseRatio on purpose: that one says a SERVER is sick, this one says the CODE changed what it serves, and a changed page can legitimately shrink by a third. With --golden the size decides only when the content of the two documents could not be compared: then a page that shrank toward production's size and kept at least this share of it is an improvement.",
  },
  contentMin: {
    value: 3,
    unit: "count",
    basis: "assumed",
    note: "Texts (4 characters or more) and link targets that production's server and the baseline both send for a section before it is judged. With one or two, a single changed word decides.",
  },
  contentLostShare: {
    value: 0.2,
    unit: "ratio (0-1) of a section's texts and links",
    basis: "assumed",
    note: "With --golden: a section production's server sends, of which the candidate lost more than this share since the baseline, is a regression, however small the document may get. Not zero: a stock label or one card of a shelf changes between two requests. On a real home page a fix that deferred two whole carousels, where production sends their heading and link, lost 2 of 3 and 4 of 4; every section it did not touch lost none.",
  },
  contentCoverage: {
    value: 0.5,
    unit: "ratio (0-1) of production's texts and links",
    basis: "assumed",
    note: "The baseline must hold at least this share of what production's server sends before 'no content lost' excuses a smaller document. Under it too little was compared to say so, and the size decides.",
  },
  weightRel: {
    value: 0.1,
    unit: "ratio (0-1) of the baseline's JS (or server HTML) bytes",
    basis: "assumed",
    note: "A page whose transferred JS or server HTML grew by at least this share, AND by weightMinBytes, is a regression. Both must hold: rebuilt chunks and a copy edit move the total by a percent or two, which the ratio alone would flag on a small page and the byte floor alone on a heavy one. A new dependency, a vendor tag or a section hydrated eagerly adds tens of KB, which is what this is for. Only judged on a remote candidate: a dev server serves unbundled, unminified JS.",
  },
  weightMinBytes: {
    value: 20 * 1024,
    unit: "bytes",
    basis: "assumed",
    note: "Growth under this is never reported, whatever the ratio: on a 100 KB page 10% is 10 KB, which one library patch bump or a longer product list produces. A change worth blocking a commit for costs a mobile visitor a visible fraction of a second.",
  },
} as const satisfies Record<string, GateTunable>;
