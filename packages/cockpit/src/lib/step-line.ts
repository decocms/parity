import type { StepProgress } from "../../../parity/src/step-progress.ts";
import { SETUP_STEPS, type SetupStep } from "./home.ts";
import type { HubEvent } from "./hub.ts";
import { STEP as W } from "./strings.ts";

/** `GET /api/step-progress`: by step, only what a live process wrote. */
export type StepsProgress = Record<string, StepProgress & { at: string }>;

/**
 * The second line of a setup step: what it does now while it runs, what it found once done. Null = nothing known, and
 * the row shows its state alone. Only the web app imports this (an MCP host has no progress route).
 */
export function stepLine(
  s: SetupStep,
  events: HubEvent[] | null,
  progress: StepsProgress | null | undefined,
): string | null {
  if (s.state === "running") {
    const p = progress?.[s.id];
    // Written before this try began: an earlier one's, whatever process has its pid now.
    if (!p || (s.startedAt && Date.parse(p.at) < Date.parse(s.startedAt))) return null;
    const count = p.total === undefined ? "" : ` ${W.of(p.done ?? 0, p.total)}`;
    return [`${W.doing[p.what]}${count}`, p.label].filter(Boolean).join(" · ");
  }
  if (s.state !== "done") return null;
  const type = SETUP_STEPS.find((x) => x.id === s.id)?.end;
  const end = type && (events ?? []).filter((e) => e.type === type).at(-1);
  return end ? found(s.id, end) : null;
}

const text = (v: unknown) => (typeof v === "string" && v ? v : null);

/** From the end event alone. A field it does not have (an older hub's) is left out, never a zero. */
function found(id: string, e: HubEvent): string | null {
  const n = (v: unknown, words: (n: number) => string) => (typeof v === "number" ? [words(v)] : []);
  switch (id) {
    case "inventory": {
      if (e.status === "skipped") return W.noStore;
      const said = [...n(e.routes, W.routes), ...n(e.templates, W.templates), ...n(e.sections, W.sections)];
      if (e.status === "partial") said.push(W.partial);
      return said.join(", ") || null;
    }
    case "target-repo":
      return text(e.repo);
    case "plan":
      return n((e.pages as { inScope?: unknown } | undefined)?.inScope, W.planned)[0] ?? null;
    case "golden": {
      if (e.status === "kept") return W.kept;
      const missing = Array.isArray(e.missing) ? e.missing.length : 0;
      return [...n(e.pages, W.recorded), ...(missing ? [W.missing(missing)] : [])].join(", ") || null;
    }
    case "template":
      return e.status === "adopted" ? W.adopted : e.status === "skipped" ? W.noTemplate : text(e.template);
    case "workflows":
      return text(e.productionUrl);
    default:
      return null;
  }
}
