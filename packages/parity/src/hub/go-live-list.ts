/**
 * The go-live list in a run the hub conducts (#1225, part 5). The run loop calls this before each decision: it writes
 * the list into the QA checklist's `cutover` section from what the hub knows of production (`qa/go-live-list.ts`),
 * and puts the tag manager on the queue as a card of the run, so that an agent installs it in the fix loop instead
 * of the run reaching go-live with no analytics.
 *
 * - No decision of its own, so no router step: it is bookkeeping, as putting a recording of production back is. A
 *   migration already running gets the list at its next step; its plan is not redone and a person's verdict is never
 *   touched (`syncHubItems`). It reads its inputs again only once one changed (a production reading, the plan, the
 *   candidate, the checklist, the queue), so a wait that polls costs a few `stat`s.
 * - The card is put once, on the home page of the plan, through the triager's own path (`addCards`: the proof gate,
 *   one open card per finding). Why the tag manager had no card: on a local candidate its absence is `inconclusive`
 *   (a dev server renders no tags), and an inconclusive finding opens none. The install is a task, not a reading:
 *   it changes no page's score.
 */
import { mkdirSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { normPath } from "../migrate/coverage.ts";
import { loadPlan } from "../migrate/plan.ts";
import { checklistFile, syncHubItems } from "../qa/checklist.ts";
import { type ProductionKnowledge, itemId, knowledgeOf, wantedItems } from "../qa/go-live-list.ts";
import type { Issue } from "../types/schema.ts";
import { readJson } from "./data.ts";
import { type Json, addCards } from "./page-loop-record.ts";
import { candidateOf } from "./page-loop-steps.ts";

export const TAG_CARD = itemId("tag-manager");

/** The page whose loop takes the tag manager's card: the home, else the first page the plan works. */
function cardPage(dir: string): string | null {
  const pages = loadPlan(dir)?.pages.filter((p) => p.status !== "skipped") ?? [];
  return (pages.find((p) => normPath(p.path) === "/") ?? pages[0])?.path ?? null;
}

const onQueue = (state: Json) =>
  ((state.queue ?? []) as Json[]).some(
    (c) => c?.id === TAG_CARD || String(c?.id).startsWith(`${TAG_CARD}@r`),
  );

function tagIssue(state: Json, k: ProductionKnowledge, page: string, cand: string): Issue {
  const ids = k.containers.length ? ` (${k.containers.join(", ")})` : "";
  let hosts = "the production host";
  try {
    const h = new URL(String(state.source?.prodUrl)).hostname.replace(/^www\./, "");
    hosts = `${h} and www.${h}`;
  } catch {
    /* no production URL recorded: said in words */
  }
  return {
    ...{ id: TAG_CARD, severity: "high", category: "functional", page, check: "" },
    summary: `Install the tag manager${ids} so that it loads only on the store's real address`,
    details: [
      `Production loads the tag manager${ids}. The migrated site loads the same container, and only on the store's real address (${hosts}): never on localhost, a preview or any deploy URL, so that no test, agent or QA visit reaches the store's analytics.`,
      "How: load the container snippet, in the layout every page renders, only when `location.hostname` is one of those hosts.",
      `Proof before the switch: the host check in the code, and no request to googletagmanager.com on the deployed preview (the verify command). After the switch: gtm.js with the store's id loads on the real address (go-live list item ${TAG_CARD}).`,
      "This is a task of the go-live list, not a measurement: it changes no page's score.",
    ].join("\n"),
    verify: `parity probe --cand ${cand} --page ${page} --requests --match googletagmanager`,
  };
}

const seen = new Map<string, string>();
const stamp = (dir: string) =>
  ["inventory.json", "migration.json", "migration-plan.json", checklistFile(dir)]
    .map((f) => {
      try {
        const s = statSync(f.startsWith("/") ? f : join(dir, f));
        return `${s.mtimeMs}:${s.size}`;
      } catch {
        return "-";
      }
    })
    .join("|");

export interface GoLiveListSync {
  added: string[];
  refreshed: string[];
  dropped: string[];
  /** The tag manager's card, when this call put it on the queue. */
  card?: string;
}

/**
 * Bring the list in line with what the hub knows now. Null when nothing it reads changed since the last call in this
 * process. Throws on a checklist it cannot read: it is never overwritten.
 */
export function syncGoLiveList(o: { dir: string }): GoLiveListSync | null {
  const dir = resolve(o.dir);
  const before = stamp(dir);
  if (seen.get(dir) === before) return null;
  const state = readJson<Json>(join(dir, "migration.json")) ?? {};
  const k = knowledgeOf(dir, state.siteProfile);
  const out: GoLiveListSync = syncHubItems(dir, "go-live-list", wantedItems(k));
  const cand = candidateOf(state);
  const page = cardPage(dir);
  // An optimize run works on the live site, which already loads its own: nothing to install.
  const install = k.has["tag-manager"] === true && state.kind !== "optimize";
  if (install && cand && page && !onQueue(state)) {
    const file = join(dir, "qa", "go-live-list", "findings.json");
    mkdirSync(join(dir, "qa", "go-live-list"), { recursive: true });
    writeFileSync(file, JSON.stringify({ issues: [tagIssue(state, k, page, cand)] }));
    if (addCards(dir, file, page, Number(state.round) || 0, "go-live-list").length)
      out.card = TAG_CARD;
  }
  // Stamped after its own writes: they are not news for the next call.
  seen.set(dir, stamp(dir));
  return out;
}
