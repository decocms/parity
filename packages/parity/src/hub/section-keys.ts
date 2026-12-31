/**
 * The section keys a live VTEX IO store's content will name, decided before porting (#1078, gap 9). The content step
 * writes decofiles that name the template's keys (`site/sections/BannerCarousel.tsx`), while the capture names what
 * it detected (`banner`, `shelf`): ported under those, a page renders without its sections. So at porting's start
 * the plan's rows get the keys the content will use, from the same `buildDecofiles` the content step runs.
 *
 * What holds:
 *   - Only a `faststore-deco-file` target over a live VTEX IO store: any other run is left as it was.
 *   - One key, one port: rows that are the same key are ported once, by the first in porting order (the shared ones,
 *     then the plan's order), and the others are done when it is (`folded`).
 *   - A key some page will name, that no row stands for and the target does not register yet, is a row of its own,
 *     named after it, on the pages that name it: otherwise those pages render without it.
 *   - A row no key maps keeps its own name: an open item (`sectionKeys: []`, and the content step lists it).
 *   - Deterministic and idempotent: the same capture and plan give the same rows, and nothing is written twice.
 */
import { emitEvent } from "../events.ts";
import {
  type MigrationPlan,
  type PlanComponent,
  key,
  loadPlan,
  savePlan,
} from "../migrate/plan.ts";
import { getTarget } from "../migrate/targets/index.ts";
import { sectionKeys, sectionName } from "../migrate/vtex/decofile.ts";
import { liveDecofileSet } from "./content-decofiles.ts";
import { withWriteLock } from "./dir-lock.ts";
import type { Json } from "./page-loop-record.ts";

const SETTLED = /^(done|as-is|upgrade|skipped|vanished)$/;

/** Rows in porting order: the shared ones first, then the plan's. */
const ordered = (rows: PlanComponent[]) => [
  ...rows.filter((c) => c.scope === "global"),
  ...rows.filter((c) => c.scope !== "global"),
];

/**
 * The rows another row ports: every key of theirs is held by an earlier row in porting order that is not left out.
 * Each maps to the rows that port its keys.
 */
export function folded(plan: Pick<MigrationPlan, "components">): Map<string, string[]> {
  const owner = new Map<string, string>();
  const out = new Map<string, string[]>();
  for (const c of ordered(plan.components)) {
    const keys = c.sectionKeys ?? [];
    if (!keys.length || /^(skipped|vanished)$/.test(c.status)) continue;
    const by = keys.map((k) => owner.get(k));
    if (by.every(Boolean)) out.set(c.name, [...new Set(by as string[])]);
    for (const k of keys) if (!owner.has(k)) owner.set(k, c.name);
  }
  return out;
}

/** The rows `folded` into others that are all done, and are not settled themselves: done with them. */
export function portedBy(plan: Pick<MigrationPlan, "components">): string[] {
  const status = (n: string) => plan.components.find((x) => x.name === n)?.status;
  return [...folded(plan)]
    .filter(
      ([name, by]) => by.every((o) => status(o) === "done") && !SETTLED.test(status(name) ?? ""),
    )
    .map(([name]) => name);
}

export type KeysOutcome =
  | { status: "skipped"; reason: string }
  | { status: "assigned"; props: Record<string, string[]>; added: string[]; unmapped: string[] };

/**
 * Writes each row's `sectionKeys` and the rows for keys nobody stands for. `registered`: the keys the target's
 * `.deco/index.ts` registers on the migration branch now; null = it cannot be read, and no key counts as registered.
 */
export function assignSectionKeys(
  dir: string,
  state: Json,
  registered: Set<string> | null,
): KeysOutcome {
  const target = getTarget(state.target?.platform ?? "")?.id;
  if (target !== "faststore-deco-file")
    return { status: "skipped", reason: `the target is ${target ?? "not recorded"}` };
  return withWriteLock(dir, (): KeysOutcome => {
    const plan = loadPlan(dir);
    if (!plan) return { status: "skipped", reason: "there is no plan" };
    const live = liveDecofileSet(dir, state, plan.pages);
    if ("reason" in live) return { status: "skipped", reason: live.reason };
    const sk = sectionKeys(live.set, plan.components, plan.pages);
    const claimed = new Set(Object.values(sk.rows).flat());
    const added: string[] = [];
    for (const [page, keys] of Object.entries(sk.pages))
      for (const k of keys) {
        if (claimed.has(k) || registered?.has(k)) continue;
        const name = sectionName(k);
        let row = plan.components.find((c) => key(c.name) === key(name));
        if (!row) {
          row = {
            ...{ name, role: name, scope: "page", origin: "live-only", status: "pending" },
            ...{ file: null, selector: null },
          } as PlanComponent;
          plan.components.push(row);
          added.push(name);
        }
        sk.rows[row.name] = [...new Set([...(sk.rows[row.name] ?? []), k])];
        const p = plan.pages.find((x) => (x.path.replace(/\/+$/, "") || "/") === page);
        if (p && !p.components?.some((c) => key(c) === key(name)))
          p.components = [...(p.components ?? []), name];
      }
    let changed = added.length > 0;
    for (const c of plan.components) {
      const keys = sk.rows[c.name];
      if (!keys || JSON.stringify(keys) === JSON.stringify(c.sectionKeys)) continue;
      c.sectionKeys = keys;
      changed = true;
    }
    // A row whose key was ported by another before this ran: it is done too, as when that one lands.
    for (const name of portedBy(plan)) {
      const c = plan.components.find((x) => x.name === name) as PlanComponent;
      c.status = "done";
      c.statusSource = "orchestrator";
      changed = true;
    }
    if (changed) savePlan(dir, plan);
    const unmapped = plan.components
      .filter((c) => c.sectionKeys && !c.sectionKeys.length)
      .map((c) => c.name);
    if (changed)
      emitEvent(dir, "section-keys", {
        rows: Object.fromEntries(plan.components.map((c) => [c.name, c.sectionKeys ?? null])),
        ...{ added, unmapped, folded: Object.fromEntries(folded(plan)), props: sk.props },
      });
    return { status: "assigned", props: sk.props, added, unmapped };
  });
}
