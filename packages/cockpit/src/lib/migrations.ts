/** Which migration the hub root opens, and which ones are put away. Pure; the list comes from `/api/migrations`. */
import type { MigrationCard } from "./hub.ts";

/**
 * Archived = put away by its owner (`archived: true` in the hub config, which the server sets), a dot-prefixed name or id (the directory convention for
 * "hidden"), or an `-archived` / `-frozen` suffix on the name. A migration that merely stopped
 * is NOT archived: it may be waiting on its owner.
 */
export const isArchived = (m: Pick<MigrationCard, "id" | "name"> & { archived?: boolean }): boolean =>
  m.archived === true || [m.id, m.name].some((x) => x.startsWith(".") || /[-_ ](archived|frozen|arquivad[ao])$/i.test(x));

const live = (m: MigrationCard) => m.runState?.status === "running" || m.agents > 0;

/**
 * The migration `/` should open: the one that is running, not archived. Several running: the one
 * that moved last. None running: `null`, and the home grid decides (a stopped run may be the
 * owner's to unblock, which a redirect would hide).
 */
export function pickRootMigration(list: MigrationCard[]): MigrationCard | null {
  const cands = list.filter((m) => m.reachable && !isArchived(m) && live(m));
  cands.sort((a, b) => Date.parse(b.runState?.lastEventAt ?? "") - Date.parse(a.runState?.lastEventAt ?? "") || 0);
  return cands[0] ?? null;
}
