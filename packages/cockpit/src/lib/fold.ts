/**
 * The board, folded from events. `status` events (`{kind, name, from, to, by}`) move a card the
 * moment the plan changes; `agent-start`/`agent-stop` say which card an agent is on. Pure, so the
 * live board and its tests run the same fold.
 */
export interface HubEvent {
  ts: string;
  type: string;
  [k: string]: unknown;
}

export interface BoardComponent {
  name: string;
  status: string;
  scope?: string;
}

/** Plan statuses in the order a card travels; the board's columns. */
export const COMPONENT_COLUMNS = ["pending", "partial", "done", "as-is", "upgrade", "skipped", "vanished"] as const;

export function foldStatuses(
  base: BoardComponent[],
  events: HubEvent[],
): Map<string, { status: string; by?: string; ts?: string }> {
  const out = new Map<string, { status: string; by?: string; ts?: string }>(base.map((c) => [c.name, { status: c.status }]));
  // Oldest first: the latest move wins whatever order the stream delivered them in.
  const moves = events
    .filter((e) => e.type === "status" && e.kind === "component" && typeof e.name === "string")
    .sort((a, b) => a.ts.localeCompare(b.ts));
  for (const e of moves) {
    // A card the plan does not know yet (a re-capture added it) still lands somewhere.
    out.set(e.name as string, {
      status: String(e.to),
      by: typeof e.by === "string" ? e.by : undefined,
      ts: e.ts,
    });
  }
  return out;
}

/** Component name -> agents currently working on it (started, not yet stopped). */
export function foldActive(events: HubEvent[]): Map<string, string[]> {
  const open = new Map<string, { agent: string; component?: string }>();
  for (const e of [...events].sort((a, b) => a.ts.localeCompare(b.ts))) {
    const id = typeof e.id === "string" ? e.id : null;
    if (!id) continue;
    if (e.type === "agent-start") {
      open.set(id, {
        agent: typeof e.agent === "string" ? e.agent : "agent",
        component: typeof e.component === "string" ? e.component : undefined,
      });
    } else if (e.type === "agent-stop") {
      open.delete(id);
    }
  }
  const by = new Map<string, string[]>();
  for (const r of open.values()) {
    if (r.component) by.set(r.component, [...(by.get(r.component) ?? []), r.agent]);
  }
  return by;
}

export interface Column {
  status: string;
  cards: Array<BoardComponent & { by?: string; agents: string[] }>;
}

export function boardColumns(
  base: BoardComponent[],
  events: HubEvent[],
  filter?: (c: BoardComponent) => boolean,
): Column[] {
  const status = foldStatuses(base, events);
  const active = foldActive(events);
  const known = new Map(base.map((c) => [c.name, c]));
  for (const name of status.keys()) if (!known.has(name)) known.set(name, { name, status: "pending" });
  const cols: Column[] = COMPONENT_COLUMNS.map((s) => ({ status: s, cards: [] }));
  for (const c of known.values()) {
    if (filter && !filter(c)) continue;
    const s = status.get(c.name);
    const col = cols.find((x) => x.status === (s?.status ?? c.status)) ?? cols[0];
    col?.cards.push({ ...c, status: s?.status ?? c.status, by: s?.by, agents: active.get(c.name) ?? [] });
  }
  return cols;
}
