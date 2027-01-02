/**
 * Why a joined computer (#1071) has no task, when the answer is that nothing running now could give it one. Only
 * porting, a page's loop and the perf optimization hand tasks to other computers (the callers of `bindWorker`); every
 * other step runs on the hub's own, its agents included. A second computer joined during the setup sat "parado" for an
 * hour with no word of why.
 *
 * Read from the log, not from the phase: what this run loop started and has not ended. Pages may start while the
 * recording still runs, and then there is work to hand out whatever the phase says.
 */
import { readEvents } from "./data.ts";
import { leaseHolder } from "./run-router-input.ts";
import { ENDS } from "./run-router.ts";

/** The steps the overview calls the setup ("a preparação"). */
const SETUP = new Set([
  "inventory",
  "discovery",
  "target-repo",
  "plan",
  "golden",
  "template",
  "conventions",
  "workflows",
  "transpile",
  "scaffold",
]);
/** Steps that give tasks to other computers while they run. */
const HANDS_OUT = new Set(["porting", "perf-optimization"]);

/** What the live run loop started and has not ended (`porting` among the steps); null = no loop runs. */
export function openRunSteps(dir: string): { steps: string[]; pages: string[] } | null {
  if (!leaseHolder(dir)) return null;
  const events = readEvents(dir);
  let from = -1;
  for (let i = events.length - 1; i >= 0; i--)
    if (events[i]?.type === "run-loop-start") {
      from = i;
      break;
    }
  if (from < 0) return null;
  const open = new Set<string>();
  const pages = new Set<string>();
  let porting = false;
  const endOf = new Map<string, string>();
  for (const [step, types] of Object.entries(ENDS)) for (const t of types) endOf.set(t, step);
  for (const e of events.slice(from)) {
    if (e.type === "run-step-start" && typeof e.step === "string") open.add(e.step);
    else if (e.type === "porting-start") porting = true;
    else if (e.type === "porting-end") {
      porting = false;
      open.delete("porting");
    } else if (e.type === "page-loop-start") pages.add(String(e.page));
    else if (e.type === "page-loop-end") pages.delete(String(e.page));
    else {
      const step = endOf.get(e.type);
      if (step) open.delete(step);
    }
  }
  if (porting) open.add("porting");
  return { steps: [...open], pages: [...pages] };
}

/** Null = something running may hand out work, or nothing runs: the usual words hold. */
export function hubOnlyNow(dir: string): { steps: string[]; setup: boolean } | null {
  const { steps, pages } = openRunSteps(dir) ?? { steps: [], pages: [] };
  if (pages.length || steps.some((s) => HANDS_OUT.has(s)) || !steps.length) return null;
  return { steps, setup: steps.every((s) => SETUP.has(s)) };
}
