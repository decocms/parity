/** Go-live readiness grouped by what the owner can do about it. Pure: the grouping is what is tested. */
import type { CapabilityRow, ExcludedItem, Readiness, ReadinessItem } from "./hub.ts";
import { S, type Tone } from "./strings.ts";

export interface ReadinessGroups {
  blocking: ReadinessItem[];
  unmeasured: ReadinessItem[];
  ok: ReadinessItem[];
}

/** `fail` blocks; `unknown` is "never ran", which is not a failure and must not look like one. */
export function groupReadiness(items: ReadinessItem[]): ReadinessGroups {
  return {
    blocking: items.filter((i) => i.status === "fail"),
    unmeasured: items.filter((i) => i.status === "unknown"),
    ok: items.filter((i) => i.status === "pass"),
  };
}

/** The one button an item gets, from where its evidence lives; `null` when there is nothing to open. */
export function readinessAction(i: ReadinessItem): { label: string; link: string } | null {
  const link = i.link;
  if (!link) return null;
  if (link === "questions") return { label: S.ready.answer, link };
  if (i.id === "site-index" && link === "components") return { label: S.ready.seeScan, link };
  if (link === "components") return { label: S.ready.seeComponents, link };
  if (link.startsWith("card:")) return { label: S.ready.seeCards, link };
  if (link.startsWith("page:")) return { label: S.ready.seePage, link };
  if (link === "coverage") return { label: S.ready.seeCoverage, link };
  if (link === "qa-checklist") return { label: S.ready.seeChecklist, link };
  return null; // `run:<id>` points at a report the hub does not render
}

/** The headline. `runs`: how many runs the coverage ledger read. With none, "not yet" is not a finding: nothing was measured. */
export function readinessHead(r: Readiness, runs?: number): { tone: Tone; label: string } {
  if (!r.items.length || (!r.ready && runs === 0)) return { tone: "neutral", label: S.ready.nothing };
  return r.ready ? { tone: "ok", label: S.ready.yes } : { tone: "bad", label: S.ready.no };
}

/** Where a capability's state comes from: a decision, a recorded answer, the profile, or nothing at all. */
export function capabilityOrigin(c: Pick<CapabilityRow, "source" | "reason">, siteProfile: string | null): string {
  if (c.source === "file") return `arquivo${c.reason ? `: ${c.reason}` : ""}`;
  if (c.reason) return `padrão (${c.reason})`;
  return siteProfile ? `padrão do perfil do site (siteProfile: ${siteProfile})` : "sem registro: ligada por padrão";
}

/**
 * "N de M itens ok", plus "K fora da conta" when the QA profile or the capability registry excluded
 * items. The excluded are never added to N or M: what turned an item off did not judge it, and folding
 * it into either number would read as "checked and fine" (or hide that a check was dropped). With
 * nothing excluded the summary is exactly what it always was.
 */
export function readinessSummary(r: Readiness): string {
  const base = S.ready.summary(r.items.filter((i) => i.status === "pass").length, r.items.length);
  const n = r.excluded?.length ?? 0;
  return n ? `${base} · ${S.ready.summaryExcluded(n)}` : base;
}

/** The excluded group, in the order the reader listed it. Empty when nothing is off. */
export const excludedItems = (r: Readiness): ExcludedItem[] => r.excluded ?? [];

export interface ReadinessNote {
  tone: "neutral" | "warn" | "bad";
  text: string;
}

/**
 * What the reading was judged under, for standalone QA: the profile and where the runs came from,
 * a second output dir that was NOT read, and a qa.json that could not be read (then nothing was
 * judged, and the one item says why). The CLI prints the same three lines (`printReadiness`).
 * A migration has no `standalone`, so no notes.
 */
export function readinessNotes(r: Readiness): ReadinessNote[] {
  const s = r.standalone;
  if (!s) return [];
  if (s.error) return [{ tone: "bad", text: S.ready.qaError(s.error) }];
  const notes: ReadinessNote[] = [{ tone: "neutral", text: `${S.ready.profile(s.profile, s.site)}; ${S.ready.runsFrom(s.output)}` }];
  if (s.alsoFound) notes.push({ tone: "warn", text: S.ready.alsoFound(s.alsoFound) });
  return notes;
}
