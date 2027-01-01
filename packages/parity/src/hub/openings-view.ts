/**
 * What opens on the store, for the web app: each opening production has (a side menu, the minicart, a mega menu),
 * whether it was recorded open, on which row of the plan it is ported, and how the port's compares. One read of
 * files already on disk (`golden/open-states.json`, the plan, `open-states-compare.json`): nothing is opened here.
 *
 * The counts a person asks first, in order: how many openings the store has, how many were recorded open, how
 * many are ported, how many were compared and how. "Not recorded" is its own state, never zero openings.
 */
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type OpenComparison, readComparison } from "../migrate/open-states-compare.ts";
import { readOpenStates } from "../migrate/open-states.ts";
import { loadPlan } from "../migrate/plan.ts";

export interface OpeningViewport {
  viewport: string;
  status: "open" | "navigates" | "did-not-open";
  why?: string;
  links: number;
  levels: number;
  secondLevelLinks: number;
  escapeCloses: boolean | null;
  outsideCloses: boolean | null;
  shot: boolean;
  candShot: boolean;
  compared: Pick<
    OpenComparison,
    "verdict" | "side" | "reason" | "links" | "panel" | "facts" | "geometry" | "candTrigger"
  > | null;
}

export interface OpeningView {
  id: string;
  kind: string;
  label: string;
  global: boolean;
  pages: number;
  viewports: OpeningViewport[];
  row: { name: string; as: string; status: string; closedEmpty: boolean } | null;
}

export interface OpeningsView {
  recorded: boolean;
  recordedAt: string | null;
  truncated: boolean;
  /** A recording of the openings runs now (started from the hub). */
  recording: boolean;
  /** A recording of production exists at all: without it there is nothing to add openings to. */
  hasRecording: boolean;
  counts: {
    exist: number;
    recorded: number;
    ported: number;
    compared: number;
    same: number;
    differs: number;
    inconclusive: number;
  };
  openings: OpeningView[];
  /** Rows empty at load with no opening recorded: a shell nobody knows how to open. */
  emptyRows: string[];
}

const PORTED = new Set(["done", "partial", "as-is", "upgrade"]);

export function openingsView(dir: string, recording = false): OpeningsView {
  const golden = join(resolve(dir), "golden");
  const record = readOpenStates(golden);
  const plan = loadPlan(dir);
  const compared = readComparison(dir);
  const rowOf = (id: string) => {
    const r = plan?.components.find((c) => c.opens?.some((o) => o.id === id));
    const o = r?.opens?.find((x) => x.id === id);
    return r && o
      ? { name: r.name, as: o.as, status: r.status, closedEmpty: r.closedEmpty === true }
      : null;
  };
  const openings: OpeningView[] = (record?.states ?? []).map((s) => ({
    id: s.id,
    kind: s.kind,
    label: s.label,
    global: s.global,
    pages: s.pages.length,
    row: rowOf(s.id),
    viewports: Object.entries(s.views).map(([vp, v]) => {
      const c = compared?.results.find((x) => x.id === s.id && x.viewport === vp) ?? null;
      const open = v?.status === "open" ? v : null;
      return {
        viewport: vp,
        status: v?.status ?? "did-not-open",
        ...(v && v.status !== "open" ? { why: v.why } : {}),
        links: open ? open.links.filter((l) => l.level === 1).length : 0,
        levels: open?.levels.length ?? 0,
        secondLevelLinks: open ? open.links.filter((l) => l.level === 2).length : 0,
        escapeCloses: open?.facts.escapeCloses ?? null,
        outsideCloses: open?.facts.outsideCloses ?? null,
        shot: Boolean(open?.shot && existsSync(join(golden, open.shot))),
        candShot: existsSync(join(dir, "open-states", "cand", `${s.id}.${vp}.png`)),
        compared: c
          ? {
              verdict: c.verdict,
              ...(c.side ? { side: c.side } : {}),
              ...(c.reason ? { reason: c.reason } : {}),
              ...(c.links ? { links: c.links } : {}),
              ...(c.panel ? { panel: c.panel } : {}),
              ...(c.facts ? { facts: c.facts } : {}),
              ...(c.geometry ? { geometry: c.geometry } : {}),
              ...(c.candTrigger ? { candTrigger: c.candTrigger } : {}),
            }
          : null,
      };
    }),
  }));
  const verdicts = openings.flatMap((o) =>
    o.viewports.flatMap((v) => (v.compared ? [v.compared.verdict] : [])),
  );
  return {
    recorded: record !== null,
    recordedAt: record?.recordedAt ?? null,
    truncated: record?.truncated ?? false,
    recording,
    hasRecording: existsSync(join(golden, "context.json")),
    counts: {
      exist: openings.length,
      recorded: openings.filter((o) => o.viewports.some((v) => v.status === "open")).length,
      ported: openings.filter((o) => o.row && PORTED.has(o.row.status)).length,
      compared: openings.filter((o) => o.viewports.some((v) => v.compared)).length,
      same: verdicts.filter((v) => v === "same").length,
      differs: verdicts.filter((v) => v === "differs").length,
      inconclusive: verdicts.filter((v) => v === "inconclusive").length,
    },
    openings,
    emptyRows: (plan?.components ?? [])
      .filter((c) => c.closedEmpty && !c.opens?.length)
      .map((c) => c.name),
  };
}

/** A picture of an opening: production's (from the recording) or the port's (from the last comparison). */
export function openingShot(dir: string, id: string, vp: string, side: string): Buffer | null {
  if (!/^[a-z0-9-]{1,80}$/.test(id) || !/^(mobile|desktop|tablet)$/.test(vp)) return null;
  const file =
    side === "cand"
      ? join(dir, "open-states", "cand", `${id}.${vp}.png`)
      : join(dir, "golden", "open-states", `${id}.${vp}.png`);
  try {
    return readFileSync(file);
  } catch {
    return null;
  }
}
