/** Which migration the hub root opens, and which ones are put away. Pure; the list comes from `/api/migrations`. */
import type { MigrationCard } from "./hub.ts";
import { S, phaseWord } from "./strings.ts";
import { fmtDur } from "./time.ts";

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

/** The list's one line of why (`runState.reason`, hub/data.ts), for the shapes it writes; another as written. */
function reasonWord(r: string): string {
  const m = /^(?:no activity for|waiting for (.+?)(?: \(.*\))? ·) (\d+) min$/.exec(r);
  const t = m && fmtDur(Number(m[2]) * 60_000);
  if (m) return m[1] ? `esperando ${m[1]} há ${t}` : `sem atividade há ${t}`;
  if (/usage limit/.test(r)) return "pausada no limite de uso da conta";
  return /^waited for a background/.test(r) ? "esperava um agente que não roda mais" : r;
}

/**
 * A card of the list in the overview's words: the phase named, the round only once there is one (with what the
 * budget counts), and a run stopped on a question read as waiting for the person: the log's silence said "Parado",
 * with "no activity for 108 min" under it, of a run that only waited for an answer.
 */
const RUN: Record<string, string> = { running: "running", limit: "paused", waiting: "paused", paused: "paused", failed: "stopped" };
export function cardWords(m: Pick<MigrationCard, "state" | "runState" | "counts" | "run">) {
  const q = m.counts?.openQuestions ?? 0;
  const round = m.state?.round;
  const b = m.state?.budget;
  // The hub's run, where it has one, over the log's silence; the silence's words only where it is all there is.
  const run = m.run && RUN[m.run];
  return {
    status: q > 0 ? "waiting" : (run ?? m.runState?.status ?? "no-events"),
    waitingYou: q > 0,
    reason: q === 0 && !run && m.runState?.reason ? reasonWord(m.runState.reason) : null,
    phase: m.state?.phase ? phaseWord(m.state.phase) : "—",
    round:
      typeof round === "number"
        ? `${S.optimize.round(round)}${b?.fixRounds ? ` · ${S.sub.budget(b.used ?? 0, b.fixRounds)}` : ""}`
        : null,
  };
}
